// OKR Key Result 2 tracking: donor & partner inquiries per month by source page.
// Card "done when": chart or table in the admin dashboard.
// Runs against a throwaway schema in the database from .env (nothing in srca is touched).
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const knex = require("knex");
const ejs = require("ejs");
const baseDb = require("../db");
const { inquiryKr, normalizeSource } = require("../services/okr");

test.after(() => baseDb.destroy());

// Source pages with ids or query strings are grouped into one row.
test("source pages are grouped sensibly", () => {
    assert.equal(normalizeSource("/get-involved?type=donor"), "/get-involved");
    assert.equal(normalizeSource("/Our-Work/Education/"), "/our-work/education");
    assert.equal(normalizeSource("/university-projects/12/apply"), "/university-projects/…/apply");
    assert.equal(normalizeSource(""), "(unknown)");
    assert.equal(normalizeSource("https://evil.example"), "(unknown)");
});

// KR2: monthly donor and partner inquiries vs. the +25% target, spam ignored.
test("KR2 counts donor & partner inquiries per month against a +25% target, ignoring spam", async () => {
    // Each run uses its own randomly named schema, so the test never touches
    // real data and can't collide with another run.
    const schema = "srca_okr_test_" + crypto.randomBytes(6).toString("hex");
    const testDb = knex({ client: "pg", connection: baseDb.client.config.connection, pool: { min: 0, max: 2 }, wrapIdentifier(value, original) { return original(value === "srca" ? schema : value); } });
    const ddl = fs.readFileSync(path.join(__dirname, "../database/srca_schema.sql"), "utf8");
    try {
        await testDb.transaction(async trx => {
            await trx.raw("CREATE SCHEMA ??", [schema]);
            await trx.raw("SET LOCAL search_path TO ??, public", [schema]);
            // Build the real tables from database/srca_schema.sql (definitions only,
            // no sample data), so the test checks the same schema the app uses.
            await trx.raw(ddl.slice(ddl.indexOf("CREATE TABLE role ("), ddl.indexOf("INSERT INTO role ")));
            const local = table => trx(table);
            local.raw = (sql, ...b) => trx.raw(sql.replaceAll("srca.", schema + "."), ...b);
            await local("srca.inquiry_type").insert(["donor", "funder", "university", "business", "volunteer/mentor", "other"].map((t, i) => ({ inquiry_type_id: i + 1, type_name: t })));
            await local("srca.crm_status").insert({ status_id: 1, status_name: "New", sort_order: 1 });
            const [c] = await local("srca.contact").insert({ first_name: "A", last_name: "B", email: "a@example.com", country: "USA", status_id: 1 }).returning("contact_id");
            const add = (type, page, at, spam = false) => ({ contact_id: c.contact_id, inquiry_type_id: type, message: "x", source_page: page, consent_to_contact: true, is_spam: spam, submitted_at: at });
            await local("srca.inquiry").insert([
                // Baseline Nov 2026: 4 donor/partner (+1 volunteer, +1 spam donor: not counted)
                add(1, "/get-involved/donors", "2026-11-03T10:00Z"), add(2, "/get-involved/funders", "2026-11-10T10:00Z"),
                add(3, "/university-projects/4/apply", "2026-11-12T10:00Z"), add(4, "/our-businesses", "2026-11-20T10:00Z"),
                add(5, "/get-involved", "2026-11-21T10:00Z"), add(1, "/contact", "2026-11-22T10:00Z", true),
                // Dec 2026: 5 donor/partner -> 5 >= ceil(4 * 1.25) = 5: target met
                add(1, "/get-involved?type=donor", "2026-12-01T10:00Z"), add(1, "/get-involved/donors", "2026-12-05T10:00Z"),
                add(2, "/accountability", "2026-12-09T10:00Z"), add(3, "/university-projects/4/apply", "2026-12-15T10:00Z"), add(4, "/our-businesses", "2026-12-31T23:00Z"),
                // Jan 2027 (current month, partial): 1
                add(1, "/get-involved/donors", "2027-01-02T10:00Z")
            ]);

            const now = new Date("2027-01-05T12:00Z");
            const r = await inquiryKr(local, { now, baselineMonth: "" });
            assert.equal(r.kr.baseline, "2026-11", "first month with a donor/partner inquiry is the baseline");
            assert.equal(r.kr.baseCount, 4, "volunteer and spam not counted");
            assert.equal(r.kr.target, 5);
            assert.equal(r.kr.latest, "2026-12", "compares the latest complete month");
            assert.equal(r.kr.latestCount, 5);
            assert.equal(r.kr.met, true);
            assert.equal(Math.round(r.kr.change * 100), 25);
            assert.deepEqual(r.months.slice(-3).map(m => [m.key, m.partners, m.partial]), [["2026-11", 4, false], ["2026-12", 5, false], ["2027-01", 1, true]]);
            const donors = r.sources.find(s => s.page === "/get-involved/donors");
            assert.equal(donors.total, 3);
            assert.equal(r.sources.find(s => s.page === "/get-involved").byMonth["2026-12"], 1, "query string stripped");
            assert.ok(!r.sources.some(s => s.page === "/contact"), "spam-only page doesn't appear");

            // Baseline from .env, and the first month can't be compared to itself
            const early = await inquiryKr(local, { now: new Date("2026-12-10T12:00Z"), baselineMonth: "2026-11" });
            assert.equal(early.kr.comparable, false);
            assert.equal(early.kr.met, false);

            // The dashboard panel renders the numbers
            const html = await ejs.renderFile(path.join(__dirname, "../views/admin/partials/okr-kr2.ejs"), { kr2: r });
            assert.match(html, /Donor &amp; partner inquiries/);
            assert.match(html, /✓ Target met/);
            assert.match(html, /\+25% vs baseline/);
            assert.match(html, /\/university-projects\/…\/apply/);

            throw new Error("rollback");
        }).catch(e => { if (e.message !== "rollback") throw e; });
    // Always clean up, even if a check failed: stop the server, drop the
    // test schema and restore the settings changed above.
    } finally {
        await testDb.raw("DROP SCHEMA IF EXISTS ?? CASCADE", [schema]).catch(() => {});
        await testDb.destroy();
    }
});

