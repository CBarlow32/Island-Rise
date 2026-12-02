const express = require("express");
const session = require("express-session");
const PgStore = require("connect-pg-simple")(session);
const rateLimit = require("express-rate-limit");
const helmet = require("helmet");
const crypto = require("crypto");
const { bcrypt, otp, decryptSecret } = require("../services/admin-security");
const { eligibleStaff, findEligibleOwner, enqueueOwnerNotices } = require("../services/inquiries");
const { smtpSettings } = require("../services/email-outbox");
const pageContent = require("../services/page-content");

function createAdminRouter(options = {}) {
const db = options.db || require("../db");
const publicRouter = options.publicRouter || require("./public")({ db });
const router = express.Router();
router.use(helmet());
router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if ((process.env.ADMIN_SESSION_SECRET || "").length < 32 || !/^[a-f\d]{64}$/i.test(process.env.MFA_ENCRYPTION_KEY || "")) {
        return res.status(503).render("admin/unavailable");
    }
    next();
});
router.use(session({
    store: options.sessionStore || new PgStore({ conObject: db.client.config.connection, schemaName: "srca", tableName: "session", createTableIfMissing: false }),
    name: "srca.staff.sid", secret: process.env.ADMIN_SESSION_SECRET || "unavailable", resave: false, saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 8 * 60 * 60 * 1000 }
}));
router.use((req, res, next) => {
    if (!req.session.csrf) req.session.csrf = crypto.randomBytes(32).toString("hex");
    res.locals.csrf = req.session.csrf;
    if (req.method !== "GET" && req.method !== "HEAD") {
        const actual = Buffer.from(String(req.body._csrf || ""));
        const expected = Buffer.from(req.session.csrf);
        if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return res.status(403).send("Your session expired. Reload the page and try again.");
    }
    next();
});
const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: "draft-7", legacyHeaders: false, message: "Too many sign-in attempts. Try again later." });
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const validId = value => /^\d+$/.test(String(value)) && Number(value) > 0;
const audit = (trx, staff, action, table, id, details = {}) => trx("srca.audit_log").insert({ staff_id: staff.staff_id, action, table_name: table, record_id: id, details: JSON.stringify(details) });
const date = value => value ? new Date(value).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }) : "—";
const emailReady = () => { try { return Boolean(smtpSettings()); } catch (_) { return false; } };
// Invalidate existing sessions when credentials or MFA settings change.
const credentialVersion = staff => crypto.createHmac("sha256", process.env.ADMIN_SESSION_SECRET).update(JSON.stringify([staff.staff_id, staff.password_hash, staff.mfa_secret, staff.mfa_enabled])).digest("hex");
const dummyHash = "$2b$12$LQv3c1yqBWVHxkd0LHAkCOYz6TtxjjqKe4/sv2V8ZvTi6PJQtwJOa";

