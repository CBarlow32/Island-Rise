-- Donor update newsletters: send approved donor updates to subscribers.
-- Additive. Back up first, then run once on an existing srca database:
--   psql -d srca -f scripts/migrations/newsletter_migration.sql
-- Safe to re-run. Sends nothing by itself.
BEGIN;

-- Secret per contact for the unsubscribe link (existing contacts get one automatically)
ALTER TABLE srca.contact ADD COLUMN IF NOT EXISTS unsubscribe_token UUID NOT NULL DEFAULT gen_random_uuid();
CREATE UNIQUE INDEX IF NOT EXISTS contact_unsubscribe_token_key ON srca.contact(unsubscribe_token);

-- Who sent an approved update to subscribers, and when
ALTER TABLE srca.donor_update ADD COLUMN IF NOT EXISTS sent_by INT REFERENCES srca.staff_user(staff_id);
ALTER TABLE srca.donor_update ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ;
ALTER TABLE srca.donor_update DROP CONSTRAINT IF EXISTS donor_update_sent_check;
ALTER TABLE srca.donor_update ADD CONSTRAINT donor_update_sent_check CHECK (status <> 'sent' OR sent_at IS NOT NULL);

-- The email queue can now hold newsletters (no inquiry; a contact and a donor update instead)
ALTER TABLE srca.email_outbox ALTER COLUMN inquiry_id DROP NOT NULL;
ALTER TABLE srca.email_outbox ADD COLUMN IF NOT EXISTS contact_id INT REFERENCES srca.contact(contact_id) ON DELETE CASCADE;
ALTER TABLE srca.email_outbox ADD COLUMN IF NOT EXISTS donor_update_id INT REFERENCES srca.donor_update(donor_update_id) ON DELETE CASCADE;
ALTER TABLE srca.email_outbox DROP CONSTRAINT IF EXISTS email_outbox_kind_check;
ALTER TABLE srca.email_outbox ADD CONSTRAINT email_outbox_kind_check CHECK (kind IN ('acknowledgment', 'owner_notice', 'newsletter'));
ALTER TABLE srca.email_outbox DROP CONSTRAINT IF EXISTS email_outbox_check;
-- Each email row is either about an inquiry or a newsletter, never neither.
ALTER TABLE srca.email_outbox ADD CONSTRAINT email_outbox_check CHECK (
        (kind = 'acknowledgment' AND owner_staff_id IS NULL AND inquiry_id IS NOT NULL)
     OR (kind = 'owner_notice' AND owner_staff_id IS NOT NULL AND inquiry_id IS NOT NULL)
     OR (kind = 'newsletter' AND owner_staff_id IS NULL AND inquiry_id IS NULL AND contact_id IS NOT NULL));
ALTER TABLE srca.email_outbox DROP CONSTRAINT IF EXISTS email_outbox_newsletter_check;
ALTER TABLE srca.email_outbox ADD CONSTRAINT email_outbox_newsletter_check CHECK ((kind = 'newsletter') = (donor_update_id IS NOT NULL));
CREATE UNIQUE INDEX IF NOT EXISTS ux_email_newsletter_once ON srca.email_outbox(donor_update_id, contact_id) WHERE kind = 'newsletter';

COMMIT;
