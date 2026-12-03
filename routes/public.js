// PUBLIC WEBSITE ROUTES
// All public pages live in this router so they stay separate from the
// field application routes in index.js (fewer merge conflicts).
//
// Data rules (from the brief):
//  * Impact numbers come only from views that read APPROVED field entries.
//  * Only published stories/documents and active-consent photos are shown.
//  * No CRM records, staff details, or beneficiary names are ever rendered.

const express = require("express");
const fs = require("fs");
const path = require("path");
const aiTriage = require("../services/ai-triage");
const { saveInquiry } = require("../services/inquiries");
const { liveRecords } = require("../services/site-content");
const impactReport = require("../services/impact-report");
const pageContent = require("../services/page-content");
const { rateLimit } = require("express-rate-limit");

// The router is built by a function so tests can pass in a test database and
// fake services (AI triage, exchange rate). index.js calls it with no options.
function createPublicRouter(options = {}) {
const db = options.db || require("../db");
const router = express.Router();
const triageInBackground = options.triageInBackground || aiTriage.triageInBackground;

// ---------------------------------------------------------------------
// Settings from environment variables (work locally and on AWS)
// ---------------------------------------------------------------------

// The seed data is sample data. Keep this notice on until real data is loaded.
const SHOW_DEMO_NOTICE = process.env.PUBLIC_DEMO_NOTICE !== "false";

// Where photos and PDFs live (S3 / CloudFront). Set by the AWS teammate.
// When it is empty, the site hides photo and PDF links instead of breaking.
const MEDIA_BASE_URL = (process.env.MEDIA_BASE_URL || "").replace(/\/+$/, "");

// Accountability PDFs: use S3/CloudFront when MEDIA_BASE_URL is set; otherwise serve
// the copies kept in public/site/documents/ (storage key "documents/x.pdf" -> "/site/documents/x.pdf").
// These documents are public by design, so serving them from the app is fine.
function documentUrl(storageKey) {
    const fromS3 = mediaUrl(storageKey);
    if (fromS3) return fromS3;
    const key = String(storageKey || "");
    if (/^documents\/[a-z0-9][a-z0-9._-]*\.pdf$/i.test(key)) return "/site/" + key;
    return null;
}

// Local copies of the 41 seeded library photos (photos/full/photo-NN.webp).
// Used only while MEDIA_BASE_URL (S3) is not set, so the site can show them in
// development. Same folder the admin previews use (services/photo-storage.js).
const PHOTO_LIBRARY_DIR = process.env.PHOTO_LIBRARY_DIR || path.join(__dirname, "..", "storage", "photos", "full");
const LIBRARY_KEY = /^photos\/full\/photo-\d{2}\.webp$/;
function hasLocalLibraryPhoto(storageKey) {
    return LIBRARY_KEY.test(storageKey) && fs.existsSync(path.join(PHOTO_LIBRARY_DIR, path.basename(storageKey)));
}

// Works out the address for a photo: field photos and (until S3 is set up)
// library photos go through our consent-checked /media/photos route; other
// photos use the S3/CloudFront address; with neither, return null (hidden).
function mediaUrl(storageKey, photoId) {
    // All consent-controlled photos use the application's media route.
    if (
        storageKey?.startsWith("field-photos/") ||
        LIBRARY_KEY.test(storageKey || "")
    ) {
        if (!photoId) return null;

        if (
            process.env.PHOTO_BUCKET ||
            storageKey.startsWith("field-photos/") ||
            hasLocalLibraryPhoto(storageKey)
        ) {
            return "/media/photos/" + photoId;
        }

        return null;
    }

    if (!MEDIA_BASE_URL || !storageKey) return null;

    return MEDIA_BASE_URL + "/" +
        String(storageKey).split("/").map(encodeURIComponent).join("/");
}

// ---------------------------------------------------------------------
// Pillar identity, imagery, and labels for the verified metrics.
// Fixed text and the lead photo for each of the three pillars. These photos
// are SR&C's own landscape and project shots stored in the repo, so every
// pillar page has a picture even before S3 is set up.
const PILLAR_COPY = {
    "education": {
        title: "Education",
        photo: "/site/img/photos/education.webp",
        photoAlt: "Students in green school uniforms gathered outside their school with visitors",
        resultLabel: "children and youth reached through approved education reports"
    },
    "basic-needs": {
        title: "Basic human needs",
        photo: "/site/img/photos/water-tank.webp",
        photoAlt: "A new 5,000-litre water tank on a concrete block base, surrounded by banana trees",
        resultLabel: "people reached through approved water and shelter reports"
    },
    "job-creation": {
        title: "Job creation",
        photo: "/site/img/photos/local-crew.webp",
        photoAlt: "A local building crew in work shirts beside a newly built washroom and water tank",
        resultLabel: "approved reports from SR&C businesses"
    }
};

// Labels for inquiry types shown on the form (keys match srca.inquiry_type.type_name)
const TYPE_LABELS = {
    "donor": "Individual donor",
    "funder": "Foundation or institutional funder",
    "university": "University or student team",
    "business": "Business",
    "volunteer/mentor": "Volunteer or mentor",
    "other": "Something else"
};

// Intro text for each Get involved path
const PATHS = {
    donor: {
        title: "Give",
        text: "Fund school fees, clean water, and new local jobs. Tell us what you'd like to support and a real person will follow up.",
        cta: "Start a donor inquiry"
    },
    university: {
        title: "Partner as a university",
        text: "Browse open, funded projects your students can take on for class credit, then tell us about your team.",
        cta: "See the project board"
    },
    business: {
        title: "Partner as a business",
        text: "Share expertise, mentoring, or supplies with our local businesses.",
        cta: "Start a business inquiry"
    }
};

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

// Run a query, but fall back to a default if the database is unavailable,
// so a page section is hidden instead of the whole page failing.
async function safe(promise, fallback) {
    try {
        return await promise;
    } catch (error) {
        console.error("Public site query failed:", error.message);
        return fallback;
    }
}

// The newest approved entry date, shown in the top bar. Cached for 60 seconds
// so every page view does not hit the database for it.
let asOfCache = { value: null, at: 0 };
async function latestAsOf() {
    if (Date.now() - asOfCache.at < 60 * 1000) return asOfCache.value;
    const row = await safe(db("srca.v_public_results").max("as_of_date as as_of").first(), null);
    asOfCache = { value: row ? row.as_of : null, at: Date.now() };
    return asOfCache.value;
}

// Called by the admin review queue after an entry is approved or rejected,
// so the public "Updated" date reflects the decision immediately.
router.clearResultsCache = () => { asOfCache = { value: null, at: 0 }; };

// Dates shown to visitors, for example "November 25, 2026".
function formatDate(value) {
    if (!value) return null;
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    return d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
}

// Short month and year, for example "Nov 2026".
function formatMonthYear(value) {
    if (!value) return null;
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    return d.toLocaleDateString("en-US", { year: "numeric", month: "short", timeZone: "UTC" });
}

// Render a public page with the shared values every layout needs.
// Staff can edit a page's headline and intro in Site management; renderPage
// uses the published copy (or the staff draft when previewing).
async function renderPage(req, res, view, data = {}) {
    const path = req.path.length > 1 ? req.path.replace(/\/+$/, "").toLowerCase() : "/";
    const slug = pageContent.byPath[path];
    const preview = req.pagePreview && slug === req.pagePreview.slug ? req.pagePreview : null;
    const pageCopy = slug ? (preview ? preview.content : await safe(pageContent.published(db, slug), pageContent.defaults(slug))) : null;
    res.render("public/" + view, {
        currentPath: path,
        showDemoNotice: SHOW_DEMO_NOTICE,
        siteAsOf: formatDate(await latestAsOf()),
        formatDate,
        formatMonthYear,
        pageCopy,
        previewMeta: preview,
        ...data
    });
}

// Wrap async route handlers so errors show a friendly page.
function page(handler) {
    return async (req, res) => {
        try {
            await handler(req, res);
        } catch (error) {
            console.error("Public page error:", error);
            res.status(500);
            await renderPage(req, res, "error", { title: "Something went wrong" });
        }
    };
}

// Approved results per pillar, keyed by slug: { education: { people_served, approved_entries, as_of_date } }
async function resultsBySlug() {
    const rows = await safe(
        db("srca.v_public_results as r")
            .join("srca.pillar as p", "p.pillar_name", "r.pillar_name")
            .select("p.slug", "p.pillar_id", "r.pillar_name", "r.approved_entries", "r.people_served", "r.as_of_date"),
        []
    );
    const commentary = await safe(liveRecords(db, "results", rows.map(r => r.pillar_id)), new Map());
    const out = {};
    rows.forEach((r) => {
        out[r.slug] = {
            commentary: commentary.get(r.pillar_id),
            pillar_id: r.pillar_id,
            pillar_name: r.pillar_name,
            approved_entries: Number(r.approved_entries) || 0,
            people_served: Number(r.people_served) || 0,
            as_of_date: r.as_of_date
        };
    });
    return out;
}

// Businesses with their latest APPROVED monthly numbers (closed ones hidden)
async function businessProgress() {
    const rows = await safe(
        db("srca.v_business_progress as v")
            .join("srca.business as b", "b.business_id", "v.business_id")
            .join("srca.province as pr", "pr.province_id", "b.province_id")
            .whereNot("v.status", "closed")
            .select(
                "v.business_id", "v.business_name", "v.status", "v.start_date",
                "v.employees", "v.pct_self_sustaining", "v.as_of_date",
                "b.description", "pr.province_name"
            )
            .orderBy("v.start_date", "asc"),
        []
    );
    const profiles = await safe(liveRecords(db, "businesses", rows.map(b => b.business_id)), new Map());
    return rows.map((b) => ({
        ...b,
        business_name: profiles.get(b.business_id)?.name ?? b.business_name,
        description: profiles.get(b.business_id)?.description ?? b.description,
        employees: b.employees == null ? null : Number(b.employees),
        // Cap the bar at 100% even if revenue is above cost
        pct: b.pct_self_sustaining == null ? null : Math.max(0, Math.min(100, Number(b.pct_self_sustaining)))
    }));
}

// The three pillars, used for the pillar cards and links.
async function pillars() {
    return safe(db("srca.pillar").select("pillar_id", "pillar_name", "slug").orderBy("pillar_id"), []);
}

// Serves one public photo. It reads from v_public_photos, the database view
// that only lists photos with valid consent (and guardian consent for
// children), so a withdrawn photo stops loading straight away. no-store makes
// sure browsers don't keep a copy after consent is withdrawn.
router.get("/media/photos/:id", async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!/^[1-9]\d*$/.test(req.params.id) || Number(req.params.id) > 2147483647) return res.sendStatus(404);
    const photo = await db("srca.v_public_photos").where({ photo_id: req.params.id }).first("storage_key");
    if (!photo) return res.sendStatus(404);
    // Library photo: only reaches here if v_public_photos allows it (consent recorded).
    // The public database view has already checked publication and consent.
    try {
        const buffer = await require("../services/photo-storage")
            .readPhoto(photo.storage_key);

        return res.type("webp").send(buffer);
    } catch (error) {
        if (error.code === "ENOENT") {
            return res.sendStatus(404);
        }

        throw error;
    }
});

