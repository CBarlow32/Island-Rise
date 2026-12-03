-- Additive only. Apply to an existing srca schema after backup and review.
-- Does not send emails or enqueue messages for historical inquiries.
-- Additional contacts linked to a contact (spouse, colleague, ...).
CREATE TABLE IF NOT EXISTS srca.contact_relationship (
    contact_id INT NOT NULL REFERENCES srca.contact(contact_id) ON DELETE CASCADE,
    related_contact_id INT NOT NULL REFERENCES srca.contact(contact_id) ON DELETE CASCADE,
    relationship VARCHAR(100),
    created_by INT NOT NULL REFERENCES srca.staff_user(staff_id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (contact_id, related_contact_id),
    CHECK (contact_id < related_contact_id)
);

-- The email queue used for auto-replies and staff notifications.
CREATE TABLE IF NOT EXISTS srca.email_outbox (
    email_id BIGSERIAL PRIMARY KEY,
    inquiry_id INT NOT NULL REFERENCES srca.inquiry(inquiry_id) ON DELETE CASCADE,
    kind VARCHAR(20) NOT NULL CHECK (kind IN ('acknowledgment', 'owner_notice')),
    recipient_email VARCHAR(255) NOT NULL,
    owner_staff_id INT REFERENCES srca.staff_user(staff_id),
    status VARCHAR(12) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'sent', 'failed', 'cancelled')),
    attempts INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    locked_until TIMESTAMPTZ,
    claim_token UUID,
    last_error VARCHAR(200),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_at TIMESTAMPTZ,
    CHECK ((kind = 'acknowledgment' AND owner_staff_id IS NULL) OR (kind = 'owner_notice' AND owner_staff_id IS NOT NULL))
);
-- At most one auto-reply per inquiry; and an index so the email worker finds
-- due emails quickly.
CREATE UNIQUE INDEX IF NOT EXISTS ux_email_ack_per_inquiry ON srca.email_outbox(inquiry_id) WHERE kind = 'acknowledgment';
CREATE INDEX IF NOT EXISTS idx_email_outbox_delivery ON srca.email_outbox(status, next_attempt_at);
