// =====================================================================
// services/media-management.js: rules for stories and photos, used by the
// upload forms (routes/media.js) and site management (routes/site.js).
// The key rule (brief): every person shown must have consent on record, a
// child needs a guardian's consent, and withdrawn consent hides the item.
// =====================================================================
// A validation error that the routes show to staff as a 400 message.
const fail = message => Object.assign(new Error(message), { status: 400 });

// All consent records for the dropdowns, alphabetical.
async function listConsents(db) {
    const rows = await db("srca.consent").select("consent_id", "person_name", "is_minor", "guardian_name", "withdrawn_at", "given_at").orderBy("person_name").orderBy("given_at", "desc");
    return rows.map(consentOption);
}

// How a consent record appears in a dropdown: name, guardian (for a child),
// date, record number and whether it was withdrawn.
function consentOption(c) {
    const day = new Date(c.given_at).toISOString().slice(0, 10);
    return { value: String(c.consent_id), withdrawn: Boolean(c.withdrawn_at),
        label: `${c.person_name}${c.is_minor ? " · guardian " + c.guardian_name : ""} · ${day} · #${c.consent_id}${c.withdrawn_at ? " · withdrawn" : ""}` };
}

// The fields on the "create a story" / "upload a photo" forms, with their
// choices loaded from the database.
async function fields(db, kind) {
    const [entries, consents, projects, businesses] = await Promise.all([
        db("srca.field_entry as e").leftJoin("srca.project as p", "p.project_id", "e.project_id")
            .leftJoin("srca.business as b", "b.business_id", "e.business_id")
            .select("e.entry_id", "e.entry_date", "e.review_status", "p.project_name", "b.business_name").orderBy("e.entry_id", "desc"),
        listConsents(db),
        kind === "photos" ? db("srca.project").select("project_id", "project_name").orderBy("project_name") : [],
        kind === "photos" ? db("srca.business").select("business_id", "business_name").orderBy("business_name") : []
    ]);
    const entryOptions = entries.map(e => ({ value: String(e.entry_id), label: `Report #${e.entry_id} · ${e.project_name || e.business_name} · ${e.review_status}` }));
    const consentOptions = consents;
    if (kind === "stories") return [
        { key: "entry_id", label: "Linked field report", options: entryOptions, required: true },
        { key: "consent_id", label: "Consent record", options: consentOptions, required: true }
    ];
    return [
        { key: "caption", label: "Caption", max: 200 },
        { key: "alt_text", label: "Image description for accessibility", max: 250, required: true },
        { key: "placement", label: "Show with", options: [
            ...entryOptions.map(o => ({ ...o, value: "entry:" + o.value })),
            ...projects.map(p => ({ value: "project:" + p.project_id, label: "Project · " + p.project_name })),
            ...businesses.map(b => ({ value: "business:" + b.business_id, label: "Business · " + b.business_name }))
        ], emptyLabel: "Library only (no pillar gallery)" },
        { key: "people_count", label: "Total people shown, including children", type: "number", min: "0", max: "1000", step: "1", required: true },
        { key: "children_count", label: "Number of children shown", type: "number", min: "0", max: "1000", step: "1", required: true },
        { key: "consent_ids", label: "Consent for everyone shown", options: consentOptions, multiple: true }
    ];
}

// Checks a story or photo form and returns clean values, or throws a
// message for staff. Ids must be positive whole numbers.
function validate(kind, input, original = {}) {
    const values = { ...original, ...input };
    const text = (key, max, required = false) => {
        const value = values[key] ?? "";
        if (typeof value !== "string" || value.trim().length > max || (required && !value.trim())) throw fail(`Enter valid ${key.replaceAll("_", " ")} (up to ${max} characters).`);
        return value.trim();
    };
    const id = key => {
        const value = String(values[key] ?? "");
        if (!/^[1-9]\d*$/.test(value) || Number(value) > 2147483647) throw fail("Choose a field report and consent record.");
        return value;
    };
    if (kind === "stories") return { title: text("title", 150, true), body: text("body", 30000, true), entry_id: id("entry_id"), consent_id: id("consent_id") };
    // Photos record how many people and children they show, so the consent
    // check can make sure there is one consent record per person.
    const count = key => {
        const value = String(values[key] ?? "");
        if (!/^\d{1,4}$/.test(value) || Number(value) > 1000) throw fail("Enter the number of people and children shown, from 0 to 1,000.");
        return Number(value);
    };
    const people_count = count("people_count"), children_count = count("children_count");
    if (children_count > people_count) throw fail("The child count must be no greater than the total number of people.");
    const placement = text("placement", 40);
    if (placement && (!/^(entry|project|business):[1-9]\d{0,9}$/.test(placement) || Number(placement.split(":")[1]) > 2147483647)) throw fail("Choose a valid photo location.");
    const ids = Array.isArray(values.consent_ids) ? values.consent_ids : [values.consent_ids];
    const consent_ids = [...new Set(ids.filter(v => v != null && v !== "").map(String))];
    if (consent_ids.length > 1000 || consent_ids.some(v => !/^[1-9]\d*$/.test(v) || Number(v) > 2147483647)) throw fail("Choose valid consent records.");
    return { caption: text("caption", 200), alt_text: text("alt_text", 250, true), placement, people_count, children_count, consent_ids };
}

