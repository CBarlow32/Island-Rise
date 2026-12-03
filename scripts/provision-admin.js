// Usage:
//   node scripts/provision-admin.js --create email role "First" "Last"
//   node scripts/provision-admin.js --reset email      (new password + MFA)
//   node scripts/provision-admin.js --reuse-key email  (restore a saved key)
// Run in a trusted, private terminal. Credentials are entered locally and
// only saved after the person confirms their authenticator code.
const readline = require("readline");
const { Writable } = require("stream");
const db = require("../db");
const { encryptSecret, normalizeAuthenticatorSecret, bcrypt, otp } = require("../services/admin-security");

// Asks a question without showing what is typed (for passwords and codes).
function promptHidden(message) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Run this command in an interactive terminal.");
    process.stdout.write(message);
    const silent = new Writable({ write(chunk, encoding, callback) { callback(); } });
    const rl = readline.createInterface({ input: process.stdin, output: silent, terminal: true });
    return new Promise((resolve, reject) => {
        rl.once("SIGINT", () => { rl.close(); process.stdout.write("\n"); reject(new Error("Enrollment cancelled.")); });
        rl.question("", answer => { rl.close(); process.stdout.write("\n"); resolve(answer); });
    });
}
// Checks the arguments, the password and the authenticator code BEFORE
// changing the database, so a mistake never leaves a half-made account.
async function main() {
    const [mode, address, role, firstName, lastName] = process.argv.slice(2);
    if (!["--create", "--reset", "--reuse-key"].includes(mode) || !address || (mode === "--create" && (!role || !firstName || !lastName))) {
        throw new Error('Usage: node scripts/provision-admin.js --create email admin|editor|viewer|field "First" "Last"\nOr reset an existing account: node scripts/provision-admin.js --reset email\nOr restore an existing authenticator key: node scripts/provision-admin.js --reuse-key email');
    }
    const email = address.trim().toLowerCase();
    if (email.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Enter a valid email address.");
    if (mode === "--create" && (!["admin", "editor", "viewer", "field"].includes(role) || !firstName.trim() || !lastName.trim() || firstName.length > 50 || lastName.length > 50)) throw new Error("Enter an admin, editor, viewer or field role and valid first and last names.");
    const matches = await db("srca.staff_user").whereRaw("lower(email) = ?", [email]).select("staff_id", "is_active", "mfa_enabled", "mfa_secret");
    if (mode === "--create" && matches.length) throw new Error("A staff account with this email already exists. It was not changed.");
    if (mode !== "--create" && (matches.length !== 1 || !matches[0].is_active)) throw new Error("Exactly one active staff account must match this email.");
    if (mode === "--reuse-key" && (matches[0].mfa_enabled || matches[0].mfa_secret)) throw new Error("This account already has MFA configured. No account was changed.");
    const password = await promptHidden("Choose a password (at least 14 characters, at most 72 UTF-8 bytes): ");
    if (password.length < 14 || Buffer.byteLength(password, "utf8") > 72) throw new Error("Password must be at least 14 characters and no more than 72 UTF-8 bytes.");
    if (await promptHidden("Confirm the password: ") !== password) throw new Error("Passwords did not match; no account was changed.");
    const secret = mode === "--reuse-key"
        ? normalizeAuthenticatorSecret(await promptHidden("Enter the original authenticator setup key: "))
        : otp.generateSecret();
    const encrypted = encryptSecret(secret);
    if (mode !== "--reuse-key") {
        console.log("Enter this setup key in your authenticator app (keep it private):", secret);
        console.log("Authenticator URI:", otp.generateURI({ issuer: "SR&C Staff", label: email, secret }));
    } else {
        console.log("Use the existing Google Authenticator entry associated with that key.");
    }
    const token = (await promptHidden("Enter the six-digit authenticator code: ")).trim();
    let result;
    try { result = otp.verifySync({ secret, token }); } catch (_) { throw new Error("The setup key or code could not be verified; no account was changed."); }
    if (!result.valid) throw new Error("Code did not match; no account was changed.");
    // Save inside one transaction, locked on this email address.
    const hash = await bcrypt.hash(password, 12);
    await db.transaction(async trx => {
        await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(lower(?), 0))", [email]);
        const existing = await trx("srca.staff_user").whereRaw("lower(email) = ?", [email]).select("staff_id", "is_active", "mfa_enabled", "mfa_secret").forUpdate();
        if (mode === "--create") {
            if (existing.length) throw new Error("A staff account with this email already exists. It was not changed.");
            const selectedRole = await trx("srca.role").where({ role_name: role }).first("role_id");
            if (!selectedRole) throw new Error("The requested role is missing from the database.");
            const [created] = await trx("srca.staff_user").insert({ role_id: selectedRole.role_id, first_name: firstName.trim(), last_name: lastName.trim(), email, password_hash: hash, mfa_secret: encrypted, mfa_enabled: true, mfa_last_step: result.timeStep }).returning("staff_id");
            await trx("srca.audit_log").insert({ action: "create", table_name: "staff_user", record_id: created.staff_id, details: JSON.stringify({ provisioned_locally: true, role }) });
        } else {
            if (existing.length !== 1 || !existing[0].is_active) throw new Error("Exactly one active staff account must match this email.");
            if (mode === "--reuse-key" && (existing[0].mfa_enabled || existing[0].mfa_secret)) throw new Error("This account already has MFA configured. No account was changed.");
            await trx("srca.staff_user").where({ staff_id: existing[0].staff_id }).update({ password_hash: hash, mfa_secret: encrypted, mfa_enabled: true, mfa_last_step: result.timeStep });
            await trx("srca.audit_log").insert({ action: "update", table_name: "staff_user", record_id: existing[0].staff_id, details: JSON.stringify({ credentials_reset_locally: true, reused_authenticator_key: mode === "--reuse-key" }) });
        }
    });
    console.log("Enrollment complete. Wait for the next authenticator code before signing in.");
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => db.destroy());
