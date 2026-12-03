// Integration tests use an isolated PostgreSQL schema and a fake mail transport.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const knex = require("knex");
const baseDb = require("../db");
const { saveInquiry } = require("../services/inquiries");
const { deliverOne, smtpSettings } = require("../services/email-outbox");

// Owner assignment, matching repeat contacts by email, email queue delivery
// (with a fake mail server) and the five-business-day overdue flag.
test("inquiry assignment, repeat contacts, outbox delivery and overdue flags", async () => {
    // Each run uses its own randomly named schema, so the test never touches
    // real data and can't collide with another run.
    const schema = "srca_inquiry_test_" + crypto.randomBytes(6).toString("hex");
    const db = knex({ client: "pg", connection: baseDb.client.config.connection, pool: { min: 0, max: 2 }, wrapIdentifier(value, original) { return original(value === "srca" ? schema : value); } });
    const ddl = fs.readFileSync(path.join(__dirname, "../database/srca_schema.sql"), "utf8");
    try {
        await db.transaction(async trx => {
            await trx.raw("CREATE SCHEMA ??", [schema]);
            await trx.raw("SET LOCAL search_path TO ??, public", [schema]);
            // Build the real tables from database/srca_schema.sql (definitions only,
            // no sample data), so the test checks the same schema the app uses.
            await trx.raw(ddl.slice(ddl.indexOf("CREATE TABLE role ("), ddl.indexOf("INSERT INTO role ")));
            const map = connection => {
                const q = table => connection(table);
                q.raw = (sql, ...args) => connection.raw(sql.replaceAll("srca.", schema + "."), ...args);
                q.fn = connection.fn;
                q.transaction = callback => connection.transaction(child => callback(map(child)));
                return q;
            };
            const local = map(trx);
            await local("srca.role").insert([{ role_id: 1, role_name: "admin" }, { role_id: 2, role_name: "editor" }, { role_id: 3, role_name: "viewer" }]);
            await local("srca.crm_status").insert([{ status_id: 1, status_name: "New", sort_order: 1 }, { status_id: 2, status_name: "Closed", sort_order: 5 }]);
            await local("srca.inquiry_type").insert({ inquiry_type_id: 1, type_name: "donor" });
            await local("srca.staff_user").insert([
                { staff_id: 1, role_id: 1, first_name: "Admin", last_name: "Test", email: "admin@unit.invalid", password_hash: "unused", mfa_enabled: true, mfa_secret: "encrypted" },
                { staff_id: 2, role_id: 2, first_name: "Editor", last_name: "Test", email: "editor@unit.invalid", password_hash: "unused", mfa_enabled: true, mfa_secret: "encrypted" },
                { staff_id: 3, role_id: 3, first_name: "Viewer", last_name: "Test", email: "viewer@unit.invalid", password_hash: "unused", mfa_enabled: true, mfa_secret: "encrypted" },
                { staff_id: 4, role_id: 1, first_name: "Example", last_name: "Test", email: "admin@example.org", password_hash: "unused", mfa_enabled: true, mfa_secret: "encrypted" }
            ]);
            const form = email => ({ first_name: "Sample", last_name: "Contact", email, country: "Test", organization: "", phone: "", org_role: "", state_region: "", newsletter_opt_in: false, giving_range_id: null, university_program: "", message: "Please contact me about your work.", consent_to_contact: true, source_page: "/contact", pillars: [], supports: [] });
            const first = await saveInquiry(local, form("one@unit.invalid"), { inquiry_type_id: 1 });
            const repeat = await saveInquiry(local, form("one@unit.invalid"), { inquiry_type_id: 1 });
            const second = await saveInquiry(local, form("two@unit.invalid"), { inquiry_type_id: 1 });
            const i1 = await local("srca.inquiry").where({ inquiry_id: first }).first();
            const i2 = await local("srca.inquiry").where({ inquiry_id: repeat }).first();
            const i3 = await local("srca.inquiry").where({ inquiry_id: second }).first();
            assert.equal(i1.contact_id, i2.contact_id, "repeat email is deduplicated");
            assert.notEqual(i1.contact_id, i3.contact_id);
            assert.equal((await local("srca.contact").where({ contact_id: i1.contact_id }).first()).owner_staff_id, 1);
            assert.equal((await local("srca.contact").where({ contact_id: i3.contact_id }).first()).owner_staff_id, 2, "new owners are balanced by workload");
            assert.equal(Number((await local("srca.email_outbox").count("* as n").first()).n), 6);
            assert.equal(smtpSettings({ EMAIL_ENABLED: "false" }), null);
            assert.throws(() => smtpSettings({ EMAIL_ENABLED: "true" }));
            const settings = smtpSettings({ EMAIL_ENABLED: "true", SMTP_HOST: "smtp.invalid", SMTP_PORT: "587", SMTP_USER: "user", SMTP_PASSWORD: "pass", EMAIL_FROM: "srca@unit.invalid" });
            assert.equal(settings.transport.requireTLS, true);
            const sent = [];
            while (await deliverOne(local, { async sendMail(message) { sent.push(message); } }, settings, {})) { /* drain */ }
            assert.equal(sent.length, 6);
            assert.equal(sent.filter(m => m.subject.startsWith("Thank you")).length, 3);
            assert.ok(sent.every(m => !m.text.includes("Please contact me")), "messages do not expose inquiry content");
            assert.equal((await local("srca.inquiry").where({ inquiry_id: first }).first()).first_response_at, null, "automatic email is not a staff response");

            const [job] = await local("srca.email_outbox").insert({ inquiry_id: first, kind: "acknowledgment", recipient_email: "one@unit.invalid", status: "failed" }).onConflict(local.raw("(inquiry_id) WHERE kind = 'acknowledgment'")).ignore().returning("email_id");
            assert.equal(job, undefined, "each inquiry has at most one acknowledgment");
            const ack = await local("srca.email_outbox").where({ inquiry_id: first, kind: "acknowledgment" }).first();
            await local("srca.email_outbox").where({ email_id: ack.email_id }).update({ status: "pending", attempts: 4, next_attempt_at: local.fn.now() });
            await deliverOne(local, { async sendMail() { throw new Error("test SMTP outage with sensitive detail"); } }, settings, {});
            const failed = await local("srca.email_outbox").where({ email_id: ack.email_id }).first();
            assert.equal(failed.status, "failed");
            assert.equal(failed.last_error, "Email delivery failed");
            await local("srca.email_outbox").where({ email_id: ack.email_id }).update({ status: "pending", attempts: 0, next_attempt_at: local.fn.now() });
            await deliverOne(local, { async sendMail() {} }, settings, {});
            assert.equal((await local("srca.email_outbox").where({ email_id: ack.email_id }).first()).status, "sent");

            await local("srca.inquiry").where({ inquiry_id: first }).update({ submitted_at: local.raw("now() - interval '14 days'") });
            assert.ok(await local("srca.v_overdue_inquiries").where({ inquiry_id: first }).first());
            await local("srca.inquiry").where({ inquiry_id: first }).update({ first_response_at: local.fn.now() });
            assert.equal(await local("srca.v_overdue_inquiries").where({ inquiry_id: first }).first(), undefined);
            await local("srca.staff_user").whereIn("staff_id", [1, 2]).update({ is_active: false });
            const third = await saveInquiry(local, form("three@unit.invalid"), { inquiry_type_id: 1 });
            const unassigned = await local("srca.inquiry as i").join("srca.contact as c", "c.contact_id", "i.contact_id").where("i.inquiry_id", third).first("c.owner_staff_id");
            assert.equal(unassigned.owner_staff_id, null, "no eligible staff leaves inquiry unassigned");
            assert.equal(Number((await local("srca.email_outbox").where({ inquiry_id: third }).count("* as n").first()).n), 1);
            // Roll back so nothing from this test is kept.
            await trx.rollback();
        });
    // Always clean up, even if a check failed: stop the server, drop the
    // test schema and restore the settings changed above.
    } finally { await db.destroy(); await baseDb.destroy(); }
});
