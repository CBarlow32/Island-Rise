// ---------------------------------------------------------------------
// Donor update newsletters
//
// After a person approves a donor update, staff click "Send to subscribers".
// That queues ONE email per contact who ticked "Send me occasional updates"
// (contact.newsletter_opt_in) in srca.email_outbox. The existing email worker
// (services/email-outbox.js) sends them with retries, and staff can watch each
// one in Admin -> Email activity. Nothing is sent one by one by hand.
//
// Rules:
// - Only APPROVED updates can be sent, and each update only once per person
//   (unique index ux_email_newsletter_once).
// - The email is built when it is delivered, so someone who unsubscribes after
//   the click doesn't get it.
// - Every email has an unsubscribe link and SR&C's mailing address (CAN-SPAM),
//   plus one-click unsubscribe headers that Gmail and Yahoo expect from bulk senders.
// - Unsubscribe links use PUBLIC_BASE_URL (https://your-domain). Without it,
//   newsletters wait in the queue instead of going out with a broken link.
// ---------------------------------------------------------------------
const donorUpdates = require("./donor-update");

// Where unsubscribe links point. https in production; http only for localhost testing.
function publicBaseUrl(env = process.env) {
    try {
        const url = new URL(env.PUBLIC_BASE_URL || "");
        const local = ["localhost", "127.0.0.1"].includes(url.hostname);
        if (url.protocol === "https:" || (url.protocol === "http:" && local)) return url.origin;
    } catch (_) { /* missing or invalid */ }
    return null;
}

// Contacts who ticked "Send me occasional updates".
const subscribers = db => db("srca.contact").where({ newsletter_opt_in: true });

// Queue the update for every current subscriber. Returns how many emails were queued.
async function queueNewsletter(db, updateId, staffId) {
    return db.transaction(async trx => {
        const update = await trx("srca.donor_update").where({ donor_update_id: updateId }).first().forUpdate();
        if (!update) { const e = new Error("Donor update not found."); e.status = 404; throw e; }
        if (update.status === "sent") { const e = new Error("This update was already sent to subscribers."); e.status = 409; throw e; }
        if (update.status !== "approved") { const e = new Error("Approve the update before sending it."); e.status = 409; throw e; }
        const data = await donorUpdates.loadDonorUpdate(trx, updateId);
        if (data.figures.some(f => f.stale)) {
            throw Object.assign(new Error("A source entry changed. Create and approve a new draft before sending."), { status: 409 });
        }
        const people = await subscribers(trx).select("contact_id", "email");
        if (!people.length) { const e = new Error("No one has signed up for updates yet, so there is no one to send to."); e.status = 400; throw e; }
        const rows = people.map(p => ({ kind: "newsletter", contact_id: p.contact_id, donor_update_id: update.donor_update_id, recipient_email: p.email }));
        let queued = 0;
        // Insert in chunks so a big list doesn't hit query-size limits
        for (let i = 0; i < rows.length; i += 500) {
            const inserted = await trx("srca.email_outbox").insert(rows.slice(i, i + 500)).onConflict(trx.raw("(donor_update_id, contact_id) WHERE kind = 'newsletter'")).ignore().returning("email_id");
            queued += inserted.length;
        }
        await trx("srca.donor_update").where({ donor_update_id: update.donor_update_id }).update({ status: "sent", sent_by: staffId, sent_at: trx.fn.now() });
        await trx("srca.audit_log").insert({ staff_id: staffId, action: "send", table_name: "donor_update", record_id: update.donor_update_id, details: JSON.stringify({ queued }) });
        return queued;
    });
}

// Delivery counts for one update, for the admin page
async function deliveryStats(db, updateId) {
    const rows = await db("srca.email_outbox").where({ kind: "newsletter", donor_update_id: updateId }).select("status").count("* as n").groupBy("status");
    const stats = { pending: 0, processing: 0, sent: 0, failed: 0, cancelled: 0, total: 0 };
    rows.forEach(r => { stats[r.status] = Number(r.n); stats.total += Number(r.n); });
    return stats;
}

// Build the email for one queued newsletter job. Returns null if it should be
// cancelled (the person unsubscribed or the update is gone).
async function buildMessage(db, job, settings, env = process.env) {
    const base = publicBaseUrl(env);
    if (!base) { const e = new Error("PUBLIC_BASE_URL is not set, so unsubscribe links can't be made"); e.permanent = true; throw e; }
    const contact = await db("srca.contact").where({ contact_id: job.contact_id }).first("first_name", "email", "newsletter_opt_in", "unsubscribe_token");
    if (!contact || !contact.newsletter_opt_in) return null;
    const data = await donorUpdates.loadDonorUpdate(db, job.donor_update_id);
    if (!data || data.update.status !== "sent") return null;
    if (data.figures.some(f => f.stale)) throw Object.assign(new Error("A source entry changed after drafting."), { permanent: true });
    const org = await db("srca.org_profile").first("org_name", "mailing_address", "street_address");
    const unsubscribe = `${base}/unsubscribe/${contact.unsubscribe_token}`;
    const text = [
        `Hi ${contact.first_name},`,
        donorUpdates.renderText(data.update.draft_body, data.figures),
        "Warm regards,\nThe SR&C team",
        "—",
        `${org?.org_name || "Solomon Rise and Care Association"}\n${org?.mailing_address || org?.street_address || ""}`.trim(),
        `You're getting this because you asked for updates about SR&C's work.\nUnsubscribe: ${unsubscribe}`
    ].join("\n\n");
    return {
        from: settings.from,
        replyTo: settings.replyTo,
        to: contact.email,
        subject: data.update.title,
        text,
        list: { unsubscribe: { url: unsubscribe, comment: "Unsubscribe" } },
        headers: { "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }
    };
}

// Turn off updates for whoever owns this token. Returns the contact id, or null.
async function unsubscribe(db, token) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(token))) return null;
    return db.transaction(async trx => {
        const contact = await trx("srca.contact").where({ unsubscribe_token: token }).first("contact_id", "newsletter_opt_in").forUpdate();
        if (!contact) return null;
        if (contact.newsletter_opt_in) {
            await trx("srca.contact").where({ contact_id: contact.contact_id }).update({ newsletter_opt_in: false });
            // Don't deliver anything still waiting in the queue for them
            await trx("srca.email_outbox").where({ kind: "newsletter", contact_id: contact.contact_id, status: "pending" }).update({ status: "cancelled" });
            await trx("srca.audit_log").insert({ staff_id: null, action: "unsubscribe", table_name: "contact", record_id: contact.contact_id, details: JSON.stringify({ via: "email link" }) });
        }
        return contact.contact_id;
    });
}

// Used by routes/admin.js, routes/public.js (unsubscribe) and the email worker.
module.exports = { publicBaseUrl, queueNewsletter, deliveryStats, buildMessage, unsubscribe, subscribers };
