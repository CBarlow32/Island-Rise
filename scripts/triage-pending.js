// Catch up on inquiries that have no AI triage yet (for example, inquiries
// that arrived while the AI service was down or the API key was not set).
//
//   npm run triage:pending
//
// Skips inquiries already marked as spam. Safe to run any time, as often as you like.
require("dotenv").config();
const db = require("../db");
const { triagePending, pendingInquiryIds, MODEL } = require("../services/ai-triage");

// The app also does this automatically a few seconds after it starts
// (services/ai-triage.js, triagePendingInBackground). This command is for
// running it by hand, for example right after loading data.
async function main() {
    if (!process.env.ANTHROPIC_API_KEY) {
        console.error("ANTHROPIC_API_KEY is not set in .env, so there is nothing to do.");
        process.exitCode = 1;
        return;
    }
    console.log(`${(await pendingInquiryIds()).length} inquiries waiting for triage (model: ${MODEL}).`);
    const { pending, saved, stopped } = await triagePending();
    if (stopped) console.error(`Stopped after several failures in a row: check ANTHROPIC_API_KEY and the AI service. ${saved} of ${pending} triaged; run again later.`);
    else console.log(`Done: ${saved} triaged, ${pending - saved} failed (they will be retried next run).`);
}

// Close the database connection when finished so the command exits.
main()
    .catch((error) => { console.error(error); process.exitCode = 1; })
    .finally(() => db.destroy());
