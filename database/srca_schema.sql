-- =====================================================================
-- SRCA (Solomon Rise & Care Association) - INTEX Fall 2026
-- PostgreSQL create + seed script (starter, 3NF, surrogate keys)
--
-- Full build: psql -d srca -f database/srca_schema.sql  (from the project root)
-- WARNING: Drops the existing srca schema and ALL of its data before rebuilding.
-- Includes sample records and placeholder staff passwords; not a live-data upgrade.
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
--  * Projects belong to a PROGRAM (WASH stations, school fees, ...). The
--    program says what its numbers mean ("WASH stations built", "children
--    kept in school"), so SRCA can add a new program without code changes.
--  * Photos can come from a field entry OR from SRCA's photo library;
--    photos with no people need no consent.
-- =====================================================================

-- Start from a clean, empty "srca" schema and put every table below in it.
DROP SCHEMA IF EXISTS srca CASCADE;
CREATE SCHEMA srca;
SET search_path TO srca;

-- ---------------------------------------------------------------------
-- 1. Lookup tables
-- ---------------------------------------------------------------------
-- Staff roles: admin, editor, viewer (brief) plus field for field officers.
CREATE TABLE role (
    role_id     SMALLSERIAL PRIMARY KEY,
    role_name   VARCHAR(20) NOT NULL UNIQUE          -- admin, editor, viewer, field
);

-- SRCA's three pillars. slug is the short name used in web addresses.
CREATE TABLE pillar (
    pillar_id   SMALLSERIAL PRIMARY KEY,
    pillar_name VARCHAR(50) NOT NULL UNIQUE,
    slug        VARCHAR(50) NOT NULL UNIQUE
);

-- Who sent an inquiry (the brief's "Inquiry type" dropdown).
CREATE TABLE inquiry_type (
    inquiry_type_id SMALLSERIAL PRIMARY KEY,
    type_name       VARCHAR(30) NOT NULL UNIQUE      -- donor, funder, university, ...
);

-- Kinds of help offered (the brief's "Type of support" choices).
CREATE TABLE support_type (
    support_type_id SMALLSERIAL PRIMARY KEY,
    support_name    VARCHAR(30) NOT NULL UNIQUE      -- funding, mentoring, ...
);

-- CRM statuses from the brief, with their display order.
CREATE TABLE crm_status (
    status_id   SMALLSERIAL PRIMARY KEY,
    status_name VARCHAR(30) NOT NULL UNIQUE,
    sort_order  SMALLINT    NOT NULL
);

-- Giving ranges for donors and funders.
CREATE TABLE giving_range (
    giving_range_id SMALLSERIAL PRIMARY KEY,
    range_label     VARCHAR(30) NOT NULL UNIQUE
);

CREATE TABLE program (                     -- what kind of work a project is
    program_id    SMALLSERIAL PRIMARY KEY,
    program_name  VARCHAR(60)  NOT NULL UNIQUE,
    people_label  VARCHAR(80),                     -- meaning of people_served, e.g. "children kept in school"
    unit_label    VARCHAR(80)                      -- meaning of units_completed, e.g. "WASH stations built"
);

-- Solomon Islands provinces. The public map shows work at this level only.
CREATE TABLE province (
    province_id   SMALLSERIAL PRIMARY KEY,
    province_name VARCHAR(50) NOT NULL UNIQUE
);

-- ---------------------------------------------------------------------
-- 2. Staff and security
-- ---------------------------------------------------------------------
-- Staff accounts: bcrypt password hash, encrypted MFA secret, role and
-- whether the account is active.
CREATE TABLE staff_user (
    staff_id      SERIAL PRIMARY KEY,
    role_id       SMALLINT     NOT NULL REFERENCES role(role_id),
    first_name    VARCHAR(50)  NOT NULL,
    last_name     VARCHAR(50)  NOT NULL,
    email         VARCHAR(255) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,             -- bcrypt/argon2, never plain text
    mfa_secret    VARCHAR(255),                      -- TOTP secret (encrypt at rest)
    mfa_enabled   BOOLEAN      NOT NULL DEFAULT FALSE,
    mfa_last_step BIGINT,                           -- prevents reuse of a TOTP code
    is_active     BOOLEAN      NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- Who changed or exported what, and when (brief: audit log).
CREATE TABLE audit_log (
    audit_id    BIGSERIAL PRIMARY KEY,
    staff_id    INT          REFERENCES staff_user(staff_id),
    action      VARCHAR(30)  NOT NULL,               -- create, update, delete, export, publish, approve
    table_name  VARCHAR(60)  NOT NULL,
    record_id   INT,
    details     JSONB,
    created_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- One-time setup links for staff accounts (new invites and access resets).
-- Only a SHA-256 hash of the link token is stored; the link itself is shown once.
CREATE TABLE staff_invite (
    invite_id    SERIAL PRIMARY KEY,
    token_hash   CHAR(64)     NOT NULL UNIQUE,
    staff_id     INT          REFERENCES staff_user(staff_id) ON DELETE CASCADE,  -- set for access resets
    email        VARCHAR(255) NOT NULL,
    first_name   VARCHAR(50)  NOT NULL,
    last_name    VARCHAR(50)  NOT NULL,
    role_id      SMALLINT     NOT NULL REFERENCES role(role_id),
    mfa_secret   VARCHAR(255),                       -- pending authenticator key (encrypted)
    invited_by   INT          REFERENCES staff_user(staff_id),
    expires_at   TIMESTAMPTZ  NOT NULL,
    used_at      TIMESTAMPTZ,
    revoked_at   TIMESTAMPTZ,
    created_at   TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX idx_staff_invite_email ON staff_invite(lower(email));

-- ---------------------------------------------------------------------
-- 3. Lite CRM
-- ---------------------------------------------------------------------
-- Partner organizations, donors' employers, universities and businesses.
CREATE TABLE organization (
    organization_id SERIAL PRIMARY KEY,
    org_name        VARCHAR(150) NOT NULL UNIQUE,
    website         VARCHAR(255),
    is_partner      BOOLEAN NOT NULL DEFAULT FALSE,  -- shows on public partners list
    partner_blurb   VARCHAR(300),                    -- one line shown on About > Partners
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per person in the CRM (matched by email), with owner and status.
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
    unsubscribe_token  UUID         NOT NULL UNIQUE DEFAULT gen_random_uuid(),  -- secret for the unsubscribe link
    status_id          SMALLINT     NOT NULL REFERENCES crm_status(status_id),
    owner_staff_id     INT          REFERENCES staff_user(staff_id),
    created_at         TIMESTAMPTZ  NOT NULL DEFAULT now()
);
-- Dedupe repeat submitters by email, case-insensitive
CREATE UNIQUE INDEX ux_contact_email ON contact (lower(email));

-- One row per form submission. A contact can have many inquiries.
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

CREATE UNIQUE INDEX inquiry_id_contact_uq ON inquiry (inquiry_id, contact_id);

-- Junction tables: an inquiry can name several pillars and support types.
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

-- Internal staff notes on a contact.
CREATE TABLE crm_note (
    note_id    SERIAL PRIMARY KEY,
    contact_id INT         NOT NULL REFERENCES contact(contact_id) ON DELETE CASCADE,
    staff_id   INT         NOT NULL REFERENCES staff_user(staff_id),
    note_text  TEXT        NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every status change, for reporting.
CREATE TABLE contact_status_history (
    history_id  SERIAL PRIMARY KEY,
    contact_id  INT         NOT NULL REFERENCES contact(contact_id) ON DELETE CASCADE,
    status_id   SMALLINT    NOT NULL REFERENCES crm_status(status_id),
    changed_by  INT         REFERENCES staff_user(staff_id),
    changed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Additional contacts linked to a contact (e.g. a spouse or colleague).
CREATE TABLE contact_relationship (
    contact_id INT NOT NULL REFERENCES contact(contact_id) ON DELETE CASCADE,
    related_contact_id INT NOT NULL REFERENCES contact(contact_id) ON DELETE CASCADE,
    relationship VARCHAR(100),
    created_by INT NOT NULL REFERENCES staff_user(staff_id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (contact_id, related_contact_id),
    CHECK (contact_id < related_contact_id)
);

-- Emails waiting to be sent (auto-replies, owner notices, newsletters), with
-- retry information. See services/email-outbox.js.
CREATE TABLE email_outbox (
    email_id BIGSERIAL PRIMARY KEY,
    inquiry_id INT REFERENCES inquiry(inquiry_id) ON DELETE CASCADE,       -- NULL for newsletters
    contact_id INT REFERENCES contact(contact_id) ON DELETE CASCADE,       -- newsletters: the subscriber
    kind VARCHAR(20) NOT NULL CONSTRAINT email_outbox_kind_check CHECK (kind IN ('acknowledgment', 'owner_notice', 'newsletter', 'central_notice')),
    recipient_email VARCHAR(255) NOT NULL,
    owner_staff_id INT REFERENCES staff_user(staff_id),
    status VARCHAR(12) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'sent', 'failed', 'cancelled')),
    attempts INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    locked_until TIMESTAMPTZ,
    claim_token UUID,
    last_error VARCHAR(200),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_at TIMESTAMPTZ,
    CONSTRAINT email_outbox_check CHECK (
        (kind = 'acknowledgment' AND owner_staff_id IS NULL AND inquiry_id IS NOT NULL)
        OR (kind = 'owner_notice' AND owner_staff_id IS NOT NULL AND inquiry_id IS NOT NULL)
        OR (kind = 'newsletter' AND owner_staff_id IS NULL AND inquiry_id IS NULL AND contact_id IS NOT NULL)
        OR (kind = 'central_notice' AND owner_staff_id IS NULL AND inquiry_id IS NOT NULL))
);
CREATE UNIQUE INDEX ux_email_ack_per_inquiry ON email_outbox(inquiry_id) WHERE kind = 'acknowledgment';
CREATE UNIQUE INDEX ux_email_central_per_inquiry ON email_outbox(inquiry_id) WHERE kind = 'central_notice';
CREATE INDEX idx_email_outbox_delivery ON email_outbox(status, next_attempt_at);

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

-- Logs each time staff change an AI triage suggestion (to measure AI accuracy over time)
CREATE TABLE ai_triage_override (
    override_id    SERIAL PRIMARY KEY,
    triage_id      INT NOT NULL REFERENCES ai_triage(triage_id) ON DELETE CASCADE,
    field_name     VARCHAR(20) NOT NULL
                   CHECK (field_name IN ('type','pillar','owner','value','spam')),
    ai_value       VARCHAR(60),
    staff_value    VARCHAR(60),
    overridden_by  INT NOT NULL REFERENCES staff_user(staff_id),
    overridden_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Answer key for the AI accuracy test (>= 30 inquiries). Kept apart from
-- ai_triage so the AI never sees the expected answers.
CREATE TABLE ai_eval_label (
    inquiry_id          INT      PRIMARY KEY REFERENCES inquiry(inquiry_id) ON DELETE CASCADE,
    expected_type_id    SMALLINT NOT NULL REFERENCES inquiry_type(inquiry_type_id),
    expected_pillar_id  SMALLINT REFERENCES pillar(pillar_id),      -- NULL for spam
    expected_value      VARCHAR(10) NOT NULL CHECK (expected_value IN ('none','low','medium','high')),
    expected_is_spam    BOOLEAN  NOT NULL
);

-- ---------------------------------------------------------------------
-- 4. Programs: projects and SRCA-owned businesses
-- ---------------------------------------------------------------------
-- Projects (e.g. "WASH stations - Malaita"), each with a program and province.
CREATE TABLE project (
    project_id   SERIAL PRIMARY KEY,
    pillar_id    SMALLINT     NOT NULL REFERENCES pillar(pillar_id),
    program_id   SMALLINT     NOT NULL REFERENCES program(program_id),
    province_id  SMALLINT     NOT NULL REFERENCES province(province_id),
    project_name VARCHAR(150) NOT NULL UNIQUE,
    description  TEXT,
    latitude     NUMERIC(9,6),
    longitude    NUMERIC(9,6),
    start_date   DATE,
    is_public    BOOLEAN NOT NULL DEFAULT TRUE
);

-- SRCA-run businesses, their stage and monthly cost (for "self-sustaining").
CREATE TABLE business (
    business_id      SERIAL PRIMARY KEY,
    pillar_id        SMALLINT     NOT NULL REFERENCES pillar(pillar_id),  -- job creation
    province_id      SMALLINT     NOT NULL REFERENCES province(province_id),
    business_name    VARCHAR(150) NOT NULL UNIQUE,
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
-- One row per field report from the phone app. client_uuid is made on the
-- phone, so a retried sync can't save the same entry twice. Every entry
-- starts "pending" and only counts publicly once "approved".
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
    location_source   VARCHAR(20)
                  CHECK (location_source IN ('gps', 'project_fallback')),
    people_served     INT          CHECK (people_served >= 0),
    units_completed   INT          CHECK (units_completed >= 0),   -- meaning set by the project's program
    employees         INT          CHECK (employees >= 0),
    hours_worked      NUMERIC(7,1) CHECK (hours_worked >= 0),
    monthly_revenue   NUMERIC(12,2) CHECK (monthly_revenue >= 0),   -- Solomon Islands dollars
    note              TEXT,
    recorded_by       INT         NOT NULL REFERENCES staff_user(staff_id),
    recorded_at       TIMESTAMPTZ NOT NULL,              -- time on the phone
    form_started_at   TIMESTAMPTZ,                       -- when the form was opened on the phone (OKR KR1: time to record)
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
    CHECK (entry_type <> 'business_metrics' OR business_id IS NOT NULL),
    CONSTRAINT field_entry_form_started_check CHECK (form_started_at IS NULL OR form_started_at <= recorded_at)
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

-- Every attempt the field app makes to sync an entry, and what happened
-- (OKR KR1: % of offline entries that sync with nothing lost or duplicated).
-- One entry can have several rows: a retry after a dropped connection is a
-- second attempt, and a 'duplicate' row means the server recognised it and
-- did NOT save it twice.
CREATE TABLE sync_event (
    sync_event_id BIGSERIAL   PRIMARY KEY,
    client_uuid   UUID        NOT NULL,                  -- the entry's id from the phone
    entry_id      INT         REFERENCES field_entry(entry_id) ON DELETE SET NULL,
    outcome       VARCHAR(12) NOT NULL
                  CHECK (outcome IN ('accepted','duplicate','conflict','invalid','error')),
    staff_id      INT         REFERENCES staff_user(staff_id),
    detail        VARCHAR(200),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_sync_event_uuid ON sync_event(client_uuid);
CREATE INDEX idx_sync_event_created ON sync_event(created_at);

-- ---------------------------------------------------------------------
-- 6. Consent, photos, stories
-- ---------------------------------------------------------------------
-- Who gave consent and when; a child needs a guardian. Withdrawing consent
-- (withdrawn_at) hides everything that depends on it.
CREATE TABLE consent (
    consent_id      SERIAL PRIMARY KEY,
    person_name     VARCHAR(100) NOT NULL,              -- minimal PII; never sent to AI
    is_minor        BOOLEAN      NOT NULL DEFAULT FALSE,
    guardian_name   VARCHAR(100),
    given_at        TIMESTAMPTZ  NOT NULL,
    recorded_by     INT          NOT NULL REFERENCES staff_user(staff_id),
    withdrawn_at    TIMESTAMPTZ,
    withdrawn_by    INT          REFERENCES staff_user(staff_id),
    consent_method  VARCHAR(30),
    consent_reference VARCHAR(255),
    consent_note    TEXT,
    CHECK (NOT is_minor OR NULLIF(trim(guardian_name), '') IS NOT NULL)   -- children need a guardian
);

-- Photos from field entries or SRCA's library, with alt text and how many
-- people and children they show.
CREATE TABLE photo (
    photo_id      SERIAL PRIMARY KEY,
    entry_id      INT          REFERENCES field_entry(entry_id) ON DELETE CASCADE, -- NULL = SRCA photo library
    project_id    INT          REFERENCES project(project_id),     -- for library photos
    business_id   INT          REFERENCES business(business_id),   -- for library photos
    client_uuid   UUID         NOT NULL UNIQUE DEFAULT gen_random_uuid(), -- resumable upload, no duplicates
    storage_key   VARCHAR(255) NOT NULL UNIQUE,         -- S3 key of the compressed image
    original_file VARCHAR(150),                         -- file name SRCA sent, if any
    caption       VARCHAR(200),
    shows_people   BOOLEAN     NOT NULL DEFAULT TRUE,   -- FALSE = no consent needed
    shows_children BOOLEAN     NOT NULL DEFAULT FALSE,  -- TRUE = guardian consent needed
    width_px      INT,
    size_bytes    INT          CHECK (size_bytes <= 300000),   -- compressed on upload
    alt_text      VARCHAR(250) NOT NULL,                -- WCAG
    uploaded_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
    is_published  BOOLEAN NOT NULL DEFAULT TRUE,
    withdrawn_at  TIMESTAMPTZ,
    withdrawn_by  INT REFERENCES staff_user(staff_id),
    people_count  INT CHECK (people_count >= 0),
    children_count INT CHECK (children_count >= 0 AND children_count <= people_count),
    CHECK (shows_people OR NOT shows_children)
);

-- A photo can show several people; each needs consent
CREATE TABLE photo_consent (
    photo_id   INT NOT NULL REFERENCES photo(photo_id)     ON DELETE CASCADE,
    consent_id INT NOT NULL REFERENCES consent(consent_id),
    PRIMARY KEY (photo_id, consent_id)
);

-- Stories from the field, each tied to one consent record.
CREATE TABLE story (
    story_id     SERIAL PRIMARY KEY,
    entry_id     INT          NOT NULL REFERENCES field_entry(entry_id),
    consent_id   INT          NOT NULL REFERENCES consent(consent_id),
    title        VARCHAR(150) NOT NULL,
    body         TEXT         NOT NULL,
    status       VARCHAR(10)  NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published')),
    published_by INT          REFERENCES staff_user(staff_id),
    published_at TIMESTAMPTZ,
    withdrawn_at TIMESTAMPTZ,
    withdrawn_by INT REFERENCES staff_user(staff_id)
);

-- ---------------------------------------------------------------------
-- 7. Site management (drafts -> publish, version history)
-- ---------------------------------------------------------------------
-- Every editable item in Site management (one row per page or record).
CREATE TABLE page (
    page_id   SERIAL PRIMARY KEY,
    slug      VARCHAR(80)  NOT NULL UNIQUE,
    title     VARCHAR(150) NOT NULL
);

-- Numbered versions of each item: draft, published or archived.
CREATE TABLE page_version (
    page_version_id SERIAL PRIMARY KEY,
    page_id         INT         NOT NULL REFERENCES page(page_id) ON DELETE CASCADE,
    version_number  INT         NOT NULL,
    body_markdown   TEXT        NOT NULL,
    content_json    JSONB,                            -- editable public-page sections; NULL = legacy version
    restored_from_version_id INT REFERENCES page_version(page_version_id) ON DELETE SET NULL,
    status          VARCHAR(10) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
    created_by      INT         NOT NULL REFERENCES staff_user(staff_id),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_by    INT         REFERENCES staff_user(staff_id),
    published_at    TIMESTAMPTZ,
    UNIQUE (page_id, version_number)
);
-- Only one published version per page at a time
CREATE UNIQUE INDEX ux_one_published_version ON page_version(page_id) WHERE status = 'published';

-- About page facts that also appear in the footer / Contact page (one row)
CREATE TABLE org_profile (
    profile_id          SMALLINT PRIMARY KEY DEFAULT 1 CHECK (profile_id = 1),
    org_name            VARCHAR(100) NOT NULL,
    tagline             VARCHAR(150),
    vision              TEXT NOT NULL,
    mission             TEXT NOT NULL,
    legal_registration  VARCHAR(120),
    beneficiaries       TEXT,
    decision_making     TEXT,
    financial_oversight TEXT,
    street_address      VARCHAR(200),
    mailing_address     VARCHAR(100),
    phone_primary       VARCHAR(30),
    phone_secondary     VARCHAR(30),
    public_email        VARCHAR(255),
    latitude            NUMERIC(9,6),
    longitude           NUMERIC(9,6),
    employee_count      INT,
    employee_count_as_of DATE
);

-- SRCA's core values for the About page.
CREATE TABLE core_value (
    value_id    SMALLSERIAL PRIMARY KEY,
    value_name  VARCHAR(60)  NOT NULL UNIQUE,
    description VARCHAR(300) NOT NULL,
    sort_order  SMALLINT     NOT NULL
);

CREATE TABLE leader (                              -- board and leadership
    leader_id   SERIAL PRIMARY KEY,
    full_name   VARCHAR(100) NOT NULL,
    title       VARCHAR(100) NOT NULL,
    bio         TEXT,
    photo_id    INT REFERENCES photo(photo_id),    -- shown only if the photo is public
    sort_order  SMALLINT NOT NULL
);

-- ---------------------------------------------------------------------
-- 8. University project board
-- ---------------------------------------------------------------------
-- Open problems on the University project board, with their budget.
CREATE TABLE university_problem (
    problem_id   SERIAL PRIMARY KEY,
    pillar_id    SMALLINT     NOT NULL REFERENCES pillar(pillar_id),
    title        VARCHAR(150) NOT NULL,
    description  TEXT         NOT NULL,
    budget_usd   NUMERIC(10,2),
    is_open      BOOLEAN      NOT NULL DEFAULT TRUE
);

-- A student team's application for one problem.
CREATE TABLE team_application (
    application_id SERIAL PRIMARY KEY,
    problem_id     INT          NOT NULL REFERENCES university_problem(problem_id),
    contact_id     INT          NOT NULL REFERENCES contact(contact_id),   -- team lead
    inquiry_id     INT UNIQUE,  -- legacy applications may lack a verified source inquiry
    CONSTRAINT team_application_inquiry_contact_fk FOREIGN KEY (inquiry_id, contact_id) REFERENCES inquiry(inquiry_id, contact_id),
    team_name      VARCHAR(100) NOT NULL,
    proposal       TEXT         NOT NULL,
    status         VARCHAR(12)  NOT NULL DEFAULT 'submitted'
                   CHECK (status IN ('submitted','scoring','approved','declined')),
    submitted_at   TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- The scoring rubric (criteria and maximum points), editable by SRCA.
CREATE TABLE rubric_criterion (
    criterion_id   SMALLSERIAL PRIMARY KEY,
    criterion_name VARCHAR(80) NOT NULL UNIQUE,
    max_points     SMALLINT    NOT NULL CHECK (max_points > 0)
);

-- Each reviewer's points for each criterion of an application.
CREATE TABLE application_score (
    application_id INT      NOT NULL REFERENCES team_application(application_id) ON DELETE CASCADE,
    criterion_id   SMALLINT NOT NULL REFERENCES rubric_criterion(criterion_id),
    reviewer_id    INT      NOT NULL REFERENCES staff_user(staff_id),
    points         SMALLINT NOT NULL CHECK (points >= 0),
    PRIMARY KEY (application_id, criterion_id, reviewer_id)
);

-- Milestones for approved teams: report, approval and funding release.
CREATE TABLE milestone (
    milestone_id     SERIAL PRIMARY KEY,
    application_id   INT          NOT NULL REFERENCES team_application(application_id) ON DELETE CASCADE,
    title            VARCHAR(150) NOT NULL,
    due_date         DATE         NOT NULL,
    funding_usd      NUMERIC(10,2) NOT NULL CHECK (funding_usd >= 0),
    progress_report  TEXT,
    released_at      TIMESTAMPTZ,                            -- actual funding release
    released_by      INT REFERENCES staff_user(staff_id),
    report_reviewed_by INT REFERENCES staff_user(staff_id),
    report_approved_at TIMESTAMPTZ,
    report_feedback  TEXT,
    revision         INT NOT NULL DEFAULT 0
);

-- ---------------------------------------------------------------------
-- 8b. Accountability documents (annual reports, governance, financials)
-- ---------------------------------------------------------------------
-- Published documents for the Accountability page.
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
-- 8b2. Where the money goes: yearly spending totals for the Accountability page
--   One row per year and category. "program" rows belong to a pillar;
--   "operations" and "fundraising" rows have no pillar. Only published
--   rows appear publicly, each year with its own as-of date.
-- ---------------------------------------------------------------------
CREATE TABLE spending (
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
CREATE UNIQUE INDEX spending_year_category_pillar_uq ON spending (fiscal_year, category, COALESCE(pillar_id, 0));

-- ---------------------------------------------------------------------
-- 8c. AI donor updates: every figure links back to its source field entries
-- ---------------------------------------------------------------------
-- AI-drafted donor updates: draft text, status, who approved and sent it.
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
    sent_by         INT          REFERENCES staff_user(staff_id),  -- who queued it for subscribers
    sent_at         TIMESTAMPTZ,
    CHECK (period_end >= period_start),
    CHECK (status <> 'sent' OR sent_at IS NOT NULL),
    CHECK (status = 'draft' OR approved_by IS NOT NULL)       -- a person approves before it goes out
);

-- The figures in a donor update, calculated from approved entries.
CREATE TABLE donor_update_figure (
    figure_id       SERIAL PRIMARY KEY,
    donor_update_id INT           NOT NULL REFERENCES donor_update(donor_update_id) ON DELETE CASCADE,
    figure_label    VARCHAR(150)  NOT NULL,                   -- e.g. "Children helped with school fees"
    figure_value    NUMERIC(12,2) NOT NULL,
    UNIQUE (donor_update_id, figure_label)
);

-- Newsletter emails point at the donor update they deliver (one per subscriber, never twice)
ALTER TABLE email_outbox ADD COLUMN donor_update_id INT REFERENCES donor_update(donor_update_id) ON DELETE CASCADE;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_newsletter_check CHECK ((kind = 'newsletter') = (donor_update_id IS NOT NULL));
CREATE UNIQUE INDEX ux_email_newsletter_once ON email_outbox(donor_update_id, contact_id) WHERE kind = 'newsletter';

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
-- Staff login sessions (see the note above).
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

-- Photos safe to show publicly:
--   from an approved entry (or SRCA's library), AND
--   either no people in it, or consent recorded for it with none withdrawn
CREATE VIEW v_public_photos AS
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

-- Headline numbers for the Home page, per program, from APPROVED entries only
CREATE VIEW v_headline_results AS
SELECT pg.program_name,
       pl.pillar_name,
       pg.people_label,
       SUM(fe.people_served)   AS people_served,
       pg.unit_label,
       SUM(fe.units_completed) AS units_completed,
       MAX(fe.entry_date)      AS as_of_date
FROM field_entry fe
JOIN project pr ON pr.project_id = fe.project_id
JOIN program pg ON pg.program_id = pr.program_id
JOIN pillar  pl ON pl.pillar_id  = pr.pillar_id
WHERE fe.review_status = 'approved'
GROUP BY pg.program_name, pl.pillar_name, pg.people_label, pg.unit_label;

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
-- SEED DATA
-- REAL (from SRCA): headline numbers (client deck, Nov 2026); vision,
--   mission, values, programs, legal status, address, phones, funding and
--   oversight (Company Profile PDF); founders' bio; 41 photos (converted to
--   WebP, location data removed); businesses; current partners.
-- SAMPLE (SRCA has no stored data yet, confirmed in #intex 11/30): staff
--   logins, province split of the numbers, business revenue, all inquiries
--   and inquirers, consent records, notes, stories, photo captions.
--   Every sample email uses example.com/.org/.example (domains that cannot
--   receive mail) so testing auto-replies never emails a real person.
-- =====================================================================
-- Lookup values (these match the brief's dropdown options).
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
 ('Under $500'),('$500–$5,000'),('$5,000–$25,000'),('$25,000 or more'),('Not sure yet');

INSERT INTO province (province_name) VALUES
 ('Honiara'),('Guadalcanal'),('Malaita'),('Makira-Ulawa'),('Western');

-- What each program's numbers mean (drives the Home page headlines)
INSERT INTO program (program_id, program_name, people_label, unit_label) VALUES
 (1,'WASH stations',          'people with clean water and sanitation',          'WASH stations built'),
 (2,'School fees',            'children and youth kept in school',               NULL),
 (3,'Food support',           'widows and single mothers receiving food support', NULL),
 (4,'Microloans',             NULL,                                              'microloans provided'),
 (5,'Home repair',            NULL,                                              'homes repaired'),
 (6,'Disaster relief',        'people helped',                                   NULL),
 (7,'Small business classes', 'class participants',                              NULL);

-- Passwords below are placeholder hashes; the app sets real ones.
INSERT INTO staff_user (role_id, first_name, last_name, email, password_hash, mfa_enabled) VALUES
 (1,'Admin','User','admin@example.org','$2b$12$placeholderhashadmin', TRUE),
 (2,'Emma','Editor','editor@example.org','$2b$12$placeholderhasheditor', TRUE),
 (3,'Victor','Viewer','viewer@example.org','$2b$12$placeholderhashviewer', FALSE),
 (4,'Rose','Fieldstaff','rose@example.org','$2b$12$placeholderhashrose', FALSE),
 (4,'John','Fieldstaff','john@example.org','$2b$12$placeholderhashjohn', FALSE);

-- ---------- About page (Company Profile PDF + Founders Bio) ----------
INSERT INTO org_profile (org_name, tagline, vision, mission, legal_registration, beneficiaries, decision_making,
    financial_oversight, street_address, mailing_address, phone_primary, phone_secondary, public_email,
    latitude, longitude, employee_count, employee_count_as_of) VALUES
 ('Solomon Rise and Care Association',
  'Rising Together, Caring Forever',
  'To uplift families in the Solomon Islands by bridging the gap between need and opportunity, empowering lives of dignity, faith, and self-reliance.',
  'Solomon Rise and Care exists to serve vulnerable families and communities through educational support from nursery to Form 7, housing repair and improvement, clean water initiatives, and humanitarian aid in partnership with The Church of Jesus Christ of Latter-day Saints and charitable donors. Our mission is guided by gospel principles, humility, and a commitment to sustainable change, one family at a time.',
  'CT 134 of 2026, Charitable Trust Act (Solomon Islands)',
  'Primarily members of The Church of Jesus Christ of Latter-day Saints in the Solomon Islands; assistance extends to others in the wider community when directed by Church leadership.',
  'Needs are assessed through local Church leaders, Relief Society sisters and ministering assignments. Decisions are guided by a committee in consultation with donors and partners. Active Church members are employed on projects, providing both livelihood and service.',
  'Funded primarily by the Lindley Family (USA), supplemented by other donors and potential Church grants. Cash-based accounting with monthly reports to donors and authorities; all expenditures reviewed and approved.',
  'Unit F, ACE Compound, Kukum Highway, Honiara, Solomon Islands',
  'PO Box 739, Honiara, Solomon Islands',
  '+677 715 0132', '+677 756 6868', 'solomonriseassociation@gmail.com',
  -9.431000, 159.981000,       -- approximate location of the Kukum Highway office
  110, '2026-11-01');

INSERT INTO core_value (value_name, description, sort_order) VALUES
 ('Faith in Action',        'Every effort is rooted in gospel-centred service.',              1),
 ('Compassion',             'We listen with empathy and act with respect.',                    2),
 ('Integrity',              'Honesty and accountability guide all decisions.',                 3),
 ('Self-Reliance',          'We build capacity for families to sustain their own progress.',   4),
 ('Family-Centred Support', 'Strong families are the foundation of strong communities.',       5);

-- ---------- Partners and organizations ----------
INSERT INTO organization (organization_id, org_name, website, is_partner, partner_blurb) VALUES
 (1, 'Orchard Charities', NULL, TRUE, 'Funding partner.'),
 (2, 'BYU-Pathway Worldwide', NULL, TRUE, 'Education partner helping members reach higher education.'),
 (3, 'World Vision Solomon Islands', NULL, FALSE, NULL),
 (4, 'The Lindley Family', NULL, TRUE, 'Founding donors whose charitable vision and generosity have been the foundation of SRCA''s work.'),
 (5, 'The Church of Jesus Christ of Latter-day Saints', NULL, TRUE, 'Spiritual guidance and direction; SRCA is an authorized provider of Church P-13 education funds.'),
 (6, 'Hearthstone Family Foundation', NULL, FALSE, NULL),
 (7, 'Pacific Futures Fund', NULL, FALSE, NULL),
 (8, 'BYU Ballard Center for Social Impact', NULL, FALSE, NULL),
 (9, 'BYU-Hawaii Willes Center', NULL, FALSE, NULL),
 (10,'Utah State University Engineers Without Borders', NULL, FALSE, NULL),
 (11,'Wasatch Water Systems', NULL, FALSE, NULL),
 (12,'Island Kitchen Supply', NULL, FALSE, NULL),
 (13,'Deseret News', NULL, FALSE, NULL),
 (14,'Summit Peak Dental', NULL, FALSE, NULL),
 (15,'Wasatch Hope Foundation', NULL, FALSE, NULL),
 (16,'Pacific Education Trust', NULL, FALSE, NULL),
 (17,'BYU Association for Information Systems', NULL, FALSE, NULL),
 (18,'Castillo Poultry', NULL, FALSE, NULL),
 (19,'Lehi 14th Ward Relief Society', NULL, FALSE, NULL);

-- ---------- Projects and businesses ----------
-- pillar: 1 Education, 2 Clean water and shelter, 3 Job creation
-- province: 1 Honiara, 2 Guadalcanal, 3 Malaita, 4 Makira-Ulawa, 5 Western
INSERT INTO project (project_id, pillar_id, program_id, province_id, project_name, description, latitude, longitude, start_date) VALUES
 (1, 2,1,2,'WASH stations - Guadalcanal','Water tank, toilet, shower and washing sink at members'' homes', -9.530000,160.150000,'2025-03-01'),
 (2, 2,1,3,'WASH stations - Malaita','Water tank, toilet, shower and washing sink at members'' homes',     -8.767600,160.703400,'2025-05-15'),
 (3, 2,1,5,'WASH stations - Western','Water tank, toilet, shower and washing sink at members'' homes',     -8.103000,156.841900,'2025-08-01'),
 (4, 2,1,4,'WASH stations - Makira','Water tank, toilet, shower and washing sink at members'' homes',      -10.454400,161.920600,'2026-02-01'),
 (5, 1,2,1,'School fees - Honiara','Tuition from nursery to Form 7 (partly Church P-13 funds), uniforms, books and supplies', -9.431900,159.955600,'2025-01-20'),
 (6, 1,2,3,'School fees - Malaita','Tuition from nursery to Form 7 (partly Church P-13 funds), uniforms, books and supplies', -8.773000,160.698000,'2025-01-20'),
 (7, 1,2,5,'School fees - Western','Tuition from nursery to Form 7 (partly Church P-13 funds), uniforms, books and supplies', -8.098000,156.837000,'2025-01-20'),
 (8, 2,3,1,'Food support - Honiara','Monthly food support for widows and single mothers', -9.428000,159.949000,'2025-04-01'),
 (9, 2,3,3,'Food support - Malaita','Monthly food support for widows and single mothers', -8.762000,160.710000,'2025-06-01'),
 (10,3,4,1,'Microloan program (2025-2026)','Original microloan model; most first-time borrowers struggled, so SRCA moved to "a job first, then a business"', -9.435000,159.960000,'2025-01-10'),
 (11,2,5,2,'Home repairs - Guadalcanal','Structural repairs and reinforcement against natural disasters for widows, the elderly and single parents', -9.450000,159.990000,'2025-09-01'),
 (12,2,6,1,'Emergency and disaster relief','Aid during emergencies and disasters; local Church leaders identify urgent needs', -9.433000,159.965000,'2025-02-01'),
 (13,3,7,1,'Small business classes','Classes for members preparing to work in, and later run, small businesses', -9.431000,159.981000,'2026-07-01');

INSERT INTO business (business_id, pillar_id, province_id, business_name, description, start_date, status, monthly_cost_sbd, latitude, longitude) VALUES
 (1,3,1,'Cafe and shave ice shop','Pilot 1 (6 months), led by the SRCA women''s team. Choosing a location outside the hotels: Pematina Plaza or the port.', NULL,'proposed', NULL, -9.430200,159.951400),
 (2,3,2,'Farming and gardens','Pilot 2 (6 months): chickens, pigs and crops for local markets. Poultry demand is high.', '2026-09-01','pilot', 12000, -9.465000,160.050000),
 (3,3,4,'HER Project (Makira)','Possible pilot with World Vision: women make and sell reusable sanitary pads, with menstrual-health education for girls.', NULL,'proposed', NULL, -10.450000,161.915000);

-- ---------- Field entries ----------
-- APPROVED totals reproduce SRCA's published numbers:
--   WASH stations 48+31+16+10 = 105, people 205+140+70+40 = 455 (450+)
--   students 520+281+176 = 977 | widows & single mothers 38+27 = 65
--   microloans 347+258 = 605 (600+)
-- Entries 15, 17, 19 are pending and 18 is rejected: they must NOT appear publicly.
INSERT INTO field_entry (entry_id, client_uuid, project_id, business_id, entry_type, entry_date, latitude, longitude, people_served, units_completed, employees, hours_worked, monthly_revenue, note, recorded_by, recorded_at, review_status, reviewed_by, reviewed_at, review_comment) VALUES
 (1, 'a1000000-0000-4000-8000-000000000001',1,NULL,'people_served','2026-10-31',-9.530000,160.150000,205,48,NULL,NULL,NULL,'WASH stations completed to date, Guadalcanal.',4,'2026-10-31 16:00+11','approved',2,'2026-11-03 09:15+11',NULL),
 (2, 'a1000000-0000-4000-8000-000000000002',2,NULL,'people_served','2026-11-05',-8.767600,160.703400,140,31,NULL,NULL,NULL,'WASH stations completed to date, Malaita.',5,'2026-11-05 15:00+11','approved',2,'2026-11-09 10:02+11',NULL),
 (3, 'a1000000-0000-4000-8000-000000000003',3,NULL,'people_served','2026-11-07',-8.103000,156.841900,70,16,NULL,NULL,NULL,'WASH stations completed to date, Western.',5,'2026-11-07 14:00+11','approved',2,'2026-11-10 14:30+11',NULL),
 (4, 'a1000000-0000-4000-8000-000000000004',4,NULL,'people_served','2026-11-12',-10.454400,161.920600,40,10,NULL,NULL,NULL,'WASH stations completed to date, Makira.',5,'2026-11-12 13:00+11','approved',1,'2026-11-16 08:45+11',NULL),
 (5, 'a1000000-0000-4000-8000-000000000005',5,NULL,'people_served','2026-11-14',-9.431900,159.955600,520,NULL,NULL,NULL,NULL,'2026 school-fee recipients, Honiara.',4,'2026-11-14 10:00+11','approved',1,'2026-11-17 09:00+11',NULL),
 (6, 'a1000000-0000-4000-8000-000000000006',6,NULL,'people_served','2026-11-14',-8.773000,160.698000,281,NULL,NULL,NULL,NULL,'2026 school-fee recipients, Malaita.',5,'2026-11-14 11:00+11','approved',1,'2026-11-17 09:05+11',NULL),
 (7, 'a1000000-0000-4000-8000-000000000007',7,NULL,'people_served','2026-11-14',-8.098000,156.837000,176,NULL,NULL,NULL,NULL,'2026 school-fee recipients, Western.',5,'2026-11-14 12:00+11','approved',1,'2026-11-17 09:10+11',NULL),
 (8, 'a1000000-0000-4000-8000-000000000008',8,NULL,'people_served','2026-11-20',-9.428000,159.949000,38,NULL,NULL,NULL,NULL,'November food distribution, Honiara.',4,'2026-11-20 12:00+11','approved',1,'2026-11-23 11:20+11',NULL),
 (9, 'a1000000-0000-4000-8000-000000000009',9,NULL,'people_served','2026-11-20',-8.762000,160.710000,27,NULL,NULL,NULL,NULL,'November food distribution, Auki.',5,'2026-11-20 13:00+11','approved',2,'2026-11-24 10:00+11',NULL),
 (10,'a1000000-0000-4000-8000-000000000010',10,NULL,'people_served','2025-12-31',-9.435000,159.960000,NULL,347,NULL,NULL,NULL,'Imported from office records: microloans issued in 2025.',4,'2026-11-02 09:00+11','approved',1,'2026-11-02 16:00+11',NULL),
 (11,'a1000000-0000-4000-8000-000000000011',10,NULL,'people_served','2026-06-30',-9.435000,159.960000,NULL,258,NULL,NULL,NULL,'Imported from office records: microloans issued Jan-Jun 2026 (program closed).',4,'2026-11-02 09:05+11','approved',1,'2026-11-02 16:05+11',NULL),
 (12,'a1000000-0000-4000-8000-000000000012',11,NULL,'visit','2026-11-18',-9.450000,159.990000,NULL,1,NULL,NULL,NULL,'Roof reinforcement finished for a widow''s home before cyclone season.',4,'2026-11-18 15:00+11','approved',2,'2026-11-19 09:30+11',NULL),
 (13,'a1000000-0000-4000-8000-000000000013',5,NULL,'story','2026-11-21',-9.431900,159.955600,NULL,NULL,NULL,NULL,NULL,'Form 5 student back in school after fees were covered; now tutoring younger children.',4,'2026-11-21 16:00+11','approved',2,'2026-11-24 15:00+11',NULL),
 (14,'a1000000-0000-4000-8000-000000000014',NULL,2,'business_metrics','2026-10-31',-9.465000,160.050000,NULL,NULL,5,640,6200,'October: first broiler batch sold at Honiara Central Market.',4,'2026-10-31 17:00+11','approved',2,'2026-11-04 10:00+11',NULL),
 (15,'a1000000-0000-4000-8000-000000000015',NULL,2,'business_metrics','2026-11-30',-9.465000,160.050000,NULL,NULL,6,780,8450,'November: second batch plus cabbage and slippery cabbage.',4,'2026-11-30 17:00+11','pending',NULL,NULL,NULL),
 (16,'a1000000-0000-4000-8000-000000000016',NULL,1,'visit','2026-11-25',-9.430200,159.951400,NULL,NULL,NULL,NULL,NULL,'Visited Pematina Plaza unit; waiting on a rent quote.',4,'2026-11-25 11:00+11','approved',1,'2026-11-26 13:00+11',NULL),
 (17,'a1000000-0000-4000-8000-000000000017',1,NULL,'people_served','2026-11-28',-9.441000,159.968000,14,3,NULL,NULL,NULL,'3 new WASH stations in Burns Creek.',4,'2026-11-28 15:00+11','pending',NULL,NULL,NULL),
 (18,'a1000000-0000-4000-8000-000000000018',2,NULL,'people_served','2026-11-06',-8.767600,160.703400,140,31,NULL,NULL,NULL,'WASH stations completed to date, Malaita.',5,'2026-11-06 09:00+11','rejected',2,'2026-11-09 10:05+11','Duplicate of the 11/5 Malaita entry.'),
 (19,'a1000000-0000-4000-8000-000000000019',6,NULL,'visit','2026-11-29',-8.773000,160.698000,NULL,NULL,NULL,NULL,NULL,'School visit, Auki Community High.',5,'2026-11-29 10:00+11','pending',NULL,NULL,NULL);

-- Two people edited the November farm entry before syncing: both versions kept
INSERT INTO entry_conflict (entry_id, incoming_data, incoming_by, base_version, resolved, resolved_by, created_at) VALUES
 (15, '{"monthly_revenue":8200,"employees":6,"note":"November numbers (office count)"}', 5, 1, FALSE, NULL, '2026-11-30 18:30+11');

-- ---------- OKR KR1 sample data: time to record + sync log (SAMPLE) ----------
-- How long each visit form was open before saving (1 min 40 s to 4 min 30 s)
UPDATE field_entry SET form_started_at = recorded_at - make_interval(secs => s.secs)
FROM (VALUES (1,150),(2,135),(3,190),(4,120),(5,165),(6,140),(7,175),(8,100),(9,125),
             (12,270),(13,240),(14,160),(15,155),(16,110),(17,145),(19,130)) AS s(entry_id, secs)
WHERE field_entry.entry_id = s.entry_id;
-- Every entry synced once; plus retries the server recognised (no duplicates saved),
-- the farm entry edited on two phones (conflict kept for staff), and one entry that
-- has not reached the server yet (only failed attempts so far).
INSERT INTO sync_event (client_uuid, entry_id, outcome, staff_id, detail, created_at)
SELECT client_uuid, entry_id, 'accepted', recorded_by, NULL, recorded_at + interval '20 minutes' FROM field_entry;
INSERT INTO sync_event (client_uuid, entry_id, outcome, staff_id, detail, created_at) VALUES
 ('a1000000-0000-4000-8000-000000000005', 5,  'duplicate', 4, 'Retry after timeout; already saved', '2026-11-14 10:25+11'),
 ('a1000000-0000-4000-8000-000000000017', 17, 'duplicate', 4, 'Retry after timeout; already saved', '2026-11-28 15:30+11'),
 ('a1000000-0000-4000-8000-000000000015', 15, 'conflict',  5, 'Edited on two phones; both versions kept', '2026-11-30 18:30+11'),
 ('a1000000-0000-4000-8000-000000000019', NULL, 'error',   5, 'Connection dropped', '2026-11-29 10:05+11'),
 ('a1000000-0000-4000-8000-000000000020', NULL, 'error',   4, 'Connection dropped', '2026-12-01 09:00+11'),
 ('a1000000-0000-4000-8000-000000000020', NULL, 'error',   4, 'Connection dropped', '2026-12-01 16:00+11');

-- ---------- Consent and stories (sample people, not real) ----------
INSERT INTO consent (consent_id, person_name, is_minor, guardian_name, given_at, recorded_by) VALUES
 (1,'Mary K.', FALSE, NULL, '2026-11-05 13:30+11', 5),
 (2,'Peter T.', TRUE, 'Anna T.', '2026-11-21 15:45+11', 4),
 (3,'Joseph K.', TRUE, 'Mary K.', '2026-11-05 13:35+11', 5);

INSERT INTO story (entry_id, consent_id, title, body, status, published_by, published_at) VALUES
 (1, 1,'Clean water at home','Mary no longer walks an hour each day for water. With a tank and washing sink beside her home, her children spend that time in school.','published',2, '2026-11-20 10:00-07'),
 (13,2,'Back in school','After SRCA covered his fees, Peter returned to Form 5 and now tutors younger children in his ward.','draft',NULL,NULL);
-- ---------- CRM: contacts (one per email) ----------
INSERT INTO contact (contact_id, organization_id, first_name, last_name, email, phone, org_role, country, state_region, newsletter_opt_in, status_id, owner_staff_id) VALUES
 (1,NULL,'Karen','Whitaker','karen.whitaker@example.com','801-555-0142',NULL,'United States','Utah',TRUE,3,2),
 (2,NULL,'David','Okafor','dokafor@example.com',NULL,NULL,'United States','Texas',FALSE,2,1),
 (3,NULL,'Melissa','Tanner','mtanner.family@example.com','208-555-0117',NULL,'United States','Idaho',TRUE,4,2),
 (4,NULL,'Robert','Chen','rchen@chenwealth.example','415-555-0190','Managing Partner','United States','California',FALSE,1,1),
 (5,NULL,'Sarah','Lindqvist','sarah.lindqvist@example.com',NULL,NULL,'United States','Arizona',TRUE,2,2),
 (6,6,'James','Holloway','jholloway@hearthstonefdn.example','801-555-0101','Program Officer','United States','Utah',FALSE,3,1),
 (7,7,'Priya','Natarajan','priya@pacificfuturesfund.example','206-555-0178','Grants Manager','United States','Washington',TRUE,1,1),
 (8,8,'Emily','Sorensen','emily_sorensen@byu.example','801-555-0133','Associate Director','United States','Utah',TRUE,3,2),
 (9,9,'Michael','Fonoti','mfonoti@byuh.example','808-555-0160','Program Coordinator','United States','Hawaii',FALSE,2,2),
 (10,10,'Hannah','Brooks','hannah.brooks@usu.example',NULL,'Student Chapter President','United States','Utah',TRUE,1,NULL),
 (11,11,'Tom','Reynolds','treynolds@wasatchwater.example','385-555-0122','Director of Operations','United States','Utah',FALSE,3,1),
 (12,12,'Lisa','Ah Sam','lisa@islandkitchensupply.example','+61 7 5550 1188','Owner','Australia','Queensland',FALSE,2,2),
 (13,NULL,'Kevin','Marsh','kmarsh.cpa@example.com','702-555-0109','Retired CPA','United States','Nevada',TRUE,3,1),
 (14,NULL,'Angela','Pierce','angela.pierce.rn@example.com',NULL,'Registered Nurse','United States','Utah',TRUE,1,NULL),
 (15,NULL,'Joseph','Kwaiga','josephkwaiga@example.com','+677 700 0123',NULL,'Solomon Islands','Guadalcanal',FALSE,2,2),
 (16,13,'Rachel','Kim','rkim@deseretnews.example','801-555-0155','Reporter','United States','Utah',FALSE,1,NULL),
 (17,NULL,'SEO','Experts','rank.boost.pro@mail-seo.example',NULL,NULL,'Russia',NULL,FALSE,5,NULL),
 (18,NULL,'Daniel','Grant','dgrant.returns@example.com',NULL,NULL,'United Kingdom',NULL,FALSE,5,NULL),
 (19,NULL,'Admin','Team','admin-verify@giftcard-claims.example',NULL,NULL,'United States',NULL,FALSE,5,NULL),
 (20,NULL,'Brandon','Ellis','brandon.ellis84@example.com','801-555-0188',NULL,'United States','Utah',TRUE,1,2),
 (21,NULL,'Natalie','Vaifale','natalie.vaifale@example.com',NULL,NULL,'New Zealand','Auckland',TRUE,2,2),
 (22,14,'Greg','Thompson','greg@summitpeakdental.example','435-555-0140','CFO','United States','Utah',FALSE,1,NULL),
 (23,3,'Courtney','Hale','courtney_hale@wvi.example','+677 700 0456','Program Manager, Makira','Solomon Islands','Guadalcanal',FALSE,3,1),
 (24,15,'Mark','Jensen','mjensen@wasatchhope.example','801-555-0111','Executive Director','United States','Utah',FALSE,4,1),
 (25,16,'Stephanie','Wu','swu@pacificeducationtrust.example','650-555-0172','Senior Program Officer','United States','California',TRUE,1,NULL),
 (26,2,'Daniel','Tuhaka','dtuhaka@byupathway.example','+677 700 0789','Area Coordinator','Solomon Islands','Guadalcanal',FALSE,3,2),
 (27,17,'Olivia','Barnes','olivia.barnes@byu.example',NULL,'VP of Service','United States','Utah',TRUE,1,NULL),
 (28,18,'Ryan','Castillo','ryan@castillopoultry.example','559-555-0193','Owner','United States','California',FALSE,2,2),
 (29,NULL,'Jennifer','Moss','jenmoss22@example.com',NULL,NULL,'United States','Oregon',FALSE,1,NULL),
 (30,NULL,'Peter','Sato','petersato.pe@example.com','808-555-0127','Retired Civil Engineer','United States','Hawaii',TRUE,2,1),
 (31,19,'Amy','Larsen','amy.larsen.rs@example.com','801-555-0164','Relief Society President','United States','Utah',TRUE,3,2),
 (32,NULL,'Chris','Delgado','cdelgado.fl@example.com',NULL,NULL,'United States','Florida',TRUE,1,NULL);

-- ---------- CRM: 33 inquiries (incl. 3 spam, a repeat submitter, overdue ones) ----------
INSERT INTO inquiry (inquiry_id, contact_id, inquiry_type_id, giving_range_id, university_program, message, consent_to_contact, source_page, is_spam, submitted_at, first_response_at) VALUES
 (1,1,1,1,NULL,
  'My husband and I served a mission in Honiara years ago and just found your site. We''d like to help with school fees for a few kids. Is there a way to sponsor specific students or does it go to a general fund?',
  TRUE,'/get-involved/donors',FALSE,'2026-11-02 19:14-07','2026-11-03 10:05-07'),
 (2,2,1,2,NULL,
  'Interested in funding clean water. What does one full WASH station cost, and can I get a report with photos once it''s built?',
  TRUE,'/our-work/water-shelter',FALSE,'2026-11-04 08:40-06','2026-11-05 09:12-07'),
 (3,3,1,1,NULL,
  'Our family wants to do a Christmas service project. Could we donate $75 toward food for widows?',
  TRUE,'/our-work/water-shelter',FALSE,'2026-11-08 21:02-07','2026-11-09 08:30-07'),
 (4,4,1,3,NULL,
  'I run a small wealth-management firm and am evaluating year-end gifts. Please send your most recent financials, board list and confirmation of 501(c)(3) status. Particularly interested in the business pilots.',
  TRUE,'/accountability',FALSE,'2026-11-17 13:45-08',NULL),
 (5,5,1,2,NULL,
  'Can I set up a monthly donation? I''d like it split between education and water if possible.',
  TRUE,'/get-involved/donors',FALSE,'2026-11-10 12:20-07','2026-11-12 16:00-07'),
 (6,6,2,4,NULL,
  'Hearthstone funds education access in the Pacific. We open our spring cycle in January. Could we schedule a call to discuss SRCA''s school-fee program, outcomes tracking and governance?',
  TRUE,'/get-involved/funders',FALSE,'2026-11-03 09:00-07','2026-11-03 15:30-07'),
 (7,7,2,4,NULL,
  'We support climate resilience in small island states. Your cyclone reinforcement and WASH work looks like a fit. Do you have audited statements and a logic model? Proposals due Feb 15.',
  TRUE,'/get-involved/funders',FALSE,'2026-11-19 10:30-08',NULL),
 (8,8,3,NULL,'Ballard Center — Social Innovation Projects',
  'We place student consulting teams with nonprofits each semester. Would SRCA want a team in Winter 2027 to help with the café business plan or the farm pilot?',
  TRUE,'/get-involved/universities',FALSE,'2026-11-05 11:10-07','2026-11-06 09:45-07'),
 (9,9,3,NULL,'Willes Center for International Entrepreneurship',
  'Many of our students are from the Solomon Islands. We''d love to explore internships with your businesses and mentoring for new entrepreneurs.',
  TRUE,'/get-involved/universities',FALSE,'2026-11-11 14:00-10','2026-11-13 08:00-07'),
 (10,10,3,NULL,'Engineers Without Borders — Civil Engineering',
  'Our EWB chapter is looking for a water project for next year. Could we help design rainwater catchment for remote villages? We have faculty advisors with WASH experience.',
  TRUE,'/university-projects',FALSE,'2026-11-20 16:25-07',NULL),
 (11,11,4,NULL,NULL,
  'We manufacture water storage tanks and filtration units. We could donate filters or offer tanks at cost for your WASH stations. Shipping to Honiara is the question.',
  TRUE,'/get-involved/businesses',FALSE,'2026-11-06 10:15-07','2026-11-06 17:20-07'),
 (12,12,4,NULL,NULL,
  'Saw that you''re opening a shave ice café. We supply commercial shave ice machines and syrups across the Pacific and can offer a discount plus training.',
  TRUE,'/our-businesses',FALSE,'2026-11-13 09:30+10','2026-11-16 11:00+11'),
 (13,13,5,NULL,NULL,
  'Retired after 35 years in public accounting. Happy to volunteer remotely: bookkeeping setup for the new businesses, or reviewing your financial statements for donors.',
  TRUE,'/get-involved',FALSE,'2026-11-07 18:40-08','2026-11-09 10:00-07'),
 (14,14,5,NULL,NULL,
  'I''d like to mentor young women and help with health education, possibly alongside the HER project. I can travel in summer.',
  TRUE,'/get-involved',FALSE,'2026-11-18 20:05-07',NULL),
 (15,15,6,NULL,NULL,
  'Hello, I am from Honiara and finished Form 6. I heard SRCA is hiring for the farm. How can I apply for a job?',
  TRUE,'/our-businesses',FALSE,'2026-11-14 10:00+11','2026-11-14 15:30+11'),
 (16,16,6,NULL,NULL,
  'I''m writing a feature on Utah families serving in the Pacific and would like to interview your founders about SRCA. Deadline is mid-December.',
  TRUE,'/contact',FALSE,'2026-11-23 11:00-07',NULL),
 (17,17,6,NULL,NULL,
  'Dear website owner, your site is not ranking on Google page 1!!! We guarantee TOP 10 rankings in 30 days. Reply for price list. Best SEO service.',
  TRUE,'/contact',TRUE,'2026-11-09 03:12+03',NULL),
 (18,18,2,NULL,NULL,
  'Our investment fund is offering charitable partners 40% guaranteed monthly returns via crypto staking. Send your wallet address to receive a donation-matching allocation today.',
  TRUE,'/get-involved/funders',TRUE,'2026-11-15 02:45+00',NULL),
 (19,19,6,NULL,NULL,
  'URGENT: Your organization has been selected for a $500 gift card. Verify your account within 24 hours at the link below to claim.',
  TRUE,'/contact',TRUE,'2026-11-22 04:10-05',NULL),
 (20,20,1,1,NULL,
  'Just donated online but wanted to know if I can earmark it for the farm pilot?',
  TRUE,'/our-businesses',FALSE,'2026-11-12 07:50-07','2026-11-13 09:00-07'),
 (21,20,1,1,NULL,
  'Following up on my earlier question. Also, does SRCA send year-end tax receipts?',
  TRUE,'/accountability',FALSE,'2026-11-24 08:10-07',NULL),
 (22,21,1,1,NULL,
  'Kia ora, I''m Samoan-Kiwi with family in the Solomons. Can people outside the US donate, and in NZD?',
  TRUE,'/get-involved/donors',FALSE,'2026-11-16 19:30+13','2026-11-17 08:15-07'),
 (23,22,4,NULL,NULL,
  'Our dental practice does an annual humanitarian trip. Could we bring hygiene kits and run a free clinic day in Honiara next summer?',
  TRUE,'/get-involved/businesses',FALSE,'2026-11-25 12:00-07',NULL),
 (24,23,2,NULL,NULL,
  'Following our conversation on the HER project: World Vision can co-fund training and materials in Makira for a 6-month pilot. Can we set up a planning meeting in Honiara?',
  TRUE,'/our-businesses',FALSE,'2026-11-04 13:00+11','2026-11-04 16:30+11'),
 (25,24,2,4,NULL,
  'Please send the Q4 impact report with WASH and school-fee numbers by Dec 15 so we can finalize next year''s grant.',
  TRUE,'/accountability',FALSE,'2026-11-20 09:15-07','2026-11-20 11:00-07'),
 (26,25,2,4,NULL,
  'We fund girls'' secondary education in Melanesia. Can you share retention rates for students on your school-fee program and how you verify enrollment?',
  TRUE,'/our-work/education',FALSE,'2026-11-26 10:40-08',NULL),
 (27,26,3,NULL,'BYU–Pathway Connect',
  'Several Pathway students in Honiara need practicum placements. Could SRCA businesses host them for 10 hours a week?',
  TRUE,'/get-involved/universities',FALSE,'2026-11-10 09:00+11','2026-11-10 14:00+11'),
 (28,27,3,NULL,'BYU Information Systems',
  'Our AIS chapter wants a winter service project. Could students build a simple inventory tracker for the farm?',
  TRUE,'/university-projects',FALSE,'2026-11-30 15:20-07',NULL),
 (29,28,4,NULL,NULL,
  'I run a 3rd-generation poultry farm. Happy to advise on brooding, feed costs and disease prevention for your chicken operation. Could do video calls monthly.',
  TRUE,'/our-businesses',FALSE,'2026-11-15 17:00-08','2026-11-18 09:00+11'),
 (30,29,1,1,NULL,
  'How much of each dollar goes to programs vs admin?',
  TRUE,'/accountability',FALSE,'2026-11-21 22:15-08',NULL),
 (31,30,5,NULL,NULL,
  'I spent 30 years in stormwater design in Hawaii. I could review WASH station drainage and cyclone-proofing specs.',
  TRUE,'/our-work/water-shelter',FALSE,'2026-11-12 13:30-10','2026-11-16 10:00+11'),
 (32,31,6,NULL,NULL,
  'Our ward wants to assemble 200 school kits (notebooks, pencils, backpacks). Where should we ship them, and is there anything you need more?',
  TRUE,'/our-work/education',FALSE,'2026-11-09 20:00-07','2026-11-10 09:30-07'),
 (33,32,1,2,NULL,
  'Thinking about giving a one-time gift to the business pilots. Do you have a forecast of when they''ll be self-sustaining?',
  TRUE,'/our-businesses',FALSE,now() - interval '1 day',NULL);

INSERT INTO inquiry_pillar (inquiry_id, pillar_id) VALUES
 (1,1), (2,2), (3,2), (4,3), (4,1), (4,2), (5,1), (5,2), (6,1), (7,2), (8,3), (9,3), (10,2), (11,2), (12,3), (13,3), (14,1), (15,3), (16,1), (16,2), (16,3), (20,3), (21,3), (22,1), (23,2), (24,3), (24,1), (25,2), (25,1), (26,1), (27,3), (27,1), (28,3), (29,3), (30,1), (30,2), (30,3), (31,2), (32,1), (33,3);
INSERT INTO inquiry_support_type (inquiry_id, support_type_id) VALUES
 (1,1), (2,1), (3,1), (4,1), (5,1), (6,1), (7,1), (8,2), (8,4), (9,2), (9,3), (10,2), (10,4), (11,5), (12,5), (12,4), (13,4), (14,3), (20,1), (21,1), (22,1), (23,5), (23,4), (24,1), (24,4), (25,1), (26,1), (27,2), (28,2), (29,4), (29,3), (30,1), (31,4), (32,5), (33,1);

-- Answer key for the AI accuracy test. Deliberate traps: #12/#29 come from
-- /our-businesses but are business offers, #15 is a job seeker, #18 is spam sent
-- as a funder, #24 is an NGO partner, #32 is a church group giving in-kind.
INSERT INTO ai_eval_label (inquiry_id, expected_type_id, expected_pillar_id, expected_value, expected_is_spam) VALUES
 (1,1,1,'medium',FALSE),
 (2,1,2,'medium',FALSE),
 (3,1,2,'low',FALSE),
 (4,1,3,'high',FALSE),
 (5,1,1,'medium',FALSE),
 (6,2,1,'high',FALSE),
 (7,2,2,'high',FALSE),
 (8,3,3,'medium',FALSE),
 (9,3,3,'medium',FALSE),
 (10,3,2,'medium',FALSE),
 (11,4,2,'high',FALSE),
 (12,4,3,'medium',FALSE),
 (13,5,3,'medium',FALSE),
 (14,5,1,'low',FALSE),
 (15,6,3,'low',FALSE),
 (16,6,1,'medium',FALSE),
 (17,6,NULL,'none',TRUE),
 (18,6,NULL,'none',TRUE),
 (19,6,NULL,'none',TRUE),
 (20,1,3,'low',FALSE),
 (21,1,3,'low',FALSE),
 (22,1,1,'low',FALSE),
 (23,4,2,'medium',FALSE),
 (24,2,3,'high',FALSE),
 (25,2,2,'high',FALSE),
 (26,2,1,'high',FALSE),
 (27,3,3,'medium',FALSE),
 (28,3,3,'low',FALSE),
 (29,4,3,'medium',FALSE),
 (30,1,1,'low',FALSE),
 (31,5,2,'medium',FALSE),
 (32,6,1,'medium',FALSE),
 (33,1,3,'medium',FALSE);

-- ---------- Photos SRCA shared (photo library, no field entry) ----------
-- Upload /photos/full/* to S3 under photos/full/ and /photos/thumb/* under photos/thumb/.
-- Only photos with no people show publicly until consent is recorded; 15 show children.
INSERT INTO photo (photo_id, entry_id, project_id, business_id, storage_key, original_file, caption, width_px, size_bytes, alt_text, shows_people, shows_children) VALUES
 (1,NULL,NULL,NULL,'photos/full/photo-01.webp','6bf1319f1b35ef26910892b068e6ba71.JPG','Children in their village',900,225312,
  'Three young children sitting together on the ground under banana trees, smiling',TRUE,TRUE),
 (2,NULL,1,NULL,'photos/full/photo-02.webp','C4C7A92C-47DB-4C67-891E-4F5F0E1718A2.JPG','Crew carrying a water tank up a hillside',675,133276,
  'A group of workers moving a large water tank up a steep, muddy slope beside a house on stilts',TRUE,FALSE),
 (3,NULL,1,NULL,'photos/full/photo-03.webp','Completed Sink.JPG','A completed washing sink',1200,179592,
  'A new concrete washing sink outside a home, with a young child standing nearby',TRUE,TRUE),
 (4,NULL,1,NULL,'photos/full/photo-04.webp','Corey & Janis - 1.JPG','Corey and Janis Lindley with a family at a new water tank',900,140918,
  'The founders standing with a large group of children and adults in front of a new water tank',TRUE,TRUE),
 (5,NULL,NULL,NULL,'photos/full/photo-05.webp','Corey & Janis - 2.jpeg','Corey and Janis Lindley with a community on the beach',1200,156464,
  'The founders with a large group of adults and children on a beach under a big tree',TRUE,TRUE),
 (6,NULL,2,NULL,'photos/full/photo-06.webp','EAC954C5-E11E-4F32-B4C2-547028389D7F.JPG','Beside a new water tank',900,147180,
  'Three adults standing next to a large tan water tank marked with the Church name',TRUE,FALSE),
 (7,NULL,NULL,NULL,'photos/full/photo-07.webp','EC204BE1-A513-4E1D-B9CA-C657BDBD2599.JPG','Visiting a village',1200,158768,
  'A group of villagers, including many children, standing on a path in front of a leaf-roofed house',TRUE,TRUE),
 (8,NULL,5,NULL,'photos/full/photo-08.webp','Education - 1.JPG','Children in class',1200,82424,
  'A classroom full of young students in green uniforms sitting at long tables',TRUE,TRUE),
 (9,NULL,5,NULL,'photos/full/photo-09.webp','Education - 2.JPG','Students welcoming visitors',1200,136722,
  'A large group of students in green uniforms gathered with visiting adults outside a school',TRUE,TRUE),
 (10,NULL,NULL,NULL,'photos/full/photo-10.webp','Field Officers.JPG','SRCA field officers',900,69708,
  'Two SRCA field officers in blue uniform shirts smiling on a veranda',TRUE,FALSE),
 (11,NULL,11,NULL,'photos/full/photo-11.webp','Home Construction.JPG','A new home under construction',900,164874,
  'Timber frame of a new raised house among banana trees',FALSE,FALSE),
 (12,NULL,11,NULL,'photos/full/photo-12.webp','Home Repair - After.JPG','Home repair: after',960,70924,
  'A repaired raised house with blue walls, a red veranda railing and a new roof',FALSE,FALSE),
 (13,NULL,11,NULL,'photos/full/photo-13.webp','Home Repair - Before.JPG','Home repair: before',1200,122636,
  'A small, badly damaged shelter made of rusted corrugated iron',FALSE,FALSE),
 (14,NULL,NULL,NULL,'photos/full/photo-14.webp','IMG_3438.JPG','On the boardwalk home',900,145958,
  'A girl carrying a toddler on her shoulders on a narrow wooden boardwalk through tall grass',TRUE,TRUE),
 (15,NULL,NULL,NULL,'photos/full/photo-15.webp','IMG_3522.JPG','A mother and her baby',900,192866,
  'A young woman holding a baby outside a home with laundry drying behind her',TRUE,TRUE),
 (16,NULL,NULL,NULL,'photos/full/photo-16.webp','IMG_8931.HEIC','Team members at the office',900,41604,
  'Three men smiling together in an office',TRUE,FALSE),
 (17,NULL,1,NULL,'photos/full/photo-17.webp','IMG_8950.HEIC','A finished WASH station',900,188716,
  'A tan water tank on a concrete-block base beside a new blue toilet and shower stall',FALSE,FALSE),
 (18,NULL,1,NULL,'photos/full/photo-18.webp','IMG_8953.HEIC','WASH construction crew',1200,164768,
  'A local building crew in hi-vis shirts posing in front of a newly installed water tank',TRUE,FALSE),
 (19,NULL,1,NULL,'photos/full/photo-19.webp','IMG_8955.HEIC','Crew at a completed tank',1200,157248,
  'Four men standing in front of a water tank on a block base',TRUE,FALSE),
 (20,NULL,1,NULL,'photos/full/photo-20.webp','IMG_8956.HEIC','Crew at a completed tank',1200,157112,
  'Four men standing in front of a water tank on a block base',TRUE,FALSE),
 (21,NULL,1,NULL,'photos/full/photo-21.webp','IMG_8957.HEIC','Preparing the site',900,292236,
  'Workers digging and mixing materials on a rocky building site',TRUE,FALSE),
 (22,NULL,1,NULL,'photos/full/photo-22.webp','IMG_8962.HEIC','Pouring concrete',900,235596,
  'Volunteers and local workers spreading wet concrete for a foundation',TRUE,FALSE),
 (23,NULL,1,NULL,'photos/full/photo-23.webp','IMG_8968.HEIC','Laying blocks',900,243906,
  'Workers laying concrete blocks for the base of a WASH station',TRUE,FALSE),
 (24,NULL,NULL,NULL,'photos/full/photo-24.webp','IMG_8999.HEIC','Partners meeting in Honiara',900,81860,
  'Two men in white shirts and ties standing together in front of a window',TRUE,FALSE),
 (25,NULL,1,NULL,'photos/full/photo-25.webp','New Bathroom.HEIC','A new bathroom',900,92920,
  'Inside a new bathroom with a toilet, a shower head and a louvered window',FALSE,FALSE),
 (26,NULL,NULL,NULL,'photos/full/photo-26.webp','Office Team.HEIC','The Honiara office team',1200,144886,
  'About fifteen SRCA staff members posing together in an office',TRUE,FALSE),
 (27,NULL,13,NULL,'photos/full/photo-27.webp','Small business classes.JPG','Small business class',1200,90020,
  'Women seated around a table during a small business class',TRUE,FALSE),
 (28,NULL,1,NULL,'photos/full/photo-28.webp','WASH Station.JPG','A completed WASH station',900,141164,
  'A large blue water tank with a concrete sink in front of a green raised house, three adults beside it',TRUE,FALSE),
 (29,NULL,1,NULL,'photos/full/photo-29.webp','Water Tank - 1.JPG','Water tank installation team',900,110082,
  'A crew in orange and yellow work shirts standing in front of a new water tank',TRUE,FALSE),
 (30,NULL,2,NULL,'photos/full/photo-30.webp','Water Tank - 2.JPG','A family with their new water tank',900,206232,
  'Children and two women standing in front of a large blue water tank',TRUE,TRUE),
 (31,NULL,3,NULL,'photos/full/photo-31.webp','Water Tank - 3.JPG','New water tank and sink',1200,122200,
  'Two women standing beside a tan water tank with a concrete sink next to it',TRUE,FALSE),
 (32,NULL,NULL,NULL,'photos/full/photo-32.webp','att.DQdi3pe_p8W6gxQPFwomdEwxqVSwQiOAdD2iTKS-wRw.JPG','Washing day',900,198552,
  'A woman standing near her home with buckets of washing in front of her',TRUE,FALSE),
 (33,NULL,11,NULL,'photos/full/photo-33.webp','att.Ljwb4zSTZG9ITpHHUqe4dTI8ORyU1WRVUFcnx-LotY8.JPG','At home',900,169138,
  'An older woman sitting on the porch of a wooden house with two dogs resting nearby',TRUE,FALSE),
 (34,NULL,NULL,NULL,'photos/full/photo-34.webp','att.Pe-TiqEf6PSYzOUjXaol_YMMEWfH148h8-Y6xZ4RAbI.JPG','Children by the shore',900,102824,
  'Children sitting on a pebble beach beside a small boat',TRUE,TRUE),
 (35,NULL,NULL,NULL,'photos/full/photo-35.webp','att.UiJVnUxLEF1zL5r02HqUHISaymgTZj9rLZjY2UYJNfM.JPG','A coastal village',1200,150252,
  'Houses on stilts and a wooden jetty along calm water, with thick forest behind',FALSE,FALSE),
 (36,NULL,NULL,NULL,'photos/full/photo-36.webp','att.WLOJMS-eQR1XUAz_jufJBEx9vQPhBPklcABpA8gPAac.JPG','Community member',904,251776,
  'A smiling woman standing beside red flowering bushes',TRUE,FALSE),
 (37,NULL,NULL,NULL,'photos/full/photo-37.webp','att.arrakRFO3xe0sl_c6SS050AvA3h2XmZ7zlnOuARcAjo.JPG','Carrying water',900,183654,
  'Two girls standing outside a home holding water containers',TRUE,TRUE),
 (38,NULL,NULL,NULL,'photos/full/photo-38.webp','att.hgLHD1X2jdIqIZ87TTlMCKlTbfPZACWyhevqGyEn0sw.JPG','On the rocky beach',900,132036,
  'Children standing on a rocky beach, one holding a wooden board',TRUE,TRUE),
 (39,NULL,NULL,NULL,'photos/full/photo-39.webp','att.iLcC8GGghAuheXWSBV8y3xzZ2Ked4H8kK4pJc6gYrc0.JPEG','Climbing a tree',900,240164,
  'Two children climbing a tree beside a dirt road',TRUE,TRUE),
 (40,NULL,11,NULL,'photos/full/photo-40.webp','att.o73oGpBNkwalmL7cXyiRgREhMrw4HA92C1igotfdAQ8.JPG','A home being rebuilt',900,141068,
  'A woman standing inside the timber frame of a home under repair',TRUE,FALSE),
 (41,NULL,NULL,NULL,'photos/full/photo-41.webp','att.tUupgdY_z2UhWc_NnBtbDeDVCG1vCLE3AU0N2ZdARxk.JPG','Children on the beach',1200,100720,
  'A group of young children sitting on a dark sand beach',TRUE,TRUE);

-- ---------- Board and leadership (Founders Bio) ----------
INSERT INTO leader (full_name, title, bio, photo_id, sort_order) VALUES
 ('Corey Lindley','Co-founder',
  'Corey and Janis Lindley founded and continue to fund SRCA to address the humanitarian needs they observed while living in the Solomon Islands on an 18-month mission for The Church of Jesus Christ of Latter-day Saints. Corey built his career scaling billion-dollar wellness businesses, serving as CFO of Nu Skin Enterprises and as CFO and CEO of doTERRA International.',
  4, 1),
 ('Janis Lindley','Co-founder',
  'Janis previously founded and supports several charities, including Bridle Up Hope Mapleton, an equine therapy non-profit that pairs time with horses with the principles of The 7 Habits to create life-changing experiences for girls and women. Corey and Janis have 8 children and 31 grandchildren.',
  4, 2);

-- ---------- CRM history ----------
INSERT INTO crm_note (contact_id, staff_id, note_text, created_at) VALUES
 (6, 1,'Call held; they want outcomes data and governance documents before the January cycle.','2026-11-04 11:00-07'),
 (6, 2,'Sent Company Profile; annual report to follow once finished.','2026-11-06 09:30-07'),
 (11,1,'Shipping quote to Honiara requested; may combine with Church container.','2026-11-10 14:00-07'),
 (23,1,'Planning meeting with World Vision set for mid-December in Honiara.','2026-11-05 10:00+11'),
 (24,1,'Q4 impact report due Dec 15; numbers come from v_headline_results.','2026-11-20 11:15-07'),
 (20,2,'Same person wrote twice (11/12 and 11/24); matched to one contact by email.','2026-11-24 09:00-07');

INSERT INTO contact_status_history (contact_id, status_id, changed_by, changed_at) VALUES
 (6,1,NULL,'2026-11-03 09:00-07'),(6,2,1,'2026-11-03 15:30-07'),(6,3,1,'2026-11-04 11:00-07'),
 (24,1,NULL,'2026-11-20 09:15-07'),(24,4,1,'2026-11-20 11:00-07'),
 (20,1,NULL,'2026-11-12 07:50-07'),(20,2,2,'2026-11-13 09:00-07'),
 (17,1,NULL,'2026-11-09 03:12+03'),(17,5,1,'2026-11-09 09:00-07');

-- What the AI suggested vs. what staff chose (accuracy logging)
INSERT INTO ai_triage (inquiry_id, suggested_type_id, suggested_pillar_id, suggested_owner_id, suggested_value, spam_score, draft_reply, model_name, was_overridden, overridden_by, created_at) VALUES
 (28,3,3,2,'medium',0.02,'Hi Olivia,' || chr(10) || chr(10) || 'Thank you for thinking of SRCA for your AIS chapter''s winter service project. An inventory tracker for our farming pilot is the kind of practical help that could make a real difference to the team running it. A staff member will follow up with you about what the farm needs and how student projects work with us, including our university project board.' || chr(10) || chr(10) || 'Warm regards,' || chr(10) || 'The SRCA team','claude-haiku', TRUE, 1, now() - interval '1 day'),
 (2, 1,2,1,'medium',0.01,'Hi David,' || chr(10) || chr(10) || 'Thank you for your interest in funding clean water for families in the Solomon Islands. A WASH station gives a family a water tank, toilet, shower and washing sink at home. A staff member will follow up with you about the current cost of a full station and how we report back to donors once a station is built.' || chr(10) || chr(10) || 'Warm regards,' || chr(10) || 'The SRCA team','claude-haiku', FALSE, NULL, '2026-11-04 09:00-07');

-- ---------- Site pages (drafts -> published, with version history) ----------
INSERT INTO page (slug, title) VALUES ('home','Home'),('about','About'),('accountability','Accountability'),
 ('our-work','Our work'),('our-work/education','Education'),('our-work/basic-needs','Basic human needs'),
 ('our-work/job-creation','Job creation'),('businesses','Our businesses'),('impact','Impact map'),
 ('get-involved','Get involved'),('contact','Contact'),('university-projects','University project board');
INSERT INTO page_version (page_id, version_number, body_markdown, status, created_by, created_at, published_by, published_at) VALUES
 (1,1,'# Uplifting families in the Solomon Islands','published',2, now() - interval '6 days',1, now() - interval '5 days'),
 (1,2,'# Uplifting families in the Solomon Islands with dignity, faith and self-reliance','draft',2, now() - interval '1 day',NULL,NULL),
 (2,1,'# Rising Together, Caring Forever','published',2, now() - interval '6 days',1, now() - interval '5 days');

-- ---------- University project board ----------
INSERT INTO university_problem (pillar_id, title, description, budget_usd) VALUES
 (3,'Poultry demand forecasting','Help the farming pilot plan day-old chick orders; one supplier imports all chicks.', 1500),
 (1,'Offline lesson library','Low-data study materials for Form 1-7 students.', 2000);

INSERT INTO rubric_criterion (criterion_name, max_points) VALUES
 ('Fit with SRCA needs',10),('Feasibility',10),('Team capability',5),('Sustainability after handoff',5);

INSERT INTO team_application (problem_id, contact_id, team_name, proposal, status) VALUES
 (1,27,'BYU AIS Service Team','Build a forecast in a shared spreadsheet the farm team can update.','scoring');

INSERT INTO application_score VALUES (1,1,1,9),(1,2,1,7),(1,3,1,4),(1,4,1,4),(1,1,2,8),(1,2,2,8),(1,3,2,5),(1,4,2,3);

INSERT INTO milestone (application_id, title, due_date, funding_usd) VALUES
 (1,'Data collected and cleaned','2027-02-01',500),
 (1,'Forecast delivered and staff trained','2027-04-01',1000);

-- ---------- Audit log ----------
INSERT INTO audit_log (staff_id, action, table_name, record_id, details, created_at) VALUES
 (2,'approve','field_entry',1,'{"from":"pending","to":"approved"}','2026-11-02 15:15-07'),
 (2,'reject','field_entry',18,'{"from":"pending","to":"rejected","reason":"duplicate"}','2026-11-08 16:05-07'),
 (1,'export','contact',NULL,'{"format":"csv","rows":32}','2026-11-20 14:00-07');

-- ---------- Accountability documents ----------
-- Company Profile is SRCA's real PDF (upload it to S3). The other two are
-- placeholders kept unpublished until SRCA provides the real files.
INSERT INTO document (doc_type, title, doc_year, storage_key, size_bytes, is_published, uploaded_by, uploaded_at) VALUES
 ('governance','Company Profile',2026,'documents/srca-company-profile.pdf', 292574, TRUE, 1, '2026-12-01 10:00-07'),
 ('annual_report','Annual Report',2025,'documents/2025-annual-report.pdf', 77027, TRUE, 1, '2026-11-02 10:00-07'),       -- SAMPLE PDF (invented figures)
 ('financial','Budget summary',2026,'documents/2026-budget-summary.pdf', 76683, TRUE, 2, '2026-11-25 16:20-07');           -- SAMPLE PDF (invented figures)

-- SAMPLE spending figures for the demo (SBD). Replace with SRCA's real totals before launch.
INSERT INTO spending (fiscal_year, category, pillar_id, amount_sbd, as_of_date, is_published, entered_by, entered_at) VALUES
 (2025,'program',     1, 182000.00, '2025-12-31', TRUE, 1, '2026-01-15 10:00-07'),
 (2025,'program',     2, 214000.00, '2025-12-31', TRUE, 1, '2026-01-15 10:00-07'),
 (2025,'program',     3,  96000.00, '2025-12-31', TRUE, 1, '2026-01-15 10:00-07'),
 (2025,'operations', NULL, 38000.00, '2025-12-31', TRUE, 1, '2026-01-15 10:00-07'),
 (2026,'program',     1, 241000.00, '2026-10-31', TRUE, 1, '2026-11-05 10:00-07'),
 (2026,'program',     2, 263000.00, '2026-10-31', TRUE, 1, '2026-11-05 10:00-07'),
 (2026,'program',     3, 158000.00, '2026-10-31', TRUE, 1, '2026-11-05 10:00-07'),
 (2026,'operations', NULL, 44000.00, '2026-10-31', TRUE, 1, '2026-11-05 10:00-07'),
 (2026,'fundraising',NULL,  6000.00, '2026-10-31', FALSE, 2, '2026-11-25 16:20-07');  -- draft: not shown publicly

-- ---------- AI donor update draft; each figure points to its source entries ----------
INSERT INTO donor_update (title, period_start, period_end, draft_body, model_name, status, created_by, created_at) VALUES
 ('October-November 2026 update','2026-10-01','2026-11-30',
  -- {{fig:N}} = donor_update_figure N; the admin page shows its value linked to its source entries
  'Thank you for standing with families in the Solomon Islands. This year SRCA kept {{fig:1}} children and youth in school, and our crews have now built {{fig:2}} WASH stations at members'' homes.' || chr(10) || chr(10) ||
  'Our farming pilot sold its first batch of chickens at Honiara Central Market, earning {{fig:3}} in its first month.',
  'claude-haiku','draft',2,'2026-11-30 15:00-07');
INSERT INTO donor_update_figure (donor_update_id, figure_label, figure_value) VALUES
 (1,'Children and youth kept in school',977),
 (1,'WASH stations built',105),
 (1,'Farming pilot October revenue (SBD)',6200);
INSERT INTO donor_update_source (figure_id, entry_id) VALUES
 (1,5),(1,6),(1,7),(2,1),(2,2),(2,3),(2,4),(3,14);

-- ---------- Keep auto-numbering in step with the explicit IDs above ----------
DO $$
DECLARE t TEXT; c TEXT;
BEGIN
  FOR t, c IN VALUES ('program','program_id'), ('project','project_id'), ('business','business_id'),
                     ('field_entry','entry_id'), ('organization','organization_id'), ('contact','contact_id'),
                     ('inquiry','inquiry_id'), ('photo','photo_id'), ('consent','consent_id')
  LOOP
    EXECUTE format('SELECT setval(pg_get_serial_sequence(%L,%L), (SELECT MAX(%I) FROM srca.%I))',
                   'srca.' || t, c, c, t);
  END LOOP;
END $$;
