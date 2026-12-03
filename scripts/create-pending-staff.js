// Usage: node scripts/create-pending-staff.js email role "First" "Last"
// The account gets an unknown random password, so nobody can use it until
// it is set up with provision-admin.js --reset (or a setup link).
// Create a staff record that cannot sign in until the recipient enrolls MFA.
const crypto = require("crypto");
const db = require("../db");
const { bcrypt } = require("../services/admin-security");

async function main() {
    const [address, role, firstName, lastName] = process.argv.slice(2);
    const email = String(address || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 255 || !["admin", "editor", "viewer"].includes(role) || !firstName?.trim() || !lastName?.trim() || firstName.length > 50 || lastName.length > 50) throw new Error('Usage: node scripts/create-pending-staff.js email admin|editor|viewer "First" "Last"');
    const hash = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 12);
    await db.transaction(async trx => {
        await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(lower(?), 0))", [email]);
        if (await trx("srca.staff_user").whereRaw("lower(email) = ?", [email]).first()) throw new Error("An account with this email already exists; it was not changed.");
        const selectedRole = await trx("srca.role").where({ role_name: role }).first("role_id");
        if (!selectedRole) throw new Error("The selected role is missing from the database.");
        const [staff] = await trx("srca.staff_user").insert({ role_id: selectedRole.role_id, first_name: firstName.trim(), last_name: lastName.trim(), email, password_hash: hash, mfa_enabled: false }).returning("staff_id");
        await trx("srca.audit_log").insert({ action: "create", table_name: "staff_user", record_id: staff.staff_id, details: JSON.stringify({ provisioned_locally: true, role, pending_mfa: true }) });
    });
    console.log("Account prepared. It cannot sign in until password and MFA enrollment are completed.");
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => db.destroy());
