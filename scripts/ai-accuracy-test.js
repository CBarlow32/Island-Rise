// AI triage accuracy test (brief: "test accuracy on at least 30 real or
// realistic inquiries and report the results").
//
//   npm run ai:test
//
// Runs the SAME function the website uses (services/ai-triage.js) on every
// inquiry that has an answer key in srca.ai_eval_label, compares the AI's
// answers with the expected ones, and writes:
//   docs/ai-accuracy-results.md   summary + every inquiry + what it got wrong
//   docs/ai-accuracy-results.csv  the same rows for Excel
// It does NOT write to srca.ai_triage, so test runs never mix with real triage.
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const db = require("../db");
const { loadInquiryForAI, suggestTriage, MODEL } = require("../services/ai-triage");

const SPAM_THRESHOLD = 0.5; // spam_score at or above this counts as "flagged as spam"
const PARALLEL = 3;         // a few at a time, to stay well under API rate limits

const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : "n/a");

// The expected answers for each test inquiry, stored apart from the AI's data.
async function loadAnswerKey() {
    return db("srca.ai_eval_label as k")
        .join("srca.inquiry_type as t", "t.inquiry_type_id", "k.expected_type_id")
        .leftJoin("srca.pillar as p", "p.pillar_id", "k.expected_pillar_id")
        .orderBy("k.inquiry_id")
        .select("k.inquiry_id", "t.type_name as type", "p.slug as pillar",
            "k.expected_value as value", "k.expected_is_spam as is_spam");
}

