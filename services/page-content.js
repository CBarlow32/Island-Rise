// =====================================================================
// services/page-content.js: which parts of the public pages staff may edit
// in Site management, and their original wording. The editable text for
// each page's sections lives in data/page-sections.json.
// =====================================================================
const sections = require("../data/page-sections.json");

// Only these public routes and text fields are editable. Values are rendered as
// escaped text in the existing templates, never as HTML or EJS.
const definitions = {
    home: { path: "/", title: "Home", headline: "School fees, clean water, and a first real job.", intro: "We work with communities across the Solomon Islands. You can see exactly what your support has done, down to the village." },
    about: { path: "/about", title: "About", headline: "Who started SRCA, and who pays for it.", intro: "Corey and Janis Lindley founded Solomon Rise & Care Association with the support of local Solomon Islander citizens, after living in the Solomon Islands on an 18-month mission for the Church of Jesus Christ of Latter-day Saints. They continue to fund it." },
    accountability: { path: "/accountability", title: "Accountability", headline: "Where the money comes from, and where it goes.", intro: "We review and approve every expense, keep cash-based accounts, and report to donors and authorities every month." },
    "our-work": { path: "/our-work", title: "Our work", headline: "Three kinds of help, one goal: families who can stand on their own.", intro: "Pick an area to see its projects, results from approved field reports, and stories shared with permission." },
    "our-work/education": { path: "/our-work/education", title: "Education", headline: "Education", intro: "School fees from nursery through Form 7, uniforms, books, and mentoring." },
    "our-work/basic-needs": { path: "/our-work/basic-needs", title: "Basic human needs", headline: "Basic human needs", intro: "Clean water at home, cyclone-ready shelter, and food for families with no other support." },
    "our-work/job-creation": { path: "/our-work/job-creation", title: "Job creation", headline: "Job creation", intro: "Local businesses that hire first-time workers and grow toward running on their own." },
    businesses: { path: "/businesses", title: "Our businesses", headline: "A job first, then a business.", intro: "SRCA starts and runs local businesses that hire first-time workers. Each one aims to cover its own costs, then grow toward local ownership." },
    impact: { path: "/impact", title: "Impact map", headline: "Where the work happens.", intro: "Explore projects and businesses with approved field reports across the Solomon Islands." },
    "get-involved": { path: "/get-involved", title: "Get involved", headline: "Help families in the Solomon Islands rise.", intro: "Choose the path that fits you. Every message goes to a real person, who replies within 5 business days." },
    contact: { path: "/contact", title: "Contact", headline: "Talk with our team in Honiara.", intro: "Questions about our work, a partnership, or our finances? Send a message and a real person will reply within 5 business days." },
    "university-projects": { path: "/university-projects", title: "University project board", headline: "Real problems your students can solve.", intro: "Each project is funded and comes from SRCA's work on the ground. Funding is released by milestone, after a short progress report." }
};
// Look up a page's slug from its address (e.g. "/about" -> "about").
const byPath = Object.fromEntries(Object.entries(definitions).map(([slug, data]) => [data.path, slug]));
// The form fields for one page: headline, intro, the page's own sections, and
// an optional extra section staff can add.
function fields(slug) {
    return [
        { key: "headline", group: "Page introduction", label: "Headline", max: 150, required: true },
        { key: "intro", group: "Page introduction", label: "Introduction", max: 1000, multiline: true, required: true },
        ...Object.entries(sections[slug]).map(([key, field]) => ({
            key, group: field.group, label: field.label, multiline: field.value.length > 75 || key === "goals",
            max: key === "goals" ? 3000 : 1000, required: true
        })),
        { key: "extra_heading", group: "Additional section", label: "Optional heading", max: 150 },
        { key: "extra_body", group: "Additional section", label: "Optional text", max: 5000, multiline: true }
    ];
}
// The original wording that shipped with the site, used until staff
// publish a change and for "Restore original copy".
function defaults(slug) {
    if (!Object.hasOwn(definitions, slug)) return null;
    const def = definitions[slug];
    const copy = Object.fromEntries(Object.entries(sections[slug]).map(([key, field]) => [key, field.value]));
    return { headline: def.headline, intro: def.intro, ...copy, extra_heading: "", extra_body: "" };
}
// Checks staff edits: plain text only, required fields filled in, and
// length limits respected.
function validate(slug, input) {
    const original = defaults(slug);
    if (!original || !input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid page content.");
    const content = {};
    for (const field of fields(slug)) {
        // Versions saved by the earlier editor contain only the four original fields.
        const value = input[field.key] ?? (field.key === "headline" || field.key === "intro" ? "" : original[field.key]);
        if (typeof value !== "string") throw new Error("Page content must be plain text.");
        content[field.key] = value.trim();
        if (field.required && !content[field.key]) throw new Error(field.label + " is required.");
        if (content[field.key].length > field.max) throw new Error(field.label + " is too long.");
    }
    if (content.extra_heading && !content.extra_body) throw new Error("Add text for the additional section, or remove its heading.");
    return content;
}
// The published wording for a page, or the original if nothing has been
// published (or the saved version is somehow invalid).
async function published(db, slug) {
    const row = await db("srca.page as p").join("srca.page_version as v", "v.page_id", "p.page_id").where({ "p.slug": slug, "v.status": "published" }).whereNotNull("v.content_json").first("v.content_json");
    if (!row) return defaults(slug);
    try { return validate(slug, row.content_json); } catch (_) { return defaults(slug); }
}
// Used by routes/public.js (showing pages) and services/site-content.js.
module.exports = { definitions, byPath, fields, defaults, validate, published };
