// =====================================================================
// services/email-outbox.js: sends the emails waiting in srca.email_outbox
// (auto-replies to people who sent an inquiry, notices to the assigned
// staff member, and donor update newsletters).
// Pages never send email directly: they add a row to email_outbox and this
// background worker sends it. A slow or broken email service therefore never
// slows down or breaks a page, and failed emails are retried automatically.
// =====================================================================
const crypto = require("crypto");
const nodemailer = require("nodemailer");
const { findEligibleOwner } = require("./inquiries");

// Reads the SMTP settings (Amazon SES on AWS). Returns null when email is
// turned off (EMAIL_ENABLED is not "true"); throws if settings are incomplete.
// Port 465 uses TLS from the start; other ports must upgrade to TLS.
function smtpSettings(env = process.env) {
    if (env.EMAIL_ENABLED !== "true") return null;
    const port = Number(env.SMTP_PORT || 587);
    const from = String(env.EMAIL_FROM || "").trim();
    const replyTo = String(env.EMAIL_REPLY_TO || "").trim();
    if (!env.SMTP_HOST || !Number.isInteger(port) || port < 1 || port > 65535 || !env.SMTP_USER || !env.SMTP_PASSWORD || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(from)) throw new Error("Email is enabled but SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD or EMAIL_FROM is invalid.");
    if (replyTo && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(replyTo)) throw new Error("EMAIL_REPLY_TO is invalid.");
    return { from, replyTo: replyTo || undefined, transport: { host: env.SMTP_HOST, port, secure: port === 465, requireTLS: port !== 465, auth: { user: env.SMTP_USER, pass: env.SMTP_PASSWORD }, connectionTimeout: 30000, greetingTimeout: 30000, socketTimeout: 60000 } };
}
// Builds the email for one queued job: a plain-text thank-you for the person
// who sent the inquiry, or a notice to the staff owner with a link to the
// contact (only included when the site has an HTTPS address).
function messageFor(job, settings, env = process.env) {
    if (job.kind === "acknowledgment") return { from: settings.from, replyTo: settings.replyTo, to: job.recipient_email, subject: "Thank you for contacting SR&C", text: "Thank you for contacting Solomon Rise & Care Association. We have received your inquiry and a staff member will follow up.\n\nWarm regards,\nThe SR&C team" };
    let link = "";
    if (env.PUBLIC_BASE_URL) {
        try { const url = new URL(env.PUBLIC_BASE_URL); if (url.protocol === "https:") link = `\n\nReview the inquiry: ${url.origin}/admin/contacts/${job.contact_id}`; } catch (_) { /* omit invalid URLs */ }
    }
    // Notify the central SR&C inbox about a newly submitted inquiry.
    if (job.kind === "central_notice") {
        return {
            from: settings.from,
            replyTo: settings.replyTo,
            to: job.recipient_email,
            subject: "New SR&C website inquiry",
            text: `A new inquiry has been submitted through the SR&C website (inquiry #${job.inquiry_id}).${link}\n\nPlease sign in to the SR&C staff portal to review the inquiry and contact details.`
        };
    }
    return { from: settings.from, to: job.recipient_email, subject: "An SR&C inquiry needs your attention", text: `A new or reassigned inquiry is waiting for you in the SR&C staff portal (inquiry #${job.inquiry_id}).${link}\n\nPlease sign in to review it.` };
}
// Sends at most one email. A transaction "claims" the next due email
// (FOR UPDATE SKIP LOCKED), so when AWS runs several servers each email is
// picked up by only one of them. The random claim token makes sure only the
// server that claimed the email can mark it sent or failed.
async function deliverOne(db, transport, settings, env = process.env) {
    const token = crypto.randomUUID();
    const job = await db.transaction(async trx => {
        const next = await trx("srca.email_outbox").where(function () { this.where(q => q.where("status", "pending").where("next_attempt_at", "<=", trx.fn.now())).orWhere(q => q.where("status", "processing").where("locked_until", "<", trx.fn.now())); }).orderBy("email_id").forUpdate().skipLocked().first();
        if (!next) return null;
        await trx("srca.email_outbox").where({ email_id: next.email_id }).update({ status: "processing", attempts: next.attempts + 1, locked_until: trx.raw("now() + interval '5 minutes'"), claim_token: token });
        return { ...next, attempts: next.attempts + 1 };
    });
    if (!job) return false;
    if (job.kind === "newsletter") return deliverNewsletter(db, transport, settings, env, job, token);
    try {
        const inquiry = await db("srca.inquiry as i").join("srca.contact as c", "c.contact_id", "i.contact_id").where("i.inquiry_id", job.inquiry_id).first("i.contact_id", "i.first_response_at", "i.is_spam", "c.owner_staff_id");
        if (!inquiry) throw new Error("Inquiry no longer exists");
        // Don't remind an owner about an inquiry that has been answered, marked as
        // spam, or given to someone else since the email was queued.
        if (job.kind === "owner_notice") {
            if (inquiry.first_response_at || inquiry.is_spam || Number(inquiry.owner_staff_id) !== Number(job.owner_staff_id)) {
                await db("srca.email_outbox").where({ email_id: job.email_id, claim_token: token }).update({ status: "cancelled", locked_until: null, claim_token: null });
                return true;
            }
            const owner = await findEligibleOwner(db, job.owner_staff_id);
            if (!owner || owner.email.toLowerCase() !== job.recipient_email.toLowerCase()) throw new Error("Assigned staff account is unavailable");
        }
        await transport.sendMail(messageFor({ ...job, contact_id: inquiry.contact_id }, settings, env));
        await db("srca.email_outbox").where({ email_id: job.email_id, claim_token: token }).update({ status: "sent", sent_at: db.fn.now(), locked_until: null, claim_token: null, last_error: null });
    } catch (error) {
        // Delivery can be uncertain if the connection fails after the provider accepted a message.
        // A retry may result in a duplicate; never log credentials or message content.
        const failed = job.attempts >= 5 || error.message === "Assigned staff account is unavailable";
        // Wait longer after each failure (30 s, 60 s, 2 min ... up to 1 hour), and
        // mark the email "failed" for staff review after 5 attempts.
        const retrySeconds = Math.min(3600, 30 * (2 ** Math.min(job.attempts - 1, 7)));
        await db("srca.email_outbox").where({ email_id: job.email_id, claim_token: token }).update({ status: failed ? "failed" : "pending", locked_until: null, claim_token: null, last_error: error.message === "Assigned staff account is unavailable" ? error.message : "Email delivery failed", next_attempt_at: db.raw("now() + (? * interval '1 second')", [retrySeconds]) });
        console.error(`Inquiry email ${job.email_id} could not be delivered; ${failed ? "staff review required" : "will retry"}.`);
    }
    return true;
}
// Donor update newsletters (see services/newsletter.js). Built at send time, so
// people who unsubscribed after the "Send" click are skipped.
async function deliverNewsletter(db, transport, settings, env, job, token) {
    const newsletter = require("./newsletter");
    try {
        const message = await newsletter.buildMessage(db, job, settings, env);
        if (!message) {
            await db("srca.email_outbox").where({ email_id: job.email_id, claim_token: token }).update({ status: "cancelled", locked_until: null, claim_token: null });
            return true;
        }
        await transport.sendMail(message);
        await db("srca.email_outbox").where({ email_id: job.email_id, claim_token: token }).update({ status: "sent", sent_at: db.fn.now(), locked_until: null, claim_token: null, last_error: null });
    } catch (error) {
        const failed = error.permanent || job.attempts >= 5;
        const retrySeconds = Math.min(3600, 30 * (2 ** Math.min(job.attempts - 1, 7)));
        await db("srca.email_outbox").where({ email_id: job.email_id, claim_token: token }).update({ status: failed ? "failed" : "pending", locked_until: null, claim_token: null, last_error: error.permanent ? error.message.slice(0, 200) : "Email delivery failed", next_attempt_at: db.raw("now() + (? * interval '1 second')", [retrySeconds]) });
        console.error(`Newsletter email ${job.email_id} could not be delivered; ${failed ? "staff review required" : "will retry"}.`);
    }
    return true;
}
// Starts the background worker (called once from index.js). Every 30
// seconds it sends up to EMAIL_BATCH_SIZE emails. It does nothing at all when
// email isn't configured, so the site still runs without email.
function startEmailWorker(db, env = process.env) {
    let settings;
    try { settings = smtpSettings(env); } catch (error) { console.error(error.message); return null; }
    if (!settings) return null;
    const transport = nodemailer.createTransport(settings.transport);
    let running = false;
    const tick = async () => {
        if (running) return;
        running = true;
        // EMAIL_BATCH_SIZE emails every 30 seconds (default 20 = 40 a minute). Keep it under the
        // provider's sending rate; raise it for big newsletter lists once SES allows more.
        const batch = Math.max(1, Math.min(500, Number(env.EMAIL_BATCH_SIZE) || 20));
        try { for (let i = 0; i < batch; i++) if (!await deliverOne(db, transport, settings, env)) break; }
        catch (error) { console.error("Email worker failed; it will retry."); }
        finally { running = false; }
    };
    // unref() lets the app shut down cleanly even though the timer keeps running.
    const timer = setInterval(tick, 30000); timer.unref();
    setImmediate(tick);
    return { stop() { clearInterval(timer); transport.close(); } };
}
// Used by index.js (worker), routes/admin.js (settings check) and tests.
module.exports = { smtpSettings, messageFor, deliverOne, startEmailWorker };
