-- Keep existing reports, releases and scores intact. Legacy releases stay recorded.
-- Adds who reviewed each milestone report, who recorded the funding release,
-- the reviewer's feedback, and a revision number that blocks stale edits.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE srca.milestone
    ADD COLUMN IF NOT EXISTS released_by INT REFERENCES srca.staff_user(staff_id),
    ADD COLUMN IF NOT EXISTS report_reviewed_by INT REFERENCES srca.staff_user(staff_id),
    ADD COLUMN IF NOT EXISTS report_approved_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS report_feedback TEXT,
    ADD COLUMN IF NOT EXISTS revision INT NOT NULL DEFAULT 0;
COMMIT;
