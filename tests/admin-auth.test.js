// Integration test against an isolated PostgreSQL schema, rolled back at the end.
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
const createPublicRouter = require("../routes/public");
const pageDefinitions = require("../services/page-content").definitions;

// Covers the staff security rules end to end: MFA sign-in, a replayed code
// being refused, sessions ending after a password/MFA change, CSRF checks,
// and what admin, editor and viewer may each do.
test("MFA login, session invalidation, CSRF and staff role permissions", async () => {
    // Each run uses its own randomly named schema, so the test never touches
    // real data and can't collide with another run.
    const schema = "srca_auth_test_" + crypto.randomBytes(6).toString("hex");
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
            await local("srca.crm_status").insert({ status_id: 1, status_name: "New", sort_order: 1 });
            await local("srca.inquiry_type").insert({ inquiry_type_id: 1, type_name: "donor" });
            await local("srca.page").insert([{ slug: "home", title: "Home" }, { slug: "contact", title: "Contact" }]);
            await local("srca.page").insert(Object.entries(pageDefinitions).filter(([slug]) => !["home", "contact"].includes(slug)).map(([slug, def]) => ({ slug, title: def.title })));
            await local("srca.pillar").insert([{ pillar_id: 1, pillar_name: "Education", slug: "education" }, { pillar_id: 2, pillar_name: "Clean water and shelter", slug: "basic-needs" }, { pillar_id: 3, pillar_name: "Job creation", slug: "job-creation" }]);
            const password = "Integration test password 123!";
            const passwordHash = await bcrypt.hash(password, 12);
            const accounts = {};
            for (const [index, role] of ["admin", "editor", "viewer", "field"].entries()) {
                const secret = otp.generateSecret();
                accounts[role] = { secret, email: role + "@unit.invalid", id: index + 1 };
                await local("srca.staff_user").insert({ staff_id: index + 1, role_id: index + 1, first_name: "Test", last_name: role, email: accounts[role].email, password_hash: passwordHash, mfa_secret: encryptSecret(secret), mfa_enabled: true });
            }
            await local("srca.page_version").insert({ page_id: 1, version_number: 1, body_markdown: "Old sample copy", status: "published", created_by: 1 });
            // Start the real routers on a random local port and send real HTTP
            // requests, the same way a browser would.
            const app = express();
            app.locals.siteCss = fs.readFileSync(
                path.join(__dirname, "../public/site/site.css"),
                "utf8"
            ).replace(/<\/style/gi, "<\\/style");

            app.set("view engine", "ejs");
            app.set("views", path.join(__dirname, "../views"));
            app.use(express.urlencoded({ extended: true }));
            const publicRouter = createPublicRouter({ db: local, getUsdToSbd: async () => null });
            app.use("/admin", createAdminRouter({ db: local, sessionStore: new session.MemoryStore(), publicRouter }));
            app.use(publicRouter);
            server = await new Promise((resolve, reject) => { const s = app.listen(0, "127.0.0.1", err => err ? reject(err) : resolve(s)); });
            const origin = `http://127.0.0.1:${server.address().port}`;
            // A tiny browser: keeps the session cookie between requests.
            function client() {
                let cookie = "";
                return async (url, options = {}) => {
                    const response = await fetch(origin + url, { ...options, redirect: "manual", headers: { ...(options.headers || {}), ...(cookie ? { cookie } : {}) } });
                    const setCookie = response.headers.getSetCookie();
                    if (setCookie.length) cookie = setCookie[0].split(";")[0];
                    return { status: response.status, location: response.headers.get("location"), body: await response.text() };
                };
            }
            const token = html => { const match = html.match(/name="_csrf" value="([a-f0-9]+)"/); assert.ok(match, "CSRF token is present"); return match[1]; };
            const post = (c, url, body) => c(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
            // Signs in through the real login form (password + authenticator code).
            async function signIn(role, changes = {}) {
                const c = client(), page = await c("/admin/login"), csrf = token(page.body);
                const response = await post(c, "/admin/login", { _csrf: csrf, email: accounts[role].email, password, code: otp.generateSync({ secret: accounts[role].secret }), ...changes });
                return { c, response };
            }
            const anon = client();
            assert.equal((await anon("/admin/contacts")).location, "/admin/login");
            assert.equal((await signIn("admin", { password: "incorrect" })).response.status, 401);
            const currentAdminCode = otp.generateSync({ secret: accounts.admin.secret });
            assert.equal((await signIn("admin", { code: currentAdminCode === "000000" ? "000001" : "000000" })).response.status, 401);
            const field = await signIn("field");
            assert.equal(field.response.status, 303);
            assert.equal(field.response.location, "/field/");

            assert.equal(
                (await field.c("/admin/")).status,
                403,
                "Field staff cannot access the admin dashboard"
            );

            assert.equal(
                (await field.c("/admin/contacts")).status,
                403,
                "Field staff cannot access confidential contacts"
            );

            assert.equal(
                (await field.c("/admin/contacts/export")).status,
                403,
                "Field staff cannot export contacts"
            );
            const admin = await signIn("admin"), editor = await signIn("editor"), viewer = await signIn("viewer");
            for (const session of [admin, editor, viewer]) assert.equal(session.response.status, 303);
            assert.equal((await signIn("admin")).response.status, 401, "used TOTP cannot establish another session");
            for (const session of [admin, editor, viewer]) assert.equal((await session.c("/admin/contacts")).status, 200);
            assert.equal((await admin.c("/admin/contacts/export")).status, 200);
            assert.equal((await editor.c("/admin/contacts/export")).status, 403);
            assert.equal((await viewer.c("/admin/contacts/export")).status, 403);
            assert.equal((await admin.c("/admin/contacts/new")).status, 200);
            const editPage = await editor.c("/admin/contacts/new");
            assert.equal(editPage.status, 200);
            assert.equal((await viewer.c("/admin/contacts/new")).status, 403);
            assert.equal((await post(editor.c, "/admin/contacts/new", { first_name: "No", last_name: "Token", email: "no@example.test", country: "Test" })).status, 403);
            const created = await post(editor.c, "/admin/contacts/new", { _csrf: token(editPage.body), first_name: "Test", last_name: "Contact", email: "contact@example.test", country: "Test" });
            assert.equal(created.status, 303);
            const contactId = Number(created.location.split("/").pop());
            const details = await editor.c(created.location);
            assert.equal(details.status, 200, "contact detail renders");
            const editorCsrf = token(details.body);
            assert.equal((await post(editor.c, `${created.location}/edit`, { _csrf: editorCsrf, first_name: "Updated", last_name: "Contact", email: "contact@example.test", country: "Test" })).status, 303);
            assert.equal((await local("srca.contact").where({ contact_id: contactId }).first()).first_name, "Updated");
            assert.equal((await post(editor.c, `${created.location}/related`, { _csrf: editorCsrf, first_name: "Related", last_name: "Person", email: "related@example.test", country: "Test", relationship: "Colleague" })).status, 303);
            assert.equal(Number((await local("srca.contact_relationship").count("* as n").first()).n), 1);
            assert.equal((await editor.c(created.location)).status, 200, "related contact renders");
            await local("srca.inquiry").insert({ contact_id: contactId, inquiry_type_id: 1, message: "A test inquiry", consent_to_contact: true, source_page: "/contact" });
            assert.equal((await post(editor.c, created.location, { _csrf: editorCsrf, status_id: 1, owner_staff_id: 2 })).status, 303);
            assert.equal(Number((await local("srca.email_outbox").where({ kind: "owner_notice", owner_staff_id: 2 }).count("* as n").first()).n), 1);
            assert.equal((await editor.c("/admin/emails")).status, 200, "email queue renders");
            const notice = await local("srca.email_outbox").where({ kind: "owner_notice", owner_staff_id: 2 }).first();
            assert.equal((await post(editor.c, `/admin/email/${notice.email_id}/cancel`, { _csrf: editorCsrf })).status, 303);
            assert.equal((await local("srca.email_outbox").where({ email_id: notice.email_id }).first()).status, "cancelled");
            const dashboard = await editor.c("/admin/");
            assert.equal(dashboard.status, 200, "dashboard renders");
            assert.equal((dashboard.body.match(/class="stats"/g) || []).length, 1, "dashboard has one set of summary cards");
            const invalidContact = await post(editor.c, "/admin/contacts/new", { _csrf: editorCsrf, first_name: "Keep my input", last_name: "Contact", email: "invalid", country: "Solomon Islands" });
            assert.equal(invalidContact.status, 400);
            assert.match(invalidContact.body, /value="Keep my input"/, "validation preserves contact values");
            assert.match((await editor.c("/admin/contacts?unassigned=1")).body, /value="1" selected/, "unassigned filter stays selected");
            for (const url of ["/admin/entries", "/admin/entries?status=approved", "/admin/stories", "/admin/site", "/admin/emails"]) {
                assert.equal((await viewer.c(url)).status, 200, url + " renders for a viewer");
            }
            for (const url of ["/admin/missing-page", "/admin/site/pages/2147483648", "/admin/contacts/2147483648"]) {
                assert.equal((await editor.c(url)).status, 404, url + " returns a missing-page response");
            }
            const viewerCsrf = token((await viewer.c("/admin/contacts")).body);
            assert.equal((await post(viewer.c, "/admin/contacts/new", { _csrf: viewerCsrf, first_name: "Test", last_name: "Contact", email: "other@example.test", country: "Test" })).status, 403);
            for (const url of ["/admin/contacts/1", "/admin/contacts/1/notes", "/admin/contacts/1/edit", "/admin/contacts/1/related", "/admin/inquiries/1/responded", "/admin/email/1/retry", "/admin/email/1/cancel", "/admin/site/pages/1/draft", "/admin/consents/1/withdraw"]) {
                assert.equal((await post(viewer.c, url, { _csrf: viewerCsrf })).status, 403, `${url} rejects viewer writes`);
            }
            const originalPage = await anon("/");
            assert.equal(originalPage.status, 200);
            assert.match(originalPage.body, /School fees, clean water, and a first real job/);
            assert.doesNotMatch(originalPage.body, /Old sample copy/, "legacy versions do not change the public page");
            const draft = { _csrf: editorCsrf, headline: 'A new headline <script>alert(1)</script>', intro: "A new introduction", extra_heading: "Our update", extra_body: "A first paragraph.\n\nA second paragraph." };
            assert.equal((await post(editor.c, "/admin/site/pages/1/draft", draft)).status, 303);
            const v1 = await local("srca.page_version").where({ page_id: 1, status: "draft" }).first();
            assert.ok(v1);
            assert.doesNotMatch((await anon("/")).body, /A new introduction/, "drafts are not public");
            const previewUrl = `/admin/site/pages/1/versions/${v1.page_version_id}/preview`;
            assert.equal((await anon(previewUrl)).location, "/admin/login");
            const preview = await editor.c(previewUrl);
            assert.equal(preview.status, 200, "draft preview renders through the public route");
            assert.match(preview.body, /Staff preview/);
            assert.match(preview.body, /A new introduction/);
            assert.match(preview.body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/, "editor text is escaped");
            assert.doesNotMatch(preview.body, /<script>alert\(1\)<\/script>/);
            assert.match(preview.body, /Our results/, "existing results stay on the page");
            assert.equal((await viewer.c(previewUrl)).status, 200, "viewer can review a draft");
            assert.equal((await post(viewer.c, `/admin/site/pages/1/versions/${v1.page_version_id}/publish`, { _csrf: viewerCsrf })).status, 403);
            assert.equal((await post(viewer.c, `/admin/site/pages/1/versions/${v1.page_version_id}/restore`, { _csrf: viewerCsrf })).status, 403);
            assert.equal((await post(viewer.c, "/admin/site/pages/1/original", { _csrf: viewerCsrf })).status, 403);
            assert.equal((await editor.c(`/admin/site/pages/2/versions/${v1.page_version_id}/preview`)).status, 404, "versions cannot be previewed under another page");
            assert.equal((await post(editor.c, `/admin/site/pages/1/versions/${v1.page_version_id}/publish`, {})).status, 403, "publication requires CSRF");
            assert.equal((await post(editor.c, `/admin/site/pages/1/versions/${v1.page_version_id}/publish`, { _csrf: editorCsrf })).status, 303);
            assert.equal((await post(editor.c, `/admin/site/pages/1/versions/${v1.page_version_id}/publish`, { _csrf: editorCsrf })).status, 409, "only a draft can be published");
            const live1 = await anon("/");
            assert.match(live1.body, /A new introduction/);
            assert.doesNotMatch(live1.body, /Staff preview/);
            assert.match(live1.body, /Our results/);
            assert.equal((await local("srca.page_version").where({ page_id: 1, version_number: 1 }).first()).status, "archived");
            const baseline = (await local("srca.page_version").where({ page_id: 1, status: "archived" }).whereNotNull("content_json"))[0];
            assert.match(baseline.content_json.headline, /School fees/, "original live copy is preserved before first publication");
            assert.equal((await post(editor.c, "/admin/site/pages/1/draft", { ...draft, headline: "Second headline" })).status, 303);
            const v2 = await local("srca.page_version").where({ page_id: 1, status: "draft" }).orderBy("version_number", "desc").first();
            assert.equal((await post(editor.c, `/admin/site/pages/1/versions/${v2.page_version_id}/publish`, { _csrf: editorCsrf })).status, 303);
            assert.match((await anon("/")).body, /Second headline/);
            assert.equal((await post(editor.c, `/admin/site/pages/1/versions/${v1.page_version_id}/restore`, { _csrf: editorCsrf })).status, 303);
            const restored = await local("srca.page_version").where({ page_id: 1, status: "draft" }).orderBy("version_number", "desc").first();
            assert.equal(restored.restored_from_version_id, v1.page_version_id);
            assert.match((await anon("/")).body, /Second headline/, "restoring creates a draft and leaves the live page unchanged");
            assert.equal((await post(editor.c, `/admin/site/pages/1/versions/${restored.page_version_id}/publish`, { _csrf: editorCsrf })).status, 303);
            assert.match((await anon("/")).body, /A new introduction/);
            assert.equal((await post(editor.c, "/admin/site/pages/1/original", { _csrf: editorCsrf })).status, 303);
            const originalDraft = await local("srca.page_version").where({ page_id: 1, status: "draft" }).orderBy("version_number", "desc").first();
            assert.match(originalDraft.content_json.headline, /School fees/);
            assert.equal((await post(editor.c, "/admin/site/pages/2/draft", { ...draft, headline: "Contact preview" })).status, 303);
            const contactVersion = await local("srca.page_version").where({ page_id: 2, status: "draft" }).first();
            const contactPreview = await editor.c(`/admin/site/pages/2/versions/${contactVersion.page_version_id}/preview`);
            assert.equal(contactPreview.status, 200);
            assert.match(contactPreview.body, /<fieldset disabled class="preview-disabled">/, "preview inquiry forms are disabled");
            const remainingPages = await local("srca.page").whereNotIn("slug", ["home", "contact"]);
            for (const p of remainingPages) {
                const headline = `Preview for ${p.slug}`;
                assert.equal((await post(editor.c, `/admin/site/pages/${p.page_id}/draft`, { ...draft, headline })).status, 303);
                const version = await local("srca.page_version").where({ page_id: p.page_id, status: "draft" }).first();
                const pagePreview = await editor.c(`/admin/site/pages/${p.page_id}/versions/${version.page_version_id}/preview`);
                assert.equal(pagePreview.status, 200, `preview works for ${p.slug}`);
                assert.ok(pagePreview.body.includes(headline), `preview displays draft for ${p.slug}`);
                assert.ok(!(await anon(pageDefinitions[p.slug].path)).body.includes(headline), `draft remains private for ${p.slug}`);
            }
            const layout = await editor.c("/admin/site/pages/1/layout");
            assert.equal(layout.status, 200);
            assert.match(layout.body, /id="layout-draft"/);
            assert.match(layout.body, /data-copy-field="where_your_support_goes"/);
            assert.doesNotMatch((await anon("/")).body, /id="layout-draft"/);
            assert.equal((await viewer.c("/admin/site/pages/1/layout")).status, 403);
            const pageDraftUrl = "/admin/site/pages/1/draft";
            const changedSection = { ...draft, where_your_support_goes: "Where the next gift goes" };
            assert.equal((await post(editor.c, pageDraftUrl, { ...changedSection, base_version: "0" })).status, 409);
            assert.equal((await post(editor.c, pageDraftUrl, changedSection)).status, 303);
            const sectionVersion = await local("srca.page_version").where({ page_id: 1 }).orderBy("version_number", "desc").first();
            const sectionUrl = "/admin/site/pages/1/versions/" + sectionVersion.page_version_id;
            assert.match((await viewer.c(sectionUrl + "/preview")).body, /Where the next gift goes/);
            assert.doesNotMatch((await anon("/")).body, /Where the next gift goes/);
            assert.equal((await post(editor.c, sectionUrl + "/publish", { _csrf: editorCsrf })).status, 303);
            assert.match((await anon("/")).body, /Where the next gift goes/);

            await local("srca.province").insert({ province_id: 1, province_name: "Honiara" });
            await local("srca.business").insert({ business_id: 1, pillar_id: 3, province_id: 1, business_name: "Workshop" });
            await local("srca.field_entry").insert({ entry_id: 1, client_uuid: crypto.randomUUID(), business_id: 1, entry_type: "visit",
                entry_date: "2026-01-01", latitude: 0, longitude: 0, recorded_by: 1, recorded_at: local.fn.now(), review_status: "approved", people_served: 14 });
            await local("srca.consent").insert({ consent_id: 1, person_name: "Test person", recorded_by: 1, given_at: local.fn.now() });
            await local("srca.story").insert({ story_id: 1, entry_id: 1, consent_id: 1, title: "Original story", body: "From the field." });
            assert.equal((await viewer.c("/admin/site")).status, 200);
            const cases = [
                { kind: "businesses", id: 1, input: { name: "Workshop public profile", description: "New public description." }, sample: "Workshop public profile", paths: ["/businesses", "/", "/impact", "/our-work/job-creation"] },
                { kind: "results", id: 3, input: { heading: "What these reports cover", summary: "Verified visits to the workshop." }, sample: "Verified visits to the workshop.", paths: ["/our-work", "/our-work/job-creation"] },
                { kind: "stories", id: 1, input: { title: "A published field story", body: "Consented story text." }, sample: "Consented story text.", paths: ["/our-work/job-creation"] }
            ];
            for (const { kind, id, input, sample, paths } of cases) {
                const base = "/admin/site/" + kind + "/" + id;
                assert.equal((await editor.c(base)).status, 200);
                assert.equal((await post(viewer.c, base + "/draft", { ...input, _csrf: viewerCsrf })).status, 403);
                assert.equal((await post(editor.c, base + "/draft", { ...input, _csrf: editorCsrf })).status, 303);
                const itemPage = await local("srca.page").where({ slug: kind + ":" + id }).first();
                const version = await local("srca.page_version").where({ page_id: itemPage.page_id, status: "draft" }).first();
                const url = base + "/versions/" + version.page_version_id;
                assert.ok((await viewer.c(url + "/preview")).body.includes(sample));
                assert.ok(!(await anon(paths[0])).body.includes(sample));
                assert.equal((await post(viewer.c, url + "/publish", { _csrf: viewerCsrf })).status, 403);
                if (kind === "stories") {
                    await local("srca.field_entry").where({ entry_id: 1 }).update({ review_status: "pending" });
                    assert.equal((await post(editor.c, url + "/publish", { _csrf: editorCsrf })).status, 409);
                    await local("srca.field_entry").where({ entry_id: 1 }).update({ review_status: "approved" });
                }
                assert.equal((await post(editor.c, url + "/publish", { _csrf: editorCsrf })).status, 303);
                for (const path of paths) assert.ok((await anon(path)).body.includes(sample), kind + " publication appears on " + path);
                const original = await local("srca.page_version").where({ page_id: itemPage.page_id, status: "archived" }).first();
                assert.equal((await post(editor.c, base + "/versions/" + original.page_version_id + "/restore", { _csrf: editorCsrf })).status, 303);
                assert.ok((await anon(paths[0])).body.includes(sample), "restore only makes a draft");
                if (kind === "stories") {
                    assert.equal((await post(editor.c, "/admin/consents/1/withdraw", { _csrf: editorCsrf })).status, 303);
                    assert.ok(!(await anon(paths[0])).body.includes(sample));
                    const restored = await local("srca.page_version").where({ page_id: itemPage.page_id, status: "draft" }).first();
                    assert.equal((await post(editor.c, base + "/versions/" + restored.page_version_id + "/publish", { _csrf: editorCsrf })).status, 409);
                }
            }
            assert.equal((await local("srca.business").where({ business_id: 1 }).first()).business_name, "Workshop");
            assert.equal(Number((await local("srca.v_public_results").where({ pillar_name: "Job creation" }).first()).people_served), 14);
            const [spending] = await local("srca.spending").insert({ fiscal_year: 2025, category: "program", pillar_id: 1,
                amount_sbd: "182000.00", as_of_date: "2025-12-31", is_published: true, entered_by: accounts.admin.id }).returning("spending_id");
            const spendingUrl = "/admin/site/spending/" + spending.spending_id;
            assert.match((await editor.c("/admin/site")).body, /2025 · Education/);
            const spendingEditor = await editor.c(spendingUrl);
            assert.equal(spendingEditor.status, 200);
            assert.match(spendingEditor.body, /value="182000.00"/);
            assert.match(spendingEditor.body, /value="2025-12-31"/);
            const spendingDraft = { _csrf: editorCsrf, amount_sbd: "182123.45", as_of_date: "2025-11-30", base_version: "0" };
            assert.equal((await post(editor.c, spendingUrl + "/draft", { amount_sbd: "1", as_of_date: "2025-12-31" })).status, 403);
            assert.equal((await post(viewer.c, spendingUrl + "/draft", { ...spendingDraft, _csrf: viewerCsrf })).status, 403);
            for (const amount of ["-1", "10000000000", "1.001", "1e3", "NaN", ""]) {
                assert.equal((await post(editor.c, spendingUrl + "/draft", { ...spendingDraft, amount_sbd: amount })).status, 400);
            }
            assert.equal((await post(editor.c, spendingUrl + "/draft", { ...spendingDraft, as_of_date: "2025-02-30" })).status, 400);
            assert.equal((await post(editor.c, spendingUrl + "/draft", spendingDraft)).status, 303);
            assert.equal((await local("srca.spending").where(spending).first()).amount_sbd, "182000.00", "draft preserves the published amount");
            assert.doesNotMatch((await anon("/accountability?year=2025")).body, /182,123/);
            assert.equal((await post(editor.c, spendingUrl + "/draft", spendingDraft)).status, 409, "stale spending form is rejected");
            const spendingPage = await local("srca.page").where({ slug: "spending:" + spending.spending_id }).first();
            const spendingVersion = await local("srca.page_version").where({ page_id: spendingPage.page_id, status: "draft" }).first();
            const spendingVersionUrl = spendingUrl + "/versions/" + spendingVersion.page_version_id;
            assert.match((await viewer.c(spendingVersionUrl + "/preview")).body, /182,123.45/);
            assert.equal((await post(viewer.c, spendingVersionUrl + "/publish", { _csrf: viewerCsrf })).status, 403);
            assert.equal((await post(editor.c, spendingVersionUrl + "/publish", { _csrf: editorCsrf })).status, 303);
            assert.equal((await local("srca.spending").where(spending).first()).amount_sbd, "182123.45");
            assert.match((await anon("/accountability?year=2025")).body, /SI\$182,123/);
            assert.match((await editor.c("/admin/site")).body, /SBD 182,123.45/);
            const originalSpend = await local("srca.page_version").where({ page_id: spendingPage.page_id, status: "archived" }).first();
            assert.equal(originalSpend.content_json.amount_sbd, "182000.00");
            assert.equal((await post(editor.c, spendingUrl + "/versions/" + originalSpend.page_version_id + "/restore", { _csrf: editorCsrf })).status, 303);
            assert.equal((await local("srca.spending").where(spending).first()).amount_sbd, "182123.45");
            const restoredSpend = await local("srca.page_version").where({ page_id: spendingPage.page_id, status: "draft" }).first();
            assert.equal((await post(editor.c, spendingUrl + "/versions/" + restoredSpend.page_version_id + "/publish", { _csrf: editorCsrf })).status, 303);
            assert.equal((await local("srca.spending").where(spending).first()).amount_sbd, "182000.00");
            assert.equal(Number((await local("srca.audit_log").where({ table_name: "spending", record_id: spending.spending_id }).count("* as n").first()).n), 2);
            await local("srca.staff_user").where({ staff_id: accounts.admin.id }).update({ role_id: 3 });
            assert.equal((await admin.c("/admin/contacts/export")).status, 403, "role changes take effect on existing sessions");
            await local("srca.staff_user").where({ staff_id: accounts.admin.id }).update({ role_id: 1 });
            await local("srca.staff_user").where({ staff_id: accounts.viewer.id }).update({ is_active: false });
            assert.equal((await viewer.c("/admin/contacts")).location, "/admin/login", "deactivated users lose access");
            await local("srca.staff_user").where({ staff_id: accounts.editor.id }).update({ password_hash: await bcrypt.hash("A different password 123!", 12) });
            assert.equal((await editor.c("/admin/contacts")).location, "/admin/login", "credential changes revoke sessions");
            const adminCsrf = token((await admin.c("/admin/contacts")).body);
            assert.equal((await post(admin.c, "/admin/logout", { _csrf: adminCsrf })).status, 303);
            assert.equal((await admin.c("/admin/contacts")).location, "/admin/login");
            // Roll back so nothing from this test is kept.
            await trx.rollback();
        });
    // Always clean up, even if a check failed: stop the server, drop the
    // test schema and restore the settings changed above.
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        await testDb.destroy();
        await baseDb.destroy();
        if (originalKey === undefined) delete process.env.MFA_ENCRYPTION_KEY; else process.env.MFA_ENCRYPTION_KEY = originalKey;
        if (originalSession === undefined) delete process.env.ADMIN_SESSION_SECRET; else process.env.ADMIN_SESSION_SECRET = originalSession;
    }
});
