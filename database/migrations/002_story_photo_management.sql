-- Story and photo management. Existing records and publication states are preserved.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path TO srca, public;
ALTER TABLE consent ADD COLUMN IF NOT EXISTS consent_method VARCHAR(30);
ALTER TABLE consent ADD COLUMN IF NOT EXISTS consent_reference VARCHAR(255);
ALTER TABLE consent ADD COLUMN IF NOT EXISTS consent_note TEXT;
ALTER TABLE story ADD COLUMN IF NOT EXISTS withdrawn_at TIMESTAMPTZ;
ALTER TABLE story ADD COLUMN IF NOT EXISTS withdrawn_by INT REFERENCES staff_user(staff_id);
ALTER TABLE photo ADD COLUMN IF NOT EXISTS is_published BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE photo ADD COLUMN IF NOT EXISTS withdrawn_at TIMESTAMPTZ;
ALTER TABLE photo ADD COLUMN IF NOT EXISTS withdrawn_by INT REFERENCES staff_user(staff_id);
ALTER TABLE photo ADD COLUMN IF NOT EXISTS people_count INT CHECK (people_count >= 0);
ALTER TABLE photo ADD COLUMN IF NOT EXISTS children_count INT CHECK (children_count >= 0 AND children_count <= people_count);

CREATE OR REPLACE VIEW v_public_photos AS
SELECT ph.*
FROM photo ph
LEFT JOIN field_entry fe ON fe.entry_id = ph.entry_id
WHERE ph.is_published AND ph.withdrawn_at IS NULL
  AND (ph.entry_id IS NULL OR fe.review_status = 'approved')
  AND (
        NOT ph.shows_people
        OR (    EXISTS (SELECT 1 FROM photo_consent pc WHERE pc.photo_id = ph.photo_id)
            AND NOT EXISTS (SELECT 1 FROM photo_consent pc
                            JOIN consent c ON c.consent_id = pc.consent_id
                            WHERE pc.photo_id = ph.photo_id AND c.withdrawn_at IS NOT NULL))
      )
  AND (NOT ph.shows_children OR EXISTS (
      SELECT 1 FROM photo_consent pc JOIN consent c ON c.consent_id = pc.consent_id
      WHERE pc.photo_id = ph.photo_id AND c.is_minor AND NULLIF(trim(c.guardian_name), '') IS NOT NULL AND c.withdrawn_at IS NULL
  ))
  AND (ph.people_count IS NULL OR ph.people_count = 0 OR (SELECT count(*) FROM photo_consent pc JOIN consent c ON c.consent_id = pc.consent_id WHERE pc.photo_id = ph.photo_id AND c.withdrawn_at IS NULL) >= ph.people_count)
  AND (ph.children_count IS NULL OR ph.children_count = 0 OR (SELECT count(*) FROM photo_consent pc JOIN consent c ON c.consent_id = pc.consent_id WHERE pc.photo_id = ph.photo_id AND c.is_minor AND NULLIF(trim(c.guardian_name), '') IS NOT NULL AND c.withdrawn_at IS NULL) >= ph.children_count);
COMMIT;
