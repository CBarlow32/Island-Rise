-- Add central inquiry notifications without modifying existing records.

BEGIN;

ALTER TABLE srca.email_outbox
    DROP CONSTRAINT email_outbox_kind_check,
    DROP CONSTRAINT email_outbox_check;

ALTER TABLE srca.email_outbox
    ADD CONSTRAINT email_outbox_kind_check
    CHECK (kind IN (
        'acknowledgment',
        'owner_notice',
        'newsletter',
        'central_notice'
    )),
    ADD CONSTRAINT email_outbox_check
    CHECK (
           (kind = 'acknowledgment'
            AND owner_staff_id IS NULL
            AND inquiry_id IS NOT NULL)
        OR (kind = 'owner_notice'
            AND owner_staff_id IS NOT NULL
            AND inquiry_id IS NOT NULL)
        OR (kind = 'newsletter'
            AND owner_staff_id IS NULL
            AND inquiry_id IS NULL
            AND contact_id IS NOT NULL)
        OR (kind = 'central_notice'
            AND owner_staff_id IS NULL
            AND inquiry_id IS NOT NULL)
    );

CREATE UNIQUE INDEX IF NOT EXISTS ux_email_central_per_inquiry
    ON srca.email_outbox(inquiry_id)
    WHERE kind = 'central_notice';

COMMIT;