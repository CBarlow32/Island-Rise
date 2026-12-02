-- OKR KR1 tracking: time to record a visit + sync success rate.
-- Additive. Back up first, then run once on an existing srca database.
-- Safe to re-run. Adds no sample data.
BEGIN;

ALTER TABLE srca.field_entry ADD COLUMN IF NOT EXISTS form_started_at TIMESTAMPTZ;
ALTER TABLE srca.field_entry DROP CONSTRAINT IF EXISTS field_entry_form_started_check;
ALTER TABLE srca.field_entry ADD CONSTRAINT field_entry_form_started_check CHECK (form_started_at IS NULL OR form_started_at <= recorded_at);

CREATE TABLE IF NOT EXISTS srca.sync_event (
    sync_event_id BIGSERIAL   PRIMARY KEY,
    client_uuid   UUID        NOT NULL,
    entry_id      INT         REFERENCES srca.field_entry(entry_id) ON DELETE SET NULL,
    outcome       VARCHAR(12) NOT NULL
                  CHECK (outcome IN ('accepted','duplicate','conflict','invalid','error')),
    staff_id      INT         REFERENCES srca.staff_user(staff_id),
    detail        VARCHAR(200),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sync_event_uuid ON srca.sync_event(client_uuid);
CREATE INDEX IF NOT EXISTS idx_sync_event_created ON srca.sync_event(created_at);

COMMIT;
