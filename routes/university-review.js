// =====================================================================
// routes/university-review.js: the reviewer side of the University project
// board (/admin/university). Brief: "Teams apply, reviewers score
// applications against a rubric in the admin site, and approved teams
// receive funding released at milestones, with progress reports at each one."
// Flow: submitted -> scoring -> approved or declined. Approved teams get
// milestones; each milestone needs an approved progress report before its
// funding release can be recorded.
// =====================================================================
const express = require("express");
const { createHash } = require("node:crypto");

// An application is "open" (can still be scored) until a decision is made.
const statuses = ["submitted", "scoring", "approved", "declined"];
const open = status => status === "submitted" || status === "scoring";
// A fingerprint (hash) of what the reviewer saw when the page loaded. If the
// data changed before they saved, the fingerprints differ and the save is
// refused, so nobody overwrites scores they never saw.
const fingerprint = rows => createHash("sha256").update(JSON.stringify(rows)).digest("hex");

// Throws an error with an HTTP status; the admin error handler shows the message.
function fail(status, message) {
    throw Object.assign(new Error(message), { status });
}

// Required text with a length limit, trimmed.
function requiredText(value, max, label) {
    const result = typeof value === "string" ? value.trim() : "";
    if (!result || result.length > max) fail(400, "Enter " + label + " (up to " + max + " characters).");
    return result;
}

// A real calendar date written YYYY-MM-DD (rejects things like 2026-02-31).
function calendarDate(value) {
    if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) fail(400, "Enter a valid date.");
    const date = new Date(value + "T00:00:00Z");
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) fail(400, "Enter a valid date.");
    return value;
}

// The scoring rubric comes from the database, so SRCA can change criteria
// and point values without a developer.
function rubric(db) {
    return db("srca.rubric_criterion").orderBy("criterion_id");
}

// Every reviewer's points for one application.
function scores(db, applicationId) {
    return db("srca.application_score as s")
        .join("srca.staff_user as r", "r.staff_id", "s.reviewer_id")
        .where("s.application_id", applicationId)
        .orderBy(["s.reviewer_id", "s.criterion_id"])
        .select("s.reviewer_id", "s.criterion_id", "s.points", "r.first_name", "r.last_name");
}

// Applications with their project and team lead's name.
function applications(db) {
    return db("srca.team_application as a")
        .join("srca.university_problem as p", "p.problem_id", "a.problem_id")
        .join("srca.contact as c", "c.contact_id", "a.contact_id")
        .select("a.*", "p.title as project", "p.budget_usd", "c.first_name", "c.last_name");
}

// Groups scores by reviewer, totals them, and marks whether each reviewer
// filled in every criterion with a valid number.
function reviewersFor(criteria, rows) {
    const reviewers = new Map();
    for (const row of rows) {
        if (!reviewers.has(row.reviewer_id)) {
            reviewers.set(row.reviewer_id, { name: row.first_name + " " + row.last_name, points: {}, total: 0 });
        }
        const reviewer = reviewers.get(row.reviewer_id);
        reviewer.points[row.criterion_id] = row.points;
        reviewer.total += row.points;
    }
    for (const reviewer of reviewers.values()) {
        reviewer.complete = criteria.length > 0 && criteria.every(c => {
            const points = reviewer.points[c.criterion_id];
            return Number.isInteger(points) && points >= 0 && points <= c.max_points;
        });
    }
    return [...reviewers.values()];
}

