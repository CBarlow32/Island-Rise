# Inquiry follow-up

## Database and deployment

The additive `scripts/migrations/inquiry_followup_migration.sql` creates `contact_relationship` and `email_outbox` without changing historical inquiries or sending email. It was applied to the connected local database on December 1, 2026; apply it separately to each other target database before deploying the updated app. Do not run the destructive `database/srca_schema.sql` on an existing database. The migration is repeatable for this schema, but `IF NOT EXISTS` does not repair an incompatible existing table: compare that target first.

New inquiry saves, contact matching, owner assignment and outgoing-message creation happen in one database transaction. An existing eligible owner is retained. Otherwise an active, MFA-enrolled admin or editor with the fewest open contacts is chosen; seeded example addresses are excluded. If nobody is eligible, the inquiry remains unassigned and the dashboard links to it. Staff can change the owner; pending notices for the old owner are cancelled and notices for unanswered, non-spam inquiries are queued for the new owner. A notice already being transmitted cannot always be recalled.

Staff can update contact details, link existing contacts by email or create additional contacts, and record a staff response. Acknowledgment emails do not mark an inquiry as answered. The overdue view counts weekdays after submission and flags inquiries after more than five business days; it uses the database timezone and does not account for holidays. The inquiry form has a honeypot and a per-process rate limiter; use a shared rate-limit store if running multiple app instances.

## Email delivery

Delivery is disabled by default. The app stores new acknowledgment and owner-notification jobs even while SMTP is unconfigured. Open **Email activity** from the admin dashboard to inspect pending, failed, sent and cancelled messages. Staff can cancel pending messages or retry failures. Only after reviewing the queue and configuring a provider should `EMAIL_ENABLED=true` be set and the app restarted. The worker runs in the app process, so delivery requires at least one app instance to be running; `FOR UPDATE SKIP LOCKED` and a five-minute lease coordinate multiple workers. Successful SMTP acceptance does not guarantee delivery to the recipient's inbox.

Configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `EMAIL_FROM`, and optionally `EMAIL_REPLY_TO` and `PUBLIC_BASE_URL`; see `.env.example` and `SES_TEAM_HANDOFF.md`. Port 587 uses STARTTLS, while 465 uses direct TLS. `PUBLIC_BASE_URL` must be HTTPS to include a staff portal link. Failure handling retries transient errors up to five times, then marks the job failed for staff review. The worker does not log message bodies or credentials. SMTP can accept a message before a connection fails, so retrying may occasionally duplicate a message. Inbound replies and provider bounce or complaint events are not integrated into the CRM; monitor the configured reply inbox and SES separately.

For validation, `npm run test:inquiry` exercises assignment, repeat submitters, the outbox with a fake transport, and overdue flags in a rolled-back temporary PostgreSQL schema. `npm run test:admin` checks CRM permissions and the PostgreSQL session store. The tests never send email. No real delivery can be verified until SES is configured.
