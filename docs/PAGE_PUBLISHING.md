# Public page publishing

## Staff workflow

Open **Site management**, choose a public page, change its headline, introduction or optional text section, and save a draft. Text is plain text and is escaped on output; blank lines separate paragraphs. The remainder of the existing page remains in its template. Results, businesses, maps, forms and consent-controlled stories continue to use their existing data sources.

Use **Preview** on a saved version to see it in the public layout with current dynamic data. Previews require staff login, are not cached or indexed, and disable the inquiry forms. Saving a draft does not change the public page. An editor or admin can publish a draft; viewers can inspect and preview but cannot save, publish, or restore. Publishing archives the prior published version. On the first managed publication, the built-in copy is captured as an archived version so it can be restored later.

To restore a previous managed version, choose **Restore as draft**, preview the new draft, then publish it. History is not overwritten. **Restore original page copy as draft** uses the built-in copy from the currently deployed code; use the archived snapshot when you need the exact original that was present at the first publication. The audit log records who created, restored or published a version. Previews reflect current dynamic data, not a historical snapshot of results or businesses.

Older `body_markdown` versions created before this workflow are preserved for reference. They were never connected to the existing public templates, and cannot be published or restored by this editor; staff may copy relevant text into a new draft. The site's default copy stays live until someone explicitly publishes a managed draft.

## Scope and deployment

The editor covers the headline, introduction and one optional plain-text section for Home, About, Accountability, Our work, the three pillar pages, Businesses, Impact, Get involved, Contact and University projects. It does not yet edit other template copy, restructure layouts, manage images, edit business profiles, or publish stories. Results remain derived from approved reports.

`scripts/migrations/page_publishing_migration.sql` was applied to the connected local database on December 1, 2026. It adds nullable content and restoration fields and registers supported pages, without altering existing versions or publishing content. Apply it to each other environment before deploying the updated application. Do not run `database/srca_schema.sql` against an existing database; it rebuilds the schema. Once deployed, restart the Node process. A database outage falls back to built-in page copy, consistent with the public site's existing fallback behavior.

`npm run test:admin` exercises page drafts, preview access and escaping, publish, restore, roles, CSRF and the existing inquiry controls in an isolated schema that is rolled back. A separate local session-store test creates and removes a disposable session.
