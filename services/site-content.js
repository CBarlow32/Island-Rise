// =====================================================================
// services/site-content.js: the shared engine behind Site management.
// Every editable thing (public page text, results commentary, spending
// figures, business profiles, stories, photos) is loaded as an "item" with
// the same shape, so one set of routes (routes/site.js) can save drafts,
// publish, restore and preview all of them with version history.
// =====================================================================
const pages = require("./page-content");
const media = require("./media-management");
const { staffPreviewPath } = require("./photo-storage");

// The editable fields for each kind of item (pages get theirs from
// services/page-content.js).
const recordFields = {
    photos: [],
    spending: [
        { key: "amount_sbd", label: "Amount (SBD)", type: "number", min: "0", max: "9999999999.99", step: "0.01", required: true },
        { key: "as_of_date", label: "Figures current through", type: "date", required: true }
    ],
    businesses: [
        { key: "name", label: "Public business name", max: 150, required: true },
        { key: "description", label: "Profile description", max: 10000, multiline: true }
    ],
    results: [
        { key: "heading", label: "Results heading", max: 150 },
        { key: "summary", label: "Explanation beside the approved figures", max: 5000, multiline: true }
    ],
    stories: [
        { key: "title", label: "Story title", max: 150, required: true },
        { key: "body", label: "Story text", max: 30000, multiline: true, required: true }
    ]
};

// An error with an HTTP status, shown to staff by the routes.
function fail(status, message) {
    return Object.assign(new Error(message), { status });
}

// Checks submitted values for an item and returns clean values or throws.
function validate(item, input) {
    if (item.kind === "photos" || item.kind === "stories") return media.validate(item.kind, input, item.original);
    if (item.kind === "pages") {
        try { return pages.validate(item.slug, input); }
        catch (error) { throw fail(400, error.message); }
    }
    if (item.kind === "spending") {
        const amount = input.amount_sbd;
        const date = input.as_of_date;
        if (typeof amount !== "string" || !/^\d{1,10}(\.\d{1,2})?$/.test(amount.trim())) {
            throw fail(400, "Enter an amount from 0 to 9,999,999,999.99 SBD with up to two decimal places.");
        }
        if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
            !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
            throw fail(400, "Enter a valid reporting date.");
        }
        return { amount_sbd: amount.trim(), as_of_date: date };
    }
    const content = {};
    for (const field of item.fields) {
        const value = input[field.key] ?? "";
        if (typeof value !== "string" || value.trim().length > field.max) {
            throw fail(400, `Enter up to ${field.max} characters for ${field.label.toLowerCase()}.`);
        }
        content[field.key] = value.trim();
        if (field.required && !content[field.key]) throw fail(400, `${field.label} is required.`);
    }
    return content;
}

