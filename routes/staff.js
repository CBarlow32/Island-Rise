// Staff accounts: admins invite people and reset access with one-time setup links.
// The invitee opens the link, picks a password and sets up their authenticator app.
// Only a SHA-256 hash of each link token is stored, and links expire after 72 hours.
const express = require("express");
const crypto = require("crypto");
const rateLimit = require("express-rate-limit");
const { bcrypt, otp, encryptSecret, decryptSecret } = require("../services/admin-security");
const { publicBaseUrl } = require("../services/newsletter");

// The four roles. Admin, editor and viewer are the brief's three staff roles;
// "field" is our addition for field officers who only use the field app.
const ROLES = ["admin", "editor", "viewer", "field"];
const ROLE_HELP = {
    admin: "Everything, including staff accounts and exports",
    editor: "Can edit contacts, site content and stories",
    viewer: "Read-only access to the staff portal",
    field: "Field app only, for recording visits"
};
// Setup links stop working after 3 days.
const LINK_HOURS = 72;
// A setup link token is 32 random bytes written as 43 URL-safe characters.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
// We store only a hash of each token, so a database leak can't be used to
// open anyone's setup link.
const hashToken = token => crypto.createHash("sha256").update(token).digest("hex");

// Shared helpers: async error handling, id checks and audit logging (same as
// routes/admin.js).
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const validId = value => /^\d+$/.test(String(value)) && Number(value) > 0 && Number(value) <= 2147483647;
const audit = (trx, staffId, action, table, id, details = {}) => trx("srca.audit_log").insert({ staff_id: staffId, action, table_name: table, record_id: id, details: JSON.stringify(details) });

// Open = not used, not revoked, not expired.
const openInvites = q => q.whereNull("used_at").whereNull("revoked_at").whereRaw("expires_at > now()");

// Creates a new one-time setup link for a person and returns the token (shown
// once to the admin to send) plus when it expires.
async function issueLink(trx, values, invitedBy) {
    const token = crypto.randomBytes(32).toString("base64url");
    // Only one open link per person: a new one replaces any older one.
    await openInvites(trx("srca.staff_invite")).whereRaw("lower(email) = ?", [values.email.toLowerCase()]).update({ revoked_at: trx.fn.now() });
    const [invite] = await trx("srca.staff_invite").insert({
        token_hash: hashToken(token), staff_id: values.staff_id || null, email: values.email,
        first_name: values.first_name, last_name: values.last_name, role_id: values.role_id,
        invited_by: invitedBy, expires_at: trx.raw(`now() + interval '${LINK_HOURS} hours'`)
    }).returning(["invite_id", "expires_at"]);
    return { token, invite };
}

// Builds the full link to send. On AWS PUBLIC_BASE_URL gives the real HTTPS
// address; locally we use the address the admin is viewing.
function linkFor(req, token) {
    const base = publicBaseUrl() || `${req.protocol}://${req.get("host")}`;
    return `${base}/admin/setup/${token}`;
}

// Keeps at least one active administrator who can sign in.
async function otherActiveAdmins(trx, staffId) {
    // The lock makes two admins changing roles at the same moment wait for each
    // other, so they can't both remove the last other admin.
    await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", ["srca-staff-admins"]);
    const row = await trx("srca.staff_user as s").join("srca.role as r", "r.role_id", "s.role_id")
        .where({ "r.role_name": "admin", "s.is_active": true, "s.mfa_enabled": true }).whereNot("s.staff_id", staffId).count("* as n").first();
    return Number(row.n);
}

