-- Add missing tables to an existing SRCA database. Existing rows are preserved.
-- Sample spending data and document publication changes are separate decisions.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path TO srca, public;

-- Log of staff changes to AI triage suggestions (measures AI accuracy).
CREATE TABLE IF NOT EXISTS ai_triage_override (
    override_id    SERIAL PRIMARY KEY,
    triage_id      INT NOT NULL REFERENCES ai_triage(triage_id) ON DELETE CASCADE,
    field_name     VARCHAR(20) NOT NULL
                   CHECK (field_name IN ('type','pillar','owner','value','spam')),
    ai_value       VARCHAR(60),
    staff_value    VARCHAR(60),
    overridden_by  INT NOT NULL REFERENCES staff_user(staff_id),
    overridden_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Yearly spending totals for the Accountability page.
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
    CHECK ((category = 'program') = (pillar_id IS NOT NULL))  -- program rows need a pillar; others must not have one
);
-- One row per year + category + pillar (COALESCE so the no-pillar rows are unique too)
CREATE UNIQUE INDEX IF NOT EXISTS spending_year_category_pillar_uq ON spending (fiscal_year, category, COALESCE(pillar_id, 0));

COMMIT;
