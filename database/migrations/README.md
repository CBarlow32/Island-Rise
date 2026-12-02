# Database migrations

`database/srca_schema.sql` **wipes and rebuilds** the whole `srca` schema. Use it for a brand-new database.

A **migration** brings an existing database up to date **without wiping it**, so the data you already have
(test inquiries, staff logins, field entries) stays. Always use migrations for the **AWS database**.

## Updating your database

| Your situation | What to run |
|---|---|
| New database, or you don't mind losing your data | `srca_schema.sql` only (it already includes every migration) |
| You want to keep your data | Each migration in this folder that you haven't run yet, in number order |
| AWS database | Back it up first, then run the new migrations. Coordinate with the team, one person runs them. |

In pgAdmin: right-click your `srca` database → **Query Tool** → check the top bar says `srca` → open the file → **F5**.
Every migration here is safe to run twice.

## Changing the database (for whoever changes it)

Every database change goes in **two places, in the same pull request**:

1. **`srca_schema.sql`**: edit it so a fresh rebuild includes your change.
2. **A new migration file** here: the next number, e.g. `002_short_description.sql`, containing only the change
   (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, `INSERT ... ON CONFLICT DO NOTHING`),
   wrapped in `BEGIN; ... COMMIT;`.

Test both before opening the pull request: rebuild one database from `srca_schema.sql`, and run your migration on an
older database. The results should match.

## Migrations

| File | What it does | From |
|---|---|---|
| `001_accountability_spending_and_documents.sql` | Adds the `spending` table with sample rows; publishes the two sample report PDFs | PR #32, PR #34 |
| `002_story_photo_management.sql` | Adds consent details, individual withdrawal, photo drafts, and consent-count checks | Story and photo management |
| `003_university_reviews.sql` | Tracks milestone report reviews and the staff member recording a funding release | University reviewer workflow |
| `004_university_inquiry_links.sql` | Links university applications to their CRM inquiry and matches verifiable earlier submissions | University inquiry integration |
