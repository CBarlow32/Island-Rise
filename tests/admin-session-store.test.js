// Verify the real PostgreSQL session store with a uniquely named disposable row.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const session = require("express-session");
const Store = require("connect-pg-simple")(session);
const db = require("../db");

// Staff logins are stored in PostgreSQL so they work across several AWS
// servers; this checks a session can be saved, read back and removed.
test("PostgreSQL session store persists and removes a session", async () => {
    const store = new Store({ conObject: db.client.config.connection, schemaName: "srca", tableName: "session", createTableIfMissing: false, pruneSessionInterval: false });
    const sid = "test-" + crypto.randomBytes(24).toString("hex");
    const call = (name, ...args) => new Promise((resolve, reject) => store[name](...args, (error, value) => error ? reject(error) : resolve(value)));
    try {
        await call("set", sid, { cookie: { expires: new Date(Date.now() + 60000), originalMaxAge: 60000 }, marker: "session-test" });
        assert.equal((await call("get", sid)).marker, "session-test");
        await call("destroy", sid);
        assert.ok((await call("get", sid)) == null);
    // Always clean up, even if a check failed: stop the server, drop the
    // test schema and restore the settings changed above.
    } finally {
        await call("destroy", sid);
        await store.close();
        await db.destroy();
    }
});
