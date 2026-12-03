// =====================================================================
// services/admin-security.js: shared helpers for staff passwords and MFA.
// Authenticator (TOTP) secrets are stored ENCRYPTED in the database, so a
// stolen database backup is not enough to generate staff sign-in codes.
// =====================================================================
const crypto = require("crypto");
// bcryptjs hashes passwords (slow on purpose); otplib checks 6-digit codes.
const bcrypt = require("bcryptjs");
const otp = require("otplib");

// The 32-byte encryption key comes from the MFA_ENCRYPTION_KEY environment
// variable (64 hex characters) and is never stored in the database.
function key() {
    if (!/^[a-f\d]{64}$/i.test(process.env.MFA_ENCRYPTION_KEY || "")) throw new Error("MFA_ENCRYPTION_KEY must be 64 hexadecimal characters");
    return Buffer.from(process.env.MFA_ENCRYPTION_KEY, "hex");
}
// Encrypts an authenticator secret with AES-256-GCM, which also detects any
// tampering. A fresh random IV is used every time. Stored as
// "v1:iv:tag:ciphertext" so the format can change later without confusion.
function encryptSecret(secret) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
    const encrypted = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
    return ["v1", iv.toString("hex"), cipher.getAuthTag().toString("hex"), encrypted.toString("hex")].join(":");
}
// Reverses encryptSecret. Throws if the value was altered or the key is wrong.
function decryptSecret(value) {
    const [version, iv, tag, encrypted] = String(value || "").split(":");
    if (version !== "v1" || !iv || !tag || !encrypted) throw new Error("Invalid encrypted MFA secret");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "hex"));
    decipher.setAuthTag(Buffer.from(tag, "hex"));
    return Buffer.concat([decipher.update(Buffer.from(encrypted, "hex")), decipher.final()]).toString("utf8");
}
// Cleans up a setup key typed by a person (spaces, dashes, lower case) and
// checks it is a valid base32 authenticator key.
function normalizeAuthenticatorSecret(value) {
    const secret = String(value || "").replace(/[\s-]/g, "").replace(/=+$/, "").toUpperCase();
    if (!/^[A-Z2-7]{16,128}$/.test(secret)) throw new Error("The setup key is not a valid authenticator key. No account was changed.");
    return secret;
}
// Shared with routes/admin.js, routes/staff.js and the setup scripts.
module.exports = { encryptSecret, decryptSecret, normalizeAuthenticatorSecret, bcrypt, otp };
