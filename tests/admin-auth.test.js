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

test("MFA login, session invalidation, CSRF and staff role permissions", async () => {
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
            await local("srca.crm_status").insert({ status_id: 1, status_name: "New", sort_order: 1 });
            await local("srca.inquiry_type").insert({ inquiry_type_id: 1, type_name: "donor" });
            await local("srca.page").insert([{ page_id: 1, slug: "home", title: "Home" }, { page_id: 2, slug: "contact", title: "Contact" }]);
            await local("srca.page").insert(Object.entries(pageDefinitions).filter(([slug]) => !["home", "contact"].includes(slug)).map(([slug, def], index) => ({ page_id: index + 3, slug, title: def.title })));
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
            assert.equal((await editor.c("/admin/")).status, 200, "dashboard renders");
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
            await trx.rollback();
        });
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        await testDb.destroy();
        await baseDb.destroy();
        if (originalKey === undefined) delete process.env.MFA_ENCRYPTION_KEY; else process.env.MFA_ENCRYPTION_KEY = originalKey;
        if (originalSession === undefined) delete process.env.ADMIN_SESSION_SECRET; else process.env.ADMIN_SESSION_SECRET = originalSession;
    }
});
