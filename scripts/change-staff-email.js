// Usage: node scripts/change-staff-email.js old@example.org new@example.org
// Change a login identifier without resetting its password or authenticator.
const db = require("../db");
// Checks both addresses, locks them so nothing else can change them at the
// same moment, then updates the email and writes an audit-log row.
async function main() {
    const [oldAddress, newAddress] = process.argv.slice(2);
    const oldEmail = String(oldAddress || "").trim().toLowerCase();
    const newEmail = String(newAddress || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(oldEmail) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail) || newEmail.length > 255 || oldEmail === newEmail) throw new Error("Usage: node scripts/change-staff-email.js old@example.org new@example.org");
    await db.transaction(async trx => {
        for (const email of [oldEmail, newEmail].sort()) await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(lower(?), 0))", [email]);
        const old = await trx("srca.staff_user").whereRaw("lower(email) = ?", [oldEmail]).select("staff_id").forUpdate();
        if (old.length !== 1) throw new Error("Exactly one staff account must match the old email.");
        if (await trx("srca.staff_user").whereRaw("lower(email) = ?", [newEmail]).first()) throw new Error("The new email already belongs to a staff account.");
        await trx("srca.staff_user").where({ staff_id: old[0].staff_id }).update({ email: newEmail });
        await trx("srca.audit_log").insert({ action: "update", table_name: "staff_user", record_id: old[0].staff_id, details: JSON.stringify({ email_changed_locally: true }) });
    });
    console.log("Staff login email updated. The password and authenticator are unchanged.");
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => db.destroy());
