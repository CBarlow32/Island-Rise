// =====================================================================
// routes/admin.js: the staff admin site, mounted at /admin by index.js.
// Covers sign-in with MFA, the overview dashboard, the lite CRM (contacts,
// inquiries, notes, owners, statuses, CSV export), AI triage review, field
// entry review, stories and consent, and AI-drafted donor updates.
// Page editing lives in routes/site.js, photos/consent forms in
// routes/media.js, staff accounts in routes/staff.js, the audit log in
// routes/audit-log.js and university scoring in routes/university-review.js.
//
// Security rules used everywhere in this file:
//   * Roles: admin and editor can change things ("writable"), viewer is
//     read-only, and only admins can export or manage staff ("adminOnly").
//   * Every form post carries a CSRF token that must match the session.
//   * Every change runs in a database transaction and writes a row to
//     srca.audit_log, so SR&C can see who changed or exported what.
// =====================================================================
const express = require("express");
const rateLimit = require("express-rate-limit");
const helmet = require("helmet");
const crypto = require("crypto");
const { bcrypt, otp, decryptSecret } = require("../services/admin-security");
const {
    authConfigured,
    createStaffSession,
    credentialVersion,
    requireStaff
} = require("../services/staff-auth");
const { eligibleStaff, findEligibleOwner, enqueueOwnerNotices } = require("../services/inquiries");
const { smtpSettings } = require("../services/email-outbox");
const siteRouter = require("./site");
const mediaRouter = require("./media");
const { staffPreviewPath } = require("../services/photo-storage");
const multer = require("multer");
const donorUpdates = require("../services/donor-update");
const okr = require("../services/okr");
const newsletter = require("../services/newsletter");
const { createStaffRouter, createSetupRouter } = require("./staff");

// The router is built by a function so tests can pass in their own database,
// session store and AI client. index.js calls it with the shared public router.
function createAdminRouter(options = {}) {
const db = options.db || require("../db");
const publicRouter = options.publicRouter || require("./public")({ db });
const router = express.Router();
// Helmet adds browser security headers (content security policy, HSTS,
// no framing, no MIME sniffing) to every staff page.
router.use(helmet());
// Staff pages must never be cached, and the admin site refuses to run
// at all if the session and MFA secrets are not configured.
router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");

    if (!authConfigured()) {
        return res.status(503).render("admin/unavailable");
    }

    next();
});
// Sessions are stored in PostgreSQL (see services/staff-auth.js) so staff
// stay signed in even when AWS runs more than one server.
router.use(createStaffSession(db, options.sessionStore));
// Photo uploads are held in memory (max 10 MB, one file) so they can be
// checked, resized and compressed before anything is stored.
const photoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 1100 } });
// The upload is parsed before the CSRF check below, because the CSRF token is
// inside the multipart form. Only signed-in admins and editors get this far.
router.use("/photos/new", (req, res, next) => {
    if (req.method !== "POST") return next();
    requireStaff(db, ["admin", "editor"])(req, res, () => {
        res.locals.date = date;
        res.locals.currentPath = "/stories";
        photoUpload.single("photo")(req, res, error => {
            if (error) { error.status = 400; error.message = "Choose one photo up to 10 MB."; }
            next(error);
        });
    });
});
// CSRF protection: each session gets a random token, every form includes it as
// a hidden _csrf field, and any POST without the matching token is refused.
// timingSafeEqual compares in constant time so the token can't be guessed
// one character at a time.
router.use((req, res, next) => {
    if (!req.session.csrf) req.session.csrf = crypto.randomBytes(32).toString("hex");
    res.locals.csrf = req.session.csrf;
    if (req.method !== "GET" && req.method !== "HEAD") {
        const actual = Buffer.from(String(req.body?._csrf || ""));
        const expected = Buffer.from(req.session.csrf);
        if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return res.status(403).send("Your session expired. Reload the page and try again.");
    }
    next();
});
// Sign-in limit: 10 attempts per 15 minutes per visitor slows password guessing.
const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: "draft-7", legacyHeaders: false, message: "Too many sign-in attempts. Try again later." });
// wrap() passes errors from async route handlers to the error handler at the
// bottom of this file, so a failed query shows a friendly page instead of
// crashing the server.
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
// Ids from the address bar or forms must be positive whole numbers that fit a
// PostgreSQL integer, before they are used in a query.
const validId = value => /^\d+$/.test(String(value)) && Number(value) > 0 && Number(value) <= 2147483647;
// audit() writes one audit_log row: who did what, to which table and record.
// It takes the transaction (trx) so the log row is saved only if the change is.
const audit = (trx, staff, action, table, id, details = {}) => trx("srca.audit_log").insert({ staff_id: staff.staff_id, action, table_name: table, record_id: id, details: JSON.stringify(details) });
// ---- AI triage review helpers --------------------------------------------
// Staff accept or change each AI suggestion. Every change is written to
// srca.ai_triage_override (field, AI value, staff value, who, when) so SR&C can
// measure how often the AI is right. Values are stored as readable names.
const TRIAGE_VALUES = ["low", "medium", "high"];
const SPAM_THRESHOLD = 0.5; // same rule as the AI accuracy test (docs/ai-accuracy-results.md)
// Small helpers that turn ids into readable names for the triage screens.
const staffName = s => s ? `${s.first_name} ${s.last_name}` : "Unassigned";
const ownerName = (list, id) => { if (!id) return "Unassigned"; const s = list.find(o => Number(o.staff_id) === Number(id)); return s ? staffName(s) : `Staff #${id}`; };
const nameOf = (list, idKey, nameKey, id) => { const row = list.find(r => Number(r[idKey]) === Number(id)); return row ? row[nameKey] : null; };
// AI suggestions and current staff decisions for one inquiry, as names.
// Pillar and value live only in the override log, so the latest logged choice wins.
function triageView(i, contact, types, pillars, owners, overrides) {
    const latest = field => { const o = overrides.find(r => r.field_name === field); return o ? o.staff_value : null; };
    const ai = {
        type: nameOf(types, "inquiry_type_id", "type_name", i.suggested_type_id),
        pillar: nameOf(pillars, "pillar_id", "pillar_name", i.suggested_pillar_id),
        owner: ownerName(owners, i.suggested_owner_id),
        value: i.suggested_value,
        spam: i.spam_score == null ? null : (Number(i.spam_score) >= SPAM_THRESHOLD ? "spam" : "not spam")
    };
    const current = {
        type: i.type_name,
        pillar: latest("pillar") || ai.pillar,
        owner: ownerName(owners, contact.owner_staff_id),
        value: latest("value") || ai.value,
        spam: i.is_spam ? "spam" : "not spam"
    };
    return { ai, current, history: overrides };
}
// Format dates the same way on every staff page (for example "Dec 2, 2026").
const date = value => value ? new Date(value).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }) : "—";
// True when SMTP settings exist, so pages can warn that email is turned off.
const emailReady = () => { try { return Boolean(smtpSettings()); } catch (_) { return false; } };
// Invalidate existing sessions when credentials or MFA settings change.
// A real bcrypt hash used when the email doesn't match any account, so a
// wrong email takes as long to reject as a wrong password (see below).
const dummyHash = "$2b$12$LQv3c1yqBWVHxkd0LHAkCOYz6TtxjjqKe4/sv2V8ZvTi6PJQtwJOa";