router.get("/login", (req, res) => res.render("admin/login", { error: null }));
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
    if (staff && staff.is_active && staff.mfa_enabled && staff.mfa_secret && ["admin", "editor", "viewer"].includes(staff.role_name) && Buffer.byteLength(password, "utf8") <= 72 && /^\d{6}$/.test(code) && passwordMatches) {
        try {
            const result = otp.verifySync({ secret: decryptSecret(staff.mfa_secret), token: code });
            if (result.valid) {
                const count = await db("srca.staff_user").where({ staff_id: staff.staff_id, is_active: true }).where(q => q.whereNull("mfa_last_step").orWhere("mfa_last_step", "<", result.timeStep)).update({ mfa_last_step: result.timeStep });
                accepted = count === 1;
            }
        } catch (error) { console.error("Staff MFA verification failed:", error.message); }
    }
    if (!accepted) return res.status(401).render("admin/login", { error: "Email, password, or verification code was not accepted." });
    req.session.regenerate(error => {
        if (error) return res.status(500).send("Unable to start session.");
        req.session.staffId = staff.staff_id;
        req.session.credentialVersion = credentialVersion(staff);
        req.session.csrf = crypto.randomBytes(32).toString("hex");
        req.session.save(err => err ? res.status(500).send("Unable to start session.") : res.redirect(303, "/admin"));
    });
}));
router.use(wrap(async (req, res, next) => {
    if (!req.session.staffId) return res.redirect(303, "/admin/login");
    const staff = await db("srca.staff_user as s").join("srca.role as r", "r.role_id", "s.role_id").where({ "s.staff_id": req.session.staffId, "s.is_active": true, "s.mfa_enabled": true }).first("s.staff_id", "s.first_name", "s.last_name", "s.password_hash", "s.mfa_secret", "s.mfa_enabled", "r.role_name");
    if (!staff || !staff.mfa_secret || !["admin", "editor", "viewer"].includes(staff.role_name) || req.session.credentialVersion !== credentialVersion(staff)) return req.session.destroy(() => res.redirect(303, "/admin/login"));
    delete staff.password_hash;
    delete staff.mfa_secret;
    req.staff = res.locals.staff = staff;
    res.locals.date = date;
    res.locals.currentPath = req.path;
    next();
}));
const writable = (req, res, next) => ["admin", "editor"].includes(req.staff.role_name) ? next() : res.status(403).send("You do not have permission to make changes.");
const adminOnly = (req, res, next) => req.staff.role_name === "admin" ? next() : res.status(403).send("Administrator access required.");
router.post("/logout", (req, res) => req.session.destroy(() => { res.clearCookie("srca.staff.sid"); res.redirect(303, "/admin/login"); }));

