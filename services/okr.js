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

module.exports = { inquiryKr, normalizeSource, PARTNER_TYPES, TARGET_GROWTH };