// Runs the AI on every test inquiry (3 at a time), then scores and writes
// the report. options.client lets a test pass in a fake AI.
async function run(options = {}) {
    const key = await loadAnswerKey();
    if (!key.length) throw new Error("No answer key found. Run database/srca_schema.sql first.");

    const rows = [];
    for (let i = 0; i < key.length; i += PARALLEL) {
        const batch = key.slice(i, i + PARALLEL);
        const results = await Promise.all(batch.map(async (exp) => {
            const inq = await loadInquiryForAI(exp.inquiry_id);
            const r = await suggestTriage(inq, options);
            return { exp, inq, r };
        }));
        rows.push(...results);
        process.stdout.write(`\r${rows.length}/${key.length} inquiries tested`);
    }
    process.stdout.write("\n");

    // ---- Score ----
    const s = { total: rows.length, failed: 0, typeOk: 0, pillarOk: 0, valueOk: 0, real: 0,
        spamCaught: 0, spamTotal: 0, falseSpam: 0, inTok: 0, outTok: 0, ms: 0 };
    const detail = rows.map(({ exp, inq, r }) => {
        if (!r) { s.failed += 1; return { exp, inq, failed: true }; }
        const a = r.suggestion;
        const flagged = a.spam_score >= SPAM_THRESHOLD;
        s.inTok += r.usage.input_tokens || 0;
        s.outTok += r.usage.output_tokens || 0;
        s.ms += r.ms;
        const row = { exp, inq, a, flagged, typeOk: null, pillarOk: null, valueOk: null };
        if (exp.is_spam) {
            s.spamTotal += 1;
            if (flagged) s.spamCaught += 1;
        } else {
            // Type, pillar and value are scored on real inquiries only
            s.real += 1;
            if (flagged) s.falseSpam += 1;
            row.typeOk = a.inquiry_type === exp.type;
            row.pillarOk = a.pillar === exp.pillar;
            row.valueOk = a.value === exp.value;
            if (row.typeOk) s.typeOk += 1;
            if (row.pillarOk) s.pillarOk += 1;
            if (row.valueOk) s.valueOk += 1;
        }
        return row;
    });
    const answered = s.total - s.failed;

    // ---- Report ----
    const when = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
    const mark = (ok) => (ok === null ? "" : ok ? "yes" : "**no**");
    const md = [];
    md.push("# AI triage accuracy test", "");
    md.push(`- **Date:** ${when}`);
    md.push(`- **Model:** ${MODEL}`);
    md.push(`- **Inquiries tested:** ${s.total} (${s.total - s.spamTotal} real, ${s.spamTotal} spam)${s.failed ? `, ${s.failed} failed to get an answer` : ""}`);
    md.push("- **Answer key:** `srca.ai_eval_label`, written by the team before the test; the model never sees it.");
    md.push(`- **Spam rule:** flagged when spam_score is ${SPAM_THRESHOLD} or higher.`, "");
    md.push("## Results", "");
    md.push("| Measure | Result |", "|---|---|");
    md.push(`| Inquiry type correct (real inquiries) | ${s.typeOk} of ${s.real} (${pct(s.typeOk, s.real)}) |`);
    md.push(`| Main pillar correct (real inquiries) | ${s.pillarOk} of ${s.real} (${pct(s.pillarOk, s.real)}) |`);
    md.push(`| Likely value correct (real inquiries) | ${s.valueOk} of ${s.real} (${pct(s.valueOk, s.real)}) |`);
    md.push(`| Spam caught | ${s.spamCaught} of ${s.spamTotal} |`);
    md.push(`| Real inquiries wrongly flagged as spam | ${s.falseSpam} of ${s.real} |`);
    md.push(`| Average response time | ${answered ? (s.ms / answered / 1000).toFixed(1) : "n/a"} s |`);
    md.push(`| Tokens used (whole test) | ${s.inTok.toLocaleString()} in, ${s.outTok.toLocaleString()} out |`);
    md.push(`| Average tokens per inquiry | ${answered ? Math.round(s.inTok / answered) : 0} in, ${answered ? Math.round(s.outTok / answered) : 0} out |`, "");
    md.push("Use the average tokens per inquiry with the model's current price per million tokens to estimate the monthly cost in the AI doc.", "");

    md.push("## Every inquiry", "");
    md.push("| # | Expected type / pillar / value | AI type / pillar / value | Spam (expected → AI score) | Type | Pillar | Value |");
    md.push("|---|---|---|---|---|---|---|");
    for (const d of detail) {
        const e = d.exp;
        const expTxt = `${e.type} / ${e.pillar || "-"} / ${e.value}`;
        if (d.failed) { md.push(`| ${e.inquiry_id} | ${expTxt} | *no answer* | | | | |`); continue; }
        md.push(`| ${e.inquiry_id} | ${expTxt} | ${d.a.inquiry_type} / ${d.a.pillar} / ${d.a.value} | ${e.is_spam ? "spam" : "real"} → ${d.a.spam_score.toFixed(2)}${d.flagged !== e.is_spam ? " **(wrong)**" : ""} | ${mark(d.typeOk)} | ${mark(d.pillarOk)} | ${mark(d.valueOk)} |`);
    }
    md.push("");

    const misses = detail.filter((d) => !d.failed && (d.typeOk === false || d.pillarOk === false || d.flagged !== d.exp.is_spam));
    md.push("## What it got wrong (type, pillar or spam)", "");
    if (!misses.length) md.push("Nothing.");
    for (const d of misses) {
        md.push(`- **#${d.exp.inquiry_id}**: expected ${d.exp.type} / ${d.exp.pillar || "-"}${d.exp.is_spam ? " (spam)" : ""}, AI said ${d.a.inquiry_type} / ${d.a.pillar}${d.flagged ? " (spam)" : ""}. AI's reason: "${d.a.reason}"`);
        md.push(`  - Message: "${d.inq.message.slice(0, 160)}${d.inq.message.length > 160 ? "..." : ""}"`);
        md.push("  - *Why (team to fill in):* ");
    }
    md.push("", "Value (low/medium/high) is a judgment call, so value misses are listed in the table above but not here.");

    // The same results as a CSV file for Excel, with quotes escaped.
    const csv = [["inquiry_id", "expected_type", "expected_pillar", "expected_value", "expected_spam",
        "ai_type", "ai_pillar", "ai_value", "ai_spam_score", "ai_flagged_spam", "type_ok", "pillar_ok", "value_ok", "ai_reason"]];
    for (const d of detail) {
        const e = d.exp;
        csv.push(d.failed
            ? [e.inquiry_id, e.type, e.pillar, e.value, e.is_spam, "", "", "", "", "", "", "", "", "no answer"]
            : [e.inquiry_id, e.type, e.pillar, e.value, e.is_spam, d.a.inquiry_type, d.a.pillar, d.a.value,
                d.a.spam_score, d.flagged, d.typeOk, d.pillarOk, d.valueOk, d.a.reason]);
    }
    const csvText = csv.map((r) => r.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");

    // Write both reports into docs/ (or a folder the caller chooses).
    const outDir = options.outDir || path.join(__dirname, "..", "docs");
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "ai-accuracy-results.md"), md.join("\n") + "\n");
    fs.writeFileSync(path.join(outDir, "ai-accuracy-results.csv"), csvText + "\n");

    console.log(`Type ${pct(s.typeOk, s.real)} · Pillar ${pct(s.pillarOk, s.real)} · Value ${pct(s.valueOk, s.real)} · ` +
        `Spam caught ${s.spamCaught}/${s.spamTotal} · False spam ${s.falseSpam}` + (s.failed ? ` · ${s.failed} failed` : ""));
    console.log(`Report written to ${path.join(outDir, "ai-accuracy-results.md")}`);
    return s;
}

// Exported so a test can run it with a fake AI client.
module.exports = { run };

// Run directly with `npm run ai:test`.
if (require.main === module) {
    if (!process.env.ANTHROPIC_API_KEY) {
        console.error("Set ANTHROPIC_API_KEY in .env before running the accuracy test.");
        process.exit(1);
    }
    run()
        .catch((error) => { console.error(error); process.exitCode = 1; })
        .finally(() => db.destroy());
}
