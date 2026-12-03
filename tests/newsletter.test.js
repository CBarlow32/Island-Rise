// Integration test: sending an approved donor update to newsletter subscribers.
// One click queues one email per subscriber; the worker sends them with an
// unsubscribe link; unsubscribing stops anything still waiting.
// Runs against a throwaway schema in the database from .env (nothing in srca is touched).
// No real email is sent: the worker gets a fake mail transport.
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
const { deliverOne } = require("../services/email-outbox");

// An approved update reaches each subscriber once, every email has an
// unsubscribe link, and unsubscribing cancels emails still waiting.
test("approved donor update goes to every subscriber once, with a working unsubscribe link", async () => {
    // Each run uses its own randomly named schema, so the test never touches
    // real data and can't collide with another run.
    const schema = "srca_news_test_" + crypto.randomBytes(6).toString("hex");
    const saved = { key: process.env.MFA_ENCRYPTION_KEY, session: process.env.ADMIN_SESSION_SECRET };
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
            await local("srca.pillar").insert({ pillar_id: 1, pillar_name: "Education", slug: "education" });
            await local("srca.program").insert({ program_id: 1, program_name: "School fees", people_label: "children and youth kept in school" });
            await local("srca.province").insert({ province_id: 1, province_name: "Honiara" });
            await local("srca.project").insert({ project_id: 1, pillar_id: 1, program_id: 1, province_id: 1, project_name: "School fees Honiara" });
            await local("srca.crm_status").insert({ status_id: 1, status_name: "New", sort_order: 1 });
            await local("srca.org_profile").insert({ org_name: "Solomon Rise and Care Association", vision: "v", mission: "m", mailing_address: "PO Box 739, Honiara, Solomon Islands" });
            const [entry] = await local("srca.field_entry").insert({ client_uuid: "c1000000-0000-4000-8000-000000000001", project_id: 1, entry_type: "people_served", entry_date: "2026-11-14", latitude: -9.43, longitude: 159.95, people_served: 977, recorded_by: 4, recorded_at: "2026-11-14 10:00+11", review_status: "approved" }).returning("entry_id");
            const contact = (n, first, optIn) => ({ first_name: first, last_name: "Donor", email: `donor${n}@example.com`, country: "USA", newsletter_opt_in: optIn, status_id: 1 });
            await local("srca.contact").insert([contact(1, "Ana", true), contact(2, "Ben", true), contact(3, "Cal", true), contact(4, "Dee", false)]);

            // An approved update with one linked figure, and a draft that can't be sent
            const [upd] = await local("srca.donor_update").insert({ title: "November 2026", period_start: "2026-11-01", period_end: "2026-11-30", draft_body: "PLACEHOLDER", status: "approved", created_by: 2, approved_by: 2, approved_at: "2026-12-01" }).returning("donor_update_id");
            const updateId = upd.donor_update_id;
            const [fig] = await local("srca.donor_update_figure").insert({ donor_update_id: updateId, figure_label: "Children and youth kept in school", figure_value: 977 }).returning("figure_id");
            await local("srca.donor_update_source").insert({ figure_id: fig.figure_id, entry_id: entry.entry_id });
            await local("srca.donor_update").where({ donor_update_id: updateId }).update({ draft_body: `Because of you, {{fig:${fig.figure_id}}} children stayed in school.` });
            const [draft] = await local("srca.donor_update").insert({ title: "Draft only", period_start: "2026-11-01", period_end: "2026-11-30", draft_body: "x", status: "draft", created_by: 2 }).returning("donor_update_id");

            // Start the real routers on a random local port and send real HTTP
            // requests, the same way a browser would.
            const app = express();
            app.set("view engine", "ejs");
            app.set("views", path.join(__dirname, "../views"));
            app.locals.siteCss = ""; // index.js inlines site.css here; not needed for this test
            app.use(express.urlencoded({ extended: true }));
            const publicRouter = require("../routes/public")({ db: local });
            app.use("/admin", createAdminRouter({ db: local, sessionStore: new session.MemoryStore(), publicRouter }));
            app.use(publicRouter);
            server = await new Promise((resolve, reject) => { const s = app.listen(0, "127.0.0.1", err => err ? reject(err) : resolve(s)); });
            const origin = `http://127.0.0.1:${server.address().port}`;
            const client = () => { let cookie = ""; return async (url, options = {}) => { const r = await fetch(origin + url, { ...options, redirect: "manual", headers: { ...(options.headers || {}), ...(cookie ? { cookie } : {}) } }); const set = r.headers.getSetCookie(); if (set.length) cookie = set[0].split(";")[0]; return { status: r.status, location: r.headers.get("location"), body: await r.text() }; }; };
            const token = html => html.match(/name="_csrf" value="([a-f0-9]+)"/)[1];
            const post = (c, url, body) => c(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
            // Signs in through the real login form (password + authenticator code).
            async function signIn(role) { const c = client(), page = await c("/admin/login"); await post(c, "/admin/login", { _csrf: token(page.body), email: accounts[role].email, password, code: otp.generateSync({ secret: accounts[role].secret }) }); return c; }

            const editor = await signIn("editor");
            const page = await editor(`/admin/donor-updates/${updateId}`);
            assert.match(page.body, /Send to 3 subscribers/, "button shows how many will get it");
            const csrf = token(page.body);

            // Drafts and viewers can't send
            assert.equal((await post(editor, `/admin/donor-updates/${draft.donor_update_id}/send`, { _csrf: csrf })).status, 409);
            const viewer = await signIn("viewer");
            assert.equal((await post(viewer, `/admin/donor-updates/${updateId}/send`, { _csrf: token((await viewer("/admin/donor-updates")).body) })).status, 403);

            // 1. One click queues one email per subscriber (not the person who didn't opt in)
            assert.equal((await post(editor, `/admin/donor-updates/${updateId}/send`, { _csrf: csrf })).status, 303);
            const queue = await local("srca.email_outbox").where({ kind: "newsletter", donor_update_id: updateId }).orderBy("recipient_email");
            assert.deepEqual(queue.map(q => q.recipient_email), ["donor1@example.com", "donor2@example.com", "donor3@example.com"]);
            assert.ok(queue.every(q => q.status === "pending"));
            const sent = await local("srca.donor_update").where({ donor_update_id: updateId }).first();
            assert.equal(sent.status, "sent");
            assert.equal(sent.sent_by, 2);
            assert.ok(await local("srca.audit_log").where({ table_name: "donor_update", record_id: updateId, action: "send" }).first());

            // 2. A second click can't send it twice
            assert.equal((await post(editor, `/admin/donor-updates/${updateId}/send`, { _csrf: csrf })).status, 409);
            assert.equal((await local("srca.email_outbox").where({ kind: "newsletter" }).count("* as n").first()).n, "3");

            // 3. Email activity lists newsletters (they have no inquiry)
            const activity = await editor("/admin/emails");
            assert.equal(activity.status, 200);
            assert.match(activity.body, /Donor update/);

            // 4. Unsubscribe: GET only asks; POST does it and cancels what's still waiting
            const ben = await local("srca.contact").where({ email: "donor2@example.com" }).first();
            const visitor = client();
            const ask = await visitor(`/unsubscribe/${ben.unsubscribe_token}`);
            assert.equal(ask.status, 200, ask.body.slice(0, 600));
            assert.equal((await local("srca.contact").where({ contact_id: ben.contact_id }).first()).newsletter_opt_in, true, "opening the link doesn't unsubscribe (link scanners)");
            const done = await post(visitor, `/unsubscribe/${ben.unsubscribe_token}`, { "List-Unsubscribe": "One-Click" });
            assert.equal(done.status, 200);
            assert.match(done.body, /unsubscribed/);
            assert.equal((await local("srca.contact").where({ contact_id: ben.contact_id }).first()).newsletter_opt_in, false);
            assert.equal((await local("srca.email_outbox").where({ kind: "newsletter", contact_id: ben.contact_id }).first()).status, "cancelled");
            assert.equal((await post(visitor, `/unsubscribe/${crypto.randomUUID()}`, {})).status, 404);

            // 5. Without PUBLIC_BASE_URL nothing goes out with a broken link
            const mails = [];
            const transport = { sendMail: async m => { mails.push(m); } };
            const settings = { from: "updates@srca.example", replyTo: "team@srca.example" };
            assert.equal(await deliverOne(local, transport, settings, {}), true);
            const failed = await local("srca.email_outbox").where({ kind: "newsletter", status: "failed" }).first();
            assert.match(failed.last_error, /PUBLIC_BASE_URL/);
            assert.equal(mails.length, 0);
            await local("srca.email_outbox").where({ email_id: failed.email_id }).update({ status: "pending", attempts: 0, last_error: null, next_attempt_at: local.fn.now() });

            // 6. The worker sends each remaining subscriber a personal email with the real figure and unsubscribe link
            const env = { PUBLIC_BASE_URL: "https://srca.example" };
            while (await deliverOne(local, transport, settings, env)) { /* drain the queue */ }
            assert.equal(mails.length, 2, "Ana and Cal; Ben unsubscribed");
            const ana = await local("srca.contact").where({ email: "donor1@example.com" }).first();
            const toAna = mails.find(m => m.to === "donor1@example.com");
            assert.equal(toAna.subject, "November 2026");
            assert.match(toAna.text, /^Hi Ana,/);
            assert.match(toAna.text, /Because of you, 977 children stayed in school\./);
            assert.match(toAna.text, /PO Box 739, Honiara/);
            assert.ok(toAna.text.includes(`https://srca.example/unsubscribe/${ana.unsubscribe_token}`));
            assert.equal(toAna.list.unsubscribe.url, `https://srca.example/unsubscribe/${ana.unsubscribe_token}`);
            assert.equal(toAna.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
            const statuses = (await local("srca.email_outbox").where({ kind: "newsletter" }).select("status")).map(r => r.status).sort();
            assert.deepEqual(statuses, ["cancelled", "sent", "sent"]);
            const after = await editor(`/admin/donor-updates/${updateId}`);
            assert.match(after.body, /<dt>Sent<\/dt><dd>2<\/dd>/);

            throw new Error("rollback");
        }).catch(error => { if (error.message !== "rollback") throw error; });
    // Always clean up, even if a check failed: stop the server, drop the
    // test schema and restore the settings changed above.
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        await testDb.raw("DROP SCHEMA IF EXISTS ?? CASCADE", [schema]);
        await testDb.destroy(); await baseDb.destroy();
        process.env.MFA_ENCRYPTION_KEY = saved.key; process.env.ADMIN_SESSION_SECRET = saved.session;
    }
});
