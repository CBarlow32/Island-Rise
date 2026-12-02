// Run in a trusted, private terminal. Credentials are entered locally and
// only saved after the person confirms their authenticator code.
const readline = require("readline");
const { Writable } = require("stream");
const db = require("../db");
const { encryptSecret, bcrypt, otp } = require("../services/admin-security");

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
async function main() {
    const [mode, address, role, firstName, lastName] = process.argv.slice(2);
    if (!["--create", "--reset"].includes(mode) || !address || (mode === "--create" && (!role || !firstName || !lastName))) {
        throw new Error('Usage: node scripts/provision-admin.js --create email admin|editor|viewer|field "First" "Last"\nOr reset an existing account: node scripts/provision-admin.js --reset email');
    }
    const email = address.trim().toLowerCase();
    if (email.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Enter a valid email address.");
    if (mode === "--create" && (!["admin", "editor", "viewer", "field"].includes(role) || !firstName.trim() || !lastName.trim() || firstName.length > 50 || lastName.length > 50)) throw new Error("Enter an admin, editor, viewer or field role and valid first and last names.");
    const matches = await db("srca.staff_user").whereRaw("lower(email) = ?", [email]).select("staff_id", "is_active");
    if (mode === "--create" && matches.length) throw new Error("A staff account with this email already exists. It was not changed.");
    if (mode === "--reset" && (matches.length !== 1 || !matches[0].is_active)) throw new Error("Exactly one active staff account must match this email.");
    const password = await promptHidden("Choose a password (at least 14 characters, at most 72 UTF-8 bytes): ");
    if (password.length < 14 || Buffer.byteLength(password, "utf8") > 72) throw new Error("Password must be at least 14 characters and no more than 72 UTF-8 bytes.");
    if (await promptHidden("Confirm the password: ") !== password) throw new Error("Passwords did not match; no account was changed.");
    const secret = otp.generateSecret();
    const encrypted = encryptSecret(secret);
    console.log("Enter this setup key in your authenticator app (keep it private):", secret);
    console.log("Authenticator URI:", otp.generateURI({ issuer: "SRCA Staff", label: email, secret }));
    const token = (await promptHidden("Enter the six-digit authenticator code: ")).trim();
    const result = otp.verifySync({ secret, token });
    if (!result.valid) throw new Error("Code did not match; no account was changed.");
    const hash = await bcrypt.hash(password, 12);
    await db.transaction(async trx => {
        await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(lower(?), 0))", [email]);
        const existing = await trx("srca.staff_user").whereRaw("lower(email) = ?", [email]).select("staff_id", "is_active").forUpdate();
        if (mode === "--create") {
            if (existing.length) throw new Error("A staff account with this email already exists. It was not changed.");
            const selectedRole = await trx("srca.role").where({ role_name: role }).first("role_id");
            if (!selectedRole) throw new Error("The requested role is missing from the database.");
            const [created] = await trx("srca.staff_user").insert({ role_id: selectedRole.role_id, first_name: firstName.trim(), last_name: lastName.trim(), email, password_hash: hash, mfa_secret: encrypted, mfa_enabled: true, mfa_last_step: result.timeStep }).returning("staff_id");
            await trx("srca.audit_log").insert({ action: "create", table_name: "staff_user", record_id: created.staff_id, details: JSON.stringify({ provisioned_locally: true, role }) });
        } else {
            if (existing.length !== 1 || !existing[0].is_active) throw new Error("Exactly one active staff account must match this email.");
            await trx("srca.staff_user").where({ staff_id: existing[0].staff_id }).update({ password_hash: hash, mfa_secret: encrypted, mfa_enabled: true, mfa_last_step: result.timeStep });
            await trx("srca.audit_log").insert({ action: "update", table_name: "staff_user", record_id: existing[0].staff_id, details: JSON.stringify({ credentials_reset_locally: true }) });
        }
    });
    console.log("Enrollment complete. Wait for the next authenticator code before signing in.");
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => db.destroy());
