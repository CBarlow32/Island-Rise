const pages = require("./page-content");

const recordFields = {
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

function fail(status, message) {
    return Object.assign(new Error(message), { status });
}

function validate(item, input) {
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
    } else {
        const query = db("srca.story as s").join("srca.consent as c", "c.consent_id", "s.consent_id")
            .join("srca.field_entry as f", "f.entry_id", "s.entry_id").where("s.story_id", id);
        row = await (lock ? query.forUpdate() : query).first("s.*", "c.withdrawn_at", "c.is_minor", "c.guardian_name", "f.review_status");
        if (row) {
            const pillar = await db("srca.v_entry_pillar as e").join("srca.pillar as p", "p.pillar_id", "e.pillar_id")
                .where("e.entry_id", row.entry_id).first("p.slug");
            title = row.title;
            original = { title, body: row.body };
            path = "/our-work/" + pillar.slug;
            if (row.withdrawn_at || (row.is_minor && !row.guardian_name?.trim())) publishBlock = "Publication requires active consent, including guardian consent for a child.";
            else if (row.review_status !== "approved") publishBlock = "Publication requires an approved field report.";
            note = publishBlock || "Active consent and an approved field report are on file.";
        }
    }
    if (!row) throw fail(404, "Content not found.");
    const slug = kind + ":" + id;
    if (lock) await db("srca.page").insert({ slug, title }).onConflict("slug").ignore();
    const query = db("srca.page").where({ slug });
    const page = await (lock ? query.forUpdate() : query).first("page_id");
    return { kind, id, slug, title, original, path, note, publishBlock, pageId: page?.page_id, fields: recordFields[kind] };
}

async function liveRecords(db, kind, ids) {
    if (!ids.length) return new Map();
    const rows = await db("srca.page as p").join("srca.page_version as v", "v.page_id", "p.page_id")
        .whereIn("p.slug", ids.map(id => kind + ":" + id)).where("v.status", "published").select("p.slug", "v.content_json");
    return new Map(rows.map(row => [Number(row.slug.split(":")[1]), row.content_json]));
}

module.exports = { loadItem, liveRecords, validate, fail };