// routes/admin.js passes in the database, the writable role check and the
// audit-log helper.
module.exports = function createUniversityRouter({ db, writable, audit }) {
    const router = express.Router();
    // Ids in the address must be positive whole numbers.
    for (const key of ["id", "mid"]) {
        router.param(key, (req, res, next, value) => {
            if (!/^[1-9]\d*$/.test(value) || Number(value) > 2147483647) return res.sendStatus(404);
            next();
        });
    }

    // List of applications, optionally filtered by status.
    router.get("/", async (req, res) => {
        const status = req.query.status || "all";
        if (status !== "all" && !statuses.includes(status)) fail(400, "Choose an application status.");
        const query = applications(db).orderBy("a.submitted_at", "desc").orderBy("a.application_id", "desc");
        if (status !== "all") query.where("a.status", status);
        res.render("admin/university", { title: "University applications", applications: await query, statuses, status });
    });

    // One application: the proposal, its linked CRM inquiry, the rubric, every
    // reviewer's scores, and its milestones.
    router.get("/:id", async (req, res) => {
        const id = Number(req.params.id);
        const application = await applications(db).where("a.application_id", id).first();
        if (!application) fail(404, "Application not found.");
        // Inquiries from the same team lead that aren't linked to an application yet,
        // offered for linking older applications that came in before the link existed.
        const candidates = db("srca.inquiry as i")
            .leftJoin("srca.team_application as linked", "linked.inquiry_id", "i.inquiry_id")
            .where("i.contact_id", application.contact_id).whereNull("linked.application_id")
            .orderBy("i.submitted_at", "desc").select("i.inquiry_id", "i.submitted_at", "i.message");
        const [inquiry, unlinked, criteria, rows, milestones] = await Promise.all([
            application.inquiry_id ? db("srca.inquiry").where({ inquiry_id: application.inquiry_id }).first("first_response_at", "is_spam") : null,
            !application.inquiry_id && req.staff.role_name !== "viewer" ? candidates : [],
            rubric(db), scores(db, id),
            db("srca.milestone as m")
                .leftJoin("srca.staff_user as r", "m.report_reviewed_by", "r.staff_id")
                .leftJoin("srca.staff_user as f", "m.released_by", "f.staff_id")
                .where("m.application_id", id).orderBy(["m.due_date", "m.milestone_id"])
                .select("m.*", "r.first_name as reviewerFirst", "r.last_name as reviewerLast",
                    "f.first_name as recorderFirst", "f.last_name as recorderLast")
        ]);
        // The signed-in reviewer's own scores fill the scorecard form.
        const own = rows.filter(row => row.reviewer_id === req.staff.staff_id);
        const flash = req.session.universityFlash;
        delete req.session.universityFlash;
        res.render("admin/university-application", {
            title: application.team_name, application, inquiry, unlinked, criteria, milestones,
            reviewers: reviewersFor(criteria, rows), own: Object.fromEntries(own.map(r => [r.criterion_id, r.points])),
            scoreVersion: fingerprint([criteria, own]), decisionVersion: fingerprint([criteria, rows]),
            milestoneCount: milestones.length, open: open(application.status),
            flash: flash?.id === id ? flash.message : null
        });
    });

    // All changes to one application serialize on its row, including changes to child records.
    // Each action locks the application row (forUpdate) for the whole
    // transaction, then shows a short message after redirecting back.
    function action(path, change) {
        router.post("/:id/" + path, writable, async (req, res) => {
            const id = Number(req.params.id);
            const message = await db.transaction(async trx => {
                const app = await trx("srca.team_application").where({ application_id: id }).forUpdate().first();
                if (!app) fail(404, "Application not found.");
                return change(trx, app, req);
            });
            req.session.universityFlash = { id, message };
            res.redirect(303, "/admin/university/" + id);
        });
    }

    // Link an older application to the CRM inquiry it came from.
    action("link-inquiry", async (trx, app, req) => {
        if (app.inquiry_id) fail(409, "This application already has a linked inquiry.");
        const id = Number(req.body.inquiry_id);
        if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647) fail(400, "Choose an inquiry for this team lead.");
        const inquiry = await trx("srca.inquiry").where({ inquiry_id: id, contact_id: app.contact_id }).forUpdate().first();
        if (!inquiry) fail(400, "Choose an inquiry for this team lead.");
        if (await trx("srca.team_application").where({ inquiry_id: id }).first())
            fail(409, "Another application is already linked to that inquiry.");
        await trx("srca.team_application").where({ application_id: app.application_id }).update({ inquiry_id: id });
        await audit(trx, req.staff, "link_inquiry", "team_application", app.application_id, { inquiry_id: id });
        return "CRM inquiry linked.";
    });

    // Save the signed-in reviewer's scorecard. Each reviewer has their own row per
    // criterion; saving again updates their points (onConflict ... merge).
    action("scores", async (trx, app, req) => {
        if (!open(app.status)) fail(409, "Scoring closed when the team decision was recorded.");
        const criteria = await rubric(trx);
        const rows = await scores(trx, app.application_id);
        const reviewer = req.staff.staff_id;
        if (req.body.version !== fingerprint([criteria, rows.filter(r => r.reviewer_id === reviewer)]))
            fail(409, "The scorecard changed. Reopen the application to see the latest scores.");
        if (!criteria.length) fail(409, "The rubric needs at least one criterion.");
        const card = criteria.map(c => {
            const raw = req.body["points_" + c.criterion_id];
            if (typeof raw !== "string" || !/^\d+$/.test(raw) || Number(raw) > c.max_points)
                fail(400, "Enter a whole number from 0 to " + c.max_points + " for " + c.criterion_name + ".");
            return { application_id: app.application_id, reviewer_id: reviewer, criterion_id: c.criterion_id, points: Number(raw) };
        });
        await trx("srca.application_score").insert(card).onConflict(["application_id", "criterion_id", "reviewer_id"]).merge(["points"]);
        await trx("srca.team_application").where({ application_id: app.application_id }).update({ status: "scoring" });
        await audit(trx, req.staff, "score", "team_application", app.application_id, { scores: card.map(r => [r.criterion_id, r.points]) });
        return "Your scorecard was saved.";
    });

    // Approve or decline the team. Approval needs at least one complete scorecard.
    action("decision", async (trx, app, req) => {
        const status = req.body.decision;
        if (!["approved", "declined"].includes(status)) fail(400, "Choose a team decision.");
        if (!open(app.status)) fail(409, "A decision has already been recorded.");
        const criteria = await rubric(trx);
        const rows = await scores(trx, app.application_id);
        if (req.body.version !== fingerprint([criteria, rows])) fail(409, "Scores changed. Review the latest scores before deciding.");
        if (status === "approved" && !reviewersFor(criteria, rows).some(r => r.complete))
            fail(409, "Save a complete rubric scorecard before approving this team.");
        await trx("srca.team_application").where({ application_id: app.application_id }).update({ status });
        await audit(trx, req.staff, status, "team_application", app.application_id, { from: app.status });
        return status === "approved" ? "Team approved. You can now manage its milestones." : "Team declined.";
    });

    // Add a milestone with a due date and the funding (USD) released when it's met.
    action("milestones", async (trx, app, req) => {
        if (app.status !== "approved") fail(409, "Approve the team before adding milestones.");
        const data = req.body;
        const title = requiredText(data.title, 150, "a milestone title");
        const due = calendarDate(data.due_date);
        if (typeof data.amount !== "string" || !/^\d{1,8}(\.\d{1,2})?$/.test(data.amount))
            fail(400, "Enter a nonnegative USD amount with up to two decimal places.");
        const { n } = await trx("srca.milestone").where({ application_id: app.application_id }).count("* as n").first();
        // count must match how many milestones the page showed, so two staff adding
        // milestones at once see each other's work first.
        if (data.count !== String(n)) fail(409, "The milestone list changed. Check the list before adding another.");
        const [row] = await trx("srca.milestone").insert({ application_id: app.application_id, title, due_date: due, funding_usd: data.amount }).returning("milestone_id");
        await audit(trx, req.staff, "create", "milestone", row.milestone_id, { application_id: app.application_id, due, amount: data.amount });
        return "Milestone added.";
    });

    // Milestone steps: save the team's progress report, approve it or ask for
    // changes, then record the funding release. revision blocks stale edits, and
    // a released milestone can't be changed.
    action("milestones/:mid", async (trx, app, req) => {
        if (app.status !== "approved") fail(409, "Approve the team before updating its milestones.");
        const query = trx("srca.milestone").where({ application_id: app.application_id, milestone_id: Number(req.params.mid) });
        const m = await query.clone().forUpdate().first();
        if (!m) fail(404, "Milestone not found for this team.");
        if (m.released_at || req.body.version !== String(m.revision)) fail(409, "This milestone changed. Reopen it to see its current status.");
        const updates = { revision: m.revision + 1 };
        const details = { application_id: app.application_id };
        let message;
        switch (req.body.action) {
        case "save_report":
            if (m.report_approved_at) fail(409, "The report has already been approved.");
            updates.progress_report = requiredText(req.body.report, 20000, "the team's progress report");
            updates.report_reviewed_by = null;
            updates.report_feedback = null;
            message = "Report saved for review.";
            break;
        case "approve_report":
        case "request_changes":
            if (!m.progress_report?.trim() || m.report_approved_at || m.report_feedback)
                fail(409, "Save a report for review before recording a decision.");
            updates.report_reviewed_by = req.staff.staff_id;
            if (req.body.action === "approve_report") {
                updates.report_approved_at = trx.fn.now();
                message = "Progress report approved.";
            } else {
                updates.report_feedback = requiredText(req.body.feedback, 2000, "the changes needed");
                details.feedback = updates.report_feedback;
                message = "Changes requested. Save a revised report when it arrives.";
            }
            break;
        case "record_release": {
            if (!m.report_approved_at) fail(409, "Approve the progress report before recording the funding release.");
            const released = calendarDate(req.body.release_date);
            if (released > new Date().toISOString().slice(0, 10)) fail(400, "Choose a release date today or earlier.");
            updates.released_at = released + "T00:00:00Z";
            updates.released_by = req.staff.staff_id;
            details.release_date = released;
            details.amount_usd = m.funding_usd;
            message = "Funding release recorded.";
            break;
        }
        default: fail(400, "Choose a milestone action.");
        }
        await query.update(updates);
        await audit(trx, req.staff, req.body.action, "milestone", m.milestone_id, details);
        return message;
    });
    return router;
};
