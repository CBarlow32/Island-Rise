-- =====================================================================
-- Migration 001: Accountability page (PR #32 and PR #34)
--
-- Brings an EXISTING srca database up to date WITHOUT wiping it.
-- Use this instead of re-running srca_schema.sql when you want to keep
-- the data already in your database (and always for the AWS database).
--
--   * Adds the spending table ("Where the money goes") with SAMPLE rows
--   * Publishes the two SAMPLE report PDFs and fixes their file sizes
--
-- Safe to run more than once: it skips anything that already exists.
-- srca_schema.sql already includes these changes, so a fresh rebuild
-- does NOT need this file.
--
-- Run in pgAdmin: right-click your srca database > Query Tool,
-- open this file, press F5.
-- =====================================================================

-- One transaction: if any step fails, nothing is changed.
BEGIN;
SET search_path TO srca;

-- 1. Spending table (same definition as srca_schema.sql section 8b2)
CREATE TABLE IF NOT EXISTS spending (
    spending_id   SERIAL PRIMARY KEY,
    fiscal_year   SMALLINT      NOT NULL CHECK (fiscal_year BETWEEN 2025 AND 2100),
    category      VARCHAR(20)   NOT NULL CHECK (category IN ('program','operations','fundraising')),
    pillar_id     SMALLINT      REFERENCES pillar(pillar_id),
    amount_sbd    NUMERIC(12,2) NOT NULL CHECK (amount_sbd >= 0),
    as_of_date    DATE          NOT NULL,
    is_published  BOOLEAN       NOT NULL DEFAULT FALSE,
    entered_by    INT           NOT NULL REFERENCES staff_user(staff_id),
    entered_at    TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CHECK ((category = 'program') = (pillar_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS spending_year_category_pillar_uq
    ON spending (fiscal_year, category, COALESCE(pillar_id, 0));

-- 2. SAMPLE spending rows (SBD). Looks up pillars by slug and uses the first
--    staff account, so it works even if your ids differ. Existing rows are kept.
INSERT INTO spending (fiscal_year, category, pillar_id, amount_sbd, as_of_date, is_published, entered_by, entered_at)
SELECT v.fiscal_year, v.category, p.pillar_id, v.amount_sbd, v.as_of_date, v.is_published,
       (SELECT MIN(staff_id) FROM staff_user), v.entered_at
FROM (VALUES
    (2025, 'program',     'education',     182000.00, DATE '2025-12-31', TRUE,  TIMESTAMPTZ '2026-01-15 10:00-07'),
    (2025, 'program',     'basic-needs',   214000.00, DATE '2025-12-31', TRUE,  TIMESTAMPTZ '2026-01-15 10:00-07'),
    (2025, 'program',     'job-creation',   96000.00, DATE '2025-12-31', TRUE,  TIMESTAMPTZ '2026-01-15 10:00-07'),
    (2025, 'operations',  NULL,             38000.00, DATE '2025-12-31', TRUE,  TIMESTAMPTZ '2026-01-15 10:00-07'),
    (2026, 'program',     'education',     241000.00, DATE '2026-10-31', TRUE,  TIMESTAMPTZ '2026-11-05 10:00-07'),
    (2026, 'program',     'basic-needs',   263000.00, DATE '2026-10-31', TRUE,  TIMESTAMPTZ '2026-11-05 10:00-07'),
    (2026, 'program',     'job-creation',  158000.00, DATE '2026-10-31', TRUE,  TIMESTAMPTZ '2026-11-05 10:00-07'),
    (2026, 'operations',  NULL,             44000.00, DATE '2026-10-31', TRUE,  TIMESTAMPTZ '2026-11-05 10:00-07'),
    (2026, 'fundraising', NULL,              6000.00, DATE '2026-10-31', FALSE, TIMESTAMPTZ '2026-11-25 16:20-07')  -- draft: not shown publicly
) AS v(fiscal_year, category, slug, amount_sbd, as_of_date, is_published, entered_at)
LEFT JOIN pillar p ON p.slug = v.slug
WHERE (v.slug IS NULL OR p.pillar_id IS NOT NULL)
ON CONFLICT (fiscal_year, category, (COALESCE(pillar_id, 0))) DO NOTHING;

-- 3. Report PDFs: publish the two SAMPLE reports and set their real file sizes
--    (the files live in public/site/documents/). Only touches these two rows.
UPDATE document SET is_published = TRUE, size_bytes = 77027
 WHERE storage_key = 'documents/2025-annual-report.pdf';
UPDATE document SET is_published = TRUE, size_bytes = 76683
 WHERE storage_key = 'documents/2026-budget-summary.pdf';

COMMIT;

-- Check: should list 9 spending rows (8 published) and 3 published documents.
SELECT 'spending rows' AS item, COUNT(*) AS total, COUNT(*) FILTER (WHERE is_published) AS published FROM srca.spending
UNION ALL
SELECT 'documents', COUNT(*), COUNT(*) FILTER (WHERE is_published) FROM srca.document;
