// Integration test: field entry review queue.
// Card "done when": approving an entry changes the public number; rejected entries don't count.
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

test("approving a field entry changes the public results; rejected entries never count", async () => {
    const schema = "srca_review_test_" + crypto.randomBytes(6).toString("hex");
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
            await trx.raw(ddl.slice(ddl.indexOf("CREATE TABLE role ("), ddl.indexOf("INSERT INTO role ")));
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
            await local("srca.pillar").insert([{ pillar_id: 1, pillar_name: "Education", slug: "education" }, { pillar_id: 2, pillar_name: "Clean water and shelter", slug: "basic-needs" }]);
            await local("srca.program").insert({ program_id: 1, program_name: "WASH stations", people_label: "people with clean water", unit_label: "WASH stations built" });
            await local("srca.province").insert({ province_id: 1, province_name: "Guadalcanal" });
            await local("srca.project").insert({ project_id: 1, pillar_id: 2, program_id: 1, province_id: 1, project_name: "WASH Guadalcanal", latitude: -9.53, longitude: 160.15 });
            const entry = (n, status, people, date) => ({ client_uuid: `a1000000-0000-4000-8000-00000000000${n}`, project_id: 1, entry_type: "people_served", entry_date: date, latitude: -9.53, longitude: 160.15, people_served: people, units_completed: 1, note: `Entry ${n}`, recorded_by: 4, recorded_at: date + " 12:00+11", review_status: status });
            const [base] = await local("srca.field_entry").insert(entry(1, "approved", 100, "2026-11-01")).returning("entry_id");
            const [burnsCreek] = await local("srca.field_entry").insert(entry(2, "pending", 14, "2026-11-28")).returning("entry_id");
            const [duplicate] = await local("srca.field_entry").insert(entry(3, "pending", 30, "2026-11-29")).returning("entry_id");

            // Stand-in for the public router: records when the admin asks it to refresh its as-of cache.
            const publicRouter = express.Router();
            let cacheCleared = 0;
            publicRouter.clearResultsCache = () => { cacheCleared++; };
            const app = express();
            app.set("view engine", "ejs");
            app.set("views", path.join(__dirname, "../views"));
            app.use(express.urlencoded({ extended: true }));
            app.use("/admin", createAdminRouter({ db: local, sessionStore: new session.MemoryStore(), publicRouter }));
            server = await new Promise((resolve, reject) => { const s = app.listen(0, "127.0.0.1", err => err ? reject(err) : resolve(s)); });
            const origin = `http://127.0.0.1:${server.address().port}`;
            const client = () => { let cookie = ""; return async (url, options = {}) => { const r = await fetch(origin + url, { ...options, redirect: "manual", headers: { ...(options.headers || {}), ...(cookie ? { cookie } : {}) } }); const set = r.headers.getSetCookie(); if (set.length) cookie = set[0].split(";")[0]; return { status: r.status, location: r.headers.get("location"), body: await r.text() }; }; };
            const token = html => html.match(/name="_csrf" value="([a-f0-9]+)"/)[1];
            const post = (c, url, body) => c(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
            async function signIn(role) { const c = client(), page = await c("/admin/login"); await post(c, "/admin/login", { _csrf: token(page.body), email: accounts[role].email, password, code: otp.generateSync({ secret: accounts[role].secret }) }); return c; }

            const publicWater = async () => { const r = await local("srca.v_public_results").where({ pillar_name: "Clean water and shelter" }).first(); return { people: Number(r.people_served), asOf: r.as_of_date && new Date(r.as_of_date).toISOString().slice(0, 10) }; };
            const homeHeadline = async () => Number((await local("srca.v_headline_results").where({ program_name: "WASH stations" }).first()).people_served);
            const mapPins = async () => (await local("srca.v_impact_map").select("entry_id")).map(r => r.entry_id).sort((a, b) => a - b);
            const review = (c, id, body) => post(c, `/admin/entries/${id}/review`, body);

            assert.deepEqual(await publicWater(), { people: 100, asOf: "2026-11-01" }, "pending entries do not count yet");

            const editor = await signIn("editor");
            const dashboard = await editor("/admin");
            assert.match(dashboard.body, /2 field entries are waiting for review/, "dashboard flags the queue");
            const queue = await editor("/admin/entries");
            assert.equal(queue.status, 200);
            assert.match(queue.body, /Waiting for review <span>2<\/span>/);
            assert.match(queue.body, /Approving adds <strong>14<\/strong> to Clean water and shelter/);
            assert.doesNotMatch(queue.body, /Entry 1</, "approved entry is not in the pending list");
            const csrf = token(queue.body);

            // Approve: the public number goes up and the as-of date moves.
            assert.equal((await review(editor, burnsCreek.entry_id, { _csrf: csrf, decision: "approve", expected_status: "pending" })).status, 303);
            assert.deepEqual(await publicWater(), { people: 114, asOf: "2026-11-28" }, "approval changes the public number and as-of date");
            assert.equal(await homeHeadline(), 114, "home headline view agrees");
            assert.deepEqual(await mapPins(), [base.entry_id, burnsCreek.entry_id], "approved entry appears on the impact map");
            assert.equal(cacheCleared, 1, "public as-of cache refreshed");
            const approved = await local("srca.field_entry").where({ entry_id: burnsCreek.entry_id }).first();
            assert.equal(approved.review_status, "approved"); assert.equal(approved.reviewed_by, 2); assert.ok(approved.reviewed_at);
            const log = await local("srca.audit_log").where({ table_name: "field_entry", record_id: burnsCreek.entry_id }).first();
            assert.equal(log.action, "approve"); assert.deepEqual(log.details, { from: "pending", to: "approved" });
            assert.match((await editor("/admin/entries")).body, /Entry #\d+ approved\.<\/strong> It now counts/, "confirmation shown once");

            // Reject: a reason is required, and the entry never counts.
            assert.equal((await review(editor, duplicate.entry_id, { _csrf: csrf, decision: "reject", expected_status: "pending" })).status, 400, "reason required");
            assert.equal((await review(editor, duplicate.entry_id, { _csrf: csrf, decision: "reject", expected_status: "pending", review_comment: "Duplicate of Burns Creek entry" })).status, 303);
            assert.equal((await publicWater()).people, 114, "rejected entry does not count");
            assert.deepEqual(await mapPins(), [base.entry_id, burnsCreek.entry_id], "rejected entry is not on the map");
            assert.deepEqual((await local("srca.audit_log").where({ record_id: duplicate.entry_id, table_name: "field_entry" }).first()).details, { from: "pending", to: "rejected", reason: "Duplicate of Burns Creek entry" });

            // A second reviewer acting on a stale page is told, not silently overwritten.
            assert.equal((await review(editor, duplicate.entry_id, { _csrf: csrf, decision: "approve", expected_status: "pending" })).status, 409);
            assert.equal((await local("srca.field_entry").where({ entry_id: duplicate.entry_id }).first()).review_status, "rejected");

            const rejectedTab = await editor("/admin/entries?status=rejected");
            assert.match(rejectedTab.body, /Duplicate of Burns Creek entry/);
            assert.match(rejectedTab.body, /Approve instead/);
            assert.match((await editor("/admin/entries")).body, /No entries are waiting for review/);

            // Withdrawing an approval takes the number back out.
            assert.equal((await review(editor, burnsCreek.entry_id, { _csrf: csrf, decision: "reject", expected_status: "approved", review_comment: "Count was wrong" })).status, 303);
            assert.deepEqual(await publicWater(), { people: 100, asOf: "2026-11-01" });

            assert.equal((await review(editor, base.entry_id, { _csrf: csrf, decision: "publish", expected_status: "approved" })).status, 400, "unknown decision rejected");
            assert.equal((await review(editor, 99999, { _csrf: csrf, decision: "approve", expected_status: "pending" })).status, 404);

            // Viewers can see the queue but cannot decide.
            const viewer = await signIn("viewer");
            const viewerPage = await viewer("/admin/entries?status=approved");
            assert.equal(viewerPage.status, 200);
            assert.doesNotMatch(viewerPage.body, /Withdraw approval/);
            assert.equal((await review(viewer, base.entry_id, { _csrf: token(viewerPage.body), decision: "reject", expected_status: "approved", review_comment: "x" })).status, 403);
            assert.equal((await publicWater()).people, 100);
            throw new Error("rollback");
        }).catch(error => { if (error.message !== "rollback") throw error; });
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        await testDb.raw("DROP SCHEMA IF EXISTS ?? CASCADE", [schema]);
        await testDb.destroy(); await baseDb.destroy();
        process.env.MFA_ENCRYPTION_KEY = originalKey; process.env.ADMIN_SESSION_SECRET = originalSession;
    }
});
