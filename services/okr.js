// ---------------------------------------------------------------------
// OKR tracking for the admin dashboard
//
// Key Result 2 (Product Goal card in Trello):
//   "Increase donor and partner inquiries through the Get Involved form
//    by 25% within 6 months of launch."
//
// How it's measured:
// - Counts inquiries from donors and partners: inquiry types donor, funder,
//   university and business. Spam is never counted.
// - Every inquiry form on the site counts (Get Involved, Contact, university
//   applications). The source_page field shows which page each one came from,
//   so the team can see which pages bring people in.
// - Baseline = the launch month: OKR_BASELINE_MONTH (YYYY-MM) in .env, or the
//   first month with any donor/partner inquiry if it isn't set.
// - Target = baseline + 25%, compared with the latest COMPLETE month (the
//   current month is still filling up), and due 6 months after the baseline.
// - Months are calendar months in UTC.
// ---------------------------------------------------------------------
const PARTNER_TYPES = ["donor", "funder", "university", "business"];
const TARGET_GROWTH = 0.25;
const WINDOW_MONTHS = 6;

// Small helpers for "YYYY-MM" month keys, used for every month calculation.
const monthKey = d => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
const addMonths = (key, n) => { const [y, m] = key.split("-").map(Number); return monthKey(new Date(Date.UTC(y, m - 1 + n, 1))); };
const monthLabel = key => { const [y, m] = key.split("-").map(Number); return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" }); };
const validMonth = s => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(s || ""));

