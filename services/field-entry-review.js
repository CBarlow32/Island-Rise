// =====================================================================
// services/field-entry-review.js: helpers for the "Edit field entry" page,
// where staff correct a field report (wrong date, typo in a number, wrong
// project) before approving it. Used by routes/admin.js.
// =====================================================================
// Readable names for the four entry types the field app records.
const entryTypes = { visit: "Project visit", people_served: "People served", business_metrics: "Business metrics", story: "Story" };

// The number fields an entry can have, with their limits (matching the
// database column sizes) and how many decimal places each allows. Programs
// can rename the people/units labels (e.g. "WASH stations built").
function metricsFor(entry) {
    return [
        { key: "people_served", label: entry.people_label || "People served", max: 2147483647, decimals: 0 },
        { key: "units_completed", label: entry.unit_label || "Units completed", max: 2147483647, decimals: 0 },
        { key: "employees", label: "Employees", max: 2147483647, decimals: 0 },
        { key: "hours_worked", label: "Hours worked", max: 999999.9, decimals: 1 },
        { key: "monthly_revenue", label: "Monthly revenue (SBD)", max: 9999999999.99, decimals: 2 }
    ];
}

// Everything the edit form's dropdowns need: projects, businesses, and this
// entry's photos, stories and the consent records behind them.
async function editorOptions(db, entry) {
    const [projects, businesses, photos, stories, consents] = await Promise.all([
        db("srca.project as p").join("srca.pillar as pl", "pl.pillar_id", "p.pillar_id")
            .join("srca.program as pg", "pg.program_id", "p.program_id")
            .select("p.project_id", "p.project_name", "pl.pillar_name", "p.latitude", "p.longitude", "pg.people_label", "pg.unit_label").orderBy("p.project_name"),
        db("srca.business as b").join("srca.pillar as pl", "pl.pillar_id", "b.pillar_id")
            .select("b.business_id", "b.business_name", "pl.pillar_name", "b.latitude", "b.longitude").orderBy("b.business_name"),
        db("srca.photo").where({ entry_id: entry.entry_id }).select("photo_id", "caption", "alt_text", "withdrawn_at").orderBy("photo_id"),
        db("srca.story").where({ entry_id: entry.entry_id }).select("story_id", "title", "status", "withdrawn_at").orderBy("story_id"),
        db("srca.consent as c")
            .whereIn("c.consent_id", db("srca.story").where({ entry_id: entry.entry_id }).select("consent_id"))
            .orWhereIn("c.consent_id", db("srca.photo_consent as pc").join("srca.photo as p", "p.photo_id", "pc.photo_id")
                .where("p.entry_id", entry.entry_id).select("pc.consent_id"))
            .select("c.consent_id", "c.person_name", "c.withdrawn_at").orderBy("c.person_name")
    ]);
    return { projects, businesses, photos, stories, consents, entryTypes };
}

// The form's place dropdown value, e.g. "project:4" or "business:2".
function placeOf(entry) {
    return entry.project_id ? "project:" + entry.project_id : "business:" + entry.business_id;
}

// Checks a typed latitude or longitude: a number with up to 6 decimal places
// within the allowed range (90 for latitude, 180 for longitude).
function coordinate(raw, limit) {
    if (typeof raw !== "string" || !/^-?\d+(\.\d{1,6})?$/.test(raw) || Math.abs(Number(raw)) > limit) return null;
    return Number(raw);
}

// Validates the staff member's corrections. Returns the cleaned values and a
// list of error messages (empty when everything is fine). Each rule matches
// a rule the field app and database already enforce.
function corrections(entry, fields, body, options) {
    const values = {};
    const errors = [];
    const place = body.place ?? placeOf(entry);
    const project = options.projects.find(p => place === "project:" + p.project_id);
    const business = options.businesses.find(b => place === "business:" + b.business_id);
    if (!project && !business) errors.push("Choose an existing project or business.");
    values.project_id = project?.project_id ?? null;
    values.business_id = business?.business_id ?? null;
    values.entry_type = body.entry_type ?? entry.entry_type;
    if (!Object.hasOwn(entryTypes, values.entry_type)) errors.push("Choose an entry type.");
    if (values.entry_type === "business_metrics" && !business) errors.push("Choose a business for a business metrics entry.");
    if (values.entry_type === "story" && entry.entry_type !== "story" && !options.stories.length)
        errors.push("Add a story with its consent below before changing the entry type to Story.");
    values.location_source = body.location_source ?? entry.location_source;
    if (values.location_source === "") values.location_source = null;
    if (!["gps", "project_fallback", null].includes(values.location_source)) errors.push("Choose a location source.");
    values.latitude = coordinate(body.latitude ?? String(entry.latitude), 90);
    values.longitude = coordinate(body.longitude ?? String(entry.longitude), 180);
    if (values.latitude === null || values.longitude === null) errors.push("Enter valid latitude and longitude with up to six decimal places.");
    // If the location is "use the project's location", the coordinates must
    // really be that project's or business's saved coordinates.
    const selected = project || business;
    if (selected && values.location_source === "project_fallback" &&
        (place !== placeOf(entry) || entry.location_source !== "project_fallback")) {
        if (selected.latitude == null || selected.longitude == null)
            errors.push("The selected place has no saved coordinates. Enter the field coordinates and choose their source.");
        else if (values.latitude !== Number(selected.latitude) || values.longitude !== Number(selected.longitude))
            errors.push("Use the selected place’s coordinates or choose the source of the coordinates you entered.");
    }
    const day = body.entry_date;
    if (typeof day !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(day) ||
        !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) {
        errors.push("Enter a valid entry date.");
    } else values.entry_date = day;

    if (typeof body.note !== "string" || body.note.length > 10000) errors.push("Enter a note of up to 10,000 characters.");
    else values.note = body.note.replace(/\r\n/g, "\n") || null;

    // Check each number field against its decimals and maximum.
    for (const { key, label, max, decimals } of fields) {
        const input = body[key] ?? String(entry[key] ?? "");
        if (input === "") {
            values[key] = null;
            // Historical reports can have omitted metrics. Do not force the reviewer to invent them.
            if (values.entry_type === "business_metrics" && ["employees","hours_worked","monthly_revenue"].includes(key) && (entry.entry_type !== "business_metrics" || entry[key] != null))
                errors.push("Enter a value for " + label + ".");
            continue;
        }
        const pattern = decimals ? new RegExp("^\\d+(\\.\\d{1," + decimals + "})?$") : /^\d+$/;
        if (typeof input !== "string" || !pattern.test(input) || Number(input) > max) {
            errors.push(label + " must be between 0 and " + max + (decimals ? ", with up to " + decimals + " decimal places." : ", in whole numbers."));
        } else values[key] = Number(input);
    }
    // A "people served" entry must keep at least one count.
    if (values.entry_type === "people_served" && (entry.entry_type !== "people_served" || entry.people_served != null || entry.units_completed != null) &&
        values.people_served == null && values.units_completed == null) errors.push("Keep at least one people or unit count.");
    // Business numbers only make sense on a business metrics entry.
    if (values.entry_type !== entry.entry_type || values.business_id !== entry.business_id || values.project_id !== entry.project_id) {
        if (values.entry_type !== "business_metrics" && ["employees", "hours_worked", "monthly_revenue"].some(key => values[key] != null))
            errors.push("Clear the business metrics or choose a business metrics entry.");
    }
    return { values, errors };
}

module.exports = { metricsFor, editorOptions, placeOf, corrections };
