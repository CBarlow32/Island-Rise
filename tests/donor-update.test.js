// Integration test: AI donor update drafts.
// Card "done when": a draft is generated for a date range and each figure links to its source entry.
// Runs against a throwaway schema in the database from .env (nothing in srca is touched).
// Uses a fake AI client, so it costs nothing and needs no API key.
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

// Fake Anthropic client: records what it was sent, answers with tokens and one stray typed number
function fakeAI() {
    const calls = [];
    return {
        calls,
        messages: {
            create: async request => {
                calls.push(request);
                return { content: [{ type: "tool_use", name: "write_update", input: { body: "Thank you! This period {{F1}} children stayed in school.\n\nWe also finished {{F2}} WASH stations, about 12 more than planned. {{F99}}" } }] };
            }
        }
    };
}

// Figures come only from approved entries in the period, each figure links
// to its source entries, and the AI never writes a number itself.
test("donor update draft: figures come only from approved entries and each links to its source entries", async () => {
    // Each run uses its own randomly named schema, so the test never touches
    // real data and can't collide with another run.
    const schema = "srca_donor_test_" + crypto.randomBytes(6).toString("hex");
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
            await local("srca.pillar").insert([{ pillar_id: 1, pillar_name: "Education", slug: "education" }, { pillar_id: 2, pillar_name: "Clean water and shelter", slug: "basic-needs" }, { pillar_id: 3, pillar_name: "Job creation", slug: "job-creation" }]);
            await local("srca.program").insert([{ program_id: 1, program_name: "WASH stations", people_label: "people with clean water and sanitation", unit_label: "WASH stations built" }, { program_id: 2, program_name: "School fees", people_label: "children and youth kept in school", unit_label: null }]);
            await local("srca.province").insert({ province_id: 1, province_name: "Guadalcanal" });
            await local("srca.project").insert([
                { project_id: 1, pillar_id: 2, program_id: 1, province_id: 1, project_name: "WASH Guadalcanal", latitude: -9.53, longitude: 160.15 },
                { project_id: 2, pillar_id: 1, program_id: 2, province_id: 1, project_name: "School fees Honiara", latitude: -9.43, longitude: 159.95 }
            ]);
            await local("srca.business").insert({ business_id: 1, pillar_id: 3, province_id: 1, business_name: "Farming and gardens", status: "pilot", monthly_cost_sbd: 12000 });
            let n = 0;
            const entry = (fields, status, date) => ({ client_uuid: `b1000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, entry_date: date, latitude: -9.5, longitude: 160, recorded_by: 4, recorded_at: date + " 12:00+11", review_status: status, note: "Visited the Tome family (SECRET NOTE)", ...fields });
            const ids = {};
            const add = async (key, fields, status, date) => { const [r] = await local("srca.field_entry").insert(entry(fields, status, date)).returning("entry_id"); ids[key] = r.entry_id ?? r; };
            await add("washA", { project_id: 1, entry_type: "people_served", people_served: 200, units_completed: 40 }, "approved", "2026-11-05");
            await add("washB", { project_id: 1, entry_type: "people_served", people_served: 50, units_completed: 10 }, "approved", "2026-11-20");
            await add("washPending", { project_id: 1, entry_type: "people_served", people_served: 999, units_completed: 99 }, "pending", "2026-11-21");
            await add("washRejected", { project_id: 1, entry_type: "people_served", people_served: 777, units_completed: 77 }, "rejected", "2026-11-22");
            await add("washOld", { project_id: 1, entry_type: "people_served", people_served: 5000, units_completed: 500 }, "approved", "2026-09-01"); // outside the period
            await add("school", { project_id: 2, entry_type: "people_served", people_served: 300 }, "approved", "2026-11-14");
            await add("farmOct", { business_id: 1, entry_type: "business_metrics", employees: 5, monthly_revenue: 6200 }, "approved", "2026-10-31");
            await add("farmNov", { business_id: 1, entry_type: "business_metrics", employees: 6, monthly_revenue: 8450 }, "approved", "2026-11-30");
            const [consent] = await local("srca.consent").insert({ person_name: "Mary Tome", given_at: "2026-11-05", recorded_by: 4 }).returning("consent_id");
            await local("srca.story").insert({ entry_id: ids.washA, consent_id: consent.consent_id ?? consent, title: "Clean water at home", body: "Mary Tome no longer walks an hour for water.", status: "published", published_by: 2, published_at: "2026-11-20" });

            const ai = fakeAI();
            const publicRouter = express.Router();
            publicRouter.clearResultsCache = () => {};
            // Start the real routers on a random local port and send real HTTP
            // requests, the same way a browser would.
            const app = express();
            app.set("view engine", "ejs");
            app.set("views", path.join(__dirname, "../views"));
            app.use(express.urlencoded({ extended: true }));
            let useAI = ai;
            app.use("/admin", createAdminRouter({ db: local, sessionStore: new session.MemoryStore(), publicRouter, get aiClient() { return useAI; } }));
            server = await new Promise((resolve, reject) => { const s = app.listen(0, "127.0.0.1", err => err ? reject(err) : resolve(s)); });
            const origin = `http://127.0.0.1:${server.address().port}`;
            const client = () => { let cookie = ""; return async (url, options = {}) => { const r = await fetch(origin + url, { ...options, redirect: "manual", headers: { ...(options.headers || {}), ...(cookie ? { cookie } : {}) } }); const set = r.headers.getSetCookie(); if (set.length) cookie = set[0].split(";")[0]; return { status: r.status, location: r.headers.get("location"), body: await r.text() }; }; };
            const token = html => html.match(/name="_csrf" value="([a-f0-9]+)"/)[1];
            const post = (c, url, body) => c(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
            // Signs in through the real login form (password + authenticator code).
            async function signIn(role) { const c = client(), page = await c("/admin/login"); await post(c, "/admin/login", { _csrf: token(page.body), email: accounts[role].email, password, code: otp.generateSync({ secret: accounts[role].secret }) }); return c; }

            const editor = await signIn("editor");
            const csrf = token((await editor("/admin/donor-updates")).body);

            // 1. Generate a draft for November
            const created = await post(editor, "/admin/donor-updates", { _csrf: csrf, title: "November 2026", period_start: "2026-11-01", period_end: "2026-11-30" });
            assert.equal(created.status, 303, created.body);
            const updateId = Number(created.location.split("/").pop());

            // 2. Figures: approved + in period only; each links to exactly the right entries
            const figures = await local("srca.donor_update_figure").where({ donor_update_id: updateId }).orderBy("figure_id");
            const sourcesOf = async id => (await local("srca.donor_update_source").where({ figure_id: id }).orderBy("entry_id")).map(r => r.entry_id);
            const fig = label => figures.find(f => f.figure_label === label);
            assert.equal(Number(fig("People with clean water and sanitation").figure_value), 250, "pending, rejected and out-of-period entries are excluded");
            assert.deepEqual(await sourcesOf(fig("People with clean water and sanitation").figure_id), [ids.washA, ids.washB]);
            assert.equal(Number(fig("WASH stations built").figure_value), 50);
            assert.equal(Number(fig("Children and youth kept in school").figure_value), 300);
            assert.deepEqual(await sourcesOf(fig("Children and youth kept in school").figure_id), [ids.school]);
            const revenue = figures.find(f => f.figure_label.startsWith("Farming and gardens: revenue"));
            assert.equal(Number(revenue.figure_value), 8450, "business uses the latest approved month in the period");
            assert.deepEqual(await sourcesOf(revenue.figure_id), [ids.farmNov]);
            for (const f of figures) assert.ok((await sourcesOf(f.figure_id)).length > 0, `${f.figure_label} has at least one source entry`);

            // 3. The AI never saw notes, names, or story text, and got no unapproved numbers
            const sent = JSON.stringify(ai.calls[0].messages);
            assert.ok(!sent.includes("SECRET NOTE") && !sent.includes("Tome") && !sent.includes("walks an hour"), "no notes, names or story bodies sent to AI");
            assert.ok(sent.includes("Clean water at home"), "published story title is offered");
            assert.ok(!sent.includes("999") && !sent.includes("777"), "pending/rejected numbers never reach the AI");

            // 4. Stored body: {{F1}} became {{fig:<id>}}, unknown {{F99}} dropped; page links every figure to its entries
            const update = await local("srca.donor_update").where({ donor_update_id: updateId }).first();
            assert.match(update.draft_body, new RegExp(`\\{\\{fig:${figures[0].figure_id}\\}\\}`));
            assert.ok(!update.draft_body.includes("F99"));
            const page = await editor(`/admin/donor-updates/${updateId}`);
            assert.equal(page.status, 200);
            assert.match(page.body, new RegExp(`href="/admin/donor-updates/${updateId}#figure-${figures[0].figure_id}"`), "figure in the text links to its source list");
            assert.match(page.body, new RegExp(`href="/admin/entries\\?entry=${ids.washA}"`), "source list links to the entry");
            assert.match(page.body, /Check these numbers:<\/strong> 12/, "a number typed by the AI is flagged as unlinked");
            const entryPage = await editor(`/admin/entries?entry=${ids.washA}`);
            assert.match(entryPage.body, new RegExp(`id="entry-${ids.washA}"`), "entry link opens that entry");

            // 5. Viewers can read but not create
            const viewer = await signIn("viewer");
            const vToken = token((await viewer("/admin/donor-updates")).body);
            assert.equal((await post(viewer, "/admin/donor-updates", { _csrf: vToken, title: "Viewer try", period_start: "2026-11-01", period_end: "2026-11-30" })).status, 403);

            // 6. Empty period is refused; AI off still produces a linked template draft
            const empty = await post(editor, "/admin/donor-updates", { _csrf: csrf, title: "Empty", period_start: "2025-01-01", period_end: "2025-01-31" });
            assert.equal(empty.status, 400);
            assert.match(empty.body, /No approved field entries/);
            useAI = { messages: { create: async () => { throw new Error("service down"); } } };
            const fallback = await post(editor, "/admin/donor-updates", { _csrf: csrf, title: "November (fallback)", period_start: "2026-11-01", period_end: "2026-11-30" });
            assert.equal(fallback.status, 303);
            const fallbackId = Number(fallback.location.split("/").pop());
            const fb = await local("srca.donor_update").where({ donor_update_id: fallbackId }).first();
            assert.equal(fb.model_name, null);
            const fbFigures = await local("srca.donor_update_figure").where({ donor_update_id: fallbackId });
            for (const f of fbFigures) assert.ok(fb.draft_body.includes(`{{fig:${f.figure_id}}}`), "template uses every figure as a linked token");

            // 7. Approval: a person signs off; rejecting a source entry later blocks approval of other drafts
            assert.equal((await post(editor, `/admin/donor-updates/${updateId}/approve`, { _csrf: csrf })).status, 303);
            const approved = await local("srca.donor_update").where({ donor_update_id: updateId }).first();
            assert.equal(approved.status, "approved");
            assert.equal(approved.approved_by, 2);
            assert.ok(await local("srca.audit_log").where({ table_name: "donor_update", record_id: updateId, action: "approve" }).first());
            assert.equal((await post(editor, `/admin/donor-updates/${updateId}/body`, { _csrf: csrf, draft_body: "changed" })).status, 409, "approved updates are locked");

            await post(editor, `/admin/entries/${ids.washB}/review`, { _csrf: csrf, decision: "reject", expected_status: "approved", review_comment: "Counted twice" });
            const blocked = await post(editor, `/admin/donor-updates/${fallbackId}/approve`, { _csrf: csrf });
            assert.equal(blocked.status, 409);
            assert.match(blocked.body, /out of date/);
            const corrected = await post(editor, "/admin/entries/" + ids.washB + "/edit", {
                _csrf: csrf, expected_status: "rejected", expected_version: "1", entry_date: "2026-11-20",
                people_served: "22", units_completed: "2", note: "Corrected count"
            });
            assert.equal(corrected.status, 303);
            assert.equal((await post(editor, "/admin/entries/" + ids.washB + "/review", {
                _csrf: csrf, decision: "approve", expected_status: "pending", expected_version: "2"
            })).status, 303);
            assert.equal((await post(editor, "/admin/donor-updates/" + fallbackId + "/approve", { _csrf: csrf })).status, 409,
                "re-approving the field entry cannot validate an older draft's numbers");


            throw new Error("rollback");
        }).catch(error => { if (error.message !== "rollback") throw error; });
    // Always clean up, even if a check failed: stop the server, drop the
    // test schema and restore the settings changed above.
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        await testDb.raw("DROP SCHEMA IF EXISTS ?? CASCADE", [schema]).catch(() => {});
        await testDb.destroy();
        await baseDb.destroy();
        process.env.MFA_ENCRYPTION_KEY = originalKey;
        process.env.ADMIN_SESSION_SECRET = originalSession;
    }
});

// Small unit check: "SBD" typed before a money token isn't shown twice.
test("a currency typed before a money figure isn't shown twice", () => {
    const { renderText } = require("../services/donor-update");
    const figures = [{ figure_id: 3, figure_label: "Farming and gardens: revenue, November 2026 (SBD)", display: "SBD 8,450", sources: [] }, { figure_id: 4, figure_label: "People employed", display: "6", sources: [] }];
    assert.equal(renderText("earned SBD {{fig:3}} and employed {{fig:4}}; costs SBD 50", figures), "earned SBD 8,450 and employed 6; costs SBD 50");
});
