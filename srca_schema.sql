-- =====================================================================
-- SRCA (Solomon Rise & Care Association) - INTEX Fall 2026
-- PostgreSQL create + seed script (starter, 3NF, surrogate keys)
--
-- Run:  psql -d srca -f srca_schema.sql
-- Re-runnable: drops and rebuilds everything in schema "srca".
--
-- Design notes (for the IS 402 write-up):
--  * Lookup tables (pillar, inquiry_type, ...) instead of free text keep
--    values consistent and remove transitive dependencies (3NF).
--  * Many-to-many choices on the inquiry form (pillars, support types)
--    become junction tables.
--  * contact.email is UNIQUE -> repeat submitters match one contact (dedupe).
--  * field_entry.client_uuid is generated ON THE PHONE and is UNIQUE, so a
--    retried sync can never create a duplicate (acceptance test).
--  * Public numbers come from the v_public_results view, which only reads
--    APPROVED entries -> "results from data, not typed text".
--  * Consent lives in its own table so it can be withdrawn; withdrawn
--    consent hides every photo/story that depends on it.
-- =====================================================================

DROP SCHEMA IF EXISTS srca CASCADE;
CREATE SCHEMA srca;
SET search_path TO srca;

-- ---------------------------------------------------------------------
-- 1. Lookup tables
-- ---------------------------------------------------------------------
CREATE TABLE role (
    role_id     SMALLSERIAL PRIMARY KEY,
    role_name   VARCHAR(20) NOT NULL UNIQUE          -- admin, editor, viewer, field
);

CREATE TABLE pillar (
    pillar_id   SMALLSERIAL PRIMARY KEY,
    pillar_name VARCHAR(50) NOT NULL UNIQUE,
    slug        VARCHAR(50) NOT NULL UNIQUE
);

CREATE TABLE inquiry_type (
    inquiry_type_id SMALLSERIAL PRIMARY KEY,
    type_name       VARCHAR(30) NOT NULL UNIQUE      -- donor, funder, university, ...
);

CREATE TABLE support_type (
    support_type_id SMALLSERIAL PRIMARY KEY,
    support_name    VARCHAR(30) NOT NULL UNIQUE      -- funding, mentoring, ...
);

CREATE TABLE crm_status (
    status_id   SMALLSERIAL PRIMARY KEY,
    status_name VARCHAR(30) NOT NULL UNIQUE,
    sort_order  SMALLINT    NOT NULL
);

CREATE TABLE giving_range (
    giving_range_id SMALLSERIAL PRIMARY KEY,
    range_label     VARCHAR(30) NOT NULL UNIQUE
);

CREATE TABLE province (
    province_id   SMALLSERIAL PRIMARY KEY,
    province_name VARCHAR(50) NOT NULL UNIQUE
);

