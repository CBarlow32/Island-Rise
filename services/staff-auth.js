// =====================================================================
// services/staff-auth.js: staff sign-in sessions and access checks, shared
// by the admin site (/admin) and the field app (/field, /api/field).
// =====================================================================
const session = require("express-session");
const PgStore = require("connect-pg-simple")(session);
const crypto = require("crypto");

// Both secrets must be set (and long enough); otherwise staff areas stay
// closed instead of running insecurely.
// Check that the required authentication secrets are configured.
function authConfigured() {
    return (
        (process.env.ADMIN_SESSION_SECRET || "").length >= 32 &&
        /^[a-f\d]{64}$/i.test(process.env.MFA_ENCRYPTION_KEY || "")
    );
}

// Shared PostgreSQL-backed staff session.
// Cookie settings: httpOnly (JavaScript can't read it), sameSite=lax (helps
// block cross-site requests), secure in production (sent over HTTPS only),
// and an 8-hour lifetime, about one working day.
function createStaffSession(db, sessionStore) {
    return session({
        store: sessionStore || new PgStore({
            conObject: db.client.config.connection,
            schemaName: "srca",
            tableName: "session",
            createTableIfMissing: false
        }),
        name: "srca.staff.sid",
        secret: process.env.ADMIN_SESSION_SECRET,
        resave: false,
        saveUninitialized: false,
        cookie: {
            httpOnly: true,
            sameSite: "lax",
            secure: process.env.NODE_ENV === "production",
            maxAge: 8 * 60 * 60 * 1000,
            path: "/"
        }
    });
}

// Invalidate sessions when passwords or MFA settings change.
// A fingerprint of the password hash and MFA settings, stored in the
// session at sign-in. If an admin resets someone's access, the fingerprint
// changes and every old session for that person stops working.
function credentialVersion(staff) {
    return crypto
        .createHmac("sha256", process.env.ADMIN_SESSION_SECRET)
        .update(JSON.stringify([
            staff.staff_id,
            staff.password_hash,
            staff.mfa_secret,
            staff.mfa_enabled
        ]))
        .digest("hex");
}

// Verify the authenticated staff member.
// Express middleware: lets the request through only for a signed-in, active
// staff member with MFA whose role is in allowedRoles. The database is checked
// on every request, so deactivating someone takes effect immediately.
// api=true answers with JSON (for the field app) instead of a redirect.
function requireStaff(db, allowedRoles, api = false) {
    return async (req, res, next) => {
        res.set("Cache-Control", "no-store");

        const unauthorized = () => {
            if (api) {
                return res.status(401).json({
                    error: "Authentication required"
                });
            }

            return res.redirect(303, "/admin/login");
        };

        try {
            if (!req.session?.staffId) {
                return unauthorized();
            }

            const staff = await db("srca.staff_user as s")
                .join("srca.role as r", "r.role_id", "s.role_id")
                .where({
                    "s.staff_id": req.session.staffId,
                    "s.is_active": true,
                    "s.mfa_enabled": true
                })
                .first(
                    "s.staff_id",
                    "s.first_name",
                    "s.last_name",
                    "s.password_hash",
                    "s.mfa_secret",
                    "s.mfa_enabled",
                    "r.role_name"
                );

            if (
                !staff ||
                !staff.mfa_secret ||
                req.session.credentialVersion !== credentialVersion(staff)
            ) {
                return req.session.destroy(() => unauthorized());
            }

            if (!allowedRoles.includes(staff.role_name)) {
                return res.status(403).send("Access denied.");
            }

            // Never keep password or MFA data on the request object.
            delete staff.password_hash;
            delete staff.mfa_secret;

            req.staff = staff;
            res.locals.staff = staff;

            next();

        } catch (error) {
            next(error);
        }
    };
}

module.exports = {
    authConfigured,
    createStaffSession,
    credentialVersion,
    requireStaff
};