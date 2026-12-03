-- Clearer giving amount choices on the inquiry form. Safe to run more than once.
-- Only the labels change: existing inquiries keep the same giving_range_id,
-- so saved inquiries, AI triage and reports are unaffected.
--   psql -d srca -f scripts/migrations/giving_range_labels_migration.sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path TO srca, public;

UPDATE giving_range SET range_label = '$500–$5,000'      WHERE range_label = '$500-$4,999';
UPDATE giving_range SET range_label = '$5,000–$25,000'   WHERE range_label = '$5,000-$24,999';
UPDATE giving_range SET range_label = '$25,000 or more'  WHERE range_label = '$25,000+';

-- A choice for people who want to give but haven't decided how much.
INSERT INTO giving_range (range_label)
SELECT 'Not sure yet'
WHERE NOT EXISTS (SELECT 1 FROM giving_range WHERE range_label = 'Not sure yet');

COMMIT;