router.get("/", wrap(async (req, res) => {
    const [contacts, overdue, drafts, stories, failedEmails, unassigned] = await Promise.all([
        db("srca.contact").count("* as n").first(), db("srca.v_overdue_inquiries").count("* as n").first(),
        db("srca.page_version").where({ status: "draft" }).count("* as n").first(), db("srca.story").where({ status: "draft" }).count("* as n").first(),
        db("srca.email_outbox").where({ status: "failed" }).count("* as n").first(),
        db("srca.inquiry as i").join("srca.contact as c", "c.contact_id", "i.contact_id").whereNull("c.owner_staff_id").whereNull("i.first_response_at").where("i.is_spam", false).count("* as n").first()
    ]);
    const recent = await db("srca.v_overdue_inquiries as o").join("srca.inquiry as i", "i.inquiry_id", "o.inquiry_id").select("o.*", "i.contact_id").orderBy("o.submitted_at", "asc").limit(5);
    res.render("admin/dashboard", { title: "Overview", contacts: contacts.n, overdue: overdue.n, drafts: drafts.n, stories: stories.n, recent, failedEmails: failedEmails.n, unassigned: unassigned.n, emailEnabled: emailReady() });
}));
router.get("/contacts", wrap(async (req, res) => {
    const [statuses, owners, types, pillars] = await Promise.all([db("srca.crm_status").orderBy("sort_order"), eligibleStaff(db("srca.staff_user as s").join("srca.role as r", "r.role_id", "s.role_id")).select("s.staff_id", "s.first_name", "s.last_name").orderBy("s.first_name"), db("srca.inquiry_type").orderBy("type_name"), db("srca.pillar").orderBy("pillar_name")]);
    const query = db("srca.contact as c").join("srca.crm_status as s", "s.status_id", "c.status_id").leftJoin("srca.staff_user as u", "u.staff_id", "c.owner_staff_id").leftJoin("srca.organization as o", "o.organization_id", "c.organization_id").select("c.*", "s.status_name", "u.first_name as owner_first", "u.last_name as owner_last", "o.org_name").orderBy("c.created_at", "desc");
    if (req.query.unassigned === "1") query.whereNull("c.owner_staff_id").whereExists(db("srca.inquiry as i").select(db.raw("1")).whereRaw("i.contact_id = c.contact_id").whereNull("i.first_response_at").where("i.is_spam", false));
    for (const [name, col] of [["status", "c.status_id"], ["owner", "c.owner_staff_id"]]) if (validId(req.query[name])) query.where(col, req.query[name]);
    if (validId(req.query.type)) query.whereExists(db("srca.inquiry as i").select(db.raw("1")).whereRaw("i.contact_id = c.contact_id").where("i.inquiry_type_id", req.query.type));
    if (validId(req.query.pillar)) query.whereExists(db("srca.inquiry as i").join("srca.inquiry_pillar as ip", "ip.inquiry_id", "i.inquiry_id").select(db.raw("1")).whereRaw("i.contact_id = c.contact_id").where("ip.pillar_id", req.query.pillar));
    const contacts = await query.limit(500);
    res.render("admin/contacts", { title: "Contacts", contacts, statuses, owners, types, pillars, filters: req.query });
}));
router.get("/contacts/export", adminOnly, wrap(async (req, res) => {
    const rows = await db("srca.contact as c").join("srca.crm_status as s", "s.status_id", "c.status_id").leftJoin("srca.staff_user as u", "u.staff_id", "c.owner_staff_id").select("c.first_name", "c.last_name", "c.email", "c.phone", "c.country", "s.status_name", "u.email as owner_email").orderBy("c.contact_id");
    await audit(db, req.staff, "export", "contact", null, { count: rows.length });
    const fields = ["first_name", "last_name", "email", "phone", "country", "status_name", "owner_email"];
    const cell = value => { let s = String(value == null ? "" : value); if (/^[\s\t\r\n]*[=+\-@]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
    res.type("text/csv").attachment("srca-contacts.csv").send([fields.join(","), ...rows.map(row => fields.map(f => cell(row[f])).join(","))].join("\r\n"));
}));
router.get("/contacts/new", writable, wrap(async (req, res) => {
    res.render("admin/contact-new", { title: "Add contact", error: null });
}));
router.post("/contacts/new", writable, wrap(async (req, res) => {
    const first_name = String(req.body.first_name || "").trim().slice(0, 50), last_name = String(req.body.last_name || "").trim().slice(0, 50), email = String(req.body.email || "").trim().toLowerCase().slice(0, 255), country = String(req.body.country || "").trim().slice(0, 60);
    if (!first_name || !last_name || !country || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).render("admin/contact-new", { title: "Add contact", error: "Enter a name, valid email, and country." });
    try {
        const contact = await db.transaction(async trx => { const status = await trx("srca.crm_status").where({ status_name: "New" }).first(); const [row] = await trx("srca.contact").insert({ first_name, last_name, email, country, status_id: status.status_id }).returning("contact_id"); await audit(trx, req.staff, "create", "contact", row.contact_id); return row; });
        res.redirect(303, `/admin/contacts/${contact.contact_id}`);
    } catch (error) { if (error.code === "23505") return res.status(409).render("admin/contact-new", { title: "Add contact", error: "A contact with this email already exists." }); throw error; }
}));
router.get("/contacts/:id", wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(404);
    const contact = await db("srca.contact as c").join("srca.crm_status as s", "s.status_id", "c.status_id").leftJoin("srca.organization as o", "o.organization_id", "c.organization_id").where("c.contact_id", req.params.id).first("c.*", "s.status_name", "o.org_name");
    if (!contact) return res.sendStatus(404);
    const [notes, inquiries, statuses, owners, related, organizations, emailJobs] = await Promise.all([
        db("srca.crm_note as n").join("srca.staff_user as u", "u.staff_id", "n.staff_id").where("n.contact_id", contact.contact_id).select("n.*", "u.first_name", "u.last_name").orderBy("n.created_at", "desc"),
        db("srca.inquiry as i").join("srca.inquiry_type as t", "t.inquiry_type_id", "i.inquiry_type_id").leftJoin("srca.ai_triage as a", "a.inquiry_id", "i.inquiry_id").where("i.contact_id", contact.contact_id).select("i.*", "t.type_name", "a.spam_score", "a.draft_reply").select(db.raw("EXISTS (SELECT 1 FROM srca.v_overdue_inquiries o WHERE o.inquiry_id = i.inquiry_id) as overdue")).orderBy("i.submitted_at", "desc"),
        db("srca.crm_status").orderBy("sort_order"), eligibleStaff(db("srca.staff_user as s").join("srca.role as r", "r.role_id", "s.role_id")).select("s.staff_id", "s.first_name", "s.last_name").orderBy("s.first_name"),
        db("srca.contact_relationship as cr").join("srca.contact as c", function () { this.on("c.contact_id", "=", db.raw("CASE WHEN cr.contact_id = ? THEN cr.related_contact_id ELSE cr.contact_id END", [contact.contact_id])); }).where(q => q.where("cr.contact_id", contact.contact_id).orWhere("cr.related_contact_id", contact.contact_id)).select("c.contact_id", "c.first_name", "c.last_name", "c.email", "cr.relationship").orderBy("c.first_name"),
        db("srca.organization").select("organization_id", "org_name").orderBy("org_name"),
        db("srca.email_outbox as e").join("srca.inquiry as i", "i.inquiry_id", "e.inquiry_id").where("i.contact_id", contact.contact_id).select("e.email_id", "e.inquiry_id", "e.kind", "e.status", "e.last_error", "e.created_at").orderBy("e.created_at", "desc")
    ]);
    res.render("admin/contact", { title: `${contact.first_name} ${contact.last_name}`, contact, notes, inquiries, statuses, owners, related, organizations, emailJobs });
}));
router.post("/contacts/:id", writable, wrap(async (req, res) => {
    if (!validId(req.params.id) || !validId(req.body.status_id) || (req.body.owner_staff_id && !validId(req.body.owner_staff_id))) return res.sendStatus(400);
    await db.transaction(async trx => {
        const existing = await trx("srca.contact").where({ contact_id: req.params.id }).first().forUpdate(); if (!existing) { const e = new Error("Not found"); e.status = 404; throw e; }
        const status = await trx("srca.crm_status").where({ status_id: req.body.status_id }).first();
        const owner = req.body.owner_staff_id ? await findEligibleOwner(trx, req.body.owner_staff_id) : null;
        if (!status || (req.body.owner_staff_id && !owner)) { const e = new Error("Invalid selection"); e.status = 400; throw e; }
        await trx("srca.contact").where({ contact_id: existing.contact_id }).update({ status_id: status.status_id, owner_staff_id: owner ? owner.staff_id : null });
        if ((existing.owner_staff_id || null) !== (owner ? owner.staff_id : null)) {
            const ids = trx("srca.inquiry").where({ contact_id: existing.contact_id }).select("inquiry_id");
            await trx("srca.email_outbox").whereIn("inquiry_id", ids).where({ kind: "owner_notice", status: "pending" }).update({ status: "cancelled" });
            await enqueueOwnerNotices(trx, existing.contact_id, owner);
        }
        if (existing.status_id !== status.status_id) await trx("srca.contact_status_history").insert({ contact_id: existing.contact_id, status_id: status.status_id, changed_by: req.staff.staff_id });
        await audit(trx, req.staff, "update", "contact", existing.contact_id, { status_id: status.status_id, owner_staff_id: owner ? owner.staff_id : null });
    });
    res.redirect(303, `/admin/contacts/${req.params.id}`);
}));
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
        const [a, b] = [other.contact_id, parent.contact_id].sort((x, y) => x - y);
        await trx("srca.contact_relationship").insert({ contact_id: a, related_contact_id: b, relationship, created_by: req.staff.staff_id }).onConflict(["contact_id", "related_contact_id"]).merge({ relationship });
        await audit(trx, req.staff, "update", "contact", parent.contact_id, { related_contact_id: other.contact_id });
    });
    res.redirect(303, `/admin/contacts/${req.params.id}`);
}));
router.post("/email/:id/retry", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(400);
    const job = await db.transaction(async trx => {
        const row = await trx("srca.email_outbox as e").join("srca.inquiry as i", "i.inquiry_id", "e.inquiry_id").where("e.email_id", req.params.id).first("e.email_id", "e.status", "i.contact_id");
        if (!row || row.status !== "failed") return null;
        const updated = await trx("srca.email_outbox").where({ email_id: row.email_id, status: "failed" }).update({ status: "pending", attempts: 0, next_attempt_at: trx.fn.now(), last_error: null });
        if (!updated) return null;
        await audit(trx, req.staff, "update", "email_outbox", Number(row.email_id), { retry_requested: true }); return row;
    });
    if (!job) return res.status(404).send("Failed email not found."); res.redirect(303, `/admin/contacts/${job.contact_id}`);
}));
router.get("/emails", wrap(async (req, res) => {
    const jobs = await db("srca.email_outbox as e").join("srca.inquiry as i", "i.inquiry_id", "e.inquiry_id").join("srca.contact as c", "c.contact_id", "i.contact_id").select("e.email_id", "e.inquiry_id", "e.kind", "e.status", "e.recipient_email", "e.last_error", "e.created_at", "c.contact_id", "c.first_name", "c.last_name").orderBy("e.created_at", "desc").limit(500);
    res.render("admin/emails", { title: "Email activity", jobs, emailEnabled: emailReady() });
}));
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
router.post("/contacts/:id/notes", writable, wrap(async (req, res) => {
    const note = String(req.body.note || "").trim().slice(0, 5000); if (!validId(req.params.id) || !note) return res.sendStatus(400);
    await db.transaction(async trx => { const [row] = await trx("srca.crm_note").insert({ contact_id: req.params.id, staff_id: req.staff.staff_id, note_text: note }).returning("note_id"); await audit(trx, req.staff, "create", "crm_note", row.note_id); });
    res.redirect(303, `/admin/contacts/${req.params.id}`);
}));
router.post("/inquiries/:id/responded", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(400);
    const inquiry = await db.transaction(async trx => { const row = await trx("srca.inquiry").where({ inquiry_id: req.params.id }).first().forUpdate(); if (!row) return null; if (!row.first_response_at) { await trx("srca.inquiry").where({ inquiry_id: row.inquiry_id }).update({ first_response_at: trx.fn.now() }); await trx("srca.email_outbox").where({ inquiry_id: row.inquiry_id, kind: "owner_notice", status: "pending" }).update({ status: "cancelled" }); await audit(trx, req.staff, "update", "inquiry", row.inquiry_id, { first_response_recorded: true }); } return row; });
    if (!inquiry) return res.sendStatus(404); res.redirect(303, `/admin/contacts/${inquiry.contact_id}`);
}));

