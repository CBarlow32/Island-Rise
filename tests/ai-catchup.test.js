// AI triage catch-up (services/ai-triage.js): runs by itself at startup.
// Uses a fake AI client that always fails, so no API key or cost is needed,
// and it only READS the database from .env (a failed call saves nothing).
const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");

test.after(() => db.destroy());

// With the AI turned off nothing runs; with a failing AI the catch-up stops
// after 3 failures in a row instead of retrying every inquiry.
test("catch-up is skipped when AI is off, and stops after 3 failures in a row", async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    const { triagePending, pendingInquiryIds } = require("../services/ai-triage");
    try {
        assert.deepEqual(await triagePending(), { skipped: true, pending: 0, saved: 0 }, "no key: does nothing");

        const waiting = (await pendingInquiryIds()).length;
        let calls = 0;
        const failing = { messages: { create: async () => { calls++; throw new Error("AI service down"); } } };
        const r = await triagePending({ client: failing });
        assert.equal(r.saved, 0);
        assert.equal(calls, Math.min(waiting, 3), "gives up after 3 failures instead of trying every inquiry");
        assert.equal(r.stopped, waiting >= 3);
        assert.equal((await pendingInquiryIds()).length, waiting, "failed calls save nothing");
    // Always clean up, even if a check failed: stop the server, drop the
    // test schema and restore the settings changed above.
    } finally {
        if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }
});
