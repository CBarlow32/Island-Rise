-- Migration 004: links each university application to the CRM inquiry it came
-- from (team_application.inquiry_id). Run this on the AWS database; the
-- admin contact and university pages need the new column.
-- Earlier public submissions created both records in the same transaction.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- The pair (inquiry_id, contact_id) must be unique so the foreign key below can
-- check an application points at an inquiry from the same team lead.
CREATE UNIQUE INDEX IF NOT EXISTS inquiry_id_contact_uq ON srca.inquiry (inquiry_id, contact_id);
ALTER TABLE srca.team_application ADD COLUMN IF NOT EXISTS inquiry_id INT UNIQUE;
-- Add the foreign key only if it isn't there yet (safe to run twice).
DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_constraint
                   WHERE conrelid = 'srca.team_application'::regclass
                     AND conname = 'team_application_inquiry_contact_fk') THEN
        ALTER TABLE srca.team_application ADD CONSTRAINT team_application_inquiry_contact_fk
            FOREIGN KEY (inquiry_id, contact_id) REFERENCES srca.inquiry (inquiry_id, contact_id);
    END IF;
END $$;

-- Match the original form's source, transaction timestamp and stored proposal.
-- A board inquiry or a shared team lead alone cannot identify a submission.
WITH candidates AS (
    SELECT a.application_id, i.inquiry_id,
           count(*) OVER (PARTITION BY a.application_id) AS inquiry_count,
           count(*) OVER (PARTITION BY i.inquiry_id) AS application_count
    FROM srca.team_application a
    JOIN srca.inquiry i ON i.contact_id = a.contact_id
        AND i.submitted_at = a.submitted_at
        AND i.source_page = '/university-projects/' || a.problem_id || '/apply'
        AND right(i.message, length(a.proposal)) = a.proposal
    WHERE a.inquiry_id IS NULL
      AND NOT EXISTS (SELECT FROM srca.team_application used WHERE used.inquiry_id = i.inquiry_id)
)
UPDATE srca.team_application a SET inquiry_id = c.inquiry_id
FROM candidates c WHERE a.application_id = c.application_id
    AND c.inquiry_count = 1 AND c.application_count = 1;
COMMIT;
