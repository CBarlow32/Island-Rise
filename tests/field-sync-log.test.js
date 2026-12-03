// OKR KR1 rules in the field sync API (routes/field.js): how long a visit took
// to record, and how each sync attempt is labelled in srca.sync_event.
const test = require("node:test");
const assert = require("node:assert/strict");
const router = require("../routes/field");

test.after(() => require("../db").destroy());

// The form start time is ignored when it is impossible (after saving, or more
// than a day before), so a wrong phone clock can't skew the OKR timing.
test("form start time is kept only when it makes sense", () => {
    const saved = "2026-12-01T10:05:00.000Z";
    assert.equal(router.formStartedAt({ recorded_at: saved, form_started_at: "2026-12-01T10:02:30Z" }), "2026-12-01T10:02:30.000Z");
    assert.equal(router.formStartedAt({ recorded_at: saved }), null, "older app version: not timed");
    assert.equal(router.formStartedAt({ recorded_at: saved, form_started_at: "2026-12-01T10:06:00Z" }), null, "started after it was saved");
    assert.equal(router.formStartedAt({ recorded_at: saved, form_started_at: "2026-11-29T10:00:00Z" }), null, "more than 24 hours before");
    assert.equal(router.formStartedAt({ recorded_at: saved, form_started_at: "not a date" }), null);
});

// Each server response (201, 200, 409, 4xx, 5xx) gets the right sync label.
test("each sync response gets the right label", () => {
    assert.equal(router.syncOutcome(201, { success: true }), "accepted");
    assert.equal(router.syncOutcome(200, { success: true }), "duplicate");
    assert.equal(router.syncOutcome(409, { conflict_id: 7 }), "conflict");
    assert.equal(router.syncOutcome(409, { error: "Entry UUID conflict." }), "invalid");
    assert.equal(router.syncOutcome(400, { error: "Invalid entry type." }), "invalid");
    assert.equal(router.syncOutcome(500, { error: "Unable to synchronize entry." }), "error");
});