// ---- Sign in -------------------------------------------------------------
// Staff sign in with email + password + a 6-digit authenticator code (MFA).
router.get("/login", (req, res) => res.render("admin/login", { error: null }));
// Every check must pass; the error message never says which one failed, so an
// attacker can't learn which emails have accounts.
router.post("/login", loginLimit, wrap(async (req, res) => {
    const email = String(req.body.email || "").trim().toLowerCase().slice(0, 255);
    const password = String(req.body.password || "").slice(0, 256);
    const code = String(req.body.code || "").trim();
    const matches = await db("srca.staff_user as s").join("srca.role as r", "r.role_id", "s.role_id").whereRaw("lower(s.email) = ?", [email]).select("s.*", "r.role_name").limit(2);
    // Refuse ambiguous case-insensitive matches rather than selecting an account.
    const staff = matches.length === 1 ? matches[0] : null;
    let accepted = false;
    // Always perform a password check to reduce account-enumeration timing differences.
    const passwordMatches = await bcrypt.compare(password, staff?.password_hash || dummyHash);
    if (staff && staff.is_active && staff.mfa_enabled && staff.mfa_secret && ["admin", "editor", "viewer", "field"].includes(staff.role_name) && Buffer.byteLength(password, "utf8") <= 72 && /^\d{6}$/.test(code) && passwordMatches) {
        try {
            const result = otp.verifySync({ secret: decryptSecret(staff.mfa_secret), token: code });
            // Remember the code's time step so the same code can't be used twice
            // (replay protection). The update only succeeds if this step is newer.
            if (result.valid) {
                const count = await db("srca.staff_user").where({ staff_id: staff.staff_id, is_active: true }).where(q => q.whereNull("mfa_last_step").orWhere("mfa_last_step", "<", result.timeStep)).update({ mfa_last_step: result.timeStep });
                accepted = count === 1;
            }
        } catch (error) { console.error("Staff MFA verification failed:", error.message); }
    }
    if (!accepted) return res.status(401).render("admin/login", { error: "Email, password, or verification code was not accepted." });
    // Start a brand-new session after sign-in (prevents session fixation) and
    // store a fingerprint of the password and MFA settings: if either changes
    // later, every old session stops working (services/staff-auth.js).
    req.session.regenerate(error => {
        if (error) return res.status(500).send("Unable to start session.");
        req.session.staffId = staff.staff_id;
        req.session.credentialVersion = credentialVersion(staff);
        req.session.csrf = crypto.randomBytes(32).toString("hex");
        req.session.save(err => {
    if (err) {
        return res.status(500).send("Unable to start session.");
    }

    // Field officers go straight to the field app; everyone else to the dashboard.
    const destination = staff.role_name === "field"
        ? "/field/"
        : "/admin";

    res.redirect(303, destination);
});
    });
}));
// Account setup links work before sign-in (routes/staff.js).
router.use("/setup", createSetupRouter({ db }));
// Everything below this line needs a signed-in admin, editor or viewer.
router.use(requireStaff(db, ["admin", "editor", "viewer"]));

// Shared values every staff page template uses.
router.use((req, res, next) => {
    res.locals.date = date;
    res.locals.currentPath = /^\/(?:photos|consents|site\/(?:photos|stories))\//.test(req.path) ? "/stories" : req.path;
    next();
});
// Role checks used on individual routes below.
const writable = (req, res, next) => ["admin", "editor"].includes(req.staff.role_name) ? next() : res.status(403).send("You do not have permission to make changes.");
const adminOnly = (req, res, next) => req.staff.role_name === "admin" ? next() : res.status(403).send("Administrator access required.");
// Staff accounts and the audit log are admin-only areas.
router.use("/staff", adminOnly, createStaffRouter({ db }));
router.use("/audit", adminOnly, require("./audit-log")({ db }));
router.use("/university", require("./university-review")({ db, writable, audit }));
// Sign out: end the session and remove the cookie.
router.post("/logout", (req, res) => req.session.destroy(() => { res.clearCookie("srca.staff.sid"); res.redirect(303, "/admin/login"); }));

