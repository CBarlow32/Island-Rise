// Integration test: audit log viewer (admins only, read-only, filterable).
// Runs against a throwaway schema in the database from .env (nothing in srca is touched).
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");
const session = require("express-session");
const knex = require("knex");
const baseDb = require("../db");
const { encryptSecret, bcrypt, otp } = require("../services/admin-security");
const createAdminRouter = require("../routes/admin");

// Signs in as each role and checks that only admins can open /admin/audit,
// that filters work, and that the page has no way to change log rows.
test("admins can read and filter the audit log; other roles cannot", async () => {
    // Each run uses its own randomly named schema, so the test never touches
    // real data and can't collide with another run.
    const schema = "srca_audit_test_" + crypto.randomBytes(6).toString("hex");
    const originalKey = process.env.MFA_ENCRYPTION_KEY;
    const originalSession = process.env.ADMIN_SESSION_SECRET;
    process.env.MFA_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");
    process.env.ADMIN_SESSION_SECRET = crypto.randomBytes(32).toString("hex");
    const testDb = knex({ client: "pg", connection: baseDb.client.config.connection, pool: { min: 0, max: 2 }, wrapIdentifier(value, original) { return original(value === "srca" ? schema : value); } });
    const ddl = fs.readFileSync(path.join(__dirname, "../database/srca_schema.sql"), "utf8");
    let server;
    try {
        await testDb.transaction(async trx => {
            await trx.raw("CREATE SCHEMA ??", [schema]);
            await trx.raw("SET LOCAL search_path TO ??, public", [schema]);
            // Build the real tables from database/srca_schema.sql (definitions only,
            // no sample data), so the test checks the same schema the app uses.
            await trx.raw(ddl.slice(ddl.indexOf("CREATE TABLE role ("), ddl.indexOf("INSERT INTO role ")));
            // Point the app's "srca.table" queries at the test schema, so the
            // routes and services run unchanged.
            const mapDb = connection => {
                const mapped = table => connection(table);
                mapped.raw = (sql, ...bindings) => connection.raw(sql.replaceAll("srca.", schema + "."), ...bindings);
                mapped.fn = connection.fn;
                mapped.transaction = callback => connection.transaction(child => callback(mapDb(child)));
                return mapped;
            };
            const local = mapDb(trx);
            await local("srca.role").insert([{ role_id: 1, role_name: "admin" }, { role_id: 2, role_name: "editor" }, { role_id: 3, role_name: "viewer" }, { role_id: 4, role_name: "field" }]);
            const password = "Integration test password 123!";
            const passwordHash = await bcrypt.hash(password, 12);
            const accounts = {};
            for (const [index, role] of ["admin", "editor", "viewer", "field"].entries()) {
                const secret = otp.generateSecret();
                accounts[role] = { secret, email: role + "@unit.invalid" };
                await local("srca.staff_user").insert({ staff_id: index + 1, role_id: index + 1, first_name: "Test", last_name: role, email: accounts[role].email, password_hash: passwordHash, mfa_secret: encryptSecret(secret), mfa_enabled: true, is_active: true });
            }
            // Realistic history: an export, a review decision, a role change, and a hostile string in details.
            await local("srca.audit_log").insert([
                { staff_id: 1, action: "export", table_name: "contact", record_id: null, details: JSON.stringify({ rows: 42 }), created_at: "2026-11-30T15:00:00Z" },
                { staff_id: 2, action: "approve", table_name: "field_entry", record_id: 17, details: JSON.stringify({ from: "pending", to: "approved" }), created_at: "2026-12-01T18:00:00Z" },
                { staff_id: 1, action: "update", table_name: "staff_user", record_id: 3, details: JSON.stringify({ role: { from: "viewer", to: "editor" } }), created_at: "2026-12-02T09:00:00Z" },
                { staff_id: 2, action: "update", table_name: "contact", record_id: 5, details: JSON.stringify({ note: "<script>alert(1)</script>" }), created_at: "2026-12-02T10:00:00Z" }
            ]);
            for (let i = 0; i < 55; i++) await local("srca.audit_log").insert({ staff_id: 2, action: "publish", table_name: "page_version", record_id: i + 1, details: JSON.stringify({}), created_at: "2026-11-01T00:00:00Z" });

            // Start the real routers on a random local port and send real HTTP
            // requests, the same way a browser would.
            const app = express();
            app.set("view engine", "ejs");
            app.set("views", path.join(__dirname, "../views"));
            app.use(express.urlencoded({ extended: true }));
            app.use("/admin", createAdminRouter({ db: local, sessionStore: new session.MemoryStore(), publicRouter: express.Router() }));
            server = await new Promise((resolve, reject) => { const s = app.listen(0, "127.0.0.1", err => err ? reject(err) : resolve(s)); });
            const origin = `http://127.0.0.1:${server.address().port}`;
            const client = () => { let cookie = ""; return async (url, options = {}) => { const r = await fetch(origin + url, { ...options, redirect: "manual", headers: { ...(options.headers || {}), ...(cookie ? { cookie } : {}) } }); const set = r.headers.getSetCookie(); if (set.length) cookie = set[0].split(";")[0]; return { status: r.status, body: await r.text() }; }; };
            const token = html => html.match(/name="_csrf" value="([a-f0-9]+)"/)[1];
            const post = (c, url, body) => c(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
            // A one-time code can roll over to the next 30-second window mid-login; retry once with a fresh code.
            // Signs in through the real login form (password + authenticator code).
            async function signIn(role) {
                for (let attempt = 0; attempt < 2; attempt++) {
                    const c = client(), page = await c("/admin/login");
                    await post(c, "/admin/login", { _csrf: token(page.body), email: accounts[role].email, password, code: otp.generateSync({ secret: accounts[role].secret }) });
                    if ((await c("/admin")).status === 200) return c;
                    await new Promise(resolve => setTimeout(resolve, 1500));
                }
                throw new Error("could not sign in as " + role);
            }
            const rowsOn = html => (html.match(/<tr>/g) || []).length - 1; // minus the header row

            const admin = await signIn("admin");
            const all = await admin("/admin/audit");
            assert.equal(all.status, 200);
            assert.match(all.body, /59 events/);
            assert.match(all.body, /page 1 of 2/);
            assert.equal(rowsOn(all.body), 50, "50 per page");
            assert.match(all.body, /href="\/admin\/audit"[^>]*>Audit log<\/a>/, "sidebar link for admins");
            assert.match(all.body, /viewer → editor/, "nested from/to rendered readably");
            assert.match(all.body, /<a href="\/admin\/staff">Staff account #3<\/a>/, "record links to its admin page");
            assert.doesNotMatch(all.body, /<script>alert/, "details are escaped");
            assert.match(all.body, /&lt;script&gt;/);
            const newest = all.body.indexOf("Contact #5"), older = all.body.indexOf("Staff account #3");
            assert.ok(newest > -1 && newest < older, "newest first");
            assert.match(all.body, /Older →/);

            const second = await admin("/admin/audit?page=2");
            assert.equal(rowsOn(second.body), 9);
            assert.match(second.body, /← Newer/);

            const exports = await admin("/admin/audit?action=export");
            assert.match(exports.body, /1 event</);
            assert.match(exports.body, /rows:<\/span> 42/);
            const byEditor = await admin("/admin/audit?staff=2&area=field_entry");
            assert.match(byEditor.body, /1 event</);
            assert.match(byEditor.body, /pending → approved/);
            assert.match(byEditor.body, /href="\/admin\/entries\?status=approved#entry-17"/, "links straight to the entry");
            const dated = await admin("/admin/audit?from=2026-12-02&to=2026-12-02");
            assert.match(dated.body, /2 events/, "date range is inclusive whole days");
            const junk = await admin("/admin/audit?action=drop%20table&staff=abc&from=not-a-date&page=-1");
            assert.equal(junk.status, 200, "bad filter values are ignored, not errors");
            assert.match(junk.body, /59 events/);

            // Read-only: there are no write routes.
            assert.equal((await post(admin, "/admin/audit", { _csrf: token(all.body) })).status, 404);

            for (const role of ["editor", "viewer"]) {
                const c = await signIn(role);
                assert.equal((await c("/admin/audit")).status, 403, role + " cannot open the audit log");
                assert.doesNotMatch((await c("/admin")).body, /href="\/admin\/audit"/, role + " sees no link");
            }
            throw new Error("rollback");
        }).catch(error => { if (error.message !== "rollback") throw error; });
    // Always clean up, even if a check failed: stop the server, drop the
    // test schema and restore the settings changed above.
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        await testDb.raw("DROP SCHEMA IF EXISTS ?? CASCADE", [schema]);
        await testDb.destroy(); await baseDb.destroy();
        process.env.MFA_ENCRYPTION_KEY = originalKey; process.env.ADMIN_SESSION_SECRET = originalSession;
    }
});