// ---------------------------------------------------------------------
// Home
// ---------------------------------------------------------------------
// Headline results, three business cards and the pillar cards. Every number
// comes from approved field entries (resultsBySlug / businessProgress).
router.get("/", page(async (req, res) => {
    const [results, businesses, pillarRows] = await Promise.all([resultsBySlug(), businessProgress(), pillars()]);

    // "People employed" on the home page is the sum of the latest approved
    // employee counts of every open business.
    const employees = businesses.reduce((sum, b) => sum + (b.employees || 0), 0);

    await renderPage(req, res, "home", {
        title: null,
        results,
        businesses: businesses.slice(0, 3),
        employees,
        businessCount: businesses.length,
        pillars: pillarRows.filter((p) => PILLAR_COPY[p.slug]).map((p) => ({ ...p, ...PILLAR_COPY[p.slug] })),
        paths: PATHS
    });
}));

// ---------------------------------------------------------------------
// About
// ---------------------------------------------------------------------
// Who SR&C is, vision, founders, history, leadership and legal status, and the
// current partners (organizations marked as partners in the CRM).
// Leadership and legal status come from srca.org_profile, the same record the
// Accountability page's Governance section uses, so they are kept in one place.
router.get("/about", page(async (req, res) => {
    const [partners, businesses, profile] = await Promise.all([
        safe(db("srca.organization").where({ is_partner: true }).select("org_name", "website", "partner_blurb").orderBy("org_name"), []),
        businessProgress(),
        safe(db("srca.org_profile").first("legal_registration", "decision_making"), null)
    ]);
    const employees = businesses.reduce((sum, b) => sum + (b.employees || 0), 0);

    await renderPage(req, res, "about", { title: "About", partners, employees, profile });
}));

