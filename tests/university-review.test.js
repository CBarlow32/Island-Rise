// Integration test for the University project board, from the public
// application form through rubric scoring, the team decision, milestone
// reports and a single audited funding release.
// Runs in a throwaway database schema that is rolled back at the end.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const express = require("express");
const session = require("express-session");
const knex = require("knex");
const baseDb = require("../db");
const { bcrypt, otp, encryptSecret } = require("../services/admin-security");
const createAdminRouter = require("../routes/admin");

// Full reviewer workflow, including the rules that stop double releases and
// decisions made on scores the reviewer never saw.
test("university grant review from rubric scoring through a single audited release", async () => {
    // Each run uses its own randomly named schema, so the test never touches
    // real data and can't collide with another run.
    const schema = "university_test_" + crypto.randomBytes(8).toString("hex");
    const db = knex({ client: "pg", connection: baseDb.client.config.connection,
        wrapIdentifier(value, original) { return original(value === "srca" ? schema : value); } });
    const ddl = fs.readFileSync(path.join(__dirname, "../database/srca_schema.sql"), "utf8");
    const oldSecrets = [process.env.MFA_ENCRYPTION_KEY, process.env.ADMIN_SESSION_SECRET];
    process.env.MFA_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");
    process.env.ADMIN_SESSION_SECRET = crypto.randomBytes(32).toString("hex");
    let server;
    try {
        await db.transaction(async trx => {
            await trx.raw("CREATE SCHEMA ??", [schema]);
            await trx.raw("SET LOCAL search_path TO ??, public", [schema]);
            // Build the real tables from database/srca_schema.sql (definitions only,
            // no sample data), so the test checks the same schema the app uses.
            await trx.raw(ddl.slice(ddl.indexOf("CREATE TABLE role ("), ddl.indexOf("INSERT INTO role ")));
            const roles = ["admin", "editor", "viewer"];
            const secret = otp.generateSecret();
            const password = "University review test password";
            const hash = await bcrypt.hash(password, 4);
            for (const [i, role] of roles.entries()) {
                await trx("srca.role").insert({role_id: i + 1, role_name: role});
                await trx("srca.staff_user").insert({staff_id: i + 1, role_id: i + 1, first_name: "Test", last_name: role,
                    email: role + "@unit.invalid", password_hash: hash, mfa_enabled: true, mfa_secret: encryptSecret(secret)});
            }
            await trx("srca.pillar").insert({ pillar_name: "Education", slug: "education" });
            await trx("srca.crm_status").insert({ status_name: "New", sort_order: 1 });
            await trx("srca.contact").insert({ first_name: "Lead", last_name: "Student", email: "lead@unit.invalid", country: "US", status_id: 1 });
            await trx("srca.university_problem").insert({ pillar_id: 1, title: "School project", description: "Build a library." });
            await trx("srca.inquiry_type").insert({ type_name: "university" });
            await trx("srca.support_type").insert({ support_name: "Student projects" });
            await trx("srca.rubric_criterion").insert([{ criterion_name: "Fit", max_points: 10 }, { criterion_name: "Impact", max_points: 5 }]);
            // Start the real routers on a random local port and send real HTTP
            // requests, the same way a browser would.
            const app = express();
            app.set("view engine", "ejs");
            app.set("views", path.join(__dirname, "../views"));
            app.use(express.urlencoded({extended: true}));
            const triaged = [];
            const publicRouter = require("../routes/public")({ db: trx, triageInBackground: id => triaged.push(id) });
            app.use("/admin", createAdminRouter({ db: trx, publicRouter, sessionStore: new session.MemoryStore() }));
            app.use(publicRouter);
            server = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
            const origin = "http://127.0.0.1:" + server.address().port;
            // The same lead sends a general inquiry and applies twice. Only applications enter review.
            const form = { first_name: "Lead", last_name: "Student", email: "LEAD@unit.invalid", country: "Canada",
                university_program: "Information Systems", university: "Test University", consent_to_contact: "yes",
                team_size: "3", approach: "We will build and pilot an offline library with the partner schools." };
            // Sends a public form the way a browser would.
            async function submit(path, body) {
                const response = await fetch(origin + path, { method: "POST", redirect: "manual", body: new URLSearchParams(body) });
                assert.equal(response.status, 303, await response.text());
            }
            await submit("/contact", { ...form, inquiry_type: "university", organization: form.university,
                pillars: "1", supports: "1", message: "Please tell us about university partnerships." });
            for (const team_name of ["Library team", "Second team"]) {
                await submit("/university-projects/1/apply", { ...form, team_name });
            }
            const applications = await trx("srca.team_application").orderBy("application_id");
            assert.deepEqual(applications.map(a => [a.contact_id, a.inquiry_id]), [[1,2],[1,3]]);
            assert.deepEqual(triaged, [1,2,3]);
            const jobs = await trx("srca.email_outbox").where({ inquiry_id: 2 }).orderBy("kind");
            assert.deepEqual(jobs.map(j => j.kind), ["acknowledgment","owner_notice"]);
            const detail = "/admin/university/1";
            const csrfOf = html => html.match(/name="_csrf" value="([^"]+)"/)[1];
            // Signs in as one role and returns a helper for that person's requests.
            async function login(role) {
                let cookie = "";
                async function request(url, body) {
                    const res = await fetch(origin + url, { method: body ? "POST" : "GET", redirect: "manual",
                        headers: { cookie }, body: body && new URLSearchParams(body) });
                    const set = res.headers.getSetCookie();
                    if (set.length) cookie = set[0].split(";")[0];
                    return { status: res.status, html: await res.text() };
                }
                const loginUrl = "/admin/login";
                assert.equal((await request(loginUrl, { _csrf: csrfOf((await request(loginUrl)).html),
                    email: role + "@unit.invalid", password, code: otp.generateSync({secret}) })).status, 303);
                const csrf = csrfOf((await request(detail)).html);
                return { get: request, post: (suffix, body) => request(detail + suffix, { _csrf: csrf, ...body }) };
            }
            const editor = await login("editor");
            const admin = await login("admin");
            const viewer = await login("viewer");
            assert.match((await viewer.get("/admin/university?status=submitted")).html, /Library team/);
            assert.doesNotMatch((await viewer.get(detail)).html, /Save my scores/);
            assert.equal((await viewer.post("/scores", {})).status, 403);
            assert.equal((await editor.post("/scores", { _csrf: "" })).status, 403);

            async function version(actor, action) {
                const page = await actor.get(detail);
                assert.equal(page.status, 200);
                const form = page.html.split('action="' + detail + '/' + action + '"')[1].split("</form>")[0];
                return form.match(/name="version" value="([^"]+)"/)[1];
            }
            const decision = await version(editor, "decision");
            assert.equal((await editor.post("/decision", { decision: "approved", version: decision })).status, 409);
            for (const actor of [editor, admin]) {
                const card = await version(actor, "scores");
                assert.equal((await actor.post("/scores", { version: card, points_1: "11", points_2: "3" })).status, 400);
                assert.equal((await actor.post("/scores", { version: card, points_1: "9", points_2: "0" })).status, 303);
            }
            assert.equal((await trx("srca.application_score")).length, 4);
            assert.equal((await editor.post("/decision", { decision: "approved", version: decision })).status, 409);
            assert.equal((await editor.post("/decision", { decision: "approved", version: await version(editor, "decision") })).status, 303);
            const crm = await editor.get("/admin/contacts/1");
            assert.equal(crm.status, 200);
            assert.ok(crm.html.includes('href="/admin/university/1">Review application for Library team</a> · approved'));
            assert.ok((await editor.get(detail)).html.includes('href="/admin/contacts/1#inquiry-2"'));
            assert.equal((await trx("srca.inquiry").where({ inquiry_id: 2 }).first()).first_response_at, null);
            const response = await editor.get("/admin/inquiries/2/responded", { _csrf: csrfOf(crm.html) });
            assert.equal(response.status, 303);
            assert.match((await editor.get(detail)).html, /Staff response recorded/);
            assert.match((await editor.get("/admin/university/2")).html, /Awaiting staff response/);
            const [legacy] = await trx("srca.team_application").insert({
                contact_id: 1, problem_id: 1, team_name: "Earlier application", proposal: "Archived proposal"
            }).returning("application_id");
            const legacyPath = "/admin/university/" + legacy.application_id;
            const linkPath = legacyPath + "/link-inquiry";
            const legacyPage = await editor.get(legacyPath);
            assert.match(legacyPage.html, /Link an existing inquiry/);
            assert.doesNotMatch((await viewer.get(legacyPath)).html, /Link an existing inquiry/);
            assert.equal((await viewer.get(linkPath, { _csrf: csrfOf((await viewer.get(legacyPath)).html), inquiry_id: "1" })).status, 403);
            const legacyCsrf = csrfOf(legacyPage.html);
            assert.equal((await editor.get(linkPath, { _csrf: legacyCsrf, inquiry_id: "2" })).status, 409);
            assert.equal((await editor.get(linkPath, { _csrf: legacyCsrf, inquiry_id: "1" })).status, 303);
            assert.match((await editor.get(legacyPath)).html, /Open CRM inquiry #1/);
            const milestone = { title: "Prototype", due_date: "2027-06-01", amount: "500.25", count: "0" };
            assert.equal((await editor.post("/milestones", milestone)).status, 303);
            assert.equal((await editor.post("/milestones", milestone)).status, 409);
            const update = (action, revision, data = {}) => editor.post("/milestones/1", { action, version: String(revision), ...data });
            assert.equal((await update("record_release", 0, { release_date: "2026-01-01" })).status, 409);
            assert.equal((await update("save_report", 0, { report: "Prototype delivered." })).status, 303);
            assert.equal((await update("request_changes", 1, { feedback: "Include the pilot results." })).status, 303);
            assert.equal((await update("approve_report", 1)).status, 409);
            assert.equal((await update("approve_report", 2)).status, 409);
            assert.equal((await update("save_report", 2, { report: "Prototype delivered. Pilot results attached." })).status, 303);
            assert.equal((await update("approve_report", 3)).status, 303);
            assert.equal((await update("record_release", 4, { release_date: "2999-01-01" })).status, 400);
            assert.equal((await update("record_release", 4, { release_date: "2026-01-01" })).status, 303);
            assert.equal((await update("record_release", 4, { release_date: "2026-01-01" })).status, 409);
            const page = await viewer.get(detail);
            assert.match(page.html, /Funding released/);
            assert.match(page.html, /500\.25/);
            assert.match(page.html, /Recorded by Test editor/);
            const logs = await trx("srca.audit_log").where({ action: "record_release" });
            assert.equal(logs.length, 1);
            assert.equal(logs[0].staff_id, 2);
            // Roll back so nothing from this test is kept.
            await trx.rollback();
        });
    // Always clean up, even if a check failed: stop the server, drop the
    // test schema and restore the settings changed above.
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        await db.destroy();
        await baseDb.destroy();
        for (const [i,key] of ["MFA_ENCRYPTION_KEY","ADMIN_SESSION_SECRET"].entries()) {
            if (oldSecrets[i] === undefined) delete process.env[key];
            else process.env[key] = oldSecrets[i];
        }
    }
});
