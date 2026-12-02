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

test("source pages are grouped sensibly", () => {
    assert.equal(normalizeSource("/get-involved?type=donor"), "/get-involved");
    assert.equal(normalizeSource("/Our-Work/Education/"), "/our-work/education");
    assert.equal(normalizeSource("/university-projects/12/apply"), "/university-projects/…/apply");
    assert.equal(normalizeSource(""), "(unknown)");
    assert.equal(normalizeSource("https://evil.example"), "(unknown)");
});

test("KR2 counts donor & partner inquiries per month against a +25% target, ignoring spam", async () => {
    const schema = "srca_okr_test_" + crypto.randomBytes(6).toString("hex");
    const testDb = knex({ client: "pg", connection: baseDb.client.config.connection, pool: { min: 0, max: 2 }, wrapIdentifier(value, original) { return original(value === "srca" ? schema : value); } });
    const ddl = fs.readFileSync(path.join(__dirname, "../database/srca_schema.sql"), "utf8");
    try {
        await testDb.transaction(async trx => {
            await trx.raw("CREATE SCHEMA ??", [schema]);
            await trx.raw("SET LOCAL search_path TO ??, public", [schema]);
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
    } finally {
        await testDb.raw("DROP SCHEMA IF EXISTS ?? CASCADE", [schema]).catch(() => {});
        await testDb.destroy(); await baseDb.destroy();
    }
});