// ---- Admin pages: /admin/staff ---------------------------------------------
function createStaffRouter({ db }) {
    const router = express.Router();
    // Roles in a fixed order (admin first) for the dropdowns.
    const roles = () => db("srca.role").whereIn("role_name", ROLES).select("role_id", "role_name");
    const roleOrder = r => ROLES.indexOf(r.role_name);

    // Shows the staff list, open invites and role choices, with an optional
    // message or error.
    async function renderList(req, res, extra = {}) {
        const [staff, invites, roleRows] = await Promise.all([
            db("srca.staff_user as s").join("srca.role as r", "r.role_id", "s.role_id")
                .select("s.staff_id", "s.first_name", "s.last_name", "s.email", "s.mfa_enabled", "s.is_active", "s.created_at", "r.role_name", "r.role_id")
                .orderBy([{ column: "s.is_active", order: "desc" }, { column: "s.first_name" }, { column: "s.last_name" }]),
            openInvites(db("srca.staff_invite as i")).join("srca.role as r", "r.role_id", "i.role_id")
                .select("i.invite_id", "i.staff_id", "i.first_name", "i.last_name", "i.email", "i.expires_at", "i.created_at", "r.role_name").orderBy("i.created_at", "desc"),
            roles()
        ]);
        res.status(extra.status || 200).render("admin/staff", {
            title: "Staff accounts", staffList: staff, invites, roles: roleRows.sort((a, b) => roleOrder(a) - roleOrder(b)),
            roleHelp: ROLE_HELP, error: null, values: {}, notice: null, ...extra
        });
    }

    router.get("/", wrap((req, res) => renderList(req, res, { notice: req.query.done ? noticeFor(req.query.done) : null })));

    // Invite a new staff member: check the form, then create a setup link. The
    // link is shown on screen for the admin to send (no password is ever emailed).
    router.post("/invite", wrap(async (req, res) => {
        const values = {
            first_name: String(req.body.first_name || "").trim(),
            last_name: String(req.body.last_name || "").trim(),
            email: String(req.body.email || "").trim().toLowerCase(),
            role: String(req.body.role || "")
        };
        let error = null;
        if (!values.first_name || !values.last_name || values.first_name.length > 50 || values.last_name.length > 50) error = "Enter a first and last name (50 characters or fewer each).";
        else if (values.email.length > 255 || !EMAIL.test(values.email)) error = "Enter a valid email address.";
        else if (!ROLES.includes(values.role)) error = "Choose a role.";
        const role = error ? null : await db("srca.role").where({ role_name: values.role }).first("role_id");
        if (!error && !role) error = "That role is missing from the database.";
        if (error) return renderList(req, res, { status: 400, error, values });

        const result = await db.transaction(async trx => {
            // Lock on this email so two invites for the same person can't race.
            await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(lower(?), 0))", [values.email]);
            const existing = await trx("srca.staff_user").whereRaw("lower(email) = ?", [values.email]).first("staff_id");
            if (existing) return { exists: true };
            const issued = await issueLink(trx, { ...values, role_id: role.role_id }, req.staff.staff_id);
            await audit(trx, req.staff.staff_id, "create", "staff_invite", issued.invite.invite_id, { email: values.email, role: values.role });
            return issued;
        });
        if (result.exists) return renderList(req, res, { status: 409, error: "Someone already has an account with that email. Use “Reset access” on their row instead.", values });
        res.render("admin/staff-link", { title: "Staff accounts", currentPath: "/staff", person: values, link: linkFor(req, result.token), expiresAt: result.invite.expires_at, reset: false });
    }));

    // Reset access: makes a new setup link for an existing person (for a lost
    // phone or forgotten password). Their old password keeps working until they
    // finish the new setup.
    router.post("/:id/reset", wrap(async (req, res) => {
        if (!validId(req.params.id)) return res.status(404).render("admin/error", { title: "Not found", message: "That staff account was not found." });
        const result = await db.transaction(async trx => {
            const person = await trx("srca.staff_user").where({ staff_id: req.params.id }).forUpdate().first();
            if (!person) return null;
            if (!person.is_active) return { inactive: true };
            const issued = await issueLink(trx, person, req.staff.staff_id);
            await audit(trx, req.staff.staff_id, "update", "staff_user", person.staff_id, { access_reset_link: true, invite_id: issued.invite.invite_id });
            return { ...issued, person };
        });
        if (!result) return res.status(404).render("admin/error", { title: "Not found", message: "That staff account was not found." });
        if (result.inactive) return renderList(req, res, { status: 409, error: "Reactivate this account before resetting its access." });
        res.render("admin/staff-link", { title: "Staff accounts", currentPath: "/staff", person: result.person, link: linkFor(req, result.token), expiresAt: result.invite.expires_at, reset: true });
    }));

    // Change someone's role. Nobody can change their own role, and the last
    // active admin can't be demoted, so SRCA can never lock itself out.
    router.post("/:id/role", wrap(async (req, res) => {
        if (!validId(req.params.id)) return res.status(404).send("Not found.");
        const roleName = String(req.body.role || "");
        if (!ROLES.includes(roleName)) return renderList(req, res, { status: 400, error: "Choose a role." });
        if (Number(req.params.id) === Number(req.staff.staff_id)) return renderList(req, res, { status: 409, error: "You can’t change your own role. Ask another administrator." });
        const outcome = await db.transaction(async trx => {
            const person = await trx("srca.staff_user as s").join("srca.role as r", "r.role_id", "s.role_id").where("s.staff_id", req.params.id).forUpdate("s").first("s.staff_id", "s.role_id", "r.role_name");
            if (!person) return "missing";
            if (person.role_name === roleName) return "same";
            if (person.role_name === "admin" && await otherActiveAdmins(trx, person.staff_id) === 0) return "last-admin";
            const role = await trx("srca.role").where({ role_name: roleName }).first("role_id");
            if (!role) return "missing";
            await trx("srca.staff_user").where({ staff_id: person.staff_id }).update({ role_id: role.role_id });
            await audit(trx, req.staff.staff_id, "update", "staff_user", person.staff_id, { role: { from: person.role_name, to: roleName } });
            return "ok";
        });
        if (outcome === "missing") return res.status(404).send("Not found.");
        if (outcome === "last-admin") return renderList(req, res, { status: 409, error: "SRCA needs at least one active administrator. Make someone else an admin first." });
        res.redirect(303, "/admin/staff?done=role");
    }));

    // Deactivate or reactivate an account. Deactivated staff are signed out on
    // their next request (requireStaff checks is_active every time).
    router.post("/:id/active", wrap(async (req, res) => {
        if (!validId(req.params.id)) return res.status(404).send("Not found.");
        const activate = req.body.active === "true";
        if (!activate && Number(req.params.id) === Number(req.staff.staff_id)) return renderList(req, res, { status: 409, error: "You can’t deactivate your own account." });
        const outcome = await db.transaction(async trx => {
            const person = await trx("srca.staff_user as s").join("srca.role as r", "r.role_id", "s.role_id").where("s.staff_id", req.params.id).forUpdate("s").first("s.staff_id", "s.email", "s.is_active", "r.role_name");
            if (!person) return "missing";
            if (person.is_active === activate) return "same";
            if (!activate && person.role_name === "admin" && await otherActiveAdmins(trx, person.staff_id) === 0) return "last-admin";
            await trx("srca.staff_user").where({ staff_id: person.staff_id }).update({ is_active: activate });
            // A deactivated person's setup links stop working too.
            if (!activate) await openInvites(trx("srca.staff_invite")).whereRaw("lower(email) = ?", [person.email.toLowerCase()]).update({ revoked_at: trx.fn.now() });
            await audit(trx, req.staff.staff_id, "update", "staff_user", person.staff_id, { is_active: activate });
            return "ok";
        });
        if (outcome === "missing") return res.status(404).send("Not found.");
        if (outcome === "last-admin") return renderList(req, res, { status: 409, error: "SRCA needs at least one active administrator. Make someone else an admin first." });
        res.redirect(303, `/admin/staff?done=${activate ? "activated" : "deactivated"}`);
    }));

    // Cancel a setup link that hasn't been used yet.
    router.post("/invites/:id/revoke", wrap(async (req, res) => {
        if (!validId(req.params.id)) return res.status(404).send("Not found.");
        await db.transaction(async trx => {
            const count = await openInvites(trx("srca.staff_invite")).where({ invite_id: req.params.id }).update({ revoked_at: trx.fn.now() });
            if (count) await audit(trx, req.staff.staff_id, "delete", "staff_invite", Number(req.params.id), { revoked: true });
        });
        res.redirect(303, "/admin/staff?done=revoked");
    }));

    return router;
}