// ---- Overview dashboard --------------------------------------------------
// Counts for the "needs attention" cards, the five oldest overdue inquiries,
// and the OKR key results. Queries run in parallel to keep the page fast.
router.get("/", wrap(async (req, res) => {
    const [contacts, overdue, drafts, stories, failedEmails, unassigned, pendingEntries] = await Promise.all([
        db("srca.contact").count("* as n").first(), db("srca.v_overdue_inquiries").count("* as n").first(),
        db("srca.page_version").where({ status: "draft" }).whereNotNull("content_json").count("* as n").first(), db("srca.story").where({ status: "draft" }).count("* as n").first(),
        db("srca.email_outbox").where({ status: "failed" }).count("* as n").first(),
        db("srca.inquiry as i").join("srca.contact as c", "c.contact_id", "i.contact_id").whereNull("c.owner_staff_id").whereNull("i.first_response_at").where("i.is_spam", false).count("* as n").first(),
        db("srca.field_entry").where({ review_status: "pending" }).count("* as n").first()
    ]);
    const recent = await db("srca.v_overdue_inquiries as o").join("srca.inquiry as i", "i.inquiry_id", "o.inquiry_id").select("o.*", "i.contact_id").orderBy("o.submitted_at", "asc").limit(5);
    // OKR Key Results (services/okr.js): KR1 field sync + time to record, KR2 donor & partner inquiries
    // KR1 shows a "run the database update" note instead of breaking the Overview page if its table is missing.
    const [kr1, kr2] = await Promise.all([okr.syncKr(db).catch(error => { console.error("OKR KR1 unavailable:", error.message); return null; }), okr.inquiryKr(db)]);
    res.render("admin/dashboard", { title: "Overview", kr1, kr2, contacts: contacts.n, overdue: overdue.n, drafts: drafts.n, stories: stories.n, recent, failedEmails: failedEmails.n, unassigned: unassigned.n, pendingEntries: pendingEntries.n, emailEnabled: emailReady() });
}));
// ---- CRM: contact list ---------------------------------------------------
// Filters from the brief: status, owner, inquiry type and pillar, plus
// "unanswered without an owner". Type and pillar are stored on inquiries, so
// those filters keep contacts with at least one matching inquiry.
router.get("/contacts", wrap(async (req, res) => {
    // The owner list only offers active staff who have MFA set up and a real
    // email address (see eligibleStaff in services/inquiries.js).
    const [statuses, owners, types, pillars] = await Promise.all([db("srca.crm_status").orderBy("sort_order"), eligibleStaff(db("srca.staff_user as s").join("srca.role as r", "r.role_id", "s.role_id")).select("s.staff_id", "s.first_name", "s.last_name").orderBy("s.first_name"), db("srca.inquiry_type").orderBy("type_name"), db("srca.pillar").orderBy("pillar_name")]);
    const query = db("srca.contact as c").join("srca.crm_status as s", "s.status_id", "c.status_id").leftJoin("srca.staff_user as u", "u.staff_id", "c.owner_staff_id").leftJoin("srca.organization as o", "o.organization_id", "c.organization_id").select("c.*", "s.status_name", "u.first_name as owner_first", "u.last_name as owner_last", "o.org_name").orderBy("c.created_at", "desc");
    if (req.query.unassigned === "1") query.whereNull("c.owner_staff_id").whereExists(db("srca.inquiry as i").select(db.raw("1")).whereRaw("i.contact_id = c.contact_id").whereNull("i.first_response_at").where("i.is_spam", false));
    for (const [name, col] of [["status", "c.status_id"], ["owner", "c.owner_staff_id"]]) if (validId(req.query[name])) query.where(col, req.query[name]);
    if (validId(req.query.type)) query.whereExists(db("srca.inquiry as i").select(db.raw("1")).whereRaw("i.contact_id = c.contact_id").where("i.inquiry_type_id", req.query.type));
    if (validId(req.query.pillar)) query.whereExists(db("srca.inquiry as i").join("srca.inquiry_pillar as ip", "ip.inquiry_id", "i.inquiry_id").select(db.raw("1")).whereRaw("i.contact_id = c.contact_id").where("ip.pillar_id", req.query.pillar));
    // Cap the list at 500 rows so the page stays fast as the CRM grows.
    const contacts = await query.limit(500);
    res.render("admin/contacts", { title: "Contacts", contacts, statuses, owners, types, pillars, filters: req.query });
}));
// CSV export, admins only (brief). Every export is written to the audit log.
router.get("/contacts/export", adminOnly, wrap(async (req, res) => {
    const rows = await db("srca.contact as c").join("srca.crm_status as s", "s.status_id", "c.status_id").leftJoin("srca.staff_user as u", "u.staff_id", "c.owner_staff_id").select("c.first_name", "c.last_name", "c.email", "c.phone", "c.country", "s.status_name", "u.email as owner_email").orderBy("c.contact_id");
    await audit(db, req.staff, "export", "contact", null, { count: rows.length });
    const fields = ["first_name", "last_name", "email", "phone", "country", "status_name", "owner_email"];
    // Protect against "CSV injection": a cell starting with = + - or @ could run
    // as a formula in Excel, so it gets a leading apostrophe. Quotes are doubled.
    const cell = value => { let s = String(value == null ? "" : value); if (/^[\s\t\r\n]*[=+\-@]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
    res.type("text/csv").attachment("srca-contacts.csv").send([fields.join(","), ...rows.map(row => fields.map(f => cell(row[f])).join(","))].join("\r\n"));
}));
// ---- CRM: add a contact by hand (for partners who didn't use the form) ----
router.get("/contacts/new", writable, wrap(async (req, res) => {
    res.render("admin/contact-new", { title: "Add contact", error: null, values: {} });
}));
// Validate on the server even though the form also checks in the browser.
router.post("/contacts/new", writable, wrap(async (req, res) => {
    const first_name = String(req.body.first_name || "").trim().slice(0, 50), last_name = String(req.body.last_name || "").trim().slice(0, 50), email = String(req.body.email || "").trim().toLowerCase().slice(0, 255), country = String(req.body.country || "").trim().slice(0, 60);
    if (!first_name || !last_name || !country || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).render("admin/contact-new", { title: "Add contact", error: "Enter a name, valid email, and country.", values: { first_name, last_name, email, country } });
    try {
        const contact = await db.transaction(async trx => { const status = await trx("srca.crm_status").where({ status_name: "New" }).first(); const [row] = await trx("srca.contact").insert({ first_name, last_name, email, country, status_id: status.status_id }).returning("contact_id"); await audit(trx, req.staff, "create", "contact", row.contact_id); return row; });
        res.redirect(303, `/admin/contacts/${contact.contact_id}`);
    // 23505 is PostgreSQL's "unique value already exists": emails are unique
    // (case-insensitive), which is how repeat submitters stay one contact.
    } catch (error) { if (error.code === "23505") return res.status(409).render("admin/contact-new", { title: "Add contact", error: "A contact with this email already exists.", values: { first_name, last_name, email, country } }); throw error; }
}));
// ---- CRM: one contact ----------------------------------------------------
// Loads everything shown on the contact page in one round of parallel queries:
// notes, inquiries (with AI triage and any university application), statuses,
// possible owners, related contacts, organizations and email activity.
router.get("/contacts/:id", wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(404);
    const contact = await db("srca.contact as c").join("srca.crm_status as s", "s.status_id", "c.status_id").leftJoin("srca.organization as o", "o.organization_id", "c.organization_id").where("c.contact_id", req.params.id).first("c.*", "s.status_name", "o.org_name");
    if (!contact) return res.sendStatus(404);
    const [notes, inquiries, statuses, owners, related, organizations, emailJobs] = await Promise.all([
        db("srca.crm_note as n").join("srca.staff_user as u", "u.staff_id", "n.staff_id").where("n.contact_id", contact.contact_id).select("n.*", "u.first_name", "u.last_name").orderBy("n.created_at", "desc"),
        db("srca.inquiry as i").join("srca.inquiry_type as t", "t.inquiry_type_id", "i.inquiry_type_id").leftJoin("srca.ai_triage as a", "a.inquiry_id", "i.inquiry_id").leftJoin("srca.team_application as ta", "ta.inquiry_id", "i.inquiry_id").where("i.contact_id", contact.contact_id).select("i.*", "ta.application_id", "ta.team_name", "ta.status as application_status", "t.type_name", "a.spam_score", "a.draft_reply", "a.triage_id", "a.suggested_type_id", "a.suggested_pillar_id", "a.suggested_owner_id", "a.suggested_value", "a.was_overridden").select(db.raw("EXISTS (SELECT 1 FROM srca.v_overdue_inquiries o WHERE o.inquiry_id = i.inquiry_id) as overdue")).orderBy("i.submitted_at", "desc"),
        db("srca.crm_status").orderBy("sort_order"), eligibleStaff(db("srca.staff_user as s").join("srca.role as r", "r.role_id", "s.role_id")).select("s.staff_id", "s.first_name", "s.last_name").orderBy("s.first_name"),
        db("srca.contact_relationship as cr").join("srca.contact as c", function () { this.on("c.contact_id", "=", db.raw("CASE WHEN cr.contact_id = ? THEN cr.related_contact_id ELSE cr.contact_id END", [contact.contact_id])); }).where(q => q.where("cr.contact_id", contact.contact_id).orWhere("cr.related_contact_id", contact.contact_id)).select("c.contact_id", "c.first_name", "c.last_name", "c.email", "cr.relationship").orderBy("c.first_name"),
        db("srca.organization").select("organization_id", "org_name").orderBy("org_name"),
        db("srca.email_outbox as e").leftJoin("srca.inquiry as i", "i.inquiry_id", "e.inquiry_id").where(q => q.where("i.contact_id", contact.contact_id).orWhere("e.contact_id", contact.contact_id)).select("e.email_id", "e.inquiry_id", "e.kind", "e.status", "e.last_error", "e.created_at").orderBy("e.created_at", "desc")
    ]);
    // AI triage review: dropdown options plus each inquiry's current staff decisions.
    const [types, pillars] = await Promise.all([db("srca.inquiry_type").orderBy("inquiry_type_id"), db("srca.pillar").orderBy("pillar_id")]);
    const triageIds = inquiries.filter(i => i.triage_id).map(i => i.triage_id);
    const overrides = triageIds.length ? await db("srca.ai_triage_override as o").join("srca.staff_user as u", "u.staff_id", "o.overridden_by").whereIn("o.triage_id", triageIds).select("o.*", "u.first_name", "u.last_name").orderBy("o.overridden_at", "desc") : [];
    for (const i of inquiries) if (i.triage_id) i.triage = triageView(i, contact, types, pillars, owners, overrides.filter(o => o.triage_id === i.triage_id));
    res.render("admin/contact", { title: `${contact.first_name} ${contact.last_name}`, contact, notes, inquiries, statuses, owners, related, organizations, emailJobs, types, pillars });
}));
// Save status and owner. The row is locked (forUpdate) so two staff saving at
// once can't overwrite each other halfway.
router.post("/contacts/:id", writable, wrap(async (req, res) => {
    if (!validId(req.params.id) || !validId(req.body.status_id) || (req.body.owner_staff_id && !validId(req.body.owner_staff_id))) return res.sendStatus(400);
    await db.transaction(async trx => {
        const existing = await trx("srca.contact").where({ contact_id: req.params.id }).first().forUpdate(); if (!existing) { const e = new Error("Not found"); e.status = 404; throw e; }
        const status = await trx("srca.crm_status").where({ status_id: req.body.status_id }).first();
        const owner = req.body.owner_staff_id ? await findEligibleOwner(trx, req.body.owner_staff_id) : null;
        if (!status || (req.body.owner_staff_id && !owner)) { const e = new Error("Invalid selection"); e.status = 400; throw e; }
        await trx("srca.contact").where({ contact_id: existing.contact_id }).update({ status_id: status.status_id, owner_staff_id: owner ? owner.staff_id : null });
        // A new owner gets a fresh notification email; pending notices to the old
        // owner are cancelled.
        if ((existing.owner_staff_id || null) !== (owner ? owner.staff_id : null)) {
            const ids = trx("srca.inquiry").where({ contact_id: existing.contact_id }).select("inquiry_id");
            await trx("srca.email_outbox").whereIn("inquiry_id", ids).where({ kind: "owner_notice", status: "pending" }).update({ status: "cancelled" });
            await enqueueOwnerNotices(trx, existing.contact_id, owner);
        }
        // Status changes are kept in contact_status_history for reporting.
        if (existing.status_id !== status.status_id) await trx("srca.contact_status_history").insert({ contact_id: existing.contact_id, status_id: status.status_id, changed_by: req.staff.staff_id });
        await audit(trx, req.staff, "update", "contact", existing.contact_id, { status_id: status.status_id, owner_staff_id: owner ? owner.staff_id : null });
    });
    res.redirect(303, `/admin/contacts/${req.params.id}`);
}));
// Edit the contact's details (name, email, phone, organization, newsletter).
router.post("/contacts/:id/edit", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(400);
    const field = (name, max) => String(req.body[name] || "").trim().slice(0, max);
    const data = { first_name: field("first_name", 50), last_name: field("last_name", 50), email: field("email", 255).toLowerCase(), phone: field("phone", 30) || null, country: field("country", 60), state_region: field("state_region", 60) || null, org_role: field("org_role", 100) || null, organization_id: req.body.organization_id || null, newsletter_opt_in: req.body.newsletter_opt_in === "yes" };
    if (!data.first_name || !data.last_name || !data.country || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email) || (data.organization_id && !validId(data.organization_id))) return res.status(400).send("Enter a valid name, email, country and organization.");
    try {
        await db.transaction(async trx => {
            if (data.organization_id && !await trx("srca.organization").where({ organization_id: data.organization_id }).first()) { const e = new Error("Invalid organization"); e.status = 400; throw e; }
            const changed = await trx("srca.contact").where({ contact_id: req.params.id }).update(data);
            if (!changed) { const e = new Error("Not found"); e.status = 404; throw e; }
            await audit(trx, req.staff, "update", "contact", Number(req.params.id), { details_updated: true });
        });
    } catch (error) { if (error.code === "23505") return res.status(409).send("A contact with this email already exists."); throw error; }
    res.redirect(303, `/admin/contacts/${req.params.id}`);
}));
// Add an additional contact (for example a spouse or colleague). If the email
// is already in the CRM we link that contact instead of creating a duplicate.
router.post("/contacts/:id/related", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(400);
    const clean = (name, limit) => String(req.body[name] || "").trim().slice(0, limit);
    const first_name = clean("first_name", 50), last_name = clean("last_name", 50), email = clean("email", 255).toLowerCase(), country = clean("country", 60), relationship = clean("relationship", 100) || null;
    if (!first_name || !last_name || !country || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).send("Enter a name, valid email and country for the related contact.");
    await db.transaction(async trx => {
        const parent = await trx("srca.contact").where({ contact_id: req.params.id }).first();
        if (!parent) { const e = new Error("Not found"); e.status = 404; throw e; }
        const status = await trx("srca.crm_status").where({ status_name: "New" }).first("status_id");
        let [other] = await trx("srca.contact").insert({ first_name, last_name, email, country, organization_id: parent.organization_id, status_id: status.status_id }).onConflict(trx.raw("(lower(email))")).ignore().returning("contact_id");
        if (!other) other = await trx("srca.contact").whereRaw("lower(email) = ?", [email]).first("contact_id");
        if (other.contact_id === parent.contact_id) { const e = new Error("A contact cannot be related to itself."); e.status = 400; throw e; }
        // Store each pair in one order (smaller id first) so A-B and B-A are the
        // same relationship and can't be saved twice.
        const [a, b] = [other.contact_id, parent.contact_id].sort((x, y) => x - y);
        await trx("srca.contact_relationship").insert({ contact_id: a, related_contact_id: b, relationship, created_by: req.staff.staff_id }).onConflict(["contact_id", "related_contact_id"]).merge({ relationship });
        await audit(trx, req.staff, "update", "contact", parent.contact_id, { related_contact_id: other.contact_id });
    });
    res.redirect(303, `/admin/contacts/${req.params.id}`);
}));
// ---- Email activity ------------------------------------------------------
// Retry a failed email: put it back in the queue for the email worker.
router.post("/email/:id/retry", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(400);
    const job = await db.transaction(async trx => {
        const row = await trx("srca.email_outbox as e").leftJoin("srca.inquiry as i", "i.inquiry_id", "e.inquiry_id").where("e.email_id", req.params.id).first("e.email_id", "e.status", db.raw("COALESCE(e.contact_id, i.contact_id) AS contact_id"));
        if (!row || row.status !== "failed") return null;
        const updated = await trx("srca.email_outbox").where({ email_id: row.email_id, status: "failed" }).update({ status: "pending", attempts: 0, next_attempt_at: trx.fn.now(), last_error: null });
        if (!updated) return null;
        await audit(trx, req.staff, "update", "email_outbox", Number(row.email_id), { retry_requested: true }); return row;
    });
    if (!job) return res.status(404).send("Failed email not found."); res.redirect(303, `/admin/contacts/${job.contact_id}`);
}));
// List the last 500 queued, sent, failed and cancelled emails.
router.get("/emails", wrap(async (req, res) => {
    // Newsletters have no inquiry: their contact is on the email row itself
    const jobs = await db("srca.email_outbox as e").leftJoin("srca.inquiry as i", "i.inquiry_id", "e.inquiry_id").join("srca.contact as c", "c.contact_id", db.raw("COALESCE(e.contact_id, i.contact_id)")).leftJoin("srca.donor_update as d", "d.donor_update_id", "e.donor_update_id").select("e.email_id", "e.inquiry_id", "e.kind", "e.status", "e.recipient_email", "e.last_error", "e.created_at", "e.donor_update_id", "d.title as update_title", "c.contact_id", "c.first_name", "c.last_name").orderBy("e.created_at", "desc").limit(500);
    res.render("admin/emails", { title: "Email activity", jobs, emailEnabled: emailReady() });
}));
// Cancel an email that hasn't been sent yet.
router.post("/email/:id/cancel", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(400);
    const changed = await db.transaction(async trx => {
        const updated = await trx("srca.email_outbox").where({ email_id: req.params.id, status: "pending" }).update({ status: "cancelled" });
        if (updated) await audit(trx, req.staff, "update", "email_outbox", Number(req.params.id), { cancelled: true });
        return updated;
    });
    if (!changed) return res.status(409).send("Only pending emails can be cancelled. Refresh the page to see the latest status.");
    res.redirect(303, "/admin/emails");
}));
// Add a note to a contact (CRUD: create). Notes are kept, never edited.
router.post("/contacts/:id/notes", writable, wrap(async (req, res) => {
    const note = String(req.body.note || "").trim().slice(0, 5000); if (!validId(req.params.id) || !note) return res.sendStatus(400);
    await db.transaction(async trx => { const [row] = await trx("srca.crm_note").insert({ contact_id: req.params.id, staff_id: req.staff.staff_id, note_text: note }).returning("note_id"); await audit(trx, req.staff, "create", "crm_note", row.note_id); });
    res.redirect(303, `/admin/contacts/${req.params.id}`);
}));
// Record that a person has replied. This clears the "no response after five
// business days" flag and cancels pending reminder emails to the owner.
router.post("/inquiries/:id/responded", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(400);
    const inquiry = await db.transaction(async trx => { const row = await trx("srca.inquiry").where({ inquiry_id: req.params.id }).first().forUpdate(); if (!row) return null; if (!row.first_response_at) { await trx("srca.inquiry").where({ inquiry_id: row.inquiry_id }).update({ first_response_at: trx.fn.now() }); await trx("srca.email_outbox").where({ inquiry_id: row.inquiry_id, kind: "owner_notice", status: "pending" }).update({ status: "cancelled" }); await audit(trx, req.staff, "update", "inquiry", row.inquiry_id, { first_response_recorded: true }); } return row; });
    if (!inquiry) return res.sendStatus(404); res.redirect(303, `/admin/contacts/${inquiry.contact_id}`);
}));

