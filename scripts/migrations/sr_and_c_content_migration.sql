-- Content updates (Dec 3, 2026). Safe to run more than once.
--  1. Orchard Charities is the main funder (Accountability page funding text).
--  2. Use the organization's preferred short name "SR&C" (not "SRCA") in saved
--     website content.
--   psql -d srca -f scripts/migrations/sr_and_c_content_migration.sql
-- Not changed on purpose: inquiry messages (people's own words), donor updates
-- that were already approved or sent, the audit log, and anything technical
-- (the "srca" database schema, file names, email addresses).
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path TO srca, public;

-- 1. Main funder
UPDATE org_profile SET financial_oversight = replace(financial_oversight, 'Funded primarily by the Lindley Family (USA)', 'Funded primarily by Orchard Charities')
WHERE financial_oversight LIKE '%Funded primarily by the Lindley Family (USA)%';

-- 2. SR&C

UPDATE organization     SET partner_blurb  = regexp_replace(partner_blurb,  '\mSRCA\M', 'SR&C', 'g') WHERE partner_blurb  ~ '\mSRCA\M';
UPDATE project          SET description    = regexp_replace(description,    '\mSRCA\M', 'SR&C', 'g') WHERE description    ~ '\mSRCA\M';
UPDATE business         SET description    = regexp_replace(description,    '\mSRCA\M', 'SR&C', 'g') WHERE description    ~ '\mSRCA\M';
UPDATE photo            SET caption        = regexp_replace(caption,        '\mSRCA\M', 'SR&C', 'g') WHERE caption        ~ '\mSRCA\M';
UPDATE photo            SET alt_text       = regexp_replace(alt_text,       '\mSRCA\M', 'SR&C', 'g') WHERE alt_text       ~ '\mSRCA\M';
UPDATE story            SET body           = regexp_replace(body,           '\mSRCA\M', 'SR&C', 'g') WHERE body           ~ '\mSRCA\M';
UPDATE story            SET title          = regexp_replace(title,          '\mSRCA\M', 'SR&C', 'g') WHERE title          ~ '\mSRCA\M';
UPDATE leader           SET bio            = regexp_replace(bio,            '\mSRCA\M', 'SR&C', 'g') WHERE bio            ~ '\mSRCA\M';
UPDATE rubric_criterion SET criterion_name = regexp_replace(criterion_name, '\mSRCA\M', 'SR&C', 'g') WHERE criterion_name ~ '\mSRCA\M';
-- Suggested replies staff haven't sent yet, and donor updates still in draft
UPDATE ai_triage        SET draft_reply    = regexp_replace(draft_reply,    '\mSRCA\M', 'SR&C', 'g') WHERE draft_reply    ~ '\mSRCA\M';
UPDATE donor_update     SET draft_body     = regexp_replace(draft_body,     '\mSRCA\M', 'SR&C', 'g') WHERE draft_body     ~ '\mSRCA\M' AND status = 'draft';
-- Page wording staff edited in Site management (stored as JSON text)
UPDATE page_version     SET content_json   = regexp_replace(content_json::text, '\mSRCA\M', 'SR&C', 'g')::jsonb WHERE content_json::text ~ '\mSRCA\M';

COMMIT;