// ---------------------------------------------------------------------
// Accountability
// ---------------------------------------------------------------------
// Readable names for each kind of published document.
const DOC_TYPE_LABELS = {
    annual_report: "Annual report",
    governance: "Governance",
    financial: "Financial",
    other: "Other"
};

// Loads published documents, the legal and governance profile, leaders,
// published spending and the years with impact reports, all in parallel.
router.get("/accountability", page(async (req, res) => {
    const [docs, profile, leaders, spendRows, reportYears] = await Promise.all([
        safe(
            db("srca.document")
                .where({ is_published: true })
                .select("document_id", "doc_type", "title", "doc_year", "storage_key", "size_bytes", "uploaded_at")
                .orderBy([{ column: "doc_year", order: "desc" }, { column: "uploaded_at", order: "desc" }]),
            []
        ),
        // Legal status, decision-making and financial oversight: staff keep these in org_profile
        safe(db("srca.org_profile").first("legal_registration", "decision_making", "financial_oversight"), null),
        // Board and leadership. A photo shows only if it passed the consent rules in v_public_photos.
        safe(
            db("srca.leader as l")
                .leftJoin("srca.v_public_photos as ph", "ph.photo_id", "l.photo_id")
                .select("l.leader_id", "l.full_name", "l.title", "l.bio", "ph.storage_key", "ph.alt_text", "ph.photo_id as public_photo_id")
                .orderBy("l.sort_order"),
            []
        ),
        // Published spending only (draft rows stay hidden)
        safe(
            db("srca.spending as s")
                .leftJoin("srca.pillar as p", "p.pillar_id", "s.pillar_id")
                .where("s.is_published", true)
                .select("s.fiscal_year", "s.category", "p.pillar_name", "p.slug", "s.amount_sbd", "s.as_of_date")
                .orderBy([{ column: "s.fiscal_year", order: "desc" }, { column: "s.amount_sbd", order: "desc" }]),
            []
        ),
        // Years that have approved field data, for the downloadable impact reports
        safe(impactReport.availableYears(db), [])
    ]);

    // Build the download links and file sizes for each document.
    await renderPage(req, res, "accountability", {
        title: "Accountability",
        documents: docs.map((d) => ({
            ...d,
            typeLabel: DOC_TYPE_LABELS[d.doc_type] || "Other",
            url: documentUrl(d.storage_key),
            sizeKb: d.size_bytes ? Math.round(d.size_bytes / 1024) : null
        })),
        profile,
        leaders: leaders.map((l) => ({ ...l, photoUrl: mediaUrl(l.storage_key, l.public_photo_id) })),
        spending: spendingSummary(spendRows, req.query.year),
        reportYears
    });
}));

