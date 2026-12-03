-- Additive migration. Existing Markdown versions and publishing states are preserved.
-- No version is published and no existing public page is changed by this migration.
-- Page versions now store each field as JSON, and remember which version a
-- restored draft came from.
ALTER TABLE srca.page_version ADD COLUMN IF NOT EXISTS content_json JSONB;
ALTER TABLE srca.page_version ADD COLUMN IF NOT EXISTS restored_from_version_id INT REFERENCES srca.page_version(page_version_id) ON DELETE SET NULL;

-- One row per editable public page.
INSERT INTO srca.page (slug, title) VALUES
 ('home', 'Home'), ('about', 'About'), ('accountability', 'Accountability'),
 ('our-work', 'Our work'), ('our-work/education', 'Education'),
 ('our-work/basic-needs', 'Basic human needs'), ('our-work/job-creation', 'Job creation'),
 ('businesses', 'Our businesses'), ('impact', 'Impact map'),
 ('get-involved', 'Get involved'), ('contact', 'Contact'),
 ('university-projects', 'University project board')
ON CONFLICT (slug) DO NOTHING;
