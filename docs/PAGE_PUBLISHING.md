# Site management

Open **Staff portal → Site management** and select a public page, pillar result, spending entry, business profile, or story. Editors and admins can save drafts, preview them, publish a specific version, and restore an earlier version as a new draft. Viewers can read the history and preview saved versions. Field accounts use the field application.

## Public pages

Select **Edit in page layout** to work in the visitor’s layout. Select outlined text or choose a field from the keyboard-accessible menu. **Apply to page** updates the working view. **Save draft** records a private version. The section form in the editor also supports editing conditional sections that are currently hidden, such as the university board’s empty state.

The 12 managed pages include the home page, About, Accountability, Our work, each pillar, Businesses, Impact, Get involved, Contact and University projects. Text fields follow each page’s existing sections. Metrics, navigation destinations, forms and media have their own data sources. Page drafts and previews use the current public data. The inquiry form is disabled in both editing and preview mode.

## Results, businesses and stories

- **Results** lets staff explain a pillar’s verified totals. Published commentary appears on the pillar page and its card under Our work. Counts and reporting dates still come from approved field reports.
- **Spending** lists existing entries by year and category. Edit the amount in SBD and reporting date, save a draft, then publish it to update Accountability. Version history preserves the original amount and each publication. Year and category identify the entry. Publishing recalculates the public totals and percentages.
- **Business profiles** have a public name and description. The business directory, cards and impact map use the published profile where they display those fields. Field staff continue to use the operational business record. Closed businesses are excluded from public listings.
- **Stories** can be created from Stories & consent with a linked field report and consent record. Their title, body, report and consent can be edited in drafts. The publisher checks the linked report and consent again at publication. Public pillar pages show published stories with an approved report and active consent, including guardian consent for a child. Withdrawing consent in **Stories & consent** removes the story from public display. Withdrawing an individual story hides that item while retaining its publication and consent history. Restore item immediately returns its previously published content when consent and report approval are still valid.

- **Photos** can be uploaded as JPG, PNG or WebP up to 10 MB. The app removes metadata, resizes to at most 800 pixels per side, and converts to WebP under 300 KB. Drafts include a caption, accessible description, placement, person counts and consent links. Publication requires consent for each person, including guardian consent for each child. Individual withdrawal and immediate restoration use the same eligibility checks. Legacy photos without person counts require those counts when editing and publishing.
- **Consent records** store the person, guardian where applicable, date, method, optional reference and staff note. Record fresh consent after a withdrawal. Use Refresh consent list to load a newly recorded consent without losing draft text.

## History and storage

The editor starts with the newest managed draft or publication. It keeps each saved version, its author, its publisher and any restoration source. The first publication captures the original copy for later restoration. Publishing archives the previous publication. **Restore as draft** puts the old content through the same review process. Legacy Markdown versions remain readable in history.

Photos are stored in the private `storage/field-photos` directory, configurable through `PHOTO_STORAGE_DIR`. Configure persistent shared storage for deployments that replace containers or run multiple instances. New uploads are served through a public eligibility check on each image request. Existing remote library photos continue to use `MEDIA_BASE_URL`.

All content types use the existing `srca.page` and `srca.page_version` tables. Record-specific histories are keyed by the content type and existing record ID and start with the first saved draft. Publishing a story, photo or spending entry updates its public row in the same transaction. Audit entries record saves, restores and publications.

Apply `database/migrations/002_story_photo_management.sql` after backing up an existing database. It preserves existing media and consent values while adding the management fields and eligibility checks. For an older installation, apply `scripts/migrations/page_publishing_migration.sql`. Restart the application to load the updated routes and styles. Run `npm run test:admin` for the publishing and access-control integration checks.