// "/get-involved?type=donor" -> "/get-involved"; "/university-projects/3/apply" -> "/university-projects/…/apply"
function normalizeSource(page) {
    let p = String(page || "").split(/[?#]/)[0].trim().toLowerCase();
    if (!p.startsWith("/")) return "(unknown)";
    p = p.replace(/\/+$/, "") || "/";
    return p.replace(/^\/university-projects\/\d+\/apply$/, "/university-projects/…/apply");
}

// Everything the dashboard panel needs for KR2. `now` and `baselineMonth` can be passed in for tests.
async function inquiryKr(db, { now = new Date(), baselineMonth = process.env.OKR_BASELINE_MONTH, months = WINDOW_MONTHS } = {}) {
    // Count non-spam inquiries per month, type and source page in one query.
    const rows = await db("srca.inquiry as i")
        .join("srca.inquiry_type as t", "t.inquiry_type_id", "i.inquiry_type_id")
        .where("i.is_spam", false)
        .select("i.source_page", "t.type_name")
        .select(db.raw("to_char(date_trunc('month', i.submitted_at AT TIME ZONE 'UTC'), 'YYYY-MM') AS month"))
        .count("* as n")
        .groupByRaw("1, 2, 3");

    const current = monthKey(now);
    const partnersByMonth = {};
    const sources = {};
    for (const r of rows) {
        const n = Number(r.n);
        if (PARTNER_TYPES.includes(r.type_name)) partnersByMonth[r.month] = (partnersByMonth[r.month] || 0) + n;
        const s = normalizeSource(r.source_page);
        sources[s] = sources[s] || { page: s, byMonth: {}, total: 0 };
        sources[s].byMonth[r.month] = (sources[s].byMonth[r.month] || 0) + n;
        sources[s].total += n;
    }

    // Baseline month, the six months shown on the chart, and the latest complete
    // month to compare with the baseline.
    const firstMonth = Object.keys(partnersByMonth).sort()[0] || null;
    const baseline = validMonth(baselineMonth) ? baselineMonth : firstMonth;
    const window = Array.from({ length: months }, (_, i) => addMonths(current, i - months + 1));
    const latestComplete = addMonths(current, -1);

    let kr = null;
    if (baseline) {
        const baseCount = partnersByMonth[baseline] || 0;
        const latestCount = partnersByMonth[latestComplete] || 0;
        const target = Math.ceil(baseCount * (1 + TARGET_GROWTH));
        const comparable = latestComplete > baseline;
        kr = {
            baseline, baselineLabel: monthLabel(baseline), baseCount, target,
            deadlineLabel: monthLabel(addMonths(baseline, WINDOW_MONTHS)),
            latest: latestComplete, latestLabel: monthLabel(latestComplete), latestCount,
            comparable,
            change: comparable && baseCount ? (latestCount - baseCount) / baseCount : null,
            met: comparable && baseCount > 0 && latestCount >= target,
            pastDeadline: latestComplete >= addMonths(baseline, WINDOW_MONTHS)
        };
    }

    return {
        kr,
        months: window.map(m => ({ key: m, label: monthLabel(m), partial: m === current, partners: partnersByMonth[m] || 0 })),
        sources: Object.values(sources).sort((a, b) => b.total - a.total || a.page.localeCompare(b.page)),
        partnerTypes: PARTNER_TYPES
    };
}

// ---------------------------------------------------------------------
// Key Result 1 (Product Goal card):
//   "95% of field entries recorded offline sync with no data lost or
//    duplicated, and a visit takes under 3 minutes to record."
//
// Sync success rate, from srca.sync_event (one row per sync attempt):
// - An entry (one client_uuid from the phone) counts as synced cleanly once
//   it has an 'accepted' or 'duplicate' result. 'duplicate' means a retry the
//   server recognised and did NOT save twice: the dedupe working.
// - An entry with only failed attempts ('error' / 'invalid') hasn't reached
//   the server yet, so it counts against the rate until it does.
// - 'conflict' rows (same entry edited on two phones) are shown separately:
//   both versions are kept for staff, so nothing is lost.
// - Limit: an entry that never even tried to sync (phone lost or wiped) can't
//   be seen by the server. The field app's own "waiting to sync" list covers that.
//
// Time to record a visit = recorded_at minus form_started_at (both set by the
// phone). Forms left open over 2 hours are left out as "left open", not timed.
// Goal: median under 3 minutes; we also show the share under 3 minutes.
//
// Period: from OKR_BASELINE_MONTH (like KR2) if set, otherwise everything.
// ---------------------------------------------------------------------
const SYNC_TARGET = 0.95;
const RECORD_TARGET_SECONDS = 180;
const LEFT_OPEN_SECONDS = 2 * 60 * 60;

// Sync success rate and time to record a visit (see the explanation above).
async function syncKr(db, { baselineMonth = process.env.OKR_BASELINE_MONTH } = {}) {
    const since = validMonth(baselineMonth) ? `${baselineMonth}-01T00:00:00Z` : null;

    const eventsQ = db("srca.sync_event").select("outcome").count("* as n").groupBy("outcome");
    const perEntryQ = db("srca.sync_event")
        .select("client_uuid")
        .select(db.raw("bool_or(outcome IN ('accepted','duplicate')) AS ok"))
        .groupBy("client_uuid");
    const timesQ = db("srca.field_entry")
        .whereNotNull("form_started_at")
        .select(db.raw("EXTRACT(EPOCH FROM (recorded_at - form_started_at))::float AS secs"));
    if (since) { eventsQ.where("created_at", ">=", since); perEntryQ.where("created_at", ">=", since); timesQ.where("recorded_at", ">=", since); }
    const [events, perEntry, times] = await Promise.all([eventsQ, perEntryQ, timesQ]);

    const outcomes = { accepted: 0, duplicate: 0, conflict: 0, invalid: 0, error: 0 };
    events.forEach(e => { outcomes[e.outcome] = Number(e.n); });
    const entries = perEntry.length;
    const synced = perEntry.filter(r => r.ok).length;
    const rate = entries ? synced / entries : null;

    // Median: the middle value of the sorted times (average of the middle two
    // when there is an even number).
    const all = times.map(t => Number(t.secs)).filter(v => v >= 0);
    const timed = all.filter(v => v <= LEFT_OPEN_SECONDS).sort((a, b) => a - b);
    const median = timed.length ? (timed.length % 2 ? timed[(timed.length - 1) / 2] : (timed[timed.length / 2 - 1] + timed[timed.length / 2]) / 2) : null;
    const under = timed.filter(v => v <= RECORD_TARGET_SECONDS).length;

    return {
        periodLabel: since ? `since ${monthLabel(baselineMonth)}` : "all time",
        sync: {
            entries, synced, notYet: entries - synced, rate, target: SYNC_TARGET,
            met: rate !== null && rate >= SYNC_TARGET,
            outcomes, attempts: Object.values(outcomes).reduce((a, b) => a + b, 0)
        },
        record: {
            timed: timed.length, leftOpen: all.length - timed.length, median,
            under, shareUnder: timed.length ? under / timed.length : null,
            targetSeconds: RECORD_TARGET_SECONDS,
            met: median !== null && median < RECORD_TARGET_SECONDS
        }
    };
}

// Used by the admin dashboard (routes/admin.js) and its tests.
module.exports = { inquiryKr, syncKr, normalizeSource, PARTNER_TYPES, TARGET_GROWTH, SYNC_TARGET, RECORD_TARGET_SECONDS };
