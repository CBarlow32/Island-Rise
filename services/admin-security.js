const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const otp = require("otplib");

function key() {
    if (!/^[a-f\d]{64}$/i.test(process.env.MFA_ENCRYPTION_KEY || "")) throw new Error("MFA_ENCRYPTION_KEY must be 64 hexadecimal characters");
    return Buffer.from(process.env.MFA_ENCRYPTION_KEY, "hex");
}
function encryptSecret(secret) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
    const encrypted = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
    return ["v1", iv.toString("hex"), cipher.getAuthTag().toString("hex"), encrypted.toString("hex")].join(":");
}
function decryptSecret(value) {
    const [version, iv, tag, encrypted] = String(value || "").split(":");
    if (version !== "v1" || !iv || !tag || !encrypted) throw new Error("Invalid encrypted MFA secret");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "hex"));
    decipher.setAuthTag(Buffer.from(tag, "hex"));
    return Buffer.concat([decipher.update(Buffer.from(encrypted, "hex")), decipher.final()]).toString("utf8");
}
function normalizeAuthenticatorSecret(value) {
    const secret = String(value || "").replace(/[\s-]/g, "").replace(/=+$/, "").toUpperCase();
    if (!/^[A-Z2-7]{16,128}$/.test(secret)) throw new Error("The setup key is not a valid authenticator key. No account was changed.");
    return secret;
}
module.exports = { encryptSecret, decryptSecret, normalizeAuthenticatorSecret, bcrypt, otp };
