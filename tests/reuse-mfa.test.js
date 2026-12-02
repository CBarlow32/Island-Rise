const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { otp, normalizeAuthenticatorSecret, encryptSecret, decryptSecret } = require("../services/admin-security");

test("an existing authenticator key can be validated and encrypted without changing it", () => {
    const priorKey = process.env.MFA_ENCRYPTION_KEY;
    process.env.MFA_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");
    try {
        const original = otp.generateSecret();
        const formatted = original.toLowerCase().replace(/(.{4})/g, "$1 ");
        const restored = normalizeAuthenticatorSecret(formatted);
        assert.equal(restored, original);
        const code = otp.generateSync({ secret: original });
        assert.equal(otp.verifySync({ secret: restored, token: code }).valid, true);
        assert.equal(decryptSecret(encryptSecret(restored)), original);
        assert.throws(() => normalizeAuthenticatorSecret("invalid!key"), /not a valid authenticator key/);
    } finally {
        if (priorKey === undefined) delete process.env.MFA_ENCRYPTION_KEY;
        else process.env.MFA_ENCRYPTION_KEY = priorKey;
    }
});