router.get("/site", wrap(async (req, res) => {
    const [pages, businesses, results] = await Promise.all([
        db("srca.page as p").leftJoin("srca.page_version as v", "v.page_id", "p.page_id").select("p.page_id", "p.title", "p.slug").select(db.raw("count(v.page_version_id) as versions")).select(db.raw("count(*) FILTER (WHERE v.status = 'draft' AND v.content_json IS NOT NULL) as drafts")).select(db.raw("count(*) FILTER (WHERE v.status = 'published' AND v.content_json IS NOT NULL) as managed_live")).groupBy("p.page_id").orderBy("p.title"),
        db("srca.business").select("business_id", "business_name", "status", "description").orderBy("business_name"),
        db("srca.v_public_results").orderBy("pillar_name")
    ]);
    res.render("admin/site", { title: "Site management", pages: pages.filter(p => pageContent.definitions[p.slug]), businesses, results, definitions: pageContent.definitions });
}));
router.get("/site/pages/:id", wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(404);
    const page = await db("srca.page").where({ page_id: req.params.id }).first(); if (!page || !pageContent.definitions[page.slug]) return res.sendStatus(404);
    const versions = await db("srca.page_version as v").join("srca.staff_user as u", "u.staff_id", "v.created_by")
        .leftJoin("srca.staff_user as publisher", "publisher.staff_id", "v.published_by")
        .leftJoin("srca.page_version as source", "source.page_version_id", "v.restored_from_version_id")
        .where("v.page_id", page.page_id).select("v.*", "u.first_name", "u.last_name", "publisher.first_name as published_first", "publisher.last_name as published_last", "source.version_number as restored_from_number").orderBy("v.version_number", "desc");
    let editing = pageContent.defaults(page.slug);
    const selected = versions.find(v => v.status === "draft" && v.content_json) || versions.find(v => v.status === "published" && v.content_json);
    if (selected) { try { editing = pageContent.validate(page.slug, selected.content_json); } catch (_) { /* preserve invalid versions in history */ } }
    res.render("admin/page", { title: page.title, page, versions, editing, definition: pageContent.definitions[page.slug] });
}));
router.post("/site/pages/:id/draft", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(400);
    await db.transaction(async trx => {
        const page = await trx("srca.page").where({ page_id: req.params.id }).first().forUpdate(); if (!page) { const e = new Error("Not found"); e.status = 404; throw e; }
        let content; try { content = pageContent.validate(page.slug, req.body); } catch (error) { error.status = 400; throw error; }
        const last = await trx("srca.page_version").where({ page_id: page.page_id }).max("version_number as n").first();
        const [version] = await trx("srca.page_version").insert({ page_id: page.page_id, version_number: Number(last.n || 0) + 1, body_markdown: content.extra_body, content_json: JSON.stringify(content), status: "draft", created_by: req.staff.staff_id }).returning("page_version_id");
        await audit(trx, req.staff, "create", "page_version", version.page_version_id);
    });
    res.redirect(303, `/admin/site/pages/${req.params.id}`);
}));
router.get("/site/pages/:id/versions/:version/preview", wrap(async (req, res, next) => {
    if (!validId(req.params.id) || !validId(req.params.version)) return res.sendStatus(404);
    const row = await db("srca.page as p").join("srca.page_version as v", "v.page_id", "p.page_id").where({ "p.page_id": req.params.id, "v.page_version_id": req.params.version }).first("p.page_id", "p.slug", "v.version_number", "v.status", "v.content_json");
    if (!row || !row.content_json || !pageContent.definitions[row.slug]) return res.sendStatus(404);
    let content; try { content = pageContent.validate(row.slug, row.content_json); } catch (_) { return res.status(422).send("This version cannot be previewed; its content is invalid."); }
    req.pagePreview = { slug: row.slug, content, pageId: row.page_id, version: row.version_number, status: row.status };
    req.url = pageContent.definitions[row.slug].path;
    res.set("X-Robots-Tag", "noindex, nofollow, noarchive");
    res.set("Content-Security-Policy", "default-src 'self'; script-src 'self' https://unpkg.com; style-src 'self' 'unsafe-inline' https://unpkg.com; img-src 'self' data: https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    publicRouter.handle(req, res, next);
}));
router.post("/site/pages/:id/versions/:version/publish", writable, wrap(async (req, res) => {
    if (!validId(req.params.id) || !validId(req.params.version)) return res.sendStatus(400);
    await db.transaction(async trx => {
        const page = await trx("srca.page").where({ page_id: req.params.id }).first().forUpdate();
        const version = page && await trx("srca.page_version").where({ page_id: page.page_id, page_version_id: req.params.version }).first().forUpdate();
        if (!version || !pageContent.definitions[page.slug]) { const e = new Error("Version not found."); e.status = 404; throw e; }
        if (version.status !== "draft" || !version.content_json) { const e = new Error("Only a supported draft can be published."); e.status = 409; throw e; }
        try { pageContent.validate(page.slug, version.content_json); } catch (error) { error.status = 400; throw error; }
        const current = await trx("srca.page_version").where({ page_id: page.page_id, status: "published" }).first();
        if (!current || !current.content_json) {
            // Preserve the actual built-in copy before the first managed publish.
            const original = pageContent.defaults(page.slug);
            const last = await trx("srca.page_version").where({ page_id: page.page_id }).max("version_number as n").first();
            const [baseline] = await trx("srca.page_version").insert({ page_id: page.page_id, version_number: Number(last.n || 0) + 1, body_markdown: "", content_json: JSON.stringify(original), status: "archived", created_by: req.staff.staff_id }).returning("page_version_id");
            await audit(trx, req.staff, "create", "page_version", baseline.page_version_id, { original_copy_snapshot: true });
        }
        await trx("srca.page_version").where({ page_id: page.page_id, status: "published" }).update({ status: "archived" });
        await trx("srca.page_version").where({ page_version_id: version.page_version_id }).update({ status: "published", published_by: req.staff.staff_id, published_at: trx.fn.now() });
        await audit(trx, req.staff, "publish", "page_version", version.page_version_id, { page_id: page.page_id });
    });
    res.redirect(303, `/admin/site/pages/${req.params.id}`);
}));
router.post("/site/pages/:id/versions/:version/restore", writable, wrap(async (req, res) => {
    if (!validId(req.params.id) || !validId(req.params.version)) return res.sendStatus(400);
    await db.transaction(async trx => {
        const page = await trx("srca.page").where({ page_id: req.params.id }).first().forUpdate();
        const source = page && await trx("srca.page_version").where({ page_id: page.page_id, page_version_id: req.params.version }).first();
        if (!source || !source.content_json || !pageContent.definitions[page.slug]) { const e = new Error("This version cannot be restored as a draft."); e.status = 404; throw e; }
        let content; try { content = pageContent.validate(page.slug, source.content_json); } catch (error) { error.status = 400; throw error; }
        const last = await trx("srca.page_version").where({ page_id: page.page_id }).max("version_number as n").first();
        const [version] = await trx("srca.page_version").insert({ page_id: page.page_id, version_number: Number(last.n || 0) + 1, body_markdown: content.extra_body, content_json: JSON.stringify(content), status: "draft", created_by: req.staff.staff_id, restored_from_version_id: source.page_version_id }).returning("page_version_id");
        await audit(trx, req.staff, "create", "page_version", version.page_version_id, { restored_from_version_id: source.page_version_id });
    });
    res.redirect(303, `/admin/site/pages/${req.params.id}`);
}));
router.post("/site/pages/:id/original", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(400);
    await db.transaction(async trx => {
        const page = await trx("srca.page").where({ page_id: req.params.id }).first().forUpdate();
        const content = page && pageContent.defaults(page.slug);
        if (!content) { const e = new Error("Page not found."); e.status = 404; throw e; }
        const last = await trx("srca.page_version").where({ page_id: page.page_id }).max("version_number as n").first();
        const [version] = await trx("srca.page_version").insert({ page_id: page.page_id, version_number: Number(last.n || 0) + 1, body_markdown: "", content_json: JSON.stringify(content), status: "draft", created_by: req.staff.staff_id }).returning("page_version_id");
        await audit(trx, req.staff, "create", "page_version", version.page_version_id, { restored_from_original_copy: true });
    });
    res.redirect(303, `/admin/site/pages/${req.params.id}`);
}));
router.get("/stories", wrap(async (req, res) => {
    const stories = await db("srca.story as s").join("srca.consent as c", "c.consent_id", "s.consent_id").select("s.*", "c.person_name", "c.given_at", "c.withdrawn_at", "c.is_minor", "c.guardian_name").orderBy("s.story_id", "desc");
    const photos = await db("srca.photo as p").select("p.photo_id", "p.caption", "p.alt_text", "p.shows_people", "p.shows_children").select(db.raw("EXISTS (SELECT 1 FROM srca.v_public_photos v WHERE v.photo_id = p.photo_id) as eligible")).orderBy("p.uploaded_at", "desc");
    const consents = await db("srca.consent").select("consent_id", "person_name", "is_minor", "guardian_name", "given_at", "withdrawn_at").orderBy("given_at", "desc");
    res.render("admin/stories", { title: "Stories & consent", stories, photos, consents });
}));
router.post("/consents/:id/withdraw", writable, wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.sendStatus(400);
    const updated = await db.transaction(async trx => { const row = await trx("srca.consent").where({ consent_id: req.params.id }).whereNull("withdrawn_at").update({ withdrawn_at: trx.fn.now(), withdrawn_by: req.staff.staff_id }); if (row) await audit(trx, req.staff, "update", "consent", Number(req.params.id), { withdrawn: true }); return row; });
    if (!updated) return res.status(404).send("Active consent not found."); res.redirect(303, "/admin/stories");
}));
router.use((error, req, res, next) => {
    console.error("Admin error:", error.message);
    res.status(error.status || 500).send(error.status ? error.message : "Unable to complete this request. Please try again or contact your administrator.");
});
return router;
}
module.exports = createAdminRouter;
