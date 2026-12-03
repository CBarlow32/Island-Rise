// Annual impact report (PDF), built on request from the database.
//
// Every figure comes from APPROVED field entries (and published spending / stories),
// so the PDF always matches the website. Nothing is typed in by hand.
// Uses PDFKit with the SR&C brand fonts and logo in assets/report/.
const path = require("path");
const PDFDocument = require("pdfkit");

// Fonts and the logo used in the PDF, and the brand colours (same as the site).
const ASSETS = path.join(__dirname, "..", "assets", "report");
const BRAND = {
    navy: "#15294B", green: "#2E7A4A", greenDark: "#256B3F", gold: "#E3A833",
    cream: "#F5F1E7", ink: "#1D2433", slate: "#55606F", rule: "#E2DBCB", red: "#B3261E"
};

// ---------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------

// Years that have at least one approved field entry (newest first)
async function availableYears(db) {
    const rows = await db("srca.field_entry")
        .where({ review_status: "approved" })
        .distinct(db.raw("EXTRACT(YEAR FROM entry_date)::int AS year"))
        .orderBy("year", "desc");
    return rows.map((r) => Number(r.year));
}

// Collects everything one year's report needs, running the queries in parallel.
// Dates are compared as [1 January, next 1 January) so the whole year counts.
async function gatherReport(db, year) {
    const from = `${year}-01-01`;
    const to = `${year + 1}-01-01`;
    const inYear = (q, col = "fe.entry_date") => q.where(col, ">=", from).where(col, "<", to);

    const [programs, businesses, spending, stories, places, totals, org] = await Promise.all([
        // Results by program: people served and units completed (labels come from srca.program)
        inYear(db("srca.field_entry as fe")
            .join("srca.project as pr", "pr.project_id", "fe.project_id")
            .join("srca.program as pg", "pg.program_id", "pr.program_id")
            .join("srca.pillar as pl", "pl.pillar_id", "pr.pillar_id")
            .where({ "fe.review_status": "approved", "pr.is_public": true }))
            .groupBy("pl.pillar_id", "pl.pillar_name", "pg.program_id", "pg.program_name", "pg.people_label", "pg.unit_label")
            .select("pl.pillar_id", "pl.pillar_name", "pg.program_name", "pg.people_label", "pg.unit_label")
            .select(db.raw("SUM(fe.people_served)::int AS people"), db.raw("SUM(fe.units_completed)::int AS units"),
                db.raw("COUNT(*)::int AS reports"), db.raw("MAX(fe.entry_date) AS as_of"))
            .orderBy(["pl.pillar_id", "pg.program_name"]),

        // Businesses: latest approved month of the year, plus the year's revenue
        db.raw(`
            SELECT b.business_id, b.business_name, b.status, b.monthly_cost_sbd,
                   latest.entry_date, latest.employees, latest.monthly_revenue,
                   agg.months, agg.year_revenue
            FROM srca.business b
            JOIN LATERAL (
                SELECT fe.entry_date, fe.employees, fe.monthly_revenue
                FROM srca.field_entry fe
                WHERE fe.business_id = b.business_id AND fe.entry_type = 'business_metrics'
                  AND fe.review_status = 'approved' AND fe.entry_date >= ? AND fe.entry_date < ?
                ORDER BY fe.entry_date DESC LIMIT 1
            ) latest ON TRUE
            JOIN LATERAL (
                SELECT COUNT(*)::int AS months, SUM(fe.monthly_revenue) AS year_revenue
                FROM srca.field_entry fe
                WHERE fe.business_id = b.business_id AND fe.entry_type = 'business_metrics'
                  AND fe.review_status = 'approved' AND fe.entry_date >= ? AND fe.entry_date < ?
            ) agg ON TRUE
            WHERE b.status <> 'closed'
            ORDER BY b.business_name`, [from, to, from, to]),

        // Published spending for the year
        db("srca.spending as s").leftJoin("srca.pillar as p", "p.pillar_id", "s.pillar_id")
            .where({ "s.fiscal_year": year, "s.is_published": true })
            .select("s.category", "p.pillar_name", "s.amount_sbd", "s.as_of_date")
            .orderBy("s.amount_sbd", "desc"),

        // Published stories with active consent, from approved entries of this year
        inYear(db("srca.story as st")
            .join("srca.consent as c", "c.consent_id", "st.consent_id")
            .join("srca.field_entry as fe", "fe.entry_id", "st.entry_id")
            .where({ "st.status": "published", "fe.review_status": "approved" })
            .whereNull("c.withdrawn_at"))
            .select("st.title", "st.body")
            .orderBy("st.published_at", "desc")
            .limit(3),

        // Provinces reached (province level only, never exact locations)
        db.raw(`
            SELECT DISTINCT pv.province_name
            FROM srca.field_entry fe
            LEFT JOIN srca.project pr  ON pr.project_id = fe.project_id
            LEFT JOIN srca.business b  ON b.business_id = fe.business_id
            JOIN srca.province pv      ON pv.province_id = COALESCE(pr.province_id, b.province_id)
            WHERE fe.review_status = 'approved' AND fe.entry_date >= ? AND fe.entry_date < ?
            ORDER BY pv.province_name`, [from, to]),

        inYear(db("srca.field_entry as fe").where("fe.review_status", "approved"))
            .first(db.raw("COUNT(*)::int AS reports"), db.raw("MAX(fe.entry_date) AS as_of")),

        db("srca.org_profile").first("org_name", "mission", "legal_registration")
    ]);

    // Spending totals and the share that went straight to programs.
    const spendTotal = spending.reduce((sum, s) => sum + Number(s.amount_sbd), 0);
    const programSpend = spending.filter((s) => s.category === "program").reduce((sum, s) => sum + Number(s.amount_sbd), 0);

    // The finished data the PDF layout below draws.
    return {
        year,
        org: org || {},
        programs,
        businesses: businesses.rows.map((b) => {
            const cost = b.monthly_cost_sbd == null ? null : Number(b.monthly_cost_sbd);
            const revenue = b.monthly_revenue == null ? null : Number(b.monthly_revenue);
            return { ...b, cost, revenue, pct: cost && revenue != null ? Math.round((revenue / cost) * 100) : null };
        }),
        spending: spending.map((s) => ({
            label: s.category === "program" ? s.pillar_name : s.category === "operations" ? "Operations and administration" : "Fundraising",
            amount: Number(s.amount_sbd),
            pct: spendTotal ? Math.round((Number(s.amount_sbd) / spendTotal) * 1000) / 10 : 0
        })),
        spendTotal,
        programPct: spendTotal ? Math.round((programSpend / spendTotal) * 100) : null,
        stories,
        places: places.rows.map((p) => p.province_name),
        reports: totals ? totals.reports : 0,
        asOf: totals ? totals.as_of : null
    };
}