// ---------------------------------------------------------------------
// Annual impact report (PDF), built on request from approved data.
// /impact-report/2026.pdf - only years that have approved field entries exist.
// ---------------------------------------------------------------------
// Only names like 2026.pdf are accepted, and only for years that have data.
router.get("/impact-report/:file", page(async (req, res) => {
    const match = /^(\d{4})\.pdf$/.exec(req.params.file);
    const year = match ? Number(match[1]) : null;
    const years = await safe(impactReport.availableYears(db), []);
    if (!year || !years.includes(year)) {
        res.status(404);
        return renderPage(req, res, "404", { title: "Page not found" });
    }
    // Gather the year's approved figures and draw the PDF (services/impact-report.js).
    const data = await impactReport.gatherReport(db, year);
    const pdf = await impactReport.renderReport(data, { demo: SHOW_DEMO_NOTICE });
    res.set({
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="SRandC-Impact-Report-${year}.pdf"`,
        "Content-Length": pdf.length,
        "Cache-Control": "public, max-age=300"   // 5 minutes: newly approved entries show up soon
    });
    res.end(pdf);
}));

// Turns published spending rows into what the "Where the money goes" section shows:
// one year (the newest, or ?year= if it exists), its lines largest first, and each line's share.
// (Used by the Accountability route above.)
function spendingSummary(rows, requestedYear) {
    const years = [...new Set(rows.map((r) => r.fiscal_year))].sort((a, b) => b - a);
    if (!years.length) return null;

    const asked = Number.parseInt(requestedYear, 10);
    const year = years.includes(asked) ? asked : years[0];
    const CATEGORY_LABELS = { operations: "Operations and administration", fundraising: "Fundraising" };

    const lines = rows
        .filter((r) => r.fiscal_year === year)
        .map((r) => ({
            label: r.category === "program" ? r.pillar_name : CATEGORY_LABELS[r.category] || r.category,
            isProgram: r.category === "program",
            amount: Number(r.amount_sbd) || 0,
            asOf: r.as_of_date
        }));
    const total = lines.reduce((sum, l) => sum + l.amount, 0);
    if (!total) return null;

    // Each line's share of the total, rounded to one decimal place.
    lines.forEach((l) => { l.pct = Math.round((l.amount / total) * 1000) / 10; });
    // The headline "N% went straight to programs" figure.
    const programTotal = lines.filter((l) => l.isProgram).reduce((sum, l) => sum + l.amount, 0);

    return {
        year,
        years,
        lines,
        total,
        programPct: Math.round((programTotal / total) * 100),
        // Latest as-of date among this year's lines
        asOf: lines.map((l) => l.asOf).filter(Boolean).sort((a, b) => new Date(b) - new Date(a))[0] || null
    };
}

// ---------------------------------------------------------------------
// Our work (overview + one page per pillar)
// ---------------------------------------------------------------------
// The Our work overview: one card per pillar with its approved results.
router.get("/our-work", page(async (req, res) => {
    const [results, pillarRows] = await Promise.all([resultsBySlug(), pillars()]);
    await renderPage(req, res, "our-work", {
        title: "Our work",
        results,
        pillars: pillarRows.filter((p) => PILLAR_COPY[p.slug]).map((p) => ({ ...p, ...PILLAR_COPY[p.slug] }))
    });
}));

// One page per pillar (brief: goals, projects, photos, success stories,
// results). Unknown pillar names show the 404 page.
router.get("/our-work/:slug", page(async (req, res) => {
    const slug = String(req.params.slug);
    const pillar = await db("srca.pillar").where({ slug }).first();
    if (!pillar || !PILLAR_COPY[slug]) {
        res.status(404);
        return renderPage(req, res, "404", { title: "Page not found" });
    }

    const [results, projects, stories, photos, businesses] = await Promise.all([
        resultsBySlug(),
        safe(
            db("srca.project as p")
                .join("srca.province as pr", "pr.province_id", "p.province_id")
                .where({ "p.pillar_id": pillar.pillar_id, "p.is_public": true })
                .select("p.project_id", "p.project_name", "p.description", "p.start_date", "pr.province_name")
                .orderBy("p.start_date", "asc"),
            []
        ),
        // Published stories whose consent is still active, from approved entries
        safe(
            db("srca.story as s")
                .join("srca.consent as c", "c.consent_id", "s.consent_id")
                .join("srca.v_entry_pillar as e", "e.entry_id", "s.entry_id")
                .where({ "s.status": "published", "e.review_status": "approved", "e.pillar_id": pillar.pillar_id })
                .whereNull("c.withdrawn_at").whereNull("s.withdrawn_at")
                .whereRaw("(NOT c.is_minor OR NULLIF(trim(c.guardian_name), '') IS NOT NULL)")
                .select("s.story_id", "s.title", "s.body", "s.published_at")
                .orderBy("s.published_at", "desc")
                .limit(6),
            []
        ),
        // Consented public photos for this pillar, from field entries or placed
        // directly on a project or business.
        safe(
            db("srca.v_public_photos as ph")
                .leftJoin("srca.v_entry_pillar as e", "e.entry_id", "ph.entry_id")
                .leftJoin("srca.project as pp", "pp.project_id", "ph.project_id")
                .leftJoin("srca.business as pb", "pb.business_id", "ph.business_id")
                .whereRaw("COALESCE(e.pillar_id, pp.pillar_id, pb.pillar_id) = ?", [pillar.pillar_id])
                .select("ph.photo_id", "ph.storage_key", "ph.alt_text", "ph.width_px")
                .orderBy("ph.uploaded_at", "desc").limit(24),
            []
        ),
        // The job-creation page also lists the businesses and their progress.
        slug === "job-creation" ? businessProgress() : []
    ]);

    await renderPage(req, res, "pillar", {
        title: PILLAR_COPY[slug].title,
        pillar: { ...pillar, ...PILLAR_COPY[slug] },
        result: results[slug] || { approved_entries: 0, people_served: 0, as_of_date: null },
        projects,
        stories,
        photos: photos.map((p) => ({ ...p, url: mediaUrl(p.storage_key, p.photo_id) })).filter(p => p.url).slice(0, 6),
        businesses
    });
}));

// ---------------------------------------------------------------------
// Our businesses
// ---------------------------------------------------------------------
// All business profiles with their latest approved progress.
router.get("/businesses", page(async (req, res) => {
    const businesses = await businessProgress();
    await renderPage(req, res, "businesses", { title: "Our businesses", businesses });
}));

// ---------------------------------------------------------------------
// One profile per business: stage, progress toward self-sustaining, and the
// month-by-month history behind it. Only APPROVED business_metrics field entries
// are used, so a pending report changes nothing until staff approve it.
// "Self-sustaining" here means a month's revenue covers the business's monthly
// cost (business.monthly_cost_sbd).
// ---------------------------------------------------------------------
// The four stages a business moves through, shown as a progress tracker.
const BUSINESS_STAGES = [
    { key: "proposed", label: "Proposed", text: "Being planned and costed" },
    { key: "pilot", label: "Pilot", text: "Trial run with a small team" },
    { key: "operating", label: "Operating", text: "Running and hiring locally" },
    { key: "self-sustaining", label: "Self-sustaining", text: "Revenue covers its costs" }
];

// Only plain whole-number ids are accepted ("1", not "1abc" or "01").
router.get("/businesses/:id", page(async (req, res) => {
    const id = Number.parseInt(req.params.id, 10);
    const business = Number.isInteger(id) && id > 0 && String(id) === req.params.id
        ? await db("srca.business as b")
            .join("srca.province as pr", "pr.province_id", "b.province_id")
            .where("b.business_id", id)
            .whereNot("b.status", "closed")   // closed businesses are hidden from the public site
            .first("b.business_id", "b.business_name", "b.description", "b.start_date", "b.status",
                "b.monthly_cost_sbd", "pr.province_name")
        : null;
    if (!business) {
        res.status(404);
        return renderPage(req, res, "404", { title: "Page not found" });
    }

    const [history, profiles] = await Promise.all([
        safe(
            db("srca.field_entry")
                .where({ business_id: id, entry_type: "business_metrics", review_status: "approved" })
                .select("entry_date", "employees", "hours_worked", "monthly_revenue")
                .orderBy("entry_date", "asc"),
            []
        ),
        // Staff can edit the public name and description in Site management
        safe(liveRecords(db, "businesses", [id]), new Map())
    ]);
    const profile = profiles.get(id) || {};

    const cost = business.monthly_cost_sbd == null ? null : Number(business.monthly_cost_sbd);
    const months = history.map((h) => {
        const revenue = h.monthly_revenue == null ? null : Number(h.monthly_revenue);
        return {
            date: h.entry_date,
            employees: h.employees == null ? null : Number(h.employees),
            hours: h.hours_worked == null ? null : Number(h.hours_worked),
            revenue,
            // Uncapped here (a month can cover more than 100% of costs); bars cap at 100%
            pct: revenue != null && cost ? Math.round((revenue / cost) * 100) : null
        };
    });
    // Compare the latest approved month with the one before it.
    const latest = months.length ? months[months.length - 1] : null;
    const previous = months.length > 1 ? months[months.length - 2] : null;
    const stageIndex = Math.max(0, BUSINESS_STAGES.findIndex((s) => s.key === business.status));

    await renderPage(req, res, "business", {
        title: profile.name || business.business_name,
        business: {
            ...business,
            business_name: profile.name || business.business_name,
            description: profile.description || business.description,
            cost
        },
        stages: BUSINESS_STAGES,
        stageIndex,
        months,
        latest,
        // Change in % covered since the previous approved month (null if only one month)
        change: latest && previous && latest.pct != null && previous.pct != null ? latest.pct - previous.pct : null,
        biggestRevenue: Math.max(cost || 0, ...months.map((m) => m.revenue || 0))
    });
}));

// ---------------------------------------------------------------------
// Impact map
// Pins mark a PROVINCE, never a project site or a home: each area uses the
// fixed point below, not field GPS. views/public/impact.ejs lists the areas
// and public/site/js/impact-map.js draws the pins (Leaflet + OpenStreetMap).
// ---------------------------------------------------------------------

// Approximate centre of each province (fixed public geography, not field data).
// An area missing here is still listed, just without a pin.
const AREA_POINTS = {
    "Honiara": [-9.43, 159.95],
    "Guadalcanal": [-9.62, 160.18],
    "Central": [-9.05, 160.12],
    "Malaita": [-9.0, 160.95],
    "Makira-Ulawa": [-10.55, 161.85],
    "Western": [-8.1, 157.2],
    "Isabel": [-8.1, 159.3],
    "Choiseul": [-7.05, 157.0],
    "Temotu": [-10.7, 165.85],
    "Rennell and Bellona": [-11.65, 160.25]
};

router.get("/impact", page(async (req, res) => {
    // Every public project and open business with at least one APPROVED field report
    const result = await safe(
        db.raw(`
            SELECT 'project' AS kind, p.project_id AS id, p.project_name AS name, p.description,
                   prog.program_name AS type, pl.pillar_name AS pillar, pl.slug AS pillar_slug, pr.province_name AS area,
                   COUNT(fe.entry_id)::int AS visits, MAX(fe.entry_date) AS last_visit,
                   SUM(fe.people_served)::int AS people
            FROM srca.project p
            JOIN srca.program prog ON prog.program_id = p.program_id
            JOIN srca.pillar pl    ON pl.pillar_id = p.pillar_id
            JOIN srca.province pr  ON pr.province_id = p.province_id
            JOIN srca.field_entry fe ON fe.project_id = p.project_id AND fe.review_status = 'approved'
            WHERE p.is_public
            GROUP BY p.project_id, prog.program_name, pl.pillar_name, pl.slug, pr.province_name
            UNION ALL
            SELECT 'business', b.business_id, b.business_name, b.description,
                   'Business', pl.pillar_name, pl.slug, pr.province_name,
                   COUNT(fe.entry_id)::int, MAX(fe.entry_date),
                   NULL::int
            FROM srca.business b
            JOIN srca.pillar pl   ON pl.pillar_id = b.pillar_id
            JOIN srca.province pr ON pr.province_id = b.province_id
            JOIN srca.field_entry fe ON fe.business_id = b.business_id AND fe.review_status = 'approved'
            WHERE b.status <> 'closed'
            GROUP BY b.business_id, pl.pillar_name, pl.slug, pr.province_name
            ORDER BY area, name
        `),
        { rows: [] }
    );

    // (Hidden when there are no consented photos yet.)
    // One consented, public photo per project/business (only when S3 is configured)
    const photoRows = await safe(
            db("srca.v_public_photos as ph")
                .leftJoin("srca.field_entry as fe", "fe.entry_id", "ph.entry_id")
                .select(
                    db.raw("COALESCE(ph.project_id, fe.project_id) AS project_id"),
                    db.raw("COALESCE(ph.business_id, fe.business_id) AS business_id"),
                    "ph.photo_id", "ph.storage_key", "ph.alt_text"
                )
                .orderBy("ph.uploaded_at", "desc"),
            []
        );
    // Keep only the newest photo for each project or business.
    const photoFor = {};
    photoRows.forEach((ph) => {
        const key = ph.project_id ? "project:" + ph.project_id : ph.business_id ? "business:" + ph.business_id : null;
        const url = mediaUrl(ph.storage_key, ph.photo_id);
        if (key && url && !photoFor[key]) photoFor[key] = { url, alt: ph.alt_text };
    });

    // Group into areas, in the shape impact.ejs expects:
    // { name, coordinates: [lat, lng] | null, programs: [{ type, pillar, pillarSlug, name, description,
    //   visits, lastVisit, people, href, photo }] }
    // people = people served from approved project entries (businesses report jobs instead).
    // href = the business profile, or the pillar page for a project.
    const profileIds = result.rows.filter(r => r.kind === "business").map(r => r.id);
    const profiles = await safe(liveRecords(db, "businesses", profileIds), new Map());
    const byArea = new Map();
    result.rows.forEach((r) => {
        if (!byArea.has(r.area)) {
            byArea.set(r.area, { name: r.area, coordinates: AREA_POINTS[r.area] || null, programs: [] });
        }
        const profile = r.kind === "business" ? profiles.get(r.id) : null;
        byArea.get(r.area).programs.push({
            type: r.type,
            pillar: r.pillar,
            pillarSlug: r.pillar_slug,
            name: profile?.name ?? r.name,
            description: profile?.description ?? r.description,
            visits: Number(r.visits) || 0,
            lastVisit: r.last_visit,
            people: r.people == null ? null : Number(r.people),
            href: r.kind === "business" ? "/businesses/" + r.id : "/our-work/" + r.pillar_slug,
            photo: photoFor[r.kind + ":" + r.id] || null
        });
    });
    const areas = [...byArea.values()];

    await renderPage(req, res, "impact", { title: "Impact map", areas });
}));

// ---------------------------------------------------------------------
// University project board
// ---------------------------------------------------------------------
// Open problems for university student teams, with their funding.
router.get("/university-projects", page(async (req, res) => {
    const problems = await safe(
        db("srca.university_problem as u")
            .join("srca.pillar as p", "p.pillar_id", "u.pillar_id")
            .where({ "u.is_open": true })
            .select("u.problem_id", "u.title", "u.description", "u.budget_usd", "p.pillar_name", "p.slug")
            .orderBy("u.problem_id"),
        []
    );
    await renderPage(req, res, "university-projects", { title: "University project board", problems });
}));

// ---------------------------------------------------------------------
// Get involved + inquiry form (saves to srca.contact and srca.inquiry)
// ---------------------------------------------------------------------

// Currency converter on Get involved: USD -> Solomon dollars (external API)
// options.getUsdToSbd lets tests use a fake rate instead of calling the API.
const getUsdToSbd = options.getUsdToSbd || require("../services/exchange-rate").getUsdToSbd;
const { COMMON_COUNTRIES, OTHER_COUNTRIES, ALL_COUNTRIES, US_STATES } = require("../data/places");

// Builds what the converter box shows. "usd" comes from ?usd= so the
// converter also works with JavaScript turned off.
async function converterData(usdInput) {
    const exchange = await getUsdToSbd();
    if (!exchange) return null; // API unavailable and no saved rate: hide the box

    let usd = Number.parseFloat(String(usdInput == null ? "" : usdInput).replace(/[$,\s]/g, ""));
    if (!Number.isFinite(usd) || usd <= 0) usd = 50;     // default example gift
    usd = Math.min(Math.round(usd * 100) / 100, 1000000); // cents, with a sensible cap

    return {
        rate: exchange.rate,
        updatedAt: exchange.updatedAt,
        usd,
        sbd: Math.round(usd * exchange.rate)
    };
}

// Choices for the inquiry form's dropdowns and checkboxes, from the lookup
// tables, so SR&C can add a pillar or support type without code changes.
async function formOptions() {
    const [types, ranges, pillarRows, supports] = await Promise.all([
        db("srca.inquiry_type").select("inquiry_type_id", "type_name").orderBy("inquiry_type_id"),
        db("srca.giving_range").select("giving_range_id", "range_label").orderBy("giving_range_id"),
        db("srca.pillar").select("pillar_id", "pillar_name").orderBy("pillar_id"),
        db("srca.support_type").select("support_type_id", "support_name").orderBy("support_type_id")
    ]);
    return {
        types: types.map((t) => ({ ...t, label: TYPE_LABELS[t.type_name] || t.type_name })),
        ranges,
        pillars: pillarRows,
        supports,
        countries: { common: COMMON_COUNTRIES, other: OTHER_COUNTRIES, all: ALL_COUNTRIES },
        usStates: US_STATES
    };
}

// Checkboxes send one value or a list; always work with a list.
function asArray(value) {
    if (value == null) return [];
    return Array.isArray(value) ? value : [value];
}

// Trim text and cut it to the database column's length.
function clean(value, max) {
    return String(value == null ? "" : value).trim().slice(0, max);
}

// Inquiry types that are an organization, not an individual. For these the
// brief requires "Organization and role" ("If not an individual").
const ORG_TYPES = ["funder", "university", "business"];

// Server-side validation. Returns { values, errors, type }.
// Errors are added in the same order as the fields on the form, so the
// "Please fix" summary at the top reads top to bottom.
function validateInquiry(body, options) {
    const errors = {};
    const values = {
        inquiry_type: clean(body.inquiry_type, 30),
        first_name: clean(body.first_name, 50),
        last_name: clean(body.last_name, 50),
        email: clean(body.email, 255).toLowerCase(),
        phone: clean(body.phone, 30),
        organization: clean(body.organization, 150),
        org_role: clean(body.org_role, 100),
        country: clean(body.country, 60),
        state_us: clean(body.state_us, 60),
        state_region: clean(body.state_region, 60),
        giving_range_id: clean(body.giving_range_id, 6),
        university_program: clean(body.university_program, 150),
        pillars: asArray(body.pillars).map((v) => Number(v)),
        supports: asArray(body.supports).map((v) => Number(v)),
        message: clean(body.message, 5000),
        newsletter_opt_in: body.newsletter_opt_in === "yes",
        consent_to_contact: body.consent_to_contact === "yes",
        source_page: clean(body.source_page, 200) || "/get-involved"
    };

    const type = options.types.find((t) => t.type_name === values.inquiry_type);
    const isOrg = type && ORG_TYPES.includes(type.type_name);
    const isUniversity = type && type.type_name === "university";
    const isGiver = type && (type.type_name === "donor" || type.type_name === "funder");
    const isUS = values.country === "United States";

    // Only accept ids that exist in the lookup tables
    const pillarIds = new Set(options.pillars.map((p) => p.pillar_id));
    const supportIds = new Set(options.supports.map((s) => s.support_type_id));
    values.pillars = [...new Set(values.pillars.filter((id) => pillarIds.has(id)))];
    values.supports = [...new Set(values.supports.filter((id) => supportIds.has(id)))];

    if (!type) errors.inquiry_type = "Choose who you are.";
    if (!values.first_name) errors.first_name = "Enter your first name.";
    if (!values.last_name) errors.last_name = "Enter your last name.";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) errors.email = "Enter a valid email address, like name@example.com.";
    if (values.phone && !/^[0-9+()\-.\s]{6,30}$/.test(values.phone)) errors.phone = "Use only numbers, spaces, and + ( ) - in the phone number.";
    if (isOrg && !values.organization) errors.organization = "Enter the name of your organization.";
    if (!options.countries.all.includes(values.country)) errors.country = "Choose your country.";
    if (isUS && !options.usStates.includes(values.state_us)) errors.state_us = "Choose your state.";
    if (isUniversity && !values.university_program) errors.university_program = "Enter your university and program.";
    if (!values.pillars.length) errors.pillars = "Choose at least one area of our work.";
    if (!values.supports.length) errors.supports = "Choose at least one way you'd like to help.";
    if (values.message.length < 10) errors.message = "Tell us a little more (at least 10 characters).";
    if (!values.consent_to_contact) errors.consent_to_contact = "Please agree so we can reply to you.";

    // One state/region column in the database: the US dropdown for the US, the text box otherwise
    values.state_region = isUS ? values.state_us : values.state_region;

    // Giving range only for donors and funders; program only for universities
    const range = options.ranges.find((r) => String(r.giving_range_id) === values.giving_range_id);
    values.giving_range_id = isGiver && range ? range.giving_range_id : null;
    // (A program name is only kept for university inquiries.)
    if (!isUniversity) values.university_program = "";

    // Only keep same-site paths as the source page
    if (!values.source_page.startsWith("/") || values.source_page.startsWith("//")) values.source_page = "/get-involved";

    return { values, errors, type };
}

// Pre-fill the form from the link the visitor came from (?type=donor&problem=2)
// (Only known inquiry types are accepted from the address bar.)
async function initialFormValues(req) {
    const allowed = ["donor", "funder", "university", "business", "volunteer/mentor", "other"];
    const type = allowed.includes(req.query.type) ? req.query.type : "";
    let message = "";
    const problemId = Number.parseInt(req.query.problem, 10);
    if (Number.isInteger(problemId) && problemId > 0) {
        const problem = await safe(db("srca.university_problem").where({ problem_id: problemId, is_open: true }).first("title"), null);
        if (problem) message = "Our team is interested in the project: " + problem.title;
    }
    // source_page records which page the visitor came from (brief: "Source page
    // (captured automatically)"), so staff know what prompted the inquiry.
    return { inquiry_type: type, pillars: [], supports: [], message, source_page: req.originalUrl.slice(0, 200) };
}

// Get involved: the three paths (donor, university, business), the inquiry
// form and the USD to Solomon dollar converter.
router.get("/get-involved", page(async (req, res) => {
    const [options, values, converter] = await Promise.all([formOptions(), initialFormValues(req), converterData(req.query.usd)]);
    await renderPage(req, res, "get-involved", {
        title: "Get involved",
        paths: PATHS,
        activePath: PATHS[values.inquiry_type] ? values.inquiry_type : "donor",
        options,
        values,
        errors: {},
        converter
    });
}));

// Contact page: contact details and the same inquiry form.
router.get("/contact", page(async (req, res) => {
    const options = await formOptions();
    const values = { inquiry_type: "", pillars: [], supports: [], message: "", source_page: "/contact" };
    await renderPage(req, res, "contact", { title: "Contact", options, values, errors: {} });
}));

// ---------------------------------------------------------------------
// Rate limits on the inquiry form (brief: "Spam protection and rate limiting")
//  1. Per visitor (IP address): a few sent messages per 15 minutes.
//     Messages with a validation error (status 400) don't count, so a typo
//     never locks a real person out.
//  2. Per email address: a few inquiries per day, checked in the database,
//     so one address can't flood a single CRM record from many IPs.
// Both numbers can be changed in the environment without touching code
// (e.g. raise them for a live demo where many people share one network).
// The per-IP count is kept in memory on each server, which is fine at
// SR&C's size; it resets when the app restarts.
// ---------------------------------------------------------------------
const FORM_LIMIT_PER_IP = Number(process.env.FORM_LIMIT_PER_IP) || 5;        // per 15 minutes
const FORM_LIMIT_PER_EMAIL = Number(process.env.FORM_LIMIT_PER_EMAIL) || 3;  // per 24 hours
const FORM_WINDOW_MS = 15 * 60 * 1000;

const inquiryLimiter = rateLimit({
    windowMs: FORM_WINDOW_MS,
    limit: FORM_LIMIT_PER_IP,
    skipFailedRequests: true,   // validation errors (400) don't use up the limit
    standardHeaders: "draft-8",
    legacyHeaders: false,
    // Friendly "please wait" page instead of a bare error.
    handler: (req, res) => {
        const resetAt = req.rateLimit && req.rateLimit.resetTime;
        const retryMinutes = resetAt ? Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 60000)) : null;
        res.status(429);
        return renderPage(req, res, "too-many", { title: "Please wait a moment", retryMinutes });
    }
});

// How many inquiries this email address has sent in the last 24 hours
async function inquiriesTodayFor(email) {
    const row = await db("srca.inquiry as i")
        .join("srca.contact as c", "c.contact_id", "i.contact_id")
        .whereRaw("lower(c.email) = ?", [email])
        .where("i.submitted_at", ">", db.raw("now() - interval '24 hours'"))
        .count("* as n")
        .first();
    return Number(row ? row.n : 0);
}

// Handles a submitted inquiry form (from Get involved or Contact):
// spam trap -> validation -> per-email limit -> save -> AI triage -> thank you.
async function handleInquiry(req, res, view) {
    const options = await formOptions();

    // Hidden "website" field: people never see it, so if it's filled in, it's a bot.
    // Pretend it worked so the bot doesn't learn anything.
    if (clean(req.body.website, 200)) {
        return res.redirect(303, "/get-involved/thank-you");
    }

    const { values, errors, type } = validateInquiry(req.body, options);
    // Show the form again with the visitor's answers kept and the errors listed.
    if (Object.keys(errors).length) {
        res.status(400);
        return renderPage(req, res, view, {
            title: view === "contact" ? "Contact" : "Get involved",
            paths: PATHS,
            activePath: PATHS[values.inquiry_type] ? values.inquiry_type : "donor",
            options,
            values,
            errors,
            converter: view === "get-involved" ? await converterData() : null
        });
    }

    // Too many inquiries from this email address today.
    if (await inquiriesTodayFor(values.email) >= FORM_LIMIT_PER_EMAIL) {
        res.status(429);
        return renderPage(req, res, "too-many", { title: "Please wait a moment", retryMinutes: null });
    }

    // Saves the contact (matched by email), the inquiry, its pillars and support
    // types, and queues the auto-reply email (services/inquiries.js).
    const inquiryId = await saveInquiry(db, values, type);
    // AI triage runs after the visitor is redirected, so a slow or unavailable
    // AI service never delays or breaks the form (see services/ai-triage.js)
    triageInBackground(inquiryId);
    // Redirect after a successful POST so refreshing doesn't submit twice
    res.redirect(303, "/get-involved/thank-you");
}

// Both forms post to their own page, protected by the per-visitor rate limit.
router.post("/get-involved", inquiryLimiter, page((req, res) => handleInquiry(req, res, "get-involved")));
router.post("/contact", inquiryLimiter, page((req, res) => handleInquiry(req, res, "contact")));

// ---------------------------------------------------------------------
// University project board: team applications
// A team lead applies for one open problem. One submission, in one transaction:
//   1. goes through the normal inquiry pipeline (saveInquiry), so the lead lands in
//      the CRM with an owner, gets the auto-reply, and is matched to one contact by email
//   2. adds a team_application row (status "submitted") for reviewers to score
//      against the rubric in the admin site
// The same spam trap, rate limits and validation as the inquiry form apply.
// ---------------------------------------------------------------------
// Looks up an open problem by a plain whole-number id; anything else is null.
async function openProblem(idParam) {
    const id = Number.parseInt(idParam, 10);
    if (!Number.isInteger(id) || id <= 0 || String(id) !== String(idParam)) return null;
    return db("srca.university_problem as u")
        .join("srca.pillar as p", "p.pillar_id", "u.pillar_id")
        .where({ "u.problem_id": id, "u.is_open": true })
        .first("u.problem_id", "u.pillar_id", "u.title", "u.description", "u.budget_usd", "p.pillar_name");
}

// Everything the application page shows: the form choices and the scoring
// rubric, so teams see how they will be judged before they apply.
async function applyPageData(problem) {
    const [options, rubric] = await Promise.all([
        formOptions(),
        safe(db("srca.rubric_criterion").select("criterion_name", "max_points").orderBy("criterion_id"), [])
    ]);
    return {
        title: "Apply: " + problem.title,
        problem,
        options,
        rubric,
        rubricTotal: rubric.reduce((sum, r) => sum + Number(r.max_points), 0)
    };
}

// Validates a team application. Returns the inquiry values, the errors, and
// the team details reviewers will read.
function validateApplication(body, problem, options) {
    const team = {
        team_name: clean(body.team_name, 100),
        team_size: clean(body.team_size, 3),
        approach: clean(body.approach, 4000),
        skills: clean(body.skills, 2000),
        timeline: clean(body.timeline, 2000)
    };
    const studentProjects = options.supports.find((s) => /student/i.test(s.support_name));

    // Reuse the inquiry rules for the person (name, email, country, consent...).
    // Type, pillar and support type are fixed by the project being applied for.
    const { values, errors, type } = validateInquiry({
        ...body,
        inquiry_type: "university",
        organization: body.university,
        pillars: [problem.pillar_id],
        supports: studentProjects ? [studentProjects.support_type_id] : [],
        message: "Team application for: " + problem.title,
        source_page: "/university-projects/" + problem.problem_id + "/apply"
    }, options);
    // The inquiry form calls it "organization"; here the field is "university"
    if (errors.organization) { errors.university = "Enter your university."; delete errors.organization; }
    delete errors.pillars;
    delete errors.supports;
    delete errors.message;

    const size = Number.parseInt(team.team_size, 10);
    if (!team.team_name) errors.team_name = "Enter your team's name.";
    if (!Number.isInteger(size) || size < 1 || size > 20 || String(size) !== team.team_size) errors.team_size = "Enter how many people are on your team (1 to 20).";
    if (team.approach.length < 50) errors.approach = "Describe how you would approach this problem (at least 50 characters).";

    // What reviewers read: one proposal text with clear sections
    const proposal = [
        "How we would approach it:\n" + team.approach,
        team.skills ? "Team members and skills:\n" + team.skills : null,
        team.timeline ? "Proposed timeline:\n" + team.timeline : null,
        "Team size: " + (Number.isInteger(size) ? size : "not given")
    ].filter(Boolean).join("\n\n");

    // The CRM message gives staff the same summary
    values.message = "Team application for \"" + problem.title + "\" from " + (team.team_name || "a student team") +
        (values.organization ? " (" + values.organization + ")" : "") + ".\n\n" + proposal;

    // List errors in the same order as the form
    const ORDER = ["team_name", "team_size", "university", "university_program", "approach", "first_name", "last_name",
        "email", "phone", "country", "state_us", "consent_to_contact"];
    const ordered = {};
    ORDER.forEach((k) => { if (errors[k]) ordered[k] = errors[k]; });
    Object.keys(errors).forEach((k) => { if (!ordered[k]) ordered[k] = errors[k]; });

    return { values, errors: ordered, type, team: { ...team, proposal }, form: { ...values, ...team, university: clean(body.university, 150), state_us: values.state_us } };
}

// Show the application form for one open project.
router.get("/university-projects/:id/apply", page(async (req, res) => {
    const problem = await openProblem(req.params.id);
    if (!problem) {
        res.status(404);
        return renderPage(req, res, "404", { title: "Page not found" });
    }
    await renderPage(req, res, "university-apply", { ...(await applyPageData(problem)), values: {}, errors: {} });
}));

// Save a team application (see the comment block above).
router.post("/university-projects/:id/apply", inquiryLimiter, page(async (req, res) => {
    const problem = await openProblem(req.params.id);
    if (!problem) {
        res.status(404);
        return renderPage(req, res, "404", { title: "Page not found" });
    }
    // Spam trap: pretend it worked so bots learn nothing
    if (clean(req.body.website, 200)) return res.redirect(303, "/university-projects/applied");

    const data = await applyPageData(problem);
    const { values, errors, type, team, form } = validateApplication(req.body, problem, data.options);
    if (Object.keys(errors).length) {
        res.status(400);
        return renderPage(req, res, "university-apply", { ...data, values: form, errors });
    }
    if (await inquiriesTodayFor(values.email) >= FORM_LIMIT_PER_EMAIL) {
        res.status(429);
        return renderPage(req, res, "too-many", { title: "Please wait a moment", retryMinutes: null });
    }

    // Both rows or neither (saveInquiry runs inside this transaction as a savepoint)
    const inquiryId = await db.transaction(async (trx) => {
        const id = await saveInquiry(trx, values, type);
        const inquiry = await trx("srca.inquiry").where({ inquiry_id: id }).first("contact_id");
        await trx("srca.team_application").insert({
            problem_id: problem.problem_id,
            contact_id: inquiry.contact_id,
            inquiry_id: id,
            team_name: team.team_name,
            proposal: team.proposal,
            status: "submitted"
        });
        return id;
    });
    triageInBackground(inquiryId);
    res.redirect(303, "/university-projects/applied");
}));

// Confirmation page after applying.
router.get("/university-projects/applied", page(async (req, res) => {
    await renderPage(req, res, "university-applied", { title: "Application received" });
}));

// ---------------------------------------------------------------------
// Newsletter unsubscribe. The link in every donor update email carries the
// contact's secret token. GET only shows a button (email scanners open links,
// and that must not unsubscribe anyone); POST does it. Mail apps' one-click
// "Unsubscribe" (List-Unsubscribe-Post header) also POSTs here.
const newsletter = require("../services/newsletter");
router.get("/unsubscribe/:token", page(async (req, res) => {
    res.set("X-Robots-Tag", "noindex");
    await renderPage(req, res, "unsubscribe", { title: "Unsubscribe", token: req.params.token, done: false, notFound: false });
}));
router.post("/unsubscribe/:token", page(async (req, res) => {
    res.set("X-Robots-Tag", "noindex");
    const contactId = await newsletter.unsubscribe(db, req.params.token);
    res.status(contactId ? 200 : 404);
    await renderPage(req, res, "unsubscribe", { title: "Unsubscribe", token: req.params.token, done: Boolean(contactId), notFound: !contactId });
}));

// Privacy policy (static page; keep views/public/privacy.ejs in step with the forms)
// ---------------------------------------------------------------------
router.get("/privacy", page(async (req, res) => {
    await renderPage(req, res, "privacy", { title: "Privacy policy" });
}));

// Thank-you page after an inquiry (the form redirects here).
router.get("/get-involved/thank-you", page(async (req, res) => {
    await renderPage(req, res, "thank-you", { title: "Thank you" });
}));

// Give index.js the finished router.
return router;
}
module.exports = createPublicRouter;
