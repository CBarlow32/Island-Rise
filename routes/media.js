// =====================================================================
// routes/media.js: staff forms for creating stories, uploading photos and
// recording consent (brief: "each story and photo records who gave consent
// and when ... photos of children need a guardian's consent").
// New stories and photos always start as drafts; an editor or admin
// publishes them later in the site manager (routes/site.js).
// =====================================================================
const express = require("express");
const crypto = require("crypto");
const media = require("../services/media-management");
const storage = require("../services/photo-storage");
const { loadItem, validate, addVersion, fail } = require("../services/site-content");

// Built as a function so routes/admin.js can pass in the database and its
// shared permission check (writable) and audit-log helper.
module.exports = function mediaRouter({ db, writable, audit }) {
    const router = express.Router();
    const validId = value => /^[1-9]\d*$/.test(value) && Number(value) <= 2147483647;

    // Shows the "create a story" or "upload a photo" form. If the page was opened
    // from a consent record or a field entry (?consent= / ?entry=), that choice
    // is filled in already, but only if it is still a valid, active option.
    async function creationForm(req, res, kind, error) {
        const fields = await media.fields(db, kind);
        if (kind === "stories") fields.unshift({ key: "title", label: "Story title", max: 150, required: true }, { key: "body", label: "Story text", max: 30000, multiline: true, required: true });
        const chosen = fields.find(f => ["consent_id", "consent_ids"].includes(f.key)).options
            .find(o => o.value === req.query.consent && !o.withdrawn);
        const initial = chosen ? { [kind === "photos" ? "consent_ids" : "consent_id"]: chosen.value } : {};
        if (validId(req.query.entry)) {
            const key = kind === "photos" ? "placement" : "entry_id";
            const value = kind === "photos" ? "entry:" + req.query.entry : req.query.entry;
            if (fields.find(f => f.key === key).options.some(o => o.value === value)) initial[key] = value;
        }
        res.status(error?.status || 200).render("admin/media-new", { title: kind === "photos" ? "Upload a photo" : "Create a story", kind, fields,
            editing: { people_count: "", children_count: "", ...initial, ...req.body }, error: error?.message });
    }
    // The same two routes (show form, save form) are created for stories and photos.
    for (const kind of ["stories", "photos"]) {
        router.get("/" + kind + "/new", writable, (req, res) => creationForm(req, res, kind));
        router.post("/" + kind + "/new", writable, async (req, res) => {
            let savedFile;
            try {
                // Check the form values first (services/media-management.js).
                const content = media.validate(kind, req.body);
                let prepared;
                if (kind === "photos") {
                    // Photos are resized and compressed to WebP on upload (brief: images are
                    // compressed and resized automatically), then saved under a random name so
                    // file names can't be guessed.
                    if (!req.file) throw fail(400, "Choose a JPG, PNG, or WebP photo to upload.");
                    prepared = await storage.preparePhoto(req.file.buffer);
                    savedFile = await storage.savePhoto(crypto.randomUUID(), prepared.buffer);
                }
                // Save the database rows in one transaction: the story/photo itself, its
                // first draft version for the version history, and an audit-log row.
                const id = await db.transaction(async trx => {
                    let id;
                    if (kind === "stories") {
                        const entry = await trx("srca.field_entry").where({ entry_id: content.entry_id }).first("entry_id");
                        const consent = await trx("srca.consent").where({ consent_id: content.consent_id }).first("consent_id");
                        if (!entry || !consent) throw fail(400, "Choose an existing field report and consent record.");
                        const [row] = await trx("srca.story").insert({ ...content, status: "draft" }).returning("story_id");
                        id = row.story_id;
                    } else {
                        const entryId = content.placement.startsWith("entry:") ? Number(content.placement.slice(6)) : null;
                        if (entryId && !await trx("srca.field_entry").where({ entry_id: entryId }).first("entry_id"))
                            throw fail(400, "Choose an existing field report.");
                        const [row] = await trx("srca.photo").insert({ ...savedFile, caption: content.caption, alt_text: content.alt_text,
                            entry_id: entryId,
                            width_px: prepared.width, original_file: String(req.file.originalname).replaceAll("\\", "/").split("/").pop().slice(0, 150),
                            shows_people: content.people_count > 0, shows_children: content.children_count > 0,
                            people_count: content.people_count, children_count: content.children_count, is_published: false }).returning("photo_id");
                        id = row.photo_id;
                    }
                    const item = await loadItem(trx, kind, String(id), true);
                    await addVersion(trx, item, req.staff, validate(item, content), "draft");
                    await audit(trx, req.staff, "create", kind === "photos" ? "photo" : "story", id);
                    return id;
                });
                // The photo file belongs to the saved row now, so don't delete it below.
                savedFile = null;
                res.redirect(303, `/admin/site/${kind}/${id}?action=saved`);
            } catch (error) {
                // If anything failed after the file was saved, delete the file so no
                // orphan photos are left in storage.
                if (savedFile) await storage.removePhoto(savedFile.storage_key);
                if (error.status === 400) return creationForm(req, res, kind, error);
                throw error;
            }
        });
    }

    // Staff preview of a photo (any status). Photos are stored privately, so this
    // route checks the id and then streams the file or redirects to a short-lived
    // storage link.
    router.get("/photos/:id/image", async (req, res) => {
        if (!validId(req.params.id)) return res.sendStatus(404);
        const photo = await db("srca.photo").where({ photo_id: req.params.id }).first("storage_key");
        if (!photo) return res.sendStatus(404);
        res.set("Cache-Control", "no-store");

        try {
            const buffer = await storage.readPhoto(photo.storage_key);
            return res.type("webp").send(buffer);
        } catch (error) {
            if (error.code === "ENOENT") {
                return res.sendStatus(404);
            }

            throw error;
        }
    });

    // ---- Record consent -----------------------------------------------------
    // Saves who gave consent, when, how (written/verbal/digital), and for a child
    // the guardian's name. Every value is length-checked on the server.
    router.get("/consents/new", writable, (req, res) => res.render("admin/consent-new", { title: "Record consent", editing: {}, error: null }));
    router.post("/consents/new", writable, async (req, res) => {
        try {
            const field = (key, max, required = false) => {
                const value = req.body[key] ?? "";
                if (typeof value !== "string" || value.trim().length > max || (required && !value.trim())) throw fail(400, "Complete the consent details within the displayed limits.");
                return value.trim();
            };
            const person_name = field("person_name", 100, true), guardian_name = field("guardian_name", 100);
            const is_minor = req.body.is_minor === "yes";
            if (is_minor && !guardian_name) throw fail(400, "Record the guardian’s name for a child.");
            const given = field("given_at", 10, true);
            // The consent date must be a real date and not in the future.
            if (!/^\d{4}-\d{2}-\d{2}$/.test(given) || !Number.isFinite(Date.parse(given)) || new Date(given).toISOString().slice(0, 10) !== given || Date.parse(given) > Date.now()) throw fail(400, "Enter a valid consent date on or before today.");
            const consent_method = field("consent_method", 30, true);
            if (!["written", "verbal", "digital"].includes(consent_method)) throw fail(400, "Choose how consent was given.");
            const data = { person_name, guardian_name: guardian_name || null, is_minor, given_at: given + "T00:00:00Z",
                consent_method, consent_reference: field("consent_reference", 255) || null, consent_note: field("consent_note", 3000) || null, recorded_by: req.staff.staff_id };
            const id = await db.transaction(async trx => {
                const [row] = await trx("srca.consent").insert(data).returning("consent_id");
                await audit(trx, req.staff, "create", "consent", row.consent_id);
                return row.consent_id;
            });
            // The photo upload form can add a consent record without leaving the page
            // (it asks for JSON); a normal form post goes to the new record's page.
            if (req.accepts(["html", "json"]) === "json") {
                return res.status(201).json(media.consentOption({ ...data, consent_id: id }));
            }
            res.redirect(303, "/admin/consents/" + id);
        } catch (error) {
            if (error.status === 400 && req.accepts(["html", "json"]) === "json") return res.status(400).json({ error: error.message });
            if (error.status === 400) return res.status(400).render("admin/consent-new", { title: "Record consent", editing: req.body, error: error.message });
            throw error;
        }
    });
    // Consent choices for the photo form's dropdown (JSON).
    router.get("/consents/options", async (req, res) => res.json(await media.listConsents(db)));
    // Link an existing photo to another consent record (one per person shown).
    // The link is saved as a new draft version, so an editor reviews it before
    // it goes public. Withdrawn consent can't be linked.
    router.post("/consents/:id/photos", writable, async (req, res) => {
        const consentId = req.params.id;
        const photoId = req.body.photo_id;
        if (!validId(consentId)) throw fail(404, "Consent record not found.");
        if (typeof photoId !== "string" || !validId(photoId)) throw fail(400, "Choose a photo from the library.");
        const added = await db.transaction(async trx => {
            const item = await loadItem(trx, "photos", photoId, true);
            const consent = await trx("srca.consent").where({ consent_id: consentId }).forShare().first("withdrawn_at");
            if (!consent) throw fail(404, "Consent record not found.");
            if (consent.withdrawn_at) throw fail(409, "This consent has been withdrawn. Choose an active record.");
            const latest = await trx("srca.page_version").where({ page_id: item.pageId })
                .whereIn("status", ["draft", "published"]).whereNotNull("content_json")
                .orderBy("version_number", "desc").first("content_json");
            const content = { ...item.original, ...latest?.content_json };
            if (content.consent_ids.includes(consentId)) return false;
            if (content.consent_ids.length >= 1000) throw fail(400, "This photo already has the maximum number of consent records.");
            content.consent_ids = [...content.consent_ids, consentId];
            await addVersion(trx, item, req.staff, content, "draft", null, { linked_consent_id: Number(consentId) });
            return true;
        });
        res.redirect(303, `/admin/site/photos/${photoId}?action=${added ? "consentLinked" : "alreadyLinked"}`);
    });
    // ---- One consent record -------------------------------------------------
    // Shows everything that depends on this consent: stories, published photos and
    // drafts that use it, so staff can see what withdrawing it would remove.
    router.get("/consents/:id", async (req, res) => {
        if (!validId(req.params.id)) return res.sendStatus(404);
        const consent = await db("srca.consent as c").join("srca.staff_user as s", "s.staff_id", "c.recorded_by")
            .where("c.consent_id", req.params.id).first("c.*", "s.first_name", "s.last_name");
        if (!consent) return res.sendStatus(404);
        const [stories, photos] = await Promise.all([
            db("srca.story as s").where("s.consent_id", consent.consent_id)
                .where(q => q.where("s.status", "published").orWhereNotExists(
                    db("srca.page as page").join("srca.page_version as v", "page.page_id", "v.page_id")
                        .whereRaw("page.slug = 'stories:' || s.story_id::text")
                        .where("v.status", "draft").whereRaw("v.content_json->>'consent_id' IS NOT NULL")))
                .select("s.story_id", "s.title", "s.status", "s.withdrawn_at"),
            db("srca.photo as p").join("srca.photo_consent as pc", "pc.photo_id", "p.photo_id").where("pc.consent_id", consent.consent_id).where("p.is_published", true).select("p.photo_id", "p.caption", "p.alt_text", "p.withdrawn_at")
        ]);
        // Only the latest working version represents the current draft. Older
        // versions remain accessible through each item's version history.
        const latest = db("srca.page_version as v").join("srca.page as p", "p.page_id", "v.page_id")
            .where(q => q.whereLike("p.slug", "stories:%").orWhereLike("p.slug", "photos:%"))
            .whereIn("v.status", ["draft", "published"]).whereNotNull("v.content_json")
            .distinctOn("p.slug").select("p.slug", "v.content_json", "v.status")
            .orderBy("p.slug").orderBy("v.version_number", "desc");
        const drafts = (await db(latest.as("latest")).where({ status: "draft" })
            .whereRaw("(content_json->>'consent_id' = ? OR (content_json->'consent_ids') @> ?::jsonb)", [req.params.id, JSON.stringify([req.params.id])]))
            .map(row => {
                const [kind, id] = row.slug.split(":");
                return { kind, id, title: row.content_json.title || row.content_json.caption || row.content_json.alt_text };
            });
        const library = !consent.withdrawn_at && ["editor", "admin"].includes(req.staff.role_name)
            ? await db("srca.photo").select("photo_id", "caption", "alt_text").orderBy("uploaded_at", "desc").orderBy("photo_id", "desc")
            : [];
        res.render("admin/consent", { title: "Consent record", consent, stories, photos, drafts, library });
    });
    return router;
};
