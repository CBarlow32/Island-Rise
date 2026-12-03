// Integration test: staff review of AI triage on the contact page, and the override log.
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

// Staff accept or change the AI's triage suggestions, and every change is
// written to the override log used to measure AI accuracy.
test("staff can accept or change AI triage, and every change is logged", async () => {
    // Each run uses its own randomly named schema, so the test never touches
    // real data and can't collide with another run.
    const schema = "srca_triage_test_" + crypto.randomBytes(6).toString("hex");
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
            await local("srca.role").insert([{ role_id: 1, role_name: "admin" }, { role_id: 2, role_name: "editor" }, { role_id: 3, role_name: "viewer" }]);
            await local("srca.crm_status").insert({ status_id: 1, status_name: "New", sort_order: 1 });
            await local("srca.inquiry_type").insert([{ inquiry_type_id: 1, type_name: "donor" }, { inquiry_type_id: 3, type_name: "university" }]);
            await local("srca.pillar").insert([{ pillar_id: 1, pillar_name: "Education", slug: "education" }, { pillar_id: 2, pillar_name: "Clean water and shelter", slug: "basic-needs" }]);
            const password = "Integration test password 123!";
            const passwordHash = await bcrypt.hash(password, 12);
            const accounts = {};
            for (const [index, role] of ["admin", "editor", "viewer"].entries()) {
                const secret = otp.generateSecret();
                accounts[role] = { secret, email: role + "@unit.invalid" };
                await local("srca.staff_user").insert({ staff_id: index + 1, role_id: index + 1, first_name: "Test", last_name: role, email: accounts[role].email, password_hash: passwordHash, mfa_secret: encryptSecret(secret), mfa_enabled: true, is_active: true });
            }
            // One contact with one AI-triaged inquiry, and one inquiry the AI has not triaged.
            const [contact] = await local("srca.contact").insert({ first_name: "Olivia", last_name: "Park", email: "olivia@unit.invalid", country: "USA", status_id: 1 }).returning("contact_id");
            const [inquiry] = await local("srca.inquiry").insert({ contact_id: contact.contact_id, inquiry_type_id: 1, message: "Our students want to help", consent_to_contact: true, source_page: "/get-involved" }).returning("inquiry_id");
            const [untriaged] = await local("srca.inquiry").insert({ contact_id: contact.contact_id, inquiry_type_id: 1, message: "Second message", consent_to_contact: true, source_page: "/contact" }).returning("inquiry_id");
            const [triage] = await local("srca.ai_triage").insert({ inquiry_id: inquiry.inquiry_id, suggested_type_id: 3, suggested_pillar_id: 2, suggested_owner_id: 1, suggested_value: "high", spam_score: 0.1, draft_reply: "Hi Olivia", model_name: "test" }).returning("triage_id");

            // Start the real routers on a random local port and send real HTTP
            // requests, the same way a browser would.
            const app = express();
            app.set("view engine", "ejs");
            app.set("views", path.join(__dirname, "../views"));
            app.use(express.urlencoded({ extended: true }));
            app.use("/admin", createAdminRouter({ db: local, sessionStore: new session.MemoryStore(), publicRouter: express.Router() }));
            server = await new Promise((resolve, reject) => { const s = app.listen(0, "127.0.0.1", err => err ? reject(err) : resolve(s)); });
            const origin = `http://127.0.0.1:${server.address().port}`;
            const client = () => { let cookie = ""; return async (url, options = {}) => { const r = await fetch(origin + url, { ...options, redirect: "manual", headers: { ...(options.headers || {}), ...(cookie ? { cookie } : {}) } }); const set = r.headers.getSetCookie(); if (set.length) cookie = set[0].split(";")[0]; return { status: r.status, location: r.headers.get("location"), body: await r.text() }; }; };
            const token = html => html.match(/name="_csrf" value="([a-f0-9]+)"/)[1];
            const post = (c, url, body) => c(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
            // Signs in through the real login form (password + authenticator code).
            async function signIn(role) { const c = client(), page = await c("/admin/login"); await post(c, "/admin/login", { _csrf: token(page.body), email: accounts[role].email, password, code: otp.generateSync({ secret: accounts[role].secret }) }); return c; }

            const contactUrl = `/admin/contacts/${contact.contact_id}`;
            const triageUrl = `/admin/inquiries/${inquiry.inquiry_id}/triage`;
            const overrides = () => local("srca.ai_triage_override").where({ triage_id: triage.triage_id }).orderBy("override_id");
            const editor = await signIn("editor");
            const page = await editor(contactUrl);
            assert.equal(page.status, 200, "contact page renders");
            assert.match(page.body, /Review AI triage/);
            assert.match(page.body, /AI: university/);
            assert.match(page.body, /AI triage not available yet/, "untriaged inquiry shows a message");
            const csrf = token(page.body);
            // Starting choices = current state (type donor from the form, AI pillar/value, no owner, not spam).
            const base = { _csrf: csrf, inquiry_type_id: 1, pillar_id: 2, owner_staff_id: "", value: "high", spam: "not spam" };

            assert.equal((await post(editor, triageUrl, base)).status, 303, "saving with no changes works");
            assert.equal((await overrides()).length, 0, "no changes means nothing logged");

            assert.equal((await post(editor, triageUrl, { ...base, pillar_id: 1, value: "low" })).status, 303);
            let rows = await overrides();
            assert.deepEqual(rows.map(r => [r.field_name, r.ai_value, r.staff_value, r.overridden_by]), [["pillar", "Clean water and shelter", "Education", 2], ["value", "high", "low", 2]]);
            let t = await local("srca.ai_triage").where({ triage_id: triage.triage_id }).first();
            assert.equal(t.was_overridden, true); assert.equal(t.overridden_by, 2);
            assert.equal(Number((await local("srca.inquiry_pillar").where({ inquiry_id: inquiry.inquiry_id, pillar_id: 1 }).count("* as n").first()).n), 1);
            assert.equal(Number((await local("srca.audit_log").where({ table_name: "ai_triage" }).count("* as n").first()).n), 1, "change is in the audit log");

            assert.equal((await post(editor, triageUrl, { ...base, pillar_id: 1, value: "low" })).status, 303);
            assert.equal((await overrides()).length, 2, "saving the same choices again logs nothing new");

            await post(editor, triageUrl, { ...base, inquiry_type_id: 3, pillar_id: 1, value: "low", spam: "spam", owner_staff_id: 2 });
            rows = await overrides();
            assert.deepEqual(rows.slice(2).map(r => [r.field_name, r.ai_value, r.staff_value]), [["type", "university", "university"], ["owner", "Test admin", "Test editor"], ["spam", "not spam", "spam"]]);
            const inq = await local("srca.inquiry").where({ inquiry_id: inquiry.inquiry_id }).first();
            assert.equal(inq.inquiry_type_id, 3); assert.equal(inq.is_spam, true);
            assert.equal((await local("srca.contact").where({ contact_id: contact.contact_id }).first()).owner_staff_id, 2, "owner applied to the contact");

            // Staff end up agreeing with the AI on everything: still logged, but no longer an override.
            await post(editor, triageUrl, { ...base, inquiry_type_id: 3, pillar_id: 2, value: "high", spam: "not spam", owner_staff_id: 1 });
            t = await local("srca.ai_triage").where({ triage_id: triage.triage_id }).first();
            assert.equal(t.was_overridden, false); assert.equal(t.overridden_by, null);
            assert.equal((await overrides()).length, 9);
            assert.match((await editor(contactUrl)).body, /CHANGE LOG/);

            assert.equal((await post(editor, triageUrl, { ...base, value: "huge" })).status, 400, "invalid value rejected");
            assert.equal((await post(editor, `/admin/inquiries/${untriaged.inquiry_id}/triage`, base)).status, 409, "inquiry without AI triage rejected");
            const viewer = await signIn("viewer");
            const viewerPage = await viewer(contactUrl);
            assert.doesNotMatch(viewerPage.body, /Save triage decisions/, "viewer sees read-only triage");
            assert.equal((await post(viewer, triageUrl, { ...base, _csrf: token(viewerPage.body) })).status, 403, "viewer cannot change triage");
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