// The big numbers on page 1: one measure per program (its larger one), biggest first, max 4
function headlineNumbers(programs) {
    const out = [];
    programs.forEach((p) => {
        const options = [];
        if (p.people_label && p.people) options.push({ value: p.people, label: p.people_label });
        if (p.unit_label && p.units) options.push({ value: p.units, label: p.unit_label });
        if (options.length) out.push(options.sort((a, b) => b.value - a.value)[0]);
    });
    return out.sort((a, b) => b.value - a.value).slice(0, 4);
}

// ---------------------------------------------------------------------
// PDF layout
// ---------------------------------------------------------------------
// Number and date formats used in the PDF.
const fmt = (n) => Number(n || 0).toLocaleString("en-US");
const sbd = (n) => "SI$" + Math.round(n).toLocaleString("en-US");
const longDate = (d) => d ? new Date(d).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" }) : "";
const monthYear = (d) => d ? new Date(d).toLocaleDateString("en-US", { year: "numeric", month: "short", timeZone: "UTC" }) : "";

// Returns a Buffer with the finished PDF.
// (The PDF is built in memory and returned as one Buffer, which the route
// sends to the visitor.)
function renderReport(data, { demo = false } = {}) {
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({
            size: "LETTER", margins: { top: 64, bottom: 70, left: 56, right: 56 }, bufferPages: true,
            info: {
                Title: `SR&C ${data.year} Impact Report${demo ? " (sample data)" : ""}`,
                Author: "Solomon Rise and Care Association",
                Subject: "Annual impact report generated from approved field reports"
            }
        });
        // Collect the PDF's bytes as PDFKit writes them.
        const chunks = [];
        doc.on("data", (c) => chunks.push(c));
        doc.on("end", () => resolve(Buffer.concat(chunks)));
        doc.on("error", reject);

        // Register the brand fonts (free fonts, saved in assets/report/).
        doc.registerFont("serif", path.join(ASSETS, "SourceSerif4-Bold.ttf"));
        doc.registerFont("body", path.join(ASSETS, "Inter-Regular.ttf"));
        doc.registerFont("semi", path.join(ASSETS, "Inter-SemiBold.ttf"));

        // Page measurements and small drawing helpers used by every section below.
        const left = doc.page.margins.left;
        const width = doc.page.width - left - doc.page.margins.right;
        const bottom = () => doc.page.height - doc.page.margins.bottom;
        // Start a new page when the next block wouldn't fit.
        const ensure = (h) => { if (doc.y + h > bottom()) doc.addPage(); };

        // Section heading.
        const heading = (text) => {
            ensure(60);
            doc.moveDown(0.8).font("serif").fontSize(16).fillColor(BRAND.navy).text(text, left, doc.y, { width });
            doc.moveDown(0.3);
        };
        // A paragraph of body text.
        const para = (text, opts = {}) => {
            doc.font(opts.font || "body").fontSize(opts.size || 10).fillColor(opts.color || BRAND.ink)
                .text(text, left, doc.y, { width, lineGap: 3, ...opts });
        };
        // Small grey note text.
        const note = (text) => para(text, { size: 8.5, color: BRAND.slate });

        // Simple table: columns [{ label, width, align }], rows of strings
        const table = (cols, rows, { totalRow = null } = {}) => {
            const pad = 6;
            const drawRow = (cells, { head = false, total = false } = {}) => {
                doc.font(head ? "semi" : total ? "semi" : "body").fontSize(head ? 8 : 9.5);
                const heights = cells.map((c, i) => doc.heightOfString(String(c), { width: cols[i].width - pad * 2 }));
                const h = Math.max(...heights) + pad * 2;
                if (doc.y + h > bottom()) { doc.addPage(); if (!head) drawRow(cols.map((c) => c.label), { head: true }); }
                const y = doc.y;
                if (head) doc.rect(left, y, width, h).fill(BRAND.cream);
                let x = left;
                cells.forEach((c, i) => {
                    doc.fillColor(head ? BRAND.slate : total ? BRAND.navy : BRAND.ink)
                        .font(head || total ? "semi" : "body").fontSize(head ? 8 : 9.5)
                        .text(String(c), x + pad, y + pad, { width: cols[i].width - pad * 2, align: cols[i].align || "left" });
                    x += cols[i].width;
                });
                doc.moveTo(left, y + h).lineTo(left + width, y + h).lineWidth(total ? 1.2 : 0.5)
                    .strokeColor(total ? BRAND.navy : BRAND.rule).stroke();
                doc.y = y + h;
            };
            drawRow(cols.map((c) => c.label), { head: true });
            rows.forEach((r) => drawRow(r));
            if (totalRow) drawRow(totalRow, { total: true });
            doc.x = left;
        };

        // ---------- Page 1: cover and headline numbers ----------
        doc.image(path.join(ASSETS, "srca-logo.png"), left, doc.y, { width: 190 });
        doc.y += 62;
        doc.font("semi").fontSize(9).fillColor(BRAND.greenDark).text("ANNUAL IMPACT REPORT", left, doc.y, { characterSpacing: 1 });
        doc.moveDown(0.3);
        doc.font("serif").fontSize(32).fillColor(BRAND.navy).text(`${data.year} Impact Report`, left, doc.y, { width });
        doc.moveDown(0.3);
        para(`Built from ${fmt(data.reports)} field reports approved by SR&C staff${data.asOf ? `, as of ${longDate(data.asOf)}` : ""}.`, { color: BRAND.slate });

        // Sample-data warning box, so nobody mistakes demo numbers for real results.
        if (demo) {
            doc.moveDown(0.6);
            const y = doc.y;
            const text = "Demo for a BYU INTEX student project: the figures in this report come from sample data, not SR&C's real results.";
            doc.font("semi").fontSize(9.5);
            const h = doc.heightOfString(text, { width: width - 20 }) + 16;
            doc.rect(left, y, width, h).lineWidth(1.2).fillAndStroke("#FDF3F2", BRAND.red);
            doc.fillColor(BRAND.red).text(text, left + 10, y + 8, { width: width - 20 });
            doc.y = y + h;
        }

        // SR&C's mission statement, from the organization profile.
        if (data.org.mission) {
            doc.moveDown(0.8);
            para(data.org.mission, { size: 10.5 });
        }

        // Up to four big headline numbers in cream boxes across the page.
        const headlines = headlineNumbers(data.programs);
        if (headlines.length) {
            doc.moveDown(1);
            const gap = 10;
            const boxW = (width - gap * (headlines.length - 1)) / headlines.length;
            const y = doc.y;
            headlines.forEach((h, i) => {
                const x = left + i * (boxW + gap);
                doc.rect(x, y, boxW, 96).fill(BRAND.cream);
                doc.font("serif").fontSize(26).fillColor(BRAND.navy).text(fmt(h.value), x + 10, y + 12, { width: boxW - 20 });
                doc.font("body").fontSize(8.5).fillColor(BRAND.slate).text(h.label, x + 10, y + 48, { width: boxW - 20 });
            });
            doc.y = y + 96;
            doc.x = left;
        }

        // Results by program
        heading("Results by program");
        if (data.programs.length) {
            table(
                [{ label: "Program", width: width * 0.3 }, { label: "Area of work", width: width * 0.3 },
                    { label: "Result", width: width * 0.28 }, { label: "Reports", width: width * 0.12, align: "right" }],
                data.programs.map((p) => {
                    const parts = [];
                    if (p.people_label && p.people) parts.push(`${fmt(p.people)} ${p.people_label}`);
                    if (p.unit_label && p.units) parts.push(`${fmt(p.units)} ${p.unit_label}`);
                    return [p.program_name, p.pillar_name, parts.join("; ") || "Visits recorded", fmt(p.reports)];
                })
            );
        } else {
            para("No program results were approved for this year.", { color: BRAND.slate });
        }
        if (data.places.length) {
            doc.moveDown(0.5);
            note(`Places reached: ${data.places.join(", ")} (shown by province; exact locations are never published).`);
        }

        // ---------- Businesses ----------
        heading("Progress of SR&C businesses");
        if (data.businesses.length) {
            table(
                [{ label: "Business", width: width * 0.3 }, { label: "Latest month", width: width * 0.16 },
                    { label: "Revenue", width: width * 0.16, align: "right" }, { label: "Costs covered", width: width * 0.16, align: "right" },
                    { label: "Employees", width: width * 0.11, align: "right" }, { label: "Months", width: width * 0.11, align: "right" }],
                data.businesses.map((b) => [
                    b.business_name, monthYear(b.entry_date), b.revenue != null ? sbd(b.revenue) : "-",
                    b.pct != null ? b.pct + "%" : "-", b.employees != null ? fmt(b.employees) : "-", fmt(b.months)
                ])
            );
            doc.moveDown(0.5);
            note("A business is self-sustaining when one month's revenue covers its monthly costs. Proposed businesses without approved reports are not listed.");
        } else {
            para("No business reports were approved for this year.", { color: BRAND.slate });
        }

        // ---------- Spending ----------
        heading("Where the money went");
        if (data.spending.length) {
            if (data.programPct != null) para(`${data.programPct}% of published ${data.year} spending went directly to programs.`);
            doc.moveDown(0.4);
            table(
                [{ label: "Area", width: width * 0.6 }, { label: "Amount", width: width * 0.25, align: "right" }, { label: "Share", width: width * 0.15, align: "right" }],
                data.spending.map((s) => [s.label, sbd(s.amount), s.pct + "%"]),
                { totalRow: ["Total", sbd(data.spendTotal), "100%"] }
            );
        } else {
            para("Spending figures for this year have not been published yet.", { color: BRAND.slate });
        }

        // ---------- Stories ----------
        if (data.stories.length) {
            heading("Stories from the field");
            data.stories.forEach((s) => {
                ensure(70);
                doc.font("semi").fontSize(11).fillColor(BRAND.navy).text(s.title, left, doc.y, { width });
                doc.moveDown(0.2);
                const body = s.body.length > 600 ? s.body.slice(0, 597).trimEnd() + "..." : s.body;
                para(body);
                doc.moveDown(0.6);
            });
            note("Shared with the consent of the people in them.");
        }

        // ---------- How these numbers are counted ----------
        heading("How these numbers are counted");
        para("Field staff record visits, people served, and business figures on the SR&C field app. A coordinator reviews every entry, and only approved entries count toward this report and the website. Each figure covers entries dated in " + data.year + ". Locations are reported by province so no family's home can be identified, and stories and photos appear only with recorded consent.", { size: 9.5 });
        doc.moveDown(0.6);
        note(`${data.org.org_name || "Solomon Rise and Care Association"} · ${data.org.legal_registration || "CT 134 of 2026, Charitable Trust Act"} · solomonriseassociation@gmail.com`);

        // ---------- Footer and demo banner on every page ----------
        const generated = longDate(new Date());
        const range = doc.bufferedPageRange();
        for (let i = range.start; i < range.start + range.count; i++) {
            doc.switchToPage(i);
            const savedBottom = doc.page.margins.bottom;
            doc.page.margins.bottom = 0;  // let us write inside the bottom margin without a new page
            if (demo) {
                doc.rect(0, 0, doc.page.width, 22).fill(BRAND.red);
                doc.font("semi").fontSize(8).fillColor("#FFFFFF")
                    .text("SAMPLE DATA · BYU INTEX DEMO · NOT SR&C'S REAL RESULTS", 0, 7, { width: doc.page.width, align: "center" });
            }
            const y = doc.page.height - 44;
            doc.moveTo(left, y - 8).lineTo(left + width, y - 8).lineWidth(0.5).strokeColor(BRAND.rule).stroke();
            doc.font("body").fontSize(7.5).fillColor(BRAND.slate)
                .text(`Solomon Rise & Care Association · ${data.year} Impact Report · generated ${generated} from approved field reports`, left, y, { width: width - 60 })
                .text(`Page ${i + 1} of ${range.count}`, left, y, { width, align: "right" });
            doc.page.margins.bottom = savedBottom;
        }

        doc.end();
    });
}

// Used by the Accountability page and the /impact-report/YEAR.pdf route.
module.exports = { availableYears, gatherReport, renderReport, headlineNumbers };