-- ---------------------------------------------------------------------
-- 2. Staff and security
-- ---------------------------------------------------------------------
CREATE TABLE staff_user (
    staff_id      SERIAL PRIMARY KEY,
    role_id       SMALLINT     NOT NULL REFERENCES role(role_id),
    first_name    VARCHAR(50)  NOT NULL,
    last_name     VARCHAR(50)  NOT NULL,
    email         VARCHAR(255) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,             -- bcrypt/argon2, never plain text
    mfa_secret    VARCHAR(255),                      -- TOTP secret (encrypt at rest)
    mfa_enabled   BOOLEAN      NOT NULL DEFAULT FALSE,
    is_active     BOOLEAN      NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE TABLE audit_log (
    audit_id    BIGSERIAL PRIMARY KEY,
    staff_id    INT          REFERENCES staff_user(staff_id),
    action      VARCHAR(30)  NOT NULL,               -- create, update, delete, export, publish, approve
    table_name  VARCHAR(60)  NOT NULL,
    record_id   INT,
    details     JSONB,
    created_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- 3. Lite CRM
-- ---------------------------------------------------------------------
CREATE TABLE organization (
    organization_id SERIAL PRIMARY KEY,
    org_name        VARCHAR(150) NOT NULL UNIQUE,
    website         VARCHAR(255),
    is_partner      BOOLEAN NOT NULL DEFAULT FALSE,  -- shows on public partners list
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE contact (
    contact_id         SERIAL PRIMARY KEY,
    organization_id    INT          REFERENCES organization(organization_id),
    first_name         VARCHAR(50)  NOT NULL,
    last_name          VARCHAR(50)  NOT NULL,
    email              VARCHAR(255) NOT NULL,
    phone              VARCHAR(30),
    org_role           VARCHAR(100),
    country            VARCHAR(60)  NOT NULL,
    state_region       VARCHAR(60),
    newsletter_opt_in  BOOLEAN      NOT NULL DEFAULT FALSE,
    status_id          SMALLINT     NOT NULL REFERENCES crm_status(status_id),
    owner_staff_id     INT          REFERENCES staff_user(staff_id),
    created_at         TIMESTAMPTZ  NOT NULL DEFAULT now()
);
-- Dedupe repeat submitters by email, case-insensitive
CREATE UNIQUE INDEX ux_contact_email ON contact (lower(email));

CREATE TABLE inquiry (
    inquiry_id          SERIAL PRIMARY KEY,
    contact_id          INT         NOT NULL REFERENCES contact(contact_id),
    inquiry_type_id     SMALLINT    NOT NULL REFERENCES inquiry_type(inquiry_type_id),
    giving_range_id     SMALLINT    REFERENCES giving_range(giving_range_id),  -- donors/funders only
    university_program  VARCHAR(150),                                          -- universities only
    message             TEXT        NOT NULL,
    consent_to_contact  BOOLEAN     NOT NULL CHECK (consent_to_contact),       -- must be TRUE
    source_page         VARCHAR(200) NOT NULL,
    is_spam             BOOLEAN     NOT NULL DEFAULT FALSE,
    submitted_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    first_response_at   TIMESTAMPTZ                                            -- NULL = nobody replied yet
);

CREATE TABLE inquiry_pillar (
    inquiry_id INT      NOT NULL REFERENCES inquiry(inquiry_id) ON DELETE CASCADE,
    pillar_id  SMALLINT NOT NULL REFERENCES pillar(pillar_id),
    PRIMARY KEY (inquiry_id, pillar_id)
);

CREATE TABLE inquiry_support_type (
    inquiry_id      INT      NOT NULL REFERENCES inquiry(inquiry_id) ON DELETE CASCADE,
    support_type_id SMALLINT NOT NULL REFERENCES support_type(support_type_id),
    PRIMARY KEY (inquiry_id, support_type_id)
);

CREATE TABLE crm_note (
    note_id    SERIAL PRIMARY KEY,
    contact_id INT         NOT NULL REFERENCES contact(contact_id) ON DELETE CASCADE,
    staff_id   INT         NOT NULL REFERENCES staff_user(staff_id),
    note_text  TEXT        NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE contact_status_history (
    history_id  SERIAL PRIMARY KEY,
    contact_id  INT         NOT NULL REFERENCES contact(contact_id) ON DELETE CASCADE,
    status_id   SMALLINT    NOT NULL REFERENCES crm_status(status_id),
    changed_by  INT         REFERENCES staff_user(staff_id),
    changed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- AI triage: what the AI suggested vs. what staff chose (accuracy logging)
CREATE TABLE ai_triage (
    triage_id               SERIAL PRIMARY KEY,
    inquiry_id              INT          NOT NULL UNIQUE REFERENCES inquiry(inquiry_id) ON DELETE CASCADE,
    suggested_type_id       SMALLINT     REFERENCES inquiry_type(inquiry_type_id),
    suggested_pillar_id     SMALLINT     REFERENCES pillar(pillar_id),
    suggested_owner_id      INT          REFERENCES staff_user(staff_id),
    suggested_value         VARCHAR(10)  CHECK (suggested_value IN ('low','medium','high')),
    spam_score              NUMERIC(3,2) CHECK (spam_score BETWEEN 0 AND 1),
    draft_reply             TEXT,                         -- never sent automatically
    model_name              VARCHAR(60),
    was_overridden          BOOLEAN      NOT NULL DEFAULT FALSE,
    overridden_by           INT          REFERENCES staff_user(staff_id),
    created_at              TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- 4. Programs: projects and SRCA-owned businesses
-- ---------------------------------------------------------------------
CREATE TABLE project (
    project_id   SERIAL PRIMARY KEY,
    pillar_id    SMALLINT     NOT NULL REFERENCES pillar(pillar_id),
    province_id  SMALLINT     NOT NULL REFERENCES province(province_id),
    project_name VARCHAR(150) NOT NULL,
    description  TEXT,
    latitude     NUMERIC(9,6),
    longitude    NUMERIC(9,6),
    start_date   DATE,
    is_public    BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE business (
    business_id      SERIAL PRIMARY KEY,
    pillar_id        SMALLINT     NOT NULL REFERENCES pillar(pillar_id),  -- job creation
    province_id      SMALLINT     NOT NULL REFERENCES province(province_id),
    business_name    VARCHAR(150) NOT NULL,
    description      TEXT,
    start_date       DATE,
    status           VARCHAR(20)  NOT NULL DEFAULT 'pilot'
                     CHECK (status IN ('proposed','pilot','operating','self-sustaining','closed')),
    monthly_cost_sbd NUMERIC(12,2),                      -- used for "progress to self-sustaining"
    latitude         NUMERIC(9,6),
    longitude        NUMERIC(9,6)
);

-- ---------------------------------------------------------------------
-- 5. Field app entries (offline-first)
-- ---------------------------------------------------------------------
CREATE TABLE field_entry (
    entry_id          SERIAL PRIMARY KEY,
    client_uuid       UUID        NOT NULL UNIQUE,     -- made on the phone; blocks duplicate syncs
    project_id        INT         REFERENCES project(project_id),
    business_id       INT         REFERENCES business(business_id),
    -- No pillar column: the pillar comes from the project or business (3NF)
    entry_type        VARCHAR(20) NOT NULL
                      CHECK (entry_type IN ('visit','people_served','business_metrics','story')),
    entry_date        DATE        NOT NULL,
    latitude          NUMERIC(9,6) NOT NULL,
    longitude         NUMERIC(9,6) NOT NULL,
    people_served     INT          CHECK (people_served >= 0),
    employees         INT          CHECK (employees >= 0),
    hours_worked      NUMERIC(7,1) CHECK (hours_worked >= 0),
    monthly_revenue   NUMERIC(12,2) CHECK (monthly_revenue >= 0),   -- Solomon Islands dollars
    note              TEXT,
    recorded_by       INT         NOT NULL REFERENCES staff_user(staff_id),
    recorded_at       TIMESTAMPTZ NOT NULL,              -- time on the phone
    synced_at         TIMESTAMPTZ NOT NULL DEFAULT now(),-- time it reached the server
    version           INT         NOT NULL DEFAULT 1,    -- bumps on each edit (conflict check)
    review_status     VARCHAR(10) NOT NULL DEFAULT 'pending'
                      CHECK (review_status IN ('pending','approved','rejected')),
    reviewed_by       INT         REFERENCES staff_user(staff_id),
    reviewed_at       TIMESTAMPTZ,
    review_comment    TEXT,
    -- Exactly one of project / business
    CHECK ((project_id IS NOT NULL) <> (business_id IS NOT NULL)),
    -- Business metrics only make sense on a business
    CHECK (entry_type <> 'business_metrics' OR business_id IS NOT NULL)
);

-- Two edits to the same entry before sync: keep the losing version here
-- so staff can compare and choose (nothing lost silently).
CREATE TABLE entry_conflict (
    conflict_id     SERIAL PRIMARY KEY,
    entry_id        INT         NOT NULL REFERENCES field_entry(entry_id) ON DELETE CASCADE,
    incoming_data   JSONB       NOT NULL,
    incoming_by     INT         NOT NULL REFERENCES staff_user(staff_id),
    base_version    INT         NOT NULL,
    resolved        BOOLEAN     NOT NULL DEFAULT FALSE,
    resolved_by     INT         REFERENCES staff_user(staff_id),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- 6. Consent, photos, stories
-- ---------------------------------------------------------------------
CREATE TABLE consent (
    consent_id      SERIAL PRIMARY KEY,
    person_name     VARCHAR(100) NOT NULL,              -- minimal PII; never sent to AI
    is_minor        BOOLEAN      NOT NULL DEFAULT FALSE,
    guardian_name   VARCHAR(100),
    given_at        TIMESTAMPTZ  NOT NULL,
    recorded_by     INT          NOT NULL REFERENCES staff_user(staff_id),
    withdrawn_at    TIMESTAMPTZ,
    withdrawn_by    INT          REFERENCES staff_user(staff_id),
    CHECK (NOT is_minor OR guardian_name IS NOT NULL)   -- children need a guardian
);

CREATE TABLE photo (
    photo_id      SERIAL PRIMARY KEY,
    entry_id      INT          NOT NULL REFERENCES field_entry(entry_id) ON DELETE CASCADE,
    client_uuid   UUID         NOT NULL UNIQUE,         -- resumable upload, no duplicates
    storage_key   VARCHAR(255) NOT NULL,                -- S3 key of the compressed image
    width_px      INT,
    size_bytes    INT          CHECK (size_bytes <= 300000),   -- compressed on upload
    alt_text      VARCHAR(250) NOT NULL,                -- WCAG
    uploaded_at   TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- A photo can show several people; each needs consent
CREATE TABLE photo_consent (
    photo_id   INT NOT NULL REFERENCES photo(photo_id)     ON DELETE CASCADE,
    consent_id INT NOT NULL REFERENCES consent(consent_id),
    PRIMARY KEY (photo_id, consent_id)
);

CREATE TABLE story (
    story_id     SERIAL PRIMARY KEY,
    entry_id     INT          NOT NULL REFERENCES field_entry(entry_id),
    consent_id   INT          NOT NULL REFERENCES consent(consent_id),
    title        VARCHAR(150) NOT NULL,
    body         TEXT         NOT NULL,
    status       VARCHAR(10)  NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published')),
    published_by INT          REFERENCES staff_user(staff_id),
    published_at TIMESTAMPTZ
);

-- ---------------------------------------------------------------------
-- 7. Site management (drafts -> publish, version history)
-- ---------------------------------------------------------------------
CREATE TABLE page (
    page_id   SERIAL PRIMARY KEY,
    slug      VARCHAR(80)  NOT NULL UNIQUE,
    title     VARCHAR(150) NOT NULL
);

CREATE TABLE page_version (
    page_version_id SERIAL PRIMARY KEY,
    page_id         INT         NOT NULL REFERENCES page(page_id) ON DELETE CASCADE,
    version_number  INT         NOT NULL,
    body_markdown   TEXT        NOT NULL,
    status          VARCHAR(10) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
    created_by      INT         NOT NULL REFERENCES staff_user(staff_id),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_by    INT         REFERENCES staff_user(staff_id),
    published_at    TIMESTAMPTZ,
    UNIQUE (page_id, version_number)
);
-- Only one published version per page at a time
CREATE UNIQUE INDEX ux_one_published_version ON page_version(page_id) WHERE status = 'published';

-- ---------------------------------------------------------------------
-- 8. University project board
-- ---------------------------------------------------------------------
CREATE TABLE university_problem (
    problem_id   SERIAL PRIMARY KEY,
    pillar_id    SMALLINT     NOT NULL REFERENCES pillar(pillar_id),
    title        VARCHAR(150) NOT NULL,
    description  TEXT         NOT NULL,
    budget_usd   NUMERIC(10,2),
    is_open      BOOLEAN      NOT NULL DEFAULT TRUE
);

CREATE TABLE team_application (
    application_id SERIAL PRIMARY KEY,
    problem_id     INT          NOT NULL REFERENCES university_problem(problem_id),
    contact_id     INT          NOT NULL REFERENCES contact(contact_id),   -- team lead
    team_name      VARCHAR(100) NOT NULL,
    proposal       TEXT         NOT NULL,
    status         VARCHAR(12)  NOT NULL DEFAULT 'submitted'
                   CHECK (status IN ('submitted','scoring','approved','declined')),
    submitted_at   TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE TABLE rubric_criterion (
    criterion_id   SMALLSERIAL PRIMARY KEY,
    criterion_name VARCHAR(80) NOT NULL UNIQUE,
    max_points     SMALLINT    NOT NULL CHECK (max_points > 0)
);

CREATE TABLE application_score (
    application_id INT      NOT NULL REFERENCES team_application(application_id) ON DELETE CASCADE,
    criterion_id   SMALLINT NOT NULL REFERENCES rubric_criterion(criterion_id),
    reviewer_id    INT      NOT NULL REFERENCES staff_user(staff_id),
    points         SMALLINT NOT NULL CHECK (points >= 0),
    PRIMARY KEY (application_id, criterion_id, reviewer_id)
);

CREATE TABLE milestone (
    milestone_id     SERIAL PRIMARY KEY,
    application_id   INT          NOT NULL REFERENCES team_application(application_id) ON DELETE CASCADE,
    title            VARCHAR(150) NOT NULL,
    due_date         DATE         NOT NULL,
    funding_usd      NUMERIC(10,2) NOT NULL CHECK (funding_usd >= 0),
    progress_report  TEXT,
    released_at      TIMESTAMPTZ                             -- money released only after report
);

-- ---------------------------------------------------------------------
-- 8b. Accountability documents (annual reports, governance, financials)
-- ---------------------------------------------------------------------
CREATE TABLE document (
    document_id   SERIAL PRIMARY KEY,
    doc_type      VARCHAR(20)  NOT NULL
                  CHECK (doc_type IN ('annual_report','governance','financial','other')),
    title         VARCHAR(150) NOT NULL,
    doc_year      SMALLINT     NOT NULL CHECK (doc_year BETWEEN 2025 AND 2100),
    storage_key   VARCHAR(255) NOT NULL UNIQUE,              -- S3 key of the PDF
    size_bytes    INT          CHECK (size_bytes > 0),
    is_published  BOOLEAN      NOT NULL DEFAULT FALSE,        -- only published ones show publicly
    uploaded_by   INT          NOT NULL REFERENCES staff_user(staff_id),
    uploaded_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
    UNIQUE (doc_type, title, doc_year)
);

-- ---------------------------------------------------------------------
-- 8c. AI donor updates: every figure links back to its source field entries
-- ---------------------------------------------------------------------
CREATE TABLE donor_update (
    donor_update_id SERIAL PRIMARY KEY,
    title           VARCHAR(150) NOT NULL UNIQUE,
    period_start    DATE         NOT NULL,
    period_end      DATE         NOT NULL,
    draft_body      TEXT         NOT NULL,                    -- AI draft, edited by staff
    model_name      VARCHAR(60),
    status          VARCHAR(10)  NOT NULL DEFAULT 'draft'
                    CHECK (status IN ('draft','approved','sent')),
    created_by      INT          NOT NULL REFERENCES staff_user(staff_id),
    created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
    approved_by     INT          REFERENCES staff_user(staff_id),
    approved_at     TIMESTAMPTZ,
    CHECK (period_end >= period_start),
    CHECK (status = 'draft' OR approved_by IS NOT NULL)       -- a person approves before it goes out
);

CREATE TABLE donor_update_figure (
    figure_id       SERIAL PRIMARY KEY,
    donor_update_id INT           NOT NULL REFERENCES donor_update(donor_update_id) ON DELETE CASCADE,
    figure_label    VARCHAR(150)  NOT NULL,                   -- e.g. "Children helped with school fees"
    figure_value    NUMERIC(12,2) NOT NULL,
    UNIQUE (donor_update_id, figure_label)
);

-- Which approved field entries each figure was calculated from
CREATE TABLE donor_update_source (
    figure_id INT NOT NULL REFERENCES donor_update_figure(figure_id) ON DELETE CASCADE,
    entry_id  INT NOT NULL REFERENCES field_entry(entry_id),
    PRIMARY KEY (figure_id, entry_id)
);

-- ---------------------------------------------------------------------
-- 8d. Login sessions (used by connect-pg-simple so logins survive
--     when Beanstalk runs more than one server). Technical table:
--     managed by the session library, not part of the business data.
-- ---------------------------------------------------------------------
CREATE TABLE session (
    sid    VARCHAR      NOT NULL PRIMARY KEY,
    sess   JSON         NOT NULL,
    expire TIMESTAMP(6) NOT NULL
);
CREATE INDEX idx_session_expire ON session (expire);

-- ---------------------------------------------------------------------
-- 9. Views the app reads
-- ---------------------------------------------------------------------

-- Each entry with its pillar (taken from its project or business)
CREATE VIEW v_entry_pillar AS
SELECT fe.*, COALESCE(pr.pillar_id, b.pillar_id) AS pillar_id
FROM field_entry fe
LEFT JOIN project pr ON pr.project_id = fe.project_id
LEFT JOIN business b ON b.business_id = fe.business_id;

-- Headline results: ONLY approved entries, with an as-of date
CREATE VIEW v_public_results AS
SELECT
    p.pillar_name,
    COUNT(e.entry_id)                        AS approved_entries,
    COALESCE(SUM(e.people_served), 0)        AS people_served,
    MAX(e.entry_date)                        AS as_of_date
FROM pillar p
LEFT JOIN v_entry_pillar e
       ON e.pillar_id = p.pillar_id AND e.review_status = 'approved'
GROUP BY p.pillar_name;

-- Impact map pins: approved entries with location
CREATE VIEW v_impact_map AS
SELECT fe.entry_id, fe.latitude, fe.longitude, fe.entry_date, pl.pillar_name,
       COALESCE(pr.project_name, b.business_name) AS place_name
FROM field_entry fe
LEFT JOIN project pr ON pr.project_id = fe.project_id
LEFT JOIN business b ON b.business_id = fe.business_id
JOIN pillar pl       ON pl.pillar_id = COALESCE(pr.pillar_id, b.pillar_id)
WHERE fe.review_status = 'approved';

-- Photos safe to show publicly: approved entry AND every person's consent still active
CREATE VIEW v_public_photos AS
SELECT ph.*
FROM photo ph
JOIN field_entry fe ON fe.entry_id = ph.entry_id AND fe.review_status = 'approved'
WHERE NOT EXISTS (
    SELECT 1 FROM photo_consent pc
    JOIN consent c ON c.consent_id = pc.consent_id
    WHERE pc.photo_id = ph.photo_id AND c.withdrawn_at IS NOT NULL
)
AND EXISTS (SELECT 1 FROM photo_consent pc WHERE pc.photo_id = ph.photo_id);

-- Inquiries with no staff response after 5 business days (Mon-Fri)
CREATE VIEW v_overdue_inquiries AS
SELECT i.inquiry_id, c.first_name || ' ' || c.last_name AS contact_name, c.email,
       i.submitted_at, c.owner_staff_id
FROM inquiry i
JOIN contact c ON c.contact_id = i.contact_id
WHERE i.first_response_at IS NULL
  AND NOT i.is_spam
  AND (SELECT COUNT(*)
       FROM generate_series(i.submitted_at::date + 1, current_date, interval '1 day') d
       WHERE EXTRACT(ISODOW FROM d) < 6) > 5;

-- Business progress: latest approved monthly revenue vs. monthly cost
CREATE VIEW v_business_progress AS
SELECT b.business_id, b.business_name, b.status, b.start_date,
       latest.employees, latest.monthly_revenue, b.monthly_cost_sbd,
       ROUND(100.0 * latest.monthly_revenue / NULLIF(b.monthly_cost_sbd, 0), 0) AS pct_self_sustaining,
       latest.entry_date AS as_of_date
FROM business b
LEFT JOIN LATERAL (
    SELECT fe.employees, fe.monthly_revenue, fe.entry_date
    FROM field_entry fe
    WHERE fe.business_id = b.business_id
      AND fe.entry_type = 'business_metrics'
      AND fe.review_status = 'approved'
    ORDER BY fe.entry_date DESC
    LIMIT 1
) latest ON TRUE;

-- =====================================================================
-- SEED DATA (realistic sample, not real people)
-- =====================================================================
INSERT INTO role (role_name) VALUES ('admin'),('editor'),('viewer'),('field');

INSERT INTO pillar (pillar_name, slug) VALUES
 ('Education','education'),
 ('Clean water and shelter','basic-needs'),
 ('Job creation','job-creation');

INSERT INTO inquiry_type (type_name) VALUES
 ('donor'),('funder'),('university'),('business'),('volunteer/mentor'),('other');

INSERT INTO support_type (support_name) VALUES
 ('funding'),('student projects'),('mentoring'),('expertise'),('in-kind');

INSERT INTO crm_status (status_name, sort_order) VALUES
 ('New',1),('Contacted',2),('In conversation',3),('Partner/Donor',4),('Closed',5);

INSERT INTO giving_range (range_label) VALUES
 ('Under $500'),('$500-$4,999'),('$5,000-$24,999'),('$25,000+');

INSERT INTO province (province_name) VALUES
 ('Honiara'),('Guadalcanal'),('Malaita'),('Makira-Ulawa'),('Western');

-- Passwords below are placeholder hashes; the app sets real ones.
INSERT INTO staff_user (role_id, first_name, last_name, email, password_hash, mfa_enabled) VALUES
 (1,'Admin','User','admin@srca.org','$2b$12$placeholderhashadmin', TRUE),
 (2,'Emma','Editor','editor@srca.org','$2b$12$placeholderhasheditor', TRUE),
 (3,'Victor','Viewer','viewer@srca.org','$2b$12$placeholderhashviewer', FALSE),
 (4,'Rose','Fieldstaff','rose@srca.org','$2b$12$placeholderhashrose', FALSE),
 (4,'John','Fieldstaff','john@srca.org','$2b$12$placeholderhashjohn', FALSE);

INSERT INTO organization (org_name, website, is_partner) VALUES
 ('Orchard Charities','https://example.org/orchard', TRUE),
 ('BYU Pathway Worldwide','https://example.org/pathway', TRUE),
 ('World Vision Solomon Islands','https://example.org/wv', FALSE);

INSERT INTO contact (organization_id, first_name, last_name, email, phone, org_role, country, state_region, newsletter_opt_in, status_id, owner_staff_id) VALUES
 (1,'Grace','Miller','grace@example.org',NULL,'Program Director','United States','Utah',TRUE,4,1),
 (NULL,'Daniel','Ortiz','dan.ortiz@example.com','801-555-0101',NULL,'United States','Utah',TRUE,2,2),
 (3,'Lily','Tavake','lily.t@example.org',NULL,'Partnerships Lead','Solomon Islands',NULL,FALSE,3,1),
 (NULL,'Sam','Nguyen','sam.n@example.edu',NULL,'Student','United States','Utah',FALSE,1,NULL);

INSERT INTO inquiry (contact_id, inquiry_type_id, giving_range_id, university_program, message, consent_to_contact, source_page, submitted_at, first_response_at) VALUES
 (1,2,4,NULL,'We would like to discuss a 2027 education grant.',TRUE,'/get-involved/funders', now() - interval '20 days', now() - interval '19 days'),
 (2,1,2,NULL,'How can I sponsor school fees for a family?',TRUE,'/our-work/education', now() - interval '3 days', now() - interval '2 days'),
 (3,4,NULL,NULL,'Interested in the HER Project pilot in Makira.',TRUE,'/our-businesses', now() - interval '12 days', NULL),
 (4,3,NULL,'BYU Information Systems','Our team wants to build a tool for the farming pilot.',TRUE,'/university-projects', now() - interval '1 day', NULL);

-- Daniel writes again: same email -> same contact (dedupe), new inquiry
INSERT INTO inquiry (contact_id, inquiry_type_id, giving_range_id, university_program, message, consent_to_contact, source_page, submitted_at, first_response_at) VALUES
 (2,1,3,NULL,'I would like to fund a WASH station for a family.',TRUE,'/our-work/basic-needs', now() - interval '20 hours', NULL);

INSERT INTO inquiry_pillar VALUES (1,1),(1,2),(2,1),(3,3),(4,3),(4,1),(5,2);
INSERT INTO inquiry_support_type VALUES (1,1),(1,4),(2,1),(3,4),(3,5),(4,2),(5,1);

INSERT INTO crm_note (contact_id, staff_id, note_text, created_at) VALUES
 (1,1,'Call scheduled to review governance documents.', now() - interval '18 days'),
 (1,2,'Sent 2025 annual report and governance documents.', now() - interval '16 days'),
 (2,2,'Asked about sponsoring two students.', now() - interval '2 days'),
 (3,1,'Waiting on World Vision pilot timeline.', now() - interval '6 days');

INSERT INTO contact_status_history (contact_id, status_id, changed_by, changed_at) VALUES
 (1,1,NULL, now() - interval '20 days'),(1,2,1, now() - interval '19 days'),(1,3,1, now() - interval '15 days'),(1,4,1, now() - interval '8 days'),
 (2,1,NULL, now() - interval '3 days'),(2,2,2, now() - interval '2 days'),
 (3,1,NULL, now() - interval '12 days'),(3,3,1, now() - interval '6 days'),
 (4,1,NULL, now() - interval '1 day');

INSERT INTO ai_triage (inquiry_id, suggested_type_id, suggested_pillar_id, suggested_owner_id, suggested_value, spam_score, draft_reply, model_name, was_overridden, overridden_by, created_at) VALUES
 (4,3,3,2,'medium',0.02,'Hi Sam, thank you for your interest in the university project board...','claude-haiku', TRUE, 1, now() - interval '1 day'),
 (5,1,2,2,'medium',0.01,'Hi Daniel, thank you for wanting to fund a WASH station...','claude-haiku', FALSE, NULL, now() - interval '20 hours');

INSERT INTO project (pillar_id, province_id, project_name, description, latitude, longitude, start_date) VALUES
 (1,1,'School fees - Honiara wards','School fees, uniforms and supplies, Nursery to Form 7', -9.4319, 159.9556, '2025-02-01'),
 (2,2,'WASH stations - Guadalcanal','Tank, toilet, shower and sink at members'' homes', -9.5300, 160.1500, '2025-04-01'),
 (2,3,'Home repairs - Malaita','Repairs and cyclone reinforcement for widows and elderly', -8.7700, 160.7000, '2025-06-15');

INSERT INTO business (pillar_id, province_id, business_name, description, start_date, status, monthly_cost_sbd, latitude, longitude) VALUES
 (3,1,'Shave ice cafe','Cafe run by the SRCA women''s team', '2026-09-01','pilot', 18000, -9.4290, 159.9560),
 (3,2,'Farm and gardens','Chickens, pigs and crops for local markets', '2026-08-15','pilot', 12000, -9.4600, 160.0500);

INSERT INTO field_entry (client_uuid, project_id, business_id, entry_type, entry_date, latitude, longitude, people_served, employees, hours_worked, monthly_revenue, note, recorded_by, recorded_at, review_status, reviewed_by, reviewed_at) VALUES
 (gen_random_uuid(),1,NULL,'people_served','2026-10-15',-9.4319,159.9556,312,NULL,NULL,NULL,'Term 3 school fees paid',4,'2026-10-15 10:00+11','approved',2,'2026-10-17'),
 (gen_random_uuid(),1,NULL,'people_served','2026-11-10',-9.4330,159.9600,145,NULL,NULL,NULL,'Uniforms and books delivered',4,'2026-11-10 09:00+11','approved',2,'2026-11-12'),
 (gen_random_uuid(),2,NULL,'visit','2026-11-05',-9.5300,160.1500,18,NULL,NULL,NULL,'Three WASH stations completed',5,'2026-11-05 14:00+11','approved',2,'2026-11-07'),
 (gen_random_uuid(),3,NULL,'visit','2026-11-20',-8.7700,160.7000,6,NULL,NULL,NULL,'Roof reinforcement for a widow''s home',5,'2026-11-20 11:00+11','pending',NULL,NULL),
 (gen_random_uuid(),NULL,1,'business_metrics','2026-10-31',-9.4290,159.9560,NULL,6,520,9500,'October numbers',4,'2026-10-31 17:00+11','approved',2,'2026-11-02'),
 (gen_random_uuid(),NULL,1,'business_metrics','2026-11-28',-9.4290,159.9560,NULL,7,610,13200,'November numbers',4,'2026-11-28 17:00+11','pending',NULL,NULL),
 (gen_random_uuid(),NULL,2,'business_metrics','2026-10-31',-9.4600,160.0500,NULL,4,400,7000,'First poultry sales',5,'2026-10-31 16:00+11','approved',2,'2026-11-03');

INSERT INTO consent (person_name, is_minor, guardian_name, given_at, recorded_by) VALUES
 ('Mary K.', FALSE, NULL, '2026-11-05 13:30+11', 5),
 ('Peter T.', TRUE, 'Anna T.', '2026-11-10 08:45+11', 4),
 ('Joseph K.', TRUE, 'Mary K.', '2026-11-05 13:35+11', 5);

INSERT INTO photo (entry_id, client_uuid, storage_key, width_px, size_bytes, alt_text) VALUES
 (3, gen_random_uuid(), 'entries/3/wash-station.webp', 800, 95000, 'A newly built water tank and wash station beside a family home'),
 (2, gen_random_uuid(), 'entries/2/uniforms.webp', 800, 110000, 'A student holding new school books'),
 (3, gen_random_uuid(), 'entries/3/family-tank.webp', 800, 102000, 'A mother and son filling a bucket at their new tank');

INSERT INTO photo_consent VALUES (1,1),(2,2),(3,1),(3,3);

INSERT INTO story (entry_id, consent_id, title, body, status, published_by, published_at) VALUES
 (3,1,'Clean water at home','Mary no longer walks an hour each day for water...','published',2, now() - interval '10 days');

INSERT INTO page (slug, title) VALUES ('home','Home'),('about','About'),('accountability','Accountability');
INSERT INTO page_version (page_id, version_number, body_markdown, status, created_by, created_at, published_by, published_at) VALUES
 (1,1,'# Uplifting families in the Solomon Islands','published',2, now() - interval '6 days',1, now() - interval '5 days'),
 (1,2,'# Uplifting families in the Solomon Islands with dignity, faith and self-reliance','draft',2, now() - interval '1 day',NULL,NULL),
 (2,1,'# Our story','published',2, now() - interval '6 days',1, now() - interval '5 days');

INSERT INTO university_problem (pillar_id, title, description, budget_usd) VALUES
 (3,'Poultry demand forecasting','Help the farm pilot plan day-old chick orders.', 1500),
 (1,'Offline lesson library','Low-data study materials for Form 1-7 students.', 2000);

INSERT INTO rubric_criterion (criterion_name, max_points) VALUES
 ('Fit with SRCA needs',10),('Feasibility',10),('Team capability',5),('Sustainability after handoff',5);

INSERT INTO team_application (problem_id, contact_id, team_name, proposal, status) VALUES
 (1,4,'Cougar Analytics','Build a forecast in a shared spreadsheet the farm team can update.','scoring');

INSERT INTO application_score VALUES (1,1,1,9),(1,2,1,7),(1,3,1,4),(1,4,1,4),(1,1,2,8),(1,2,2,8),(1,3,2,5),(1,4,2,3);

INSERT INTO milestone (application_id, title, due_date, funding_usd) VALUES
 (1,'Data collected and cleaned','2027-02-01',500),
 (1,'Forecast delivered and staff trained','2027-04-01',1000);

INSERT INTO audit_log (staff_id, action, table_name, record_id, details, created_at) VALUES
 (2,'approve','field_entry',1,'{"from":"pending","to":"approved"}', '2026-10-17 09:00-07'),
 (2,'approve','field_entry',3,'{"from":"pending","to":"approved"}', '2026-11-07 10:15-07'),
 (1,'export','contact',NULL,'{"format":"csv","rows":4}', '2026-11-20 14:00-07');

-- Two people edited the November cafe entry before syncing: both versions kept
INSERT INTO entry_conflict (entry_id, incoming_data, incoming_by, base_version, resolved, resolved_by, created_at) VALUES
 (6, '{"monthly_revenue":12900,"employees":7}', 5, 1, FALSE, NULL, '2026-11-28 18:30+11');

-- Accountability documents
INSERT INTO document (doc_type, title, doc_year, storage_key, size_bytes, is_published, uploaded_by, uploaded_at) VALUES
 ('annual_report','Annual Report',2025,'documents/2025-annual-report.pdf', 850000, TRUE, 1, '2026-11-02 10:00-07'),
 ('governance','Constitution and bylaws',2025,'documents/2025-constitution-bylaws.pdf', 320000, TRUE, 1, '2026-11-02 10:05-07'),
 ('financial','Budget summary',2026,'documents/2026-budget-summary.pdf', 140000, FALSE, 2, '2026-11-25 16:20-07');

-- AI donor update draft for Oct-Nov; each figure points to the APPROVED entries it came from
INSERT INTO donor_update (title, period_start, period_end, draft_body, model_name, status, created_by, created_at) VALUES
 ('October-November 2026 update','2026-10-01','2026-11-30',
  'This fall, SRCA helped 457 children stay in school, finished new WASH stations serving 18 people, and our shave ice cafe earned SBD 9,500 in its first full month...',
  'claude-haiku','draft',2,'2026-11-30 15:00-07');
INSERT INTO donor_update_figure (donor_update_id, figure_label, figure_value) VALUES
 (1,'Children helped with school fees and supplies',457),
 (1,'People served by new WASH stations',18),
 (1,'Shave ice cafe monthly revenue (SBD)',9500);
INSERT INTO donor_update_source (figure_id, entry_id) VALUES (1,1),(1,2),(2,3),(3,5);