// Loads one item. lock = true locks its rows for the current transaction so
// two people can't change it at the same moment. Every item gets a row in
// srca.page (slug "kind:id") that its versions hang off.
async function loadItem(db, kind, id, lock = false) {
    let row, title, original, path, note, publishBlock;
    if (kind === "pages") {
        const query = db("srca.page").where({ page_id: id });
        row = await (lock ? query.forUpdate() : query).first();
        if (!row || !Object.hasOwn(pages.definitions, row.slug)) throw fail(404, "Page not found.");
        return { kind, id, slug: row.slug, pageId: row.page_id, title: row.title, path: pages.definitions[row.slug].path,
            original: pages.defaults(row.slug), fields: pages.fields(row.slug) };
    }
    if (!Object.hasOwn(recordFields, kind)) throw fail(404, "Content not found.");
    if (kind === "businesses") {
        const query = db("srca.business").where({ business_id: id });
        row = await (lock ? query.forUpdate() : query).first();
        if (row) {
            title = row.business_name;
            original = { name: title, description: row.description || "" };
            path = "/businesses";
            note = row.status === "closed" ? "This business is closed and hidden from the public directory." : "This profile appears in the public business directory.";
        }
    } else if (kind === "results") {
        row = await db("srca.pillar as p").join("srca.v_public_results as r", "r.pillar_name", "p.pillar_name")
            .where("p.pillar_id", id).first("p.pillar_name", "p.slug", "r.people_served", "r.approved_entries");
        if (row) {
            title = row.pillar_name;
            original = { heading: "", summary: "" };
            path = "/our-work/" + row.slug;
            note = `Approved field reports: ${row.approved_entries}. People reached: ${row.people_served}.`;
        }
    } else if (kind === "spending") {
        const query = db("srca.spending").where({ spending_id: id });
        row = await (lock ? query.forUpdate() : query).select("*")
            .select(db.raw("to_char(as_of_date, 'YYYY-MM-DD') as report_date")).first();
        if (row) {
            const pillar = row.pillar_id && await db("srca.pillar").where({ pillar_id: row.pillar_id }).first("pillar_name");
            const category = pillar?.pillar_name || (row.category === "operations" ? "Operations" : "Fundraising");
            title = `${row.fiscal_year} · ${category}`;
            original = { amount_sbd: String(row.amount_sbd), as_of_date: row.report_date };
            path = "/accountability?year=" + row.fiscal_year;
            note = "Edit this category’s spending in Solomon Islands dollars, then save a draft for review and publication.";
        }
    } else if (kind === "photos") {
        const query = db("srca.photo").where({ photo_id: id });
        row = await (lock ? query.forUpdate() : query).first();
        if (row) {
            const links = await db("srca.photo_consent").where({ photo_id: id }).select("consent_id");
            title = row.caption || row.alt_text;
            original = media.photoContent(row, links);
            path = "/our-work";
            const source = row.entry_id ? { table: "v_entry_pillar", key: "entry_id", id: row.entry_id }
                : row.project_id ? { table: "project", key: "project_id", id: row.project_id }
                : row.business_id ? { table: "business", key: "business_id", id: row.business_id } : null;
            if (source) {
                const pillar = await db("srca." + source.table + " as source").join("srca.pillar as p", "p.pillar_id", "source.pillar_id")
                    .where("source." + source.key, source.id).first("p.slug");
                if (pillar) path = "/our-work/" + pillar.slug;
            }
            note = "Edit photo details and consent, then save a draft for publication.";
        }
    } else {
        const query = db("srca.story as s").join("srca.consent as c", "c.consent_id", "s.consent_id")
            .join("srca.field_entry as f", "f.entry_id", "s.entry_id").where("s.story_id", id);
        row = await (lock ? query.forUpdate("s") : query).first("s.*", "c.withdrawn_at as consent_withdrawn_at", "c.is_minor", "c.guardian_name", "f.review_status");
        if (row) {
            const pillar = await db("srca.v_entry_pillar as e").join("srca.pillar as p", "p.pillar_id", "e.pillar_id")
                .where("e.entry_id", row.entry_id).first("p.slug");
            title = row.title;
            original = { title, body: row.body, entry_id: String(row.entry_id), consent_id: String(row.consent_id) };
            path = "/our-work/" + pillar.slug;
            note = "Stories appear on the linked report’s pillar page after publication with active consent.";
        }
    }
    if (!row) throw fail(404, "Content not found.");
    const slug = kind + ":" + id;
    if (lock) await db("srca.page").insert({ slug, title: Array.from(title).slice(0, 150).join("") }).onConflict("slug").ignore();
    const query = db("srca.page").where({ slug });
    const page = await (lock ? query.forUpdate() : query).first("page_id");
    const isMedia = kind === "stories" || kind === "photos";
    const editableFields = isMedia ? [...recordFields[kind], ...await media.fields(db, kind)] : recordFields[kind];
    return { kind, id, slug, title, original, path, note, publishBlock, pageId: page?.page_id, fields: editableFields,
        isMedia, published: kind === "photos" ? row.is_published : row.status === "published",
        withdrawnAt: isMedia ? row.withdrawn_at : null, imagePath: kind === "photos" ? await staffPreviewPath(row) : null,
        storageKey: kind === "photos" ? row.storage_key : null };
}

// The published versions of several records at once (e.g. every business
// profile), as a Map from id to content. Used by the public site.
async function liveRecords(db, kind, ids) {
    if (!ids.length) return new Map();
    const rows = await db("srca.page as p").join("srca.page_version as v", "v.page_id", "p.page_id")
        .whereIn("p.slug", ids.map(id => kind + ":" + id)).where("v.status", "published").select("p.slug", "v.content_json");
    return new Map(rows.map(row => [Number(row.slug.split(":")[1]), row.content_json]));
}

// Adds a new numbered version (draft, published or archived) and writes it to
// the audit log. Versions are only ever added, never edited.
async function addVersion(trx, item, staff, content, status, source, details = {}) {
    const last = await trx("srca.page_version").where({ page_id: item.pageId }).max("version_number as n").first();
    const [row] = await trx("srca.page_version").insert({ page_id: item.pageId, version_number: Number(last.n || 0) + 1,
        body_markdown: content.extra_body || "", content_json: JSON.stringify(content), status, created_by: staff.staff_id,
        restored_from_version_id: source || null }).returning("page_version_id");
    await trx("srca.audit_log").insert({ staff_id: staff.staff_id, action: "create", table_name: "page_version", record_id: row.page_version_id, details: JSON.stringify(details) });
}

// Shared with routes/site.js, routes/media.js and routes/public.js.
module.exports = { loadItem, liveRecords, validate, fail, addVersion };
