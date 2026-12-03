-- For older databases only; compare the target schema before applying.
-- The currently inspected database already has these changes. This script
-- replaces v_public_photos, so do not rerun it over intentional later changes.
-- This migration does not rebuild the schema or cover every older-schema gap.
-- An accepted TOTP time step cannot be used again to establish another session.
ALTER TABLE srca.staff_user ADD COLUMN IF NOT EXISTS mfa_last_step BIGINT;

-- Older installations lack these fields. Treat existing and new photos as
-- containing children until staff review them; never assume consent is unnecessary.
ALTER TABLE srca.photo ADD COLUMN IF NOT EXISTS caption VARCHAR(200);
ALTER TABLE srca.photo ADD COLUMN IF NOT EXISTS shows_people BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE srca.photo ADD COLUMN IF NOT EXISTS shows_children BOOLEAN NOT NULL DEFAULT TRUE;

-- Apply the same conservative guardian check to existing installations.
-- Public photo view with the guardian-consent rule.
CREATE OR REPLACE VIEW srca.v_public_photos AS
SELECT ph.* FROM srca.photo ph
LEFT JOIN srca.field_entry fe ON fe.entry_id = ph.entry_id
WHERE (ph.entry_id IS NULL OR fe.review_status = 'approved')
  AND (NOT ph.shows_people OR (
      EXISTS (SELECT 1 FROM srca.photo_consent pc WHERE pc.photo_id = ph.photo_id)
      AND NOT EXISTS (SELECT 1 FROM srca.photo_consent pc JOIN srca.consent c ON c.consent_id = pc.consent_id WHERE pc.photo_id = ph.photo_id AND c.withdrawn_at IS NOT NULL)))
  AND (NOT ph.shows_children OR EXISTS (
      SELECT 1 FROM srca.photo_consent pc JOIN srca.consent c ON c.consent_id = pc.consent_id
      WHERE pc.photo_id = ph.photo_id AND c.is_minor AND NULLIF(trim(c.guardian_name), '') IS NOT NULL AND c.withdrawn_at IS NULL));
