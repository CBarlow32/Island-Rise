const express = require("express");
const pages = require("../services/page-content");
const { loadItem, validate, fail, addVersion } = require("../services/site-content");
const media = require("../services/media-management");
const { staffPreviewPath } = require("../services/photo-storage");

module.exports = function siteRouter({ db, publicRouter, writable, audit }) {
    const router = express.Router();
    const validId = value => /^[1-9]\d*$/.test(value) && Number(value) <= 2147483647;
    router.get("/", async (req, res) => {
        const [versions, businesses, results, stories, spending, photos] = await Promise.all([
            db("srca.page as p").leftJoin("srca.page_version as v", "v.page_id", "p.page_id")
                .select("p.page_id", "p.title", "p.slug")
                .select(db.raw("count(*) FILTER (WHERE v.status = 'draft' AND v.content_json IS NOT NULL) as drafts"))
                .select(db.raw("max(v.version_number) FILTER (WHERE v.status = 'published' AND v.content_json IS NOT NULL) as live"))
                .select(db.raw("max(v.content_json->>'name') FILTER (WHERE v.status = 'published') as public_name"))
                .groupBy("p.page_id").orderBy("p.title"),
            db("srca.business").select("business_id", "business_name", "status").orderBy("business_name"),
            db("srca.v_public_results as r").join("srca.pillar as p", "p.pillar_name", "r.pillar_name")
                .select("p.pillar_id", "r.*").orderBy("p.pillar_name"),
            db("srca.story as s").join("srca.consent as c", "c.consent_id", "s.consent_id")
                .select("s.story_id", "s.title", "s.status", "s.withdrawn_at", "c.withdrawn_at as consent_withdrawn_at").orderBy("s.title"),
            db("srca.spending as s").leftJoin("srca.pillar as p", "p.pillar_id", "s.pillar_id")
                .select("s.*", "p.pillar_name").orderBy("s.fiscal_year", "desc").orderBy("s.spending_id"),
            db("srca.photo").select("photo_id", "caption", "alt_text", "storage_key", "withdrawn_at", "is_published").orderBy("uploaded_at", "desc")
        ]);
        const tracked = new Map(versions.map(row => [row.slug, row]));
        function record(kind, id, title, description, original) {
            const row = tracked.get(kind + ":" + id);
            return { id, title: row?.public_name || title, description, drafts: row?.drafts || 0, live: row?.live, original };
        }
        const groups = [
            { kind: "pages", title: "Public pages", rows: versions.filter(p => Object.hasOwn(pages.definitions, p.slug))
                .map(p => ({ ...p, id: p.page_id, description: pages.definitions[p.slug].path, original: "Original copy" })) },
            { kind: "results", title: "Results", rows: results.map(r => record("results", r.pillar_id, r.pillar_name,
                `${r.people_served} people · ${r.approved_entries} approved reports`, "Approved totals")) },
            { kind: "spending", title: "Spending", rows: spending.map(s => record("spending", s.spending_id,
                `${s.fiscal_year} · ${s.pillar_name || (s.category === "operations" ? "Operations" : "Fundraising")}`,
                `SBD ${Number(s.amount_sbd).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
                s.is_published ? "Published amount" : "Unpublished amount")) },
            { kind: "businesses", title: "Business profiles", rows: businesses.map(b => record("businesses", b.business_id, b.business_name, b.status, "Directory profile")) },
            { kind: "stories", title: "Stories", rows: stories.map(s => record("stories", s.story_id, s.title,
                s.withdrawn_at ? "Item withdrawn" : s.consent_withdrawn_at ? "Consent withdrawn" : "Consent on file", s.status === "published" ? "Published story" : "Unpublished")) },
            { kind: "photos", title: "Photos", rows: await Promise.all(photos.map(async p => ({
                ...record("photos", p.photo_id, p.caption || p.alt_text, p.withdrawn_at ? "Item withdrawn" : "Photo library",
                    p.is_published ? "Published photo" : "Unpublished"),
                preview: await staffPreviewPath(p), storageKey: p.storage_key
            }))) }
        ];
        res.render("admin/site", { title: "Site management", groups });
    });

    router.param("id", (req, res, next, value) => validId(value) ? next() : res.sendStatus(404));
    router.param("version", (req, res, next, value) => validId(value) ? next() : res.sendStatus(404));

    function draftPublicationProblem(kind, content) {
        if (kind === "photos" && (content.people_count === "" || content.children_count === "")) {
            return "Enter the total number of people and children shown before publishing.";
        }
        return media.publicationProblem(db, kind, content);
    }

    async function editor(req, res, input, error) {
        const { kind, id } = req.params;
        const item = await loadItem(db, kind, id);
        const versions = item.pageId ? await db("srca.page_version as v")
            .join("srca.staff_user as u", "u.staff_id", "v.created_by")
            .leftJoin("srca.staff_user as publisher", "publisher.staff_id", "v.published_by")
            .leftJoin("srca.page_version as source", "source.page_version_id", "v.restored_from_version_id")
            .where("v.page_id", item.pageId).select("v.*", "u.first_name", "u.last_name", "publisher.first_name as published_first",
                "publisher.last_name as published_last", "source.version_number as restored_from_number").orderBy("v.version_number", "desc") : [];
        const selected = versions.find(v => v.status !== "archived" && v.content_json);
        const editing = { ...item.original, ...selected?.content_json, ...input };
        const latestDraft = item.isMedia && selected?.status === "draft" ? selected : null;
        const draftProblem = latestDraft && await draftPublicationProblem(kind, { ...item.original, ...latestDraft.content_json });
        const publishedProblem = item.isMedia && item.published && await media.publicationProblem(db, kind, item.original);
        const notices = { saved: "Draft saved.", restored: "Restored as a new draft.", published: "Version published.", withdrawn: "Item withdrawn from the public site.", reinstated: "Item restored. Its publication and consent checks still apply." };
        notices.consentLinked = "Consent linked to the saved photo draft. Review the people shown before publishing.";
        notices.alreadyLinked = "This consent is already linked to the selected photo version.";
        res.status(error?.status || 200).render("admin/page", { title: item.title, item, versions, editing, selected, latestDraft, draftProblem, publishedProblem,
            error: error?.message, notice: Object.hasOwn(notices, req.query.action) ? notices[req.query.action] : null,
            base: "/admin/site/" + kind + "/" + id });
    }
    router.get("/:kind/:id", (req, res) => editor(req, res));

    async function getVersion(trx, item, id) {
        const version = item.pageId && await trx("srca.page_version").where({ page_version_id: id, page_id: item.pageId }).first();
        if (!version?.content_json) throw fail(404, "Managed version not found.");
        return version;
    }
    function action(handler, outcome, fixedKind) {
        return async (req, res) => {
            const kind = fixedKind || req.params.kind;
            const { id } = req.params;
            try {
                await db.transaction(async trx => {
                    const item = await loadItem(trx, kind, id, true);
                    await handler(trx, item, req);
                });
            } catch (error) {
                if (error.status === 400 || error.status === 409) {
                    return editor(req, res, outcome === "saved" ? req.body : null, error);
                }
                throw error;
            }
            res.redirect(303, `/admin/site/${kind}/${id}?action=${outcome}`);
        };
    }
    router.post("/:kind/:id/draft", writable, action(async (trx, item, req) => {
        if (req.body.base_version !== undefined) {
            const last = await trx("srca.page_version").where({ page_id: item.pageId }).max("version_number as n").first();
            if (String(last.n || 0) !== req.body.base_version) throw fail(409, "A newer version was saved while you were editing. Review the history below before saving your draft.");
        }
        await addVersion(trx, item, req.staff, validate(item, req.body), "draft");
    }, "saved"));

    router.post("/pages/:id/original", writable,
        action((trx, item, req) => addVersion(trx, item, req.staff, item.original, "draft", null, { restored_from_original_copy: true }), "restored", "pages"));
    router.post("/:kind/:id/versions/:version/restore", writable, action(async (trx, item, req) => {
        const source = await getVersion(trx, item, req.params.version);
        await addVersion(trx, item, req.staff, validate(item, source.content_json), "draft", source.page_version_id, { restored_from_version_id: source.page_version_id });
    }, "restored"));

    router.post("/:kind/:id/versions/:version/publish", writable, action(async (trx, item, req) => {
        const version = await getVersion(trx, item, req.params.version);
        if (version.status !== "draft") throw fail(409, "Only a draft can be published.");
        if (item.publishBlock) throw fail(409, item.publishBlock);
        const content = validate(item, version.content_json);
        if (item.isMedia) {
            const problem = await media.publicationProblem(trx, item.kind, content, true);
            if (problem) throw fail(409, problem);
        }
        const current = await trx("srca.page_version").where({ page_id: item.pageId, status: "published" }).first();
        if (!current?.content_json) await addVersion(trx, item, req.staff, item.original, "archived", null, { original_copy_snapshot: true });
        await trx("srca.page_version").where({ page_id: item.pageId, status: "published" }).update({ status: "archived" });
        const publication = { status: "published", published_by: req.staff.staff_id, published_at: trx.fn.now() };
        await trx("srca.page_version").where({ page_version_id: version.page_version_id }).update(publication);
        if (item.kind === "stories") await trx("srca.story").where({ story_id: item.id }).update({ ...content, ...publication, withdrawn_at: null, withdrawn_by: null });
        if (item.kind === "photos") await media.publishPhoto(trx, item.id, content);
        if (item.kind === "spending") {
            await trx("srca.spending").where({ spending_id: item.id }).update({ ...content, is_published: true });
            await audit(trx, req.staff, "update", "spending", Number(item.id), { ...content, page_version_id: version.page_version_id });
        }
        await audit(trx, req.staff, "publish", "page_version", version.page_version_id, { page_id: item.pageId });
    }, "published"));

    router.post("/:kind/:id/withdraw", writable, action(async (trx, item, req) => {
        if (!item.isMedia) throw fail(404, "Item not found.");
        if (item.withdrawnAt) return;
        if (!item.published) throw fail(409, "This draft is already private.");
        const table = item.kind === "photos" ? "photo" : "story";
        await trx("srca." + table).where({ [table + "_id"]: item.id }).update({ withdrawn_at: trx.fn.now(), withdrawn_by: req.staff.staff_id });
        await audit(trx, req.staff, "update", table, Number(item.id), { item_withdrawn: true });
    }, "withdrawn"));
    router.post("/:kind/:id/reinstate", writable, action(async (trx, item, req) => {
        if (!item.isMedia || !item.withdrawnAt) throw fail(409, "This item is already available.");
        const problem = await media.publicationProblem(trx, item.kind, item.original, true);
        if (problem) throw fail(409, problem);
        const table = item.kind === "photos" ? "photo" : "story";
        await trx("srca." + table).where({ [table + "_id"]: item.id }).update({ withdrawn_at: null, withdrawn_by: null });
        await audit(trx, req.staff, "update", table, Number(item.id), { item_reinstated: true });
    }, "reinstated"));

    function renderPublicLayout(req, res, next, item) {
        res.set("X-Robots-Tag", "noindex, nofollow, noarchive");
        req.url = item.path;
        res.set("Content-Security-Policy", "default-src 'self'; script-src 'self' https://unpkg.com; style-src 'self' 'unsafe-inline' https://unpkg.com; img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
        publicRouter.handle(req, res, next);
    }
    router.get("/pages/:id/layout", writable, async (req, res, next) => {
        const item = await loadItem(db, "pages", req.params.id);
        const versions = await db("srca.page_version").where({ page_id: item.pageId })
            .select("status", "content_json", "version_number").orderBy("version_number", "desc");
        const selected = versions.find(v => v.status !== "archived" && v.content_json);
        req.pagePreview = { slug: item.slug, pageId: item.pageId, layout: true, fields: item.fields,
            content: selected ? validate(item, selected.content_json) : item.original, baseVersion: versions[0]?.version_number || 0 };
        return renderPublicLayout(req, res, next, item);
    });
    router.get("/:kind/:id/versions/:version/preview", async (req, res, next) => {
        const { kind, id } = req.params;
        const item = await loadItem(db, kind, id);
        const version = await getVersion(db, item, req.params.version);
        // Historical photos may only have flags for people and children.
        // Staff can preview that snapshot and enter counts when editing it.
        const content = item.isMedia ? { ...item.original, ...version.content_json } : validate(item, version.content_json);
        res.set("X-Robots-Tag", "noindex, nofollow, noarchive");
        if (kind !== "pages") {
            const publishProblem = item.isMedia && version.status === "draft" && await draftPublicationProblem(kind, content);
            return res.render("admin/content-preview", { title: item.title, item, content, version, publishProblem });
        }
        req.pagePreview = { slug: item.slug, content, pageId: item.pageId, version: version.version_number, status: version.status };
        return renderPublicLayout(req, res, next, item);
    });
    return router;
};