// KR1: sync success rate per entry and the median time to record a visit.
test("KR1: sync success rate per entry and median time to record a visit", async () => {
    // Each run uses its own randomly named schema, so the test never touches
    // real data and can't collide with another run.
    const schema = "srca_okr1_test_" + crypto.randomBytes(6).toString("hex");
    const testDb = knex({ client: "pg", connection: baseDb.client.config.connection, pool: { min: 0, max: 2 }, wrapIdentifier(value, original) { return original(value === "srca" ? schema : value); } });
    const ddl = fs.readFileSync(path.join(__dirname, "../database/srca_schema.sql"), "utf8");
    const { syncKr } = require("../services/okr");
    try {
        await testDb.transaction(async trx => {
            await trx.raw("CREATE SCHEMA ??", [schema]);
            await trx.raw("SET LOCAL search_path TO ??, public", [schema]);
            // Build the real tables from database/srca_schema.sql (definitions only,
            // no sample data), so the test checks the same schema the app uses.
            await trx.raw(ddl.slice(ddl.indexOf("CREATE TABLE role ("), ddl.indexOf("INSERT INTO role ")));
            const local = table => trx(table);
            local.raw = (sql, ...b) => trx.raw(sql.replaceAll("srca.", schema + "."), ...b);

            // Nothing yet: the panel says so instead of showing 0%
            const empty = await syncKr(local, { baselineMonth: "" });
            assert.equal(empty.sync.entries, 0);
            assert.equal(empty.sync.rate, null);
            assert.equal(empty.record.median, null);
            const emptyHtml = await ejs.renderFile(path.join(__dirname, "../views/admin/partials/okr-kr1.ejs"), { kr1: empty });
            assert.match(emptyHtml, /No data yet/);

            await local("srca.role").insert({ role_id: 4, role_name: "field" });
            await local("srca.staff_user").insert({ staff_id: 1, role_id: 4, first_name: "F", last_name: "S", email: "f@unit.invalid", password_hash: "x" });
            await local("srca.pillar").insert({ pillar_id: 1, pillar_name: "Education", slug: "education" });
            await local("srca.program").insert({ program_id: 1, program_name: "School fees" });
            await local("srca.province").insert({ province_id: 1, province_name: "Honiara" });
            await local("srca.project").insert({ project_id: 1, pillar_id: 1, program_id: 1, province_id: 1, project_name: "P" });
            const uuid = i => `b2000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
            // Seconds each form was open: median of [100,140,170,200] = 155; 9000 s (left open 2.5 h) is excluded
            const secs = [100, 140, 170, 200, 9000];
            const ids = [];
            for (const [i, sec] of secs.entries()) {
                const recorded = new Date(Date.UTC(2026, 11, 1, 10, 0, 0) + i * 3600e3);
                const [row] = await local("srca.field_entry").insert({ client_uuid: uuid(i + 1), project_id: 1, entry_type: "visit", entry_date: "2026-12-01", latitude: -9.4, longitude: 159.9, recorded_by: 1, recorded_at: recorded.toISOString(), form_started_at: new Date(recorded - sec * 1000).toISOString() }).returning("entry_id");
                ids.push(row.entry_id ?? row);
            }
            // Form can't start after it was saved
            await assert.rejects(trx.raw("SAVEPOINT s1").then(() => local("srca.field_entry").insert({ client_uuid: uuid(99), project_id: 1, entry_type: "visit", entry_date: "2026-12-01", latitude: -9.4, longitude: 159.9, recorded_by: 1, recorded_at: "2026-12-01T10:00:00Z", form_started_at: "2026-12-01T10:05:00Z" })), /field_entry_form_started_check/);
            await trx.raw("ROLLBACK TO SAVEPOINT s1");

            const ev = (i, outcome, entryId = null) => ({ client_uuid: uuid(i), entry_id: entryId, outcome, staff_id: 1 });
            await local("srca.sync_event").insert([
                ev(1, "accepted", ids[0]), ev(2, "accepted", ids[1]), ev(3, "accepted", ids[2]), ev(4, "accepted", ids[3]), ev(5, "accepted", ids[4]),
                ev(2, "duplicate", ids[1]),                  // retry caught: still one clean entry
                ev(6, "error"), ev(6, "error"),              // never arrived: counts against the rate
                ev(7, "error"), ev(7, "accepted"),           // failed once, then synced: counts as clean
                ev(3, "conflict", ids[2])                    // edited on two phones: shown separately
            ]);

            const r = await syncKr(local, { baselineMonth: "" });
            assert.equal(r.sync.entries, 7, "counted per entry, not per attempt");
            assert.equal(r.sync.synced, 6);
            assert.equal(r.sync.notYet, 1);
            assert.equal(Math.round(r.sync.rate * 1000), 857);
            assert.equal(r.sync.met, false);
            assert.deepEqual(r.sync.outcomes, { accepted: 6, duplicate: 1, conflict: 1, invalid: 0, error: 3 });
            assert.equal(r.record.timed, 4);
            assert.equal(r.record.leftOpen, 1);
            assert.equal(r.record.median, 155);
            assert.equal(r.record.under, 3);
            assert.equal(r.record.met, true);

            const html = await ejs.renderFile(path.join(__dirname, "../views/admin/partials/okr-kr1.ejs"), { kr1: r });
            assert.match(html, /85\.7%/);
            assert.match(html, /6 of 7 entries/);
            assert.match(html, /2 min 35 s/);
            assert.match(html, /1 entry hasn’t reached the server yet/);
            assert.match(html, /1 left open over 2 h not counted/);

            // A baseline month after these events leaves nothing to count
            const later = await syncKr(local, { baselineMonth: "2027-01" });
            assert.equal(later.sync.entries, 0);
            assert.equal(later.periodLabel, "since Jan 2027");

            throw new Error("rollback");
        }).catch(e => { if (e.message !== "rollback") throw e; });
    // Always clean up, even if a check failed: stop the server, drop the
    // test schema and restore the settings changed above.
    } finally {
        await testDb.raw("DROP SCHEMA IF EXISTS ?? CASCADE", [schema]).catch(() => {});
        await testDb.destroy();
    }
});

// If the KR1 table is missing, the dashboard shows a setup note instead of
// crashing.
test("KR1 panel asks for the database update instead of breaking the page", async () => {
    const html = await ejs.renderFile(path.join(__dirname, "../views/admin/partials/okr-kr1.ejs"), { kr1: null });
    assert.match(html, /okr_kr1_migration\.sql/);
});