// Turns a saved photo row into the values the edit form starts with.
function photoContent(row, consents) {
    const placement = row.entry_id ? "entry:" + row.entry_id : row.project_id ? "project:" + row.project_id : row.business_id ? "business:" + row.business_id : "";
    return { caption: row.caption || "", alt_text: row.alt_text, placement,
        people_count: row.people_count ?? (row.shows_people ? "" : 0), children_count: row.children_count ?? (row.shows_children ? "" : 0),
        consent_ids: consents.map(c => String(c.consent_id)) };
}

// Returns the reason an item can't be published yet, or null if it can.
// Checked again at the moment of publishing (lock = true) so nothing changes
// in between: the linked report must be approved, every linked consent must
// be active (with a guardian for a child), and the counts must match.
async function publicationProblem(db, kind, content, lock = false) {
    let entryId = kind === "stories" ? content.entry_id : null;
    if (kind === "photos" && content.placement) {
        const [type, id] = content.placement.split(":");
        if (type === "entry") entryId = id;
        else {
            const table = type === "project" ? "project" : "business";
            const row = await db("srca." + table).where({ [table + "_id"]: id }).first();
            if (!row || (type === "project" && !row.is_public) || (type === "business" && row.status === "closed")) return "Choose a public project or an open business.";
        }
    }
    if (entryId) {
        const query = db("srca.field_entry").where({ entry_id: entryId });
        const entry = await (lock ? query.forUpdate() : query).first();
        if (!entry || entry.review_status !== "approved") return "Publication requires an approved field report.";
    }
    const ids = kind === "stories" ? [content.consent_id] : content.consent_ids;
    const query = db("srca.consent").whereIn("consent_id", ids).orderBy("consent_id");
    const consents = await (lock ? query.forUpdate() : query);
    if (consents.length !== ids.length || consents.some(c => c.withdrawn_at || (c.is_minor && !c.guardian_name?.trim()))) return "Every linked consent must be active, with a guardian recorded for a child.";
    if (kind === "stories" && consents.length !== 1) return "Choose an active consent record.";
    // Legacy photos recorded flags only. Restoration follows their existing
    // consent checks. Editing and publishing requires explicit person counts.
    if (kind === "photos") {
        const childRecords = consents.filter(c => c.is_minor).length;
        if (content.people_count === "") {
            if (!consents.length || (content.children_count === "" && !childRecords)) return "Review the people shown and link their consent before restoring this photo.";
        } else if (consents.length !== content.people_count || childRecords !== content.children_count) {
            return `Select one consent per person. Adult permissions selected ${consents.length - childRecords} of ${content.people_count - content.children_count}. Guardian permissions selected ${childRecords} of ${content.children_count}.`;
        }
    }
    return null;
}

// Copies the approved draft's details onto the photo row and replaces its
// consent links, which makes it public.
async function publishPhoto(db, id, content) {
    const [type, value] = content.placement.split(":");
    await db("srca.photo").where({ photo_id: id }).update({ caption: content.caption, alt_text: content.alt_text,
        people_count: content.people_count, children_count: content.children_count,
        shows_people: content.people_count > 0, shows_children: content.children_count > 0,
        entry_id: type === "entry" ? value : null, project_id: type === "project" ? value : null, business_id: type === "business" ? value : null,
        is_published: true, withdrawn_at: null, withdrawn_by: null });
    await db("srca.photo_consent").where({ photo_id: id }).delete();
    if (content.consent_ids.length) await db("srca.photo_consent").insert(content.consent_ids.map(consent_id => ({ photo_id: id, consent_id })));
}

// Shared with routes/media.js, routes/site.js and services/site-content.js.
module.exports = { fields, validate, photoContent, publicationProblem, publishPhoto, listConsents, consentOption };
