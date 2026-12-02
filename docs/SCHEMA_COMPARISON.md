# Connected database comparison

Checked December 1, 2026 against the database configured in the app's `.env`. No migration was applied. The target may differ in another environment or after later changes.

## Result

The current `srca` database matches the schema-only part of `srca_schema.sql` for tables and views, column types, lengths, precision, nullability and defaults, check/primary/unique/foreign-key constraints, non-constraint indexes, and view definitions. There are no extra tables/views, columns, user triggers, routines, or row-security policies in `srca`. The checks found no unvalidated constraints, invalid indexes, or owned serial sequences whose next value could collide with an existing maximum ID.

The required roles, five CRM statuses, pillar slugs, and inquiry types are present. No minor-consent record has a blank guardian name. These checks did not compare every seed row or determine whether existing records are correct, complete, or safe to publish. In particular, linked consent records do not prove that consent exists for every person in a photo.

All five staff records lack an MFA secret; none is currently configured for MFA. This is an account-provisioning issue rather than a missing database column. Configure accounts individually as described in `../ADMIN_SETUP.md`; do not use sample password hashes as credentials.

`scripts/migrations/admin_migration.sql` was run only inside a transaction that was rolled back. It completed and its photo view matched the current definition. The columns it adds already exist, so there is no reason to run it on this database. It is retained for review on older databases; its `CREATE OR REPLACE VIEW` can overwrite later changes and its scope does not include every possible old-schema difference.

## How the checks work

From the project directory, run:

```powershell
node scripts/compare-schema.js
node scripts/check-database.js
```

The comparison creates a uniquely named reference schema from the DDL portion of `database/srca_schema.sql` in a transaction, compares PostgreSQL catalog definitions, and rolls back the transaction. It never executes the script's `DROP SCHEMA`, seed data, or sequence-reset block. It requires permission to create a temporary schema in the target database and catalog access; a failure means the comparison did not complete. The second command checks selected lookup values, counts, constraint/index validity and serial sequences, then rehearses `scripts/migrations/admin_migration.sql` in a transaction that is rolled back. Neither command commits changes.

The original comparison required no reconciliation migration. Later, `scripts/migrations/inquiry_followup_migration.sql` added related contacts and a notification queue, and `scripts/migrations/page_publishing_migration.sql` added managed page content and restoration metadata to the connected local database. The updated schema was compared again and matches. Email delivery still requires provider configuration; field sync, editing of the remaining hard-coded page sections, and per-item consent management remain incomplete. Matching the checked-in schema does not mean those workflows are complete.