// Staff review of the AI triage for one inquiry: apply staff choices and log every change.
router.post("/inquiries/:id/triage", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(400);
    const b = req.body;
    if (!validId(b.inquiry_type_id) || !validId(b.pillar_id) || (b.owner_staff_id && !validId(b.owner_staff_id)) || !TRIAGE_VALUES.includes(b.value) || !["spam", "not spam"].includes(b.spam)) return res.status(400).send("Choose a value for every triage field.");
    const contactId = await db.transaction(async trx => {
        const inquiry = await trx("srca.inquiry").where({ inquiry_id: req.params.id }).first().forUpdate();
        if (!inquiry) { const e = new Error("Not found"); e.status = 404; throw e; }
        const triage = await trx("srca.ai_triage").where({ inquiry_id: inquiry.inquiry_id }).first().forUpdate();
        if (!triage) { const e = new Error("This inquiry has no AI triage to review yet."); e.status = 409; throw e; }
        const contact = await trx("srca.contact").where({ contact_id: inquiry.contact_id }).first().forUpdate();
        const [types, pillars, owners, overrides, type, pillar] = await Promise.all([
            trx("srca.inquiry_type"), trx("srca.pillar"),
            eligibleStaff(trx("srca.staff_user as s").join("srca.role as r", "r.role_id", "s.role_id")).select("s.staff_id", "s.first_name", "s.last_name"),
            trx("srca.ai_triage_override").where({ triage_id: triage.triage_id }).orderBy("overridden_at", "desc").orderBy("override_id", "desc"),
            trx("srca.inquiry_type").where({ inquiry_type_id: b.inquiry_type_id }).first(),
            trx("srca.pillar").where({ pillar_id: b.pillar_id }).first()
        ]);
        const owner = b.owner_staff_id ? await findEligibleOwner(trx, b.owner_staff_id) : null;
        if (!type || !pillar || (b.owner_staff_id && !owner)) { const e = new Error("Invalid selection"); e.status = 400; throw e; }
        const typeName = nameOf(types, "inquiry_type_id", "type_name", inquiry.inquiry_type_id);
        const view = triageView({ ...triage, type_name: typeName, is_spam: inquiry.is_spam }, contact, types, pillars, owners, overrides);
        const chosen = { type: type.type_name, pillar: pillar.pillar_name, owner: ownerName(owners, owner && owner.staff_id), value: b.value, spam: b.spam };
        const changes = Object.keys(chosen).filter(f => chosen[f] !== view.current[f]);
        if (!changes.length) return contact.contact_id;

        if (changes.includes("type")) await trx("srca.inquiry").where({ inquiry_id: inquiry.inquiry_id }).update({ inquiry_type_id: type.inquiry_type_id });
        if (changes.includes("spam")) await trx("srca.inquiry").where({ inquiry_id: inquiry.inquiry_id }).update({ is_spam: chosen.spam === "spam" });
        if (changes.includes("pillar")) await trx("srca.inquiry_pillar").insert({ inquiry_id: inquiry.inquiry_id, pillar_id: pillar.pillar_id }).onConflict(["inquiry_id", "pillar_id"]).ignore();
        if (changes.includes("owner")) {
            // Owner belongs to the contact: same steps as "Save assignment" (re-send owner notices).
            await trx("srca.contact").where({ contact_id: contact.contact_id }).update({ owner_staff_id: owner ? owner.staff_id : null });
            const ids = trx("srca.inquiry").where({ contact_id: contact.contact_id }).select("inquiry_id");
            await trx("srca.email_outbox").whereIn("inquiry_id", ids).where({ kind: "owner_notice", status: "pending" }).update({ status: "cancelled" });
            await enqueueOwnerNotices(trx, contact.contact_id, owner);
        }
        await trx("srca.ai_triage_override").insert(changes.map(f => ({ triage_id: triage.triage_id, field_name: f, ai_value: view.ai[f], staff_value: chosen[f], overridden_by: req.staff.staff_id })));
        // was_overridden = staff's final decision differs from the AI on at least one field.
        const disagrees = Object.keys(chosen).some(f => view.ai[f] != null && chosen[f] !== view.ai[f]);
        await trx("srca.ai_triage").where({ triage_id: triage.triage_id }).update({ was_overridden: disagrees, overridden_by: disagrees ? req.staff.staff_id : null });
        await audit(trx, req.staff, "update", "ai_triage", triage.triage_id, { inquiry_id: inquiry.inquiry_id, changed: changes });
        return contact.contact_id;
    });
    res.redirect(303, `/admin/contacts/${contactId}`);
}));

