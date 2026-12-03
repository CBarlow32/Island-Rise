// =====================================================================
// services/inquiries.js: saving inquiry form submissions into the CRM.
// One transaction saves the contact (matched by email), the inquiry, its
// pillars and support types, and the emails to send (auto-reply to the
// visitor and a notice to the owner). If email is down, the emails simply
// wait in email_outbox; the inquiry is never lost.
// =====================================================================
// Save inquiries and notification intent together so a delivery outage never loses the inquiry.
// Staff who can own inquiries: active admins and editors with MFA set up.
// Sample accounts (example.com/.org/.net, *.example, *.test) are skipped so
// real notices never go to made-up addresses.
function eligibleStaff(query) {
    return query.where("s.is_active", true).where("s.mfa_enabled", true).whereNotNull("s.mfa_secret")
        .whereIn("r.role_name", ["admin", "editor"])
        .whereRaw("s.email !~* ?", ["@(example\\.(com|org|net)|[^@]+\\.example|[^@]+\\.test)$"]);
}
// Returns that staff member if they can still own inquiries, otherwise nothing.
async function findEligibleOwner(trx, staffId) {
    return eligibleStaff(trx("srca.staff_user as s").join("srca.role as r", "r.role_id", "s.role_id"))
        .where("s.staff_id", staffId).first("s.staff_id", "s.email");
}
// Picks the eligible staff member with the fewest open contacts (not yet
// Partner/Donor or Closed), so new inquiries are shared out fairly.
async function chooseOwner(trx) {
    // Serialize automatic assignment so simultaneous submissions see updated workloads.
    await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", ["srca-inquiry-assignment"]);
    return eligibleStaff(trx("srca.staff_user as s").join("srca.role as r", "r.role_id", "s.role_id")
        .leftJoin("srca.contact as c", "c.owner_staff_id", "s.staff_id")
        .leftJoin("srca.crm_status as cs", "cs.status_id", "c.status_id"))
        .select("s.staff_id", "s.email")
        .select(trx.raw("COUNT(c.contact_id) FILTER (WHERE cs.status_name NOT IN ('Partner/Donor', 'Closed')) AS workload"))
        .groupBy("s.staff_id", "s.email").orderBy([{ column: "workload", order: "asc" }, { column: "s.staff_id", order: "asc" }]).first();
}
// Queues an email telling the owner about each unanswered inquiry from
// this contact.
async function enqueueOwnerNotices(trx, contactId, owner) {
    if (!owner) return;
    const inquiries = await trx("srca.inquiry").where({ contact_id: contactId, is_spam: false }).whereNull("first_response_at").select("inquiry_id");
    if (inquiries.length) await trx("srca.email_outbox").insert(inquiries.map(i => ({ inquiry_id: i.inquiry_id, kind: "owner_notice", recipient_email: owner.email, owner_staff_id: owner.staff_id })));
}
// Saves one inquiry (called by routes/public.js for both forms and the
// university application). Returns the new inquiry's id.
async function saveInquiry(db, values, type) {
    return db.transaction(async trx => {
        const newStatus = await trx("srca.crm_status").where({ status_name: "New" }).first("status_id");
        if (!newStatus) throw new Error('crm_status "New" is missing');
        let organizationId = null;
        // Reuse an organization with the same name (any letter case) instead of
        // creating duplicates.
        if (values.organization) {
            const existing = await trx("srca.organization").whereRaw("lower(org_name) = ?", [values.organization.toLowerCase()]).first("organization_id");
            if (existing) organizationId = existing.organization_id;
            else {
                const [org] = await trx("srca.organization").insert({ org_name: values.organization, is_partner: false }).onConflict("org_name").ignore().returning("organization_id");
                organizationId = org ? org.organization_id : (await trx("srca.organization").where({ org_name: values.organization }).first("organization_id")).organization_id;
            }
        }
        // Repeat submitters are matched to one contact by email (brief requirement).
        // onConflict...ignore handles two submissions arriving at the same moment.
        let contact = await trx("srca.contact").whereRaw("lower(email) = ?", [values.email]).first("contact_id");
        if (!contact) {
            [contact] = await trx("srca.contact").insert({ organization_id: organizationId, first_name: values.first_name, last_name: values.last_name, email: values.email, phone: values.phone || null, org_role: values.org_role || null, country: values.country, state_region: values.state_region || null, newsletter_opt_in: values.newsletter_opt_in, status_id: newStatus.status_id }).onConflict(trx.raw("(lower(email))")).ignore().returning("contact_id");
            if (!contact) contact = await trx("srca.contact").whereRaw("lower(email) = ?", [values.email]).first("contact_id");
        }
        // Lock the contact so repeat submissions cannot race owner assignment.
        contact = await trx("srca.contact").where({ contact_id: contact.contact_id }).first().forUpdate();
        if (values.newsletter_opt_in && !contact.newsletter_opt_in) await trx("srca.contact").where({ contact_id: contact.contact_id }).update({ newsletter_opt_in: true });
        // Keep the current owner if they can still own inquiries; otherwise pick one.
        let owner = contact.owner_staff_id ? await findEligibleOwner(trx, contact.owner_staff_id) : null;
        if (!owner) {
            owner = await chooseOwner(trx);
            if ((contact.owner_staff_id || null) !== (owner ? owner.staff_id : null)) {
                await trx("srca.contact").where({ contact_id: contact.contact_id }).update({ owner_staff_id: owner ? owner.staff_id : null });
                const existingInquiries = trx("srca.inquiry").where({ contact_id: contact.contact_id }).select("inquiry_id");
                await trx("srca.email_outbox").whereIn("inquiry_id", existingInquiries).where({ kind: "owner_notice", status: "pending" }).update({ status: "cancelled" });
                await enqueueOwnerNotices(trx, contact.contact_id, owner);
                await trx("srca.audit_log").insert({ action: "update", table_name: "contact", record_id: contact.contact_id, details: JSON.stringify({ automatic_owner_assignment: true, owner_staff_id: owner ? owner.staff_id : null }) });
            }
        }
        // Save the inquiry and its pillar and support-type choices.
        const [inquiry] = await trx("srca.inquiry").insert({ contact_id: contact.contact_id, inquiry_type_id: type.inquiry_type_id, giving_range_id: values.giving_range_id, university_program: values.university_program || null, message: values.message, consent_to_contact: true, source_page: values.source_page }).returning("inquiry_id");
        if (values.pillars.length) await trx("srca.inquiry_pillar").insert(values.pillars.map(id => ({ inquiry_id: inquiry.inquiry_id, pillar_id: id })));
        if (values.supports.length) await trx("srca.inquiry_support_type").insert(values.supports.map(id => ({ inquiry_id: inquiry.inquiry_id, support_type_id: id })));
        // Queue the auto-reply to the visitor, and the notice to the owner. The email
        // worker (services/email-outbox.js) sends them in the background.
        await trx("srca.email_outbox").insert({ inquiry_id: inquiry.inquiry_id, kind: "acknowledgment", recipient_email: values.email });

        if (owner) await trx("srca.email_outbox").insert({ inquiry_id: inquiry.inquiry_id, kind: "owner_notice", recipient_email: owner.email, owner_staff_id: owner.staff_id });

        // Notify the central SRCA inbox about every new inquiry.
        const centralEmail = String(process.env.INQUIRY_NOTIFICATION_EMAIL || "").trim();

        if (centralEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(centralEmail)) {
            await trx("srca.email_outbox").insert({
                inquiry_id: inquiry.inquiry_id,
                kind: "central_notice",
                recipient_email: centralEmail
            });
        }

        return inquiry.inquiry_id;
    });
}
// Used by routes/public.js (saving) and routes/admin.js (owner choices).
module.exports = { saveInquiry, eligibleStaff, findEligibleOwner, enqueueOwnerNotices };
