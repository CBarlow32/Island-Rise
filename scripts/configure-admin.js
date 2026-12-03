// Usage: node scripts/configure-admin.js   (local development only)
// Creates ADMIN_SESSION_SECRET and MFA_ENCRYPTION_KEY in .env if missing.
// Initialize missing local secrets without rotating existing ones or printing them.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const dotenv = require("dotenv");
const db = require("../db");

// Refuses to replace an MFA key while encrypted secrets exist, because that
// would lock every staff member out of MFA.
async function main() {
    const file = path.join(__dirname, "../.env");
    if (!fs.existsSync(file)) throw new Error("Create .env from .env.example and configure the database first.");
    let text = fs.readFileSync(file, "utf8");
    const values = dotenv.parse(text);
    for (const name of ["ADMIN_SESSION_SECRET", "MFA_ENCRYPTION_KEY"]) {
        if (process.env[name] && process.env[name] !== (values[name] || "")) throw new Error(`${name} is supplied from outside .env. Set up secrets in your deployment's secret manager instead.`);
    }
    if (values.ADMIN_SESSION_SECRET && values.ADMIN_SESSION_SECRET.length < 32) throw new Error("Existing ADMIN_SESSION_SECRET is too short; correct it explicitly.");
    if (values.MFA_ENCRYPTION_KEY && !/^[a-f\d]{64}$/i.test(values.MFA_ENCRYPTION_KEY)) throw new Error("Existing MFA_ENCRYPTION_KEY is invalid; do not rotate it without an MFA recovery plan.");
    if (!values.MFA_ENCRYPTION_KEY) {
        const count = await db("srca.staff_user").whereNotNull("mfa_secret").count("* as n").first();
        if (Number(count.n) > 0) throw new Error("Existing MFA secrets found; recover the original MFA encryption key instead of generating a new one.");
    }
    const missing = [];
    if (!values.ADMIN_SESSION_SECRET) missing.push("ADMIN_SESSION_SECRET");
    if (!values.MFA_ENCRYPTION_KEY) missing.push("MFA_ENCRYPTION_KEY");
    if (!missing.length) return console.log("Staff secrets are already configured; no changes made.");
    for (const name of missing) {
        const assignment = name + "=" + crypto.randomBytes(32).toString("hex");
        const line = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=.*$`, "m");
        text = line.test(text) ? text.replace(line, assignment) : text.replace(/\s*$/, "\n") + assignment + "\n";
    }
    // mode 0o600: only this computer's user can read the .env file.
    fs.writeFileSync(file, text, { encoding: "utf8", mode: 0o600 });
    console.log(`Initialized ${missing.length} missing staff secret(s) in the local .env. Values were not printed.`);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => db.destroy());