router.use("/site", siteRouter({ db, publicRouter, writable, audit }));
router.use(mediaRouter({ db, writable, audit }));
// (The routes below handle approving, rejecting and correcting entries.)
// ---- Field entry review queue ---------------------------------------------
// Field app entries arrive as 'pending'. Staff approve or reject them here.
// Every public number reads views that only count APPROVED entries
// (v_public_results, v_headline_results, v_impact_map, v_business_progress),
// so approving an entry changes the public results and a rejected entry never counts.
const { metricsFor, editorOptions, placeOf, corrections } = require("../services/field-entry-review");
const REVIEW_STATUSES = ["pending", "approved", "rejected"];
const DECISIONS = { approve: "approved", reject: "rejected" };
router.get("/entries", wrap(async (req, res) => {
    // Build the review queue for one tab (pending, approved or rejected).
    // ?entry=N shows one entry (used by donor-update figure links), on whichever tab it belongs to
    const entryId = validId(req.query.entry) ? Number(req.query.entry) : null;
    const single = entryId ? await db("srca.field_entry").where({ entry_id: entryId }).first("review_status") : null;
    const status = single ? single.review_status : (REVIEW_STATUSES.includes(req.query.status) ? req.query.status : "pending");
    const pillarId = validId(req.query.pillar) ? Number(req.query.pillar) : null;
    const query = db("srca.v_entry_pillar as e")
        .join("srca.pillar as pl", "pl.pillar_id", "e.pillar_id")
        .leftJoin("srca.project as pr", "pr.project_id", "e.project_id")
        .leftJoin("srca.program as pg", "pg.program_id", "pr.program_id")
        .leftJoin("srca.business as b", "b.business_id", "e.business_id")
        .join("srca.staff_user as r", "r.staff_id", "e.recorded_by")
        .leftJoin("srca.staff_user as rv", "rv.staff_id", "e.reviewed_by")
        .where("e.review_status", status)
        .select("e.entry_id", "e.entry_type", "e.entry_date", "e.people_served", "e.units_completed", "e.employees", "e.hours_worked", "e.monthly_revenue",
            "e.version", "e.note", "e.recorded_at", "e.synced_at", "e.location_source", "e.review_status", "e.reviewed_at", "e.review_comment",
            "pl.pillar_name", "pr.project_name", "b.business_name", "pg.people_label", "pg.unit_label",
            "r.first_name as recorder_first", "r.last_name as recorder_last", "rv.first_name as reviewer_first", "rv.last_name as reviewer_last")
        .select(db.raw("(SELECT count(*) FROM srca.photo ph WHERE ph.entry_id = e.entry_id) AS photo_count"))
        .limit(200);
    if (pillarId) query.where("e.pillar_id", pillarId);
    if (entryId) query.where("e.entry_id", entryId);
    // Oldest first while waiting (fair queue); most recently reviewed first afterwards.
    if (status === "pending") query.orderBy([{ column: "e.synced_at", order: "asc" }, { column: "e.entry_id", order: "asc" }]);
    else query.orderBy([{ column: "e.reviewed_at", order: "desc", nulls: "last" }, { column: "e.entry_id", order: "desc" }]);
    const [entries, counts, pillars, results] = await Promise.all([
        query,
        db("srca.field_entry").select("review_status").count("* as n").groupBy("review_status"),
        db("srca.pillar").orderBy("pillar_id"),
        db("srca.v_public_results").select("pillar_name", "people_served", "approved_entries", "as_of_date")
    ]);
    const tally = Object.fromEntries(REVIEW_STATUSES.map(s => [s, 0]));
    counts.forEach(c => { tally[c.review_status] = Number(c.n); });
    const flash = req.session.reviewFlash || null;
    delete req.session.reviewFlash;
    res.render("admin/entries", { title: "Field entries", status, pillarId, entryId, entries, tally, pillars, results, flash });
}));
// Loads one entry with its project/business and recorder, for the edit form.
function editableEntry(db, id) {
    return db("srca.field_entry as e")
        .leftJoin("srca.project as p", "p.project_id", "e.project_id")
        .leftJoin("srca.program as pg", "pg.program_id", "p.program_id")
        .leftJoin("srca.business as b", "b.business_id", "e.business_id")
        .join("srca.staff_user as u", "u.staff_id", "e.recorded_by")
        .where("e.entry_id", id)
        .first("e.*", "p.project_name", "b.business_name", "pg.people_label", "pg.unit_label",
            "u.first_name", "u.last_name", db.raw("to_char(e.entry_date, 'YYYY-MM-DD') as day"));
}

