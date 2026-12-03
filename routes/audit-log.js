// Audit log viewer (admins only).
// Every change, approval, export and staff-account action in the admin writes a row to
// srca.audit_log. This page lets an admin answer "who changed or exported what, and when"
// without a developer. It is read-only: there is no way to edit or delete audit rows here.
const express = require("express");

// Show 50 log rows per page so the page stays fast as the log grows.
const PAGE_SIZE = 50;
// Same safety helpers as routes/admin.js: pass async errors to the error
// handler, and only accept whole-number ids and YYYY-MM-DD dates.
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const validId = value => /^\d+$/.test(String(value)) && Number(value) > 0 && Number(value) <= 2147483647;
const validDate = value => /^\d{4}-\d{2}-\d{2}$/.test(String(value || "")) && !Number.isNaN(Date.parse(value));
// Filter values for action and area must look like table/action names
// (lowercase letters and underscores), so nothing odd reaches the query.
const ACTION_PATTERN = /^[a-z_]{1,30}$/;
const AREA_PATTERN = /^[a-z_]{1,60}$/;

// Plain-language names for the tables staff will see in the log.
const AREA_LABELS = {
    contact: "Contact", inquiry: "Inquiry", crm_note: "CRM note", ai_triage: "AI triage",
    field_entry: "Field entry", donor_update: "Donor update", page_version: "Site page",
    spending: "Spending", consent: "Consent", photo: "Photo", story: "Story", email_outbox: "Email",
    staff_user: "Staff account", staff_invite: "Staff invite", team_application: "University application",
    milestone: "University milestone"
};
const areaLabel = table => AREA_LABELS[table] || table.replace(/_/g, " ").replace(/^./, c => c.toUpperCase());

// Where an admin can open the record a log row is about, when the admin has a page for it.
function recordLink(row) {
    const id = row.record_id;
    const details = row.details || {};
    switch (row.table_name) {
        case "contact": return id && `/admin/contacts/${id}`;
        case "field_entry": return (details.to ? `/admin/entries?status=${encodeURIComponent(details.to)}` : "/admin/entries") + (id ? `#entry-${id}` : "");
        case "donor_update": return id && `/admin/donor-updates/${id}`;
        case "team_application": return id && `/admin/university/${id}`;
        case "milestone": return validId(details.application_id) ? `/admin/university/${details.application_id}` : null;
        case "consent": return id && `/admin/consents/${id}`;
        case "staff_user": case "staff_invite": return "/admin/staff";
        case "email_outbox": return "/admin/emails";
        case "page_version": case "spending": return "/admin/site";
        default: return null;
    }
}

// Turn the JSON details into short "key: value" lines a non-developer can read.
function describe(value) {
    if (value === null || value === undefined) return "—";
    if (Array.isArray(value)) return value.map(describe).join(", ");
    if (typeof value === "object") {
        if ("from" in value && "to" in value && Object.keys(value).length === 2) return `${describe(value.from)} → ${describe(value.to)}`;
        return Object.entries(value).map(([k, v]) => `${k.replace(/_/g, " ")}: ${describe(v)}`).join("; ");
    }
    if (typeof value === "boolean") return value ? "yes" : "no";
    return String(value);
}
// Build the "key: value" lines shown under each log row.
function detailLines(details) {
    if (!details || typeof details !== "object") return [];
    const d = { ...details };
    const lines = [];
    // Review decisions store from/to at the top level.
    if ("from" in d && "to" in d) { lines.push(["status", `${describe(d.from)} → ${describe(d.to)}`]); delete d.from; delete d.to; }
    for (const [key, value] of Object.entries(d)) lines.push([key.replace(/_/g, " "), describe(value)]);
    return lines;
}

// Show times in UTC so every admin sees the same time for the same row.
const when = value => new Date(value).toLocaleString("en-US", { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC" }) + " UTC";

// Builds the /admin/audit router. routes/admin.js mounts it behind adminOnly.
module.exports = function createAuditRouter({ db }) {
    const router = express.Router();

    // The audit log page: filters for person, action, area and date range.
    router.get("/", wrap(async (req, res) => {
        const filters = {
            staff: validId(req.query.staff) ? Number(req.query.staff) : null,
            action: ACTION_PATTERN.test(req.query.action || "") ? req.query.action : "",
            area: AREA_PATTERN.test(req.query.area || "") ? req.query.area : "",
            from: validDate(req.query.from) ? req.query.from : "",
            to: validDate(req.query.to) ? req.query.to : ""
        };
        const page = validId(req.query.page) ? Number(req.query.page) : 1;

        // One base query with the filters applied, cloned for the rows and the count.
        const base = db("srca.audit_log as a");
        if (filters.staff) base.where("a.staff_id", filters.staff);
        if (filters.action) base.where("a.action", filters.action);
        if (filters.area) base.where("a.table_name", filters.area);
        // Dates are whole UTC days, matching the times shown on the page.
        if (filters.from) base.where("a.created_at", ">=", db.raw("?::date", [filters.from]));
        if (filters.to) base.where("a.created_at", "<", db.raw("?::date + 1", [filters.to]));

        // Run the page's queries in parallel: this page of rows, the total count, and
        // the choices for the filter dropdowns (only people/actions/areas that appear).
        const [rows, total, people, actions, areas] = await Promise.all([
            base.clone()
                .leftJoin("srca.staff_user as s", "s.staff_id", "a.staff_id")
                .leftJoin("srca.role as r", "r.role_id", "s.role_id")
                .select("a.audit_id", "a.action", "a.table_name", "a.record_id", "a.details", "a.created_at",
                    "s.first_name", "s.last_name", "s.email", "r.role_name")
                .orderBy([{ column: "a.created_at", order: "desc" }, { column: "a.audit_id", order: "desc" }])
                .limit(PAGE_SIZE).offset((page - 1) * PAGE_SIZE),
            base.clone().count("* as n").first(),
            db("srca.staff_user as s").whereExists(db("srca.audit_log as x").whereRaw("x.staff_id = s.staff_id"))
                .select("s.staff_id", "s.first_name", "s.last_name").orderBy(["s.first_name", "s.last_name"]),
            db("srca.audit_log").distinct("action").orderBy("action"),
            db("srca.audit_log").distinct("table_name").orderBy("table_name")
        ]);

        // Work out how many pages there are, and a helper that builds page links
        // that keep the current filters.
        const count = Number(total.n);
        const pages = Math.max(1, Math.ceil(count / PAGE_SIZE));
        const query = extra => {
            const params = new URLSearchParams();
            Object.entries({ ...filters, ...extra }).forEach(([k, v]) => { if (v) params.set(k, v); });
            const text = params.toString();
            return "/admin/audit" + (text ? "?" + text : "");
        };
        res.render("admin/audit", {
            title: "Audit log",
            entries: rows.map(row => ({ ...row, when: when(row.created_at), area: areaLabel(row.table_name), link: recordLink(row), lines: detailLines(row.details) })),
            filters, page, pages, count, pageSize: PAGE_SIZE, query,
            people, actions: actions.map(a => a.action), areas: areas.map(a => ({ value: a.table_name, label: areaLabel(a.table_name) }))
        });
    }));

    return router;
};
