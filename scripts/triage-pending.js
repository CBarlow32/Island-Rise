// Catch up on inquiries that have no AI triage yet (for example, inquiries
// that arrived while the AI service was down or the API key was not set).
//
//   npm run triage:pending
//
// Skips inquiries already marked as spam. Safe to run any time, as often as you like.
require("dotenv").config();
const db = require("../db");
const { triageAndSave, MODEL } = require("../services/ai-triage");

async function main() {
    if (!process.env.ANTHROPIC_API_KEY) {
        console.error("ANTHROPIC_API_KEY is not set in .env, so there is nothing to do.");
        process.exitCode = 1;
        return;
    }
    const pending = await db("srca.inquiry as i")
        .leftJoin("srca.ai_triage as t", "t.inquiry_id", "i.inquiry_id")
        .whereNull("t.triage_id")
        .where("i.is_spam", false)
        .orderBy("i.submitted_at")
        .pluck("i.inquiry_id");

    console.log(`${pending.length} inquiries waiting for triage (model: ${MODEL}).`);
    let saved = 0;
    for (const id of pending) {
        if (await triageAndSave(id)) saved += 1;
    }
    console.log(`Done: ${saved} triaged, ${pending.length - saved} failed (they will be retried next run).`);
}

main()
    .catch((error) => { console.error(error); process.exitCode = 1; })
    .finally(() => db.destroy());