// ---- Correct a field entry -----------------------------------------------
// Staff can fix typos (wrong date, wrong number) before approving.
router.get("/entries/:id/edit", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(404);
    const entry = await editableEntry(db, req.params.id);
    if (!entry) return res.sendStatus(404);
    res.render("admin/field-entry-edit", { title: "Edit field entry", entry, fields: metricsFor(entry),
        options: await editorOptions(db, entry), values: { ...entry, entry_date: entry.day, place: placeOf(entry) }, errors: [] });
}));

// Save corrections. expected_version / expected_status stop two people from
// saving over each other: if the entry changed since the form was opened,
// the save is refused with a clear message.
router.post("/entries/:id/edit", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(404);
    const result = await db.transaction(async trx => {
        const entry = await editableEntry(trx, req.params.id).forUpdate("e");
        if (!entry) throw Object.assign(new Error("Field entry not found."), { status: 404 });
        if (String(entry.version) !== req.body.expected_version || entry.review_status !== req.body.expected_status)
            throw Object.assign(new Error("This entry changed. Reopen it to review the latest version."), { status: 409 });
        const fields = metricsFor(entry);
        const options = await editorOptions(trx, entry);
        const { values, errors } = corrections(entry, fields, req.body, options);
        if (errors.length) return { entry, fields, errors, options };
        // Compare old and new values so only real changes are saved and logged.
        const original = { entry_date: entry.day, note: entry.note?.replace(/\r\n/g, "\n") || null };
        Object.assign(original, { project_id: entry.project_id, business_id: entry.business_id, entry_type: entry.entry_type,
            latitude: Number(entry.latitude), longitude: Number(entry.longitude), location_source: entry.location_source });
        for (const { key } of fields) original[key] = entry[key] == null ? null : Number(entry[key]);
        const changes = {};
        for (const [key, value] of Object.entries(values)) {
            if (original[key] !== value) changes[key] = { from: original[key], to: value };
        }
        // A corrected entry goes back to "pending" so it is reviewed again before
        // it counts in public results.
        if (!Object.keys(changes).length) return { changed: false };
        await trx("srca.field_entry").where({ entry_id: entry.entry_id }).update({
            ...Object.fromEntries(Object.keys(changes).map(key => [key, values[key]])), version: entry.version + 1, review_status: "pending",
            reviewed_by: null, reviewed_at: null, review_comment: null
        });
        // Field uploads also carry placement columns used by the public pillar galleries.
        if (changes.project_id || changes.business_id) {
            await trx("srca.photo").where({ entry_id: entry.entry_id })
                .update({ project_id: values.project_id, business_id: values.business_id });
        }
        await audit(trx, req.staff, "correct", "field_entry", entry.entry_id,
            { changes, previous_status: entry.review_status, version: entry.version + 1 });
        return { changed: true, wasPublic: entry.review_status === "approved" };
    });
    if (result.errors) return res.status(400).render("admin/field-entry-edit", {
        ...result, title: "Edit field entry", values: req.body
    });
    // If the entry was public, refresh the cached public numbers.
    if (result.wasPublic) publicRouter.clearResultsCache?.();
    req.session.reviewFlash = { entryId: Number(req.params.id), message: result.changed
        ? "Corrections saved. Review the updated entry before approving it." : "No changes to save." };
    res.redirect(303, "/admin/entries?entry=" + req.params.id);
}));

