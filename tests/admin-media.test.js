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

test("staff create media, record guardian consent, publish, withdraw and restore individual items", async () => {
    const schema = "srca_media_test_" + crypto.randomBytes(6).toString("hex");
    const originalKey = process.env.MFA_ENCRYPTION_KEY;
    const originalSession = process.env.ADMIN_SESSION_SECRET;
    process.env.MFA_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");
    process.env.ADMIN_SESSION_SECRET = crypto.randomBytes(32).toString("hex");
    const testDb = knex({ client: "pg", connection: baseDb.client.config.connection, pool: { min: 0, max: 2 }, wrapIdentifier(value, original) { return original(value === "srca" ? schema : value); } });
    const ddl = fs.readFileSync(path.join(__dirname, "../database/srca_schema.sql"), "utf8");
    let server;
    let storedPhoto;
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
                let response = await post(c, "/admin/login", { _csrf: csrf, email: accounts[role].email, password, code: otp.generateSync({ secret: accounts[role].secret }), ...changes });
                if (response.status === 401) response = await post(c, "/admin/login", { _csrf: csrf, email: accounts[role].email, password, code: otp.generateSync({ secret: accounts[role].secret }), ...changes });
                return { c, response };
            }
            const admin = await signIn("admin"), viewer = await signIn("viewer"), anon = client();
            assert.equal(admin.response.status, 303);
            const csrf = token((await admin.c("/admin/stories")).body);
            const viewerCsrf = token((await viewer.c("/admin/stories")).body);
            for (const path of ["/admin/stories/new", "/admin/photos/new", "/admin/consents/new"]) {
                assert.equal((await viewer.c(path)).status, 403);
                assert.equal((await admin.c(path)).status, 200);
                assert.equal((await post(viewer.c, path, { _csrf: viewerCsrf })).status, 403);
            }
            const guardian = { _csrf: csrf, person_name: "Child A", is_minor: "yes", given_at: "2026-01-01", consent_method: "written", consent_reference: "Form A", consent_note: "Private staff note" };
            assert.equal((await post(admin.c, "/admin/consents/new", guardian)).status, 400);
            assert.equal((await post(admin.c, "/admin/consents/new", { ...guardian, given_at: "2026-02-30", guardian_name: "Guardian A" })).status, 400);
            const recorded = await post(admin.c, "/admin/consents/new", { ...guardian, guardian_name: "Guardian A" });
            assert.equal(recorded.status, 303);
            assert.match((await admin.c(recorded.location)).body, /Private staff note/);
            const consentId = Number(recorded.location.split("/").pop());
            await local("srca.province").insert({ province_id: 1, province_name: "Honiara" });
            await local("srca.business").insert({ business_id: 1, pillar_id: 3, province_id: 1, business_name: "Workshop" });
            await local("srca.field_entry").insert({ entry_id: 1, client_uuid: crypto.randomUUID(), business_id: 1, entry_type: "visit", entry_date: "2026-01-01", latitude: 0, longitude: 0, recorded_by: 1, recorded_at: local.fn.now(), review_status: "approved" });

            async function newestVersion(kind, id) {
                const page = await local("srca.page").where({ slug: kind + ":" + id }).first();
                return local("srca.page_version").where({ page_id: page.page_id, status: "draft" }).orderBy("version_number", "desc").first();
            }
            async function publish(kind, id) {
                const version = await newestVersion(kind, id);
                return post(admin.c, `/admin/site/${kind}/${id}/versions/${version.page_version_id}/publish`, { _csrf: csrf });
            }
            const storyData = { _csrf: csrf, title: "A new shared story", body: "Story from an approved report.", entry_id: "1", consent_id: String(consentId) };
            const createdStory = await post(admin.c, "/admin/stories/new", storyData);
            assert.equal(createdStory.status, 303);
            const storyId = Number(createdStory.location.match(/stories\/(\d+)/)[1]);
            assert.doesNotMatch((await anon("/our-work/job-creation")).body, /A new shared story/);
            assert.equal((await publish("stories", storyId)).status, 303);
            assert.match((await anon("/our-work/job-creation")).body, /A new shared story/);

            const sharp = require("sharp");
            const png = await sharp({ create: { width: 1000, height: 600, channels: 3, background: "#448844" } }).withMetadata().png().toBuffer();
            async function upload(file, fields = {}) {
                const form = new FormData();
                for (const [key, value] of Object.entries({ _csrf: csrf, caption: "Shared photo", alt_text: "A consented community photograph", placement: "entry:1", people_count: "1", children_count: "1", consent_ids: String(consentId), ...fields })) form.append(key, value);
                form.append("photo", new Blob([file], { type: "image/png" }), "community.png");
                return admin.c("/admin/photos/new", { method: "POST", body: form });
            }
            assert.equal((await upload(Buffer.from("invalid image"))).status, 400);
            assert.equal((await upload(png, { _csrf: "wrong" })).status, 403, "multipart CSRF is checked");
            const createdPhoto = await upload(png);
            assert.equal(createdPhoto.status, 303);
            const photoId = Number(createdPhoto.location.match(/photos\/(\d+)/)[1]);
            const photo = await local("srca.photo").where({ photo_id: photoId }).first();
            storedPhoto = photo.storage_key;
            assert.ok(photo.size_bytes <= 300000);
            assert.equal(photo.width_px, 800);
            const photoBytes = await require("../services/photo-storage").readPhoto(photo.storage_key);
            const metadata = await sharp(photoBytes).metadata();
            assert.equal(metadata.format, "webp");
            assert.equal(metadata.exif, undefined);
            assert.equal((await anon("/media/photos/" + photoId)).status, 404);
            assert.equal((await viewer.c(`/admin/photos/${photoId}/image`)).status, 200);
            const draftVersion = await newestVersion("photos", photoId);
            const draftUrl = `/admin/site/photos/${photoId}/versions/${draftVersion.page_version_id}`;
            assert.equal((await viewer.c(draftUrl + "/preview")).status, 200);
            assert.equal((await post(viewer.c, draftUrl + "/publish", { _csrf: viewerCsrf })).status, 403);
            assert.equal((await publish("photos", photoId)).status, 303);
            const photoEditor = await admin.c(`/admin/site/photos/${photoId}`);
            assert.match(photoEditor.body, /href="\/our-work\/job-creation"/);
            assert.match(photoEditor.body, /<p>Shared photo<\/p>/);
            assert.equal((await anon("/media/photos/" + photoId)).status, 200);
            assert.match((await anon("/our-work/job-creation")).body, new RegExp('/media/photos/' + photoId));
            assert.doesNotMatch((await anon("/our-work/job-creation")).body, /Child A|Guardian A|Private staff note|Form A/);

            for (const [kind, id] of [["stories", storyId], ["photos", photoId]]) {
                const base = `/admin/site/${kind}/${id}`;
                assert.equal((await post(viewer.c, base + "/withdraw", { _csrf: viewerCsrf })).status, 403);
                assert.equal((await post(admin.c, base + "/withdraw", { _csrf: csrf })).status, 303);
                assert.equal((await local("srca.consent").where({ consent_id: consentId }).first()).withdrawn_at, null);
                if (kind === "stories") {
                    assert.doesNotMatch((await anon("/our-work/job-creation")).body, /A new shared story/);
                    assert.equal((await anon("/media/photos/" + photoId)).status, 200);
                } else {
                    assert.equal((await anon("/media/photos/" + photoId)).status, 404);
                    assert.match((await anon("/our-work/job-creation")).body, /A new shared story/);
                }
                assert.equal((await post(admin.c, base + "/reinstate", { _csrf: csrf })).status, 303);
            }
            assert.equal((await anon("/media/photos/" + photoId)).status, 200);
            const photoDraft = { _csrf: csrf, caption: "More children", alt_text: "Two children", placement: "entry:1", people_count: "2", children_count: "2", consent_ids: String(consentId) };
            assert.equal((await post(admin.c, `/admin/site/photos/${photoId}/draft`, photoDraft)).status, 303);
            assert.equal((await publish("photos", photoId)).status, 409, "every child needs consent");
            assert.equal((await local("srca.photo").where({ photo_id: photoId }).first()).caption, "Shared photo");
            await post(admin.c, `/admin/site/photos/${photoId}/withdraw`, { _csrf: csrf });
            assert.equal((await post(admin.c, `/admin/consents/${consentId}/withdraw`, { _csrf: csrf })).status, 303);
            assert.doesNotMatch((await anon("/our-work/job-creation")).body, /A new shared story/);
            assert.equal((await anon("/media/photos/" + photoId)).status, 404);
            assert.equal((await post(admin.c, `/admin/site/photos/${photoId}/reinstate`, { _csrf: csrf })).status, 409);
            assert.equal((await publish("photos", photoId)).status, 409);
            const freshConsent = await post(admin.c, "/admin/consents/new", { ...guardian, person_name: "Child A renewed", guardian_name: "Guardian A", consent_method: "digital" });
            assert.equal(freshConsent.status, 303);
            const freshId = freshConsent.location.split("/").pop();
            assert.equal((await post(admin.c, `/admin/site/photos/${photoId}/draft`, { ...photoDraft, people_count: "1", children_count: "1", consent_ids: freshId })).status, 303);
            await local("srca.field_entry").where({ entry_id: 1 }).update({ review_status: "pending" });
            assert.equal((await publish("photos", photoId)).status, 409);
            await local("srca.field_entry").where({ entry_id: 1 }).update({ review_status: "approved" });
            assert.equal((await publish("photos", photoId)).status, 303, "a reviewed draft can replace withdrawn consent");
            assert.equal((await anon("/media/photos/" + photoId)).status, 200);
            assert.doesNotMatch((await anon("/our-work/job-creation")).body, /A new shared story/);
            await require("../services/photo-storage").removePhoto(photo.storage_key);
            assert.equal((await admin.c("/admin/stories")).status, 200);
            await trx.rollback();
        });
    } finally {
        if (storedPhoto) await require("../services/photo-storage").removePhoto(storedPhoto);
        if (server) await new Promise(resolve => server.close(resolve));
        await testDb.destroy();
        await baseDb.destroy();
        if (originalKey === undefined) delete process.env.MFA_ENCRYPTION_KEY; else process.env.MFA_ENCRYPTION_KEY = originalKey;
        if (originalSession === undefined) delete process.env.ADMIN_SESSION_SECRET; else process.env.ADMIN_SESSION_SECRET = originalSession;
    }
});