// Short success messages after a redirect (?done=role and so on).
function noticeFor(code) {
    return { role: "Role updated.", activated: "Account reactivated.", deactivated: "Account deactivated. They were signed out and can’t sign in.", revoked: "Setup link cancelled." }[code] || null;
}

// ---- Public setup page: /admin/setup/:token ---------------------------------
// Mounted before the staff sign-in check, so the invitee doesn't need an account yet.
function createSetupRouter({ db }) {
    const router = express.Router();
    // Limit setup attempts (15 per 15 minutes) so codes and tokens can't be guessed.
    const setupLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 15, standardHeaders: "draft-7", legacyHeaders: false, message: "Too many attempts. Try again later." });

    // Find an open invite by the hash of the token in the link.
    const findInvite = (q, token) => openInvites(q("srca.staff_invite as i")).join("srca.role as r", "r.role_id", "i.role_id")
        .where("i.token_hash", hashToken(token)).select("i.*", "r.role_name");
    // Used, cancelled, expired or made-up links all get the same "link not valid"
    // page (HTTP 410 Gone).
    const invalid = res => res.status(410).render("admin/setup", { invite: null, error: null, secret: null, uri: null, done: false });
    // Show the authenticator key in groups of 4 characters so it is easy to type.
    const grouped = secret => secret.match(/.{1,4}/g).join(" ");
    // Render the setup page with the key and a QR-code address for the
    // authenticator app.
    const show = (res, invite, secret, error, status = 200) => res.status(status).render("admin/setup", {
        invite, error, done: false, secret: grouped(secret),
        uri: otp.generateURI({ issuer: "SRCA Staff", label: invite.email, secret })
    });

    // Check the token's format before touching the database.
    router.param("token", (req, res, next, token) => TOKEN.test(token) ? next() : invalid(res));

    // Open the setup page from the link.
    router.get("/:token", wrap(async (req, res) => {
        let invite = await findInvite(db, req.params.token).first();
        if (!invite) return invalid(res);
        if (!invite.mfa_secret) {
            // Same key on every reload, so a half-finished setup still works.
            await db("srca.staff_invite").where({ invite_id: invite.invite_id }).whereNull("mfa_secret").update({ mfa_secret: encryptSecret(otp.generateSecret()) });
            invite = await findInvite(db, req.params.token).first();
            if (!invite) return invalid(res);
        }
        show(res, invite, decryptSecret(invite.mfa_secret), null);
    }));

    // Finish setup: check the password rules and the authenticator code, then
    // create the account (or update it for a reset) and mark the link as used,
    // all in one transaction.
    router.post("/:token", setupLimit, wrap(async (req, res) => {
        const password = String(req.body.password || "").slice(0, 256);
        const confirm = String(req.body.confirm || "").slice(0, 256);
        const code = String(req.body.code || "").trim();
        const outcome = await db.transaction(async trx => {
            const invite = await findInvite(trx, req.params.token).forUpdate("i").first();
            if (!invite || !invite.mfa_secret) return { invalid: true };
            const secret = decryptSecret(invite.mfa_secret);
            let error = null;
            // Password rules: at least 14 characters, at most 72 bytes (bcrypt's limit),
            // and not containing the person's email name.
            if (password.length < 14) error = "Use a password of at least 14 characters.";
            else if (Buffer.byteLength(password, "utf8") > 72) error = "That password is too long. Use 72 bytes or fewer.";
            else if (password !== confirm) error = "The two passwords don’t match.";
            else if (password.toLowerCase().includes(invite.email.split("@")[0].toLowerCase()) && invite.email.split("@")[0].length >= 4) error = "Don’t include your email name in your password.";
            else if (!/^\d{6}$/.test(code)) error = "Enter the 6-digit code from your authenticator app.";
            let result = null;
            if (!error) {
                try { result = otp.verifySync({ secret, token: code }); } catch (_) { result = { valid: false }; }
                if (!result.valid) error = "That code wasn’t accepted. Check your phone’s time is automatic and try the newest code.";
            }
            if (error) return { invite, secret, error };

            // bcrypt with cost 12: slow on purpose, so stolen hashes are hard to crack.
            const passwordHash = await bcrypt.hash(password, 12);
            await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(lower(?), 0))", [invite.email]);
            let staffId;
            if (invite.staff_id) {
                const person = await trx("srca.staff_user").where({ staff_id: invite.staff_id }).forUpdate().first("staff_id", "is_active");
                if (!person || !person.is_active) return { invalid: true };
                // Saving the code's time step means the code just used can't be replayed
                // to sign in.
                await trx("srca.staff_user").where({ staff_id: person.staff_id }).update({ password_hash: passwordHash, mfa_secret: invite.mfa_secret, mfa_enabled: true, mfa_last_step: result.timeStep });
                staffId = person.staff_id;
                await audit(trx, staffId, "update", "staff_user", staffId, { access_reset_completed: true, invite_id: invite.invite_id });
            } else {
                const existing = await trx("srca.staff_user").whereRaw("lower(email) = ?", [invite.email.toLowerCase()]).first("staff_id");
                if (existing) return { invalid: true };
                const [created] = await trx("srca.staff_user").insert({
                    role_id: invite.role_id, first_name: invite.first_name, last_name: invite.last_name, email: invite.email.toLowerCase(),
                    password_hash: passwordHash, mfa_secret: invite.mfa_secret, mfa_enabled: true, mfa_last_step: result.timeStep
                }).returning("staff_id");
                staffId = created.staff_id;
                await audit(trx, staffId, "create", "staff_user", staffId, { via_invite: invite.invite_id, role: invite.role_name, invited_by: invite.invited_by });
            }
            await trx("srca.staff_invite").where({ invite_id: invite.invite_id }).update({ used_at: trx.fn.now(), staff_id: staffId });
            return { done: true, invite };
        });
        if (outcome.invalid) return invalid(res);
        if (outcome.error) return show(res, outcome.invite, outcome.secret, outcome.error, 400);
        res.render("admin/setup", { invite: outcome.invite, error: null, secret: null, uri: null, done: true });
    }));

    return router;
}

// Export both routers: admin.js mounts the staff list at /admin/staff (admins
// only) and the setup pages at /admin/setup (no sign-in needed).
module.exports = { createStaffRouter, createSetupRouter, ROLES };