// ---- Approve or reject a field entry -------------------------------------
// Rejections need a reason, which is saved with the entry and in the audit log.
router.post("/entries/:id/review", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(400);
    const to = DECISIONS[req.body.decision];
    const expected = req.body.expected_status;
    const comment = String(req.body.review_comment || "").trim().slice(0, 500) || null;
    if (!to || !REVIEW_STATUSES.includes(expected)) return res.status(400).send("Choose approve or reject.");
    if (to === "rejected" && !comment) return res.status(400).send("Give a short reason when rejecting an entry.");
    const entry = await db.transaction(async trx => {
        const row = await trx("srca.field_entry").where({ entry_id: req.params.id }).first().forUpdate();
        if (!row) { const e = new Error("Field entry not found."); e.status = 404; throw e; }
        // Two reviewers on the same entry: the second one is told, not silently overwritten.
        if (row.review_status !== expected) { const e = new Error(`This entry was already ${row.review_status} by another staff member. Reload the page to see the latest status.`); e.status = 409; throw e; }
        // A form loaded before editing was available could only have seen the original version.
        if (String(row.version) !== (req.body.expected_version ?? "1"))
            throw Object.assign(new Error("The field entry was edited. Review the latest values before deciding."), { status: 409 });
        if (row.review_status === to) return row;
        await trx("srca.field_entry").where({ entry_id: row.entry_id }).update({ review_status: to, reviewed_by: req.staff.staff_id, reviewed_at: trx.fn.now(), review_comment: comment });
        await audit(trx, req.staff, to === "approved" ? "approve" : "reject", "field_entry", row.entry_id, { from: row.review_status, to, ...(comment ? { reason: comment } : {}) });
        return row;
    });
    // The public top bar caches its "Updated" date; refresh it so the new as-of date shows right away.
    if (typeof publicRouter.clearResultsCache === "function") publicRouter.clearResultsCache();
    req.session.reviewFlash = { entryId: entry.entry_id, to };
    res.redirect(303, `/admin/entries?status=${expected}`);
}));
// ---- Stories and consent overview ---------------------------------------
// Lists stories, photos (with whether each may appear publicly) and consent
// records. v_public_photos decides eligibility in the database, so withdrawn
// or missing consent hides a photo everywhere at once.
router.get("/stories", wrap(async (req, res) => {
    const stories = await db("srca.story as s").join("srca.consent as c", "c.consent_id", "s.consent_id").select("s.*", "c.person_name", "c.given_at", "c.withdrawn_at as consent_withdrawn_at", "c.is_minor", "c.guardian_name").orderBy("s.story_id", "desc");
    const photos = await db("srca.photo as p").select("p.*").select(db.raw("EXISTS (SELECT 1 FROM srca.v_public_photos v WHERE v.photo_id = p.photo_id) as eligible")).orderBy("p.uploaded_at", "desc");
    const consents = await db("srca.consent").select("consent_id", "person_name", "is_minor", "guardian_name", "given_at", "withdrawn_at").orderBy("given_at", "desc");
    const library = await Promise.all(photos.map(async p => ({ ...p, preview: await staffPreviewPath(p) })));
    res.render("admin/stories", { title: "Stories & consent", stories, photos: library, consents });
}));
// Withdraw consent: every story and photo that depends on it leaves the public
// site immediately, because the public views ignore withdrawn consent.
router.post("/consents/:id/withdraw", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(400);
    const updated = await db.transaction(async trx => { const row = await trx("srca.consent").where({ consent_id: req.params.id }).whereNull("withdrawn_at").update({ withdrawn_at: trx.fn.now(), withdrawn_by: req.staff.staff_id }); if (row) await audit(trx, req.staff, "update", "consent", Number(req.params.id), { withdrawn: true }); return row; });
    if (!updated) return res.status(404).send("Active consent not found."); res.redirect(303, "/admin/consents/" + req.params.id);
}));
// ---- AI donor updates ------------------------------------------------------
// The app calculates every figure from approved entries; the AI writes the words.
// Each figure links to the entries it came from. A person approves before use.
// Accept only real calendar dates written as YYYY-MM-DD.
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = s => ISO_DATE.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z")) && new Date(s + "T00:00:00Z").toISOString().slice(0, 10) === s;
// List all donor updates, newest first, with how many figures each has.
router.get("/donor-updates", wrap(async (req, res) => {
    const updates = await db("srca.donor_update as d").join("srca.staff_user as s", "s.staff_id", "d.created_by")
        .select("d.donor_update_id", "d.title", "d.period_start", "d.period_end", "d.status", "d.created_at", "d.model_name", "s.first_name", "s.last_name")
        .select(db.raw("(SELECT count(*) FROM srca.donor_update_figure f WHERE f.donor_update_id = d.donor_update_id) AS figure_count"))
        .orderBy("d.created_at", "desc");
    const flash = req.session.donorFlash || null;
    delete req.session.donorFlash;
    res.render("admin/donor-updates", { title: "Donor updates", updates, flash, form: {} });
}));
// Create a draft for a date range. The figures are calculated from approved
// field entries first; the AI only writes the wording around them. If the AI
// service is down, a template draft is saved instead (the feature still works).
router.post("/donor-updates", writable, wrap(async (req, res) => {
    const form = { title: String(req.body.title || "").trim().slice(0, 150), period_start: String(req.body.period_start || ""), period_end: String(req.body.period_end || "") };
    let error = null;
    if (!form.title) error = "Give the update a title.";
    else if (!validDate(form.period_start) || !validDate(form.period_end)) error = "Choose a start and end date.";
    else if (form.period_end < form.period_start) error = "The end date must be on or after the start date.";
    else if (await db("srca.donor_update").where({ title: form.title }).first("donor_update_id")) error = "An update with that title already exists. Choose another title.";
    if (!error) {
        try {
            const { id, usedAI } = await donorUpdates.createDonorUpdate(db, { title: form.title, start: form.period_start, end: form.period_end, staffId: req.staff.staff_id }, { client: options.aiClient });
            req.session.donorFlash = usedAI ? "Draft written. Check each figure against its entries, edit the wording, then approve." : "The AI service was unavailable, so a template draft was saved. The figures are still calculated and linked.";
            return res.redirect(303, `/admin/donor-updates/${id}`);
        } catch (e) {
            if (e.status !== 400) throw e;
            error = e.message;
        }
    }
    const updates = await db("srca.donor_update").select("donor_update_id", "title", "period_start", "period_end", "status", "created_at", "model_name").orderBy("created_at", "desc");
    res.status(400).render("admin/donor-updates", { title: "Donor updates", updates, flash: null, error, form });
}));
// Show one draft: the email preview, the plain-text version, and warnings for
// numbers typed without a source link, missing figures, unused figures and
// figures whose source entries changed since the draft was made.
router.get("/donor-updates/:id", wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(400);
    const data = await donorUpdates.loadDonorUpdate(db, req.params.id);
    if (!data) return res.status(404).send("Donor update not found.");
    const { update, figures } = data;
    const [stats, subs] = await Promise.all([newsletter.deliveryStats(db, update.donor_update_id), newsletter.subscribers(db).count("* as n").first()]);
    const flash = req.session.donorFlash || null;
    delete req.session.donorFlash;
    res.render("admin/donor-update", {
        title: update.title, update, figures, flash,
        html: donorUpdates.renderHtml(update.draft_body, figures, update.donor_update_id),
        text: donorUpdates.renderText(update.draft_body, figures),
        unlinked: donorUpdates.unlinkedNumbers(update.draft_body),
        missing: donorUpdates.missingTokens(update.draft_body, figures),
        unused: figures.filter(f => !update.draft_body.includes(`{{fig:${f.figure_id}}}`)),
        stale: figures.filter(f => f.stale),
        stats, subscriberCount: Number(subs.n), emailEnabled: emailReady(), baseUrlOk: Boolean(newsletter.publicBaseUrl())
    });
}));
// Save staff edits to the draft wording. Approved updates are locked.
router.post("/donor-updates/:id/body", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(400);
    const body = String(req.body.draft_body || "").replace(/\r\n/g, "\n").trim().slice(0, 8000);
    if (!body) return res.status(400).send("The draft can't be empty.");
    const count = await db.transaction(async trx => {
        const n = await trx("srca.donor_update").where({ donor_update_id: req.params.id, status: "draft" }).update({ draft_body: body });
        if (n) await audit(trx, req.staff, "update", "donor_update", Number(req.params.id), { edited: "draft_body" });
        return n;
    });
    if (!count) return res.status(409).send("Only drafts can be edited. This update was already approved.");
    req.session.donorFlash = "Draft saved.";
    res.redirect(303, `/admin/donor-updates/${req.params.id}`);
}));
// Approve a draft (a person must approve anything AI-written before it is
// sent outside SR&C).
router.post("/donor-updates/:id/approve", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(400);
    const data = await donorUpdates.loadDonorUpdate(db, req.params.id);
    if (!data) return res.status(404).send("Donor update not found.");
    // Never approve a figure whose source entry has since been rejected
    if (data.figures.some(f => f.stale)) return res.status(409).send("A source entry changed after this draft was made, so some figures are out of date. Create a new draft for this period.");
    if (donorUpdates.missingTokens(data.update.draft_body, data.figures).length) return res.status(409).send("The draft refers to a figure that no longer exists. Remove the [missing figure] text first.");
    const count = await db.transaction(async trx => {
        const n = await trx("srca.donor_update").where({ donor_update_id: req.params.id, status: "draft" }).update({ status: "approved", approved_by: req.staff.staff_id, approved_at: trx.fn.now() });
        if (n) await audit(trx, req.staff, "approve", "donor_update", Number(req.params.id), {});
        return n;
    });
    if (!count) return res.status(409).send("This update was already approved.");
    req.session.donorFlash = "Approved. You can now send it to subscribers below.";
    res.redirect(303, `/admin/donor-updates/${req.params.id}`);
}));
// One click queues the approved update for every subscriber; the email worker sends them.
router.post("/donor-updates/:id/send", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(400);
    const queued = await newsletter.queueNewsletter(db, Number(req.params.id), req.staff.staff_id);
    req.session.donorFlash = emailReady()
        ? `Queued for ${queued} subscriber${queued === 1 ? "" : "s"}. Emails go out in batches; track them below or in Email activity.`
        : `Queued for ${queued} subscriber${queued === 1 ? "" : "s"}. Email delivery is turned off here, so they'll wait in Email activity until it's enabled.`;
    res.redirect(303, `/admin/donor-updates/${req.params.id}`);
}));
// Delete a draft. Approved updates can't be deleted, to keep the record.
router.post("/donor-updates/:id/delete", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(400);
    const count = await db.transaction(async trx => {
        const n = await trx("srca.donor_update").where({ donor_update_id: req.params.id, status: "draft" }).del();
        if (n) await audit(trx, req.staff, "delete", "donor_update", Number(req.params.id), {});
        return n;
    });
    if (!count) return res.status(409).send("Only drafts can be deleted.");
    req.session.donorFlash = "Draft deleted.";
    res.redirect(303, "/admin/donor-updates");
}));
// Any other /admin address: friendly "page not found".
router.use((req, res) => res.status(404).render("admin/error", { title: "Page not found", message: "This staff page could not be found. Use the navigation to continue." }));
// Error handler for every route above: log the details for developers, but show
// staff a plain message without technical details.
router.use((error, req, res, next) => {
    console.error("Admin error:", error.message);
    if (!req.staff) return res.status(error.status || 500).send("Unable to complete this request. Please try again.");
    res.status(error.status || 500).render("admin/error", { title: "Unable to complete request", message: error.status ? error.message : "Unable to complete this request. Please try again or contact your administrator." });
});
return router;
}
module.exports = createAdminRouter;
