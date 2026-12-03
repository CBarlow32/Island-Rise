# SR&C web platform

One Node.js app that runs everything for Solomon Rise & Care (SR&C):

| Part | URL | Who uses it |
|---|---|---|
| Public website | `/` | Donors, funders, universities, partners |
| Staff admin site | `/admin` | SR&C staff (admin, editor, viewer roles) |
| Field app (offline-first PWA) | `/field` (sync API at `/api/field`) | Field officers in the Solomon Islands (field role, plus admins and editors) |

Live site: <https://solomonrise.2-08.is404.net>

> Code, database and file names use `srca` (schema `srca`, repo `SRCA`). All visible text says **SR&C**. Keep it that way.

If something is broken on the live site, go to **[RUNBOOK.md](RUNBOOK.md)**. Staff instructions are in the admin guide.

---

## How it fits together

```
Field app (phone, offline) ──sync──► /api/field ──► field entries (pending)
                                                        │
                                      Admin review ─────┘ approve / reject
                                                        │
Public site ◄── results, impact map, stories ◄── approved entries + published content
Inquiry form ──► CRM (contacts, owners, statuses) ──► email outbox ──► Amazon SES
                     └──► AI triage suggestion (Anthropic) — staff can override
```

The rule behind the design: **public results are calculated from approved field entries**, never typed into a page. Every headline number shows an as-of date.

### Stack

- **Node.js + Express 5**, server-rendered **EJS** pages (they work on cheap phones with JavaScript off)
- **PostgreSQL** through **Knex** (parameterized queries). One pool, max 5 connections per server
- **Sessions** in PostgreSQL (`connect-pg-simple`); passwords with **bcrypt**; **TOTP MFA** (`otplib`) with secrets encrypted by `MFA_ENCRYPTION_KEY`
- **Helmet** security headers (CSP, HSTS, no framing) on every page; `compression`; `express-rate-limit` on forms and login
- **sharp** resizes uploaded photos to WebP ≤ 800 px and ≤ 300 KB, metadata removed
- **Amazon S3** (private bucket) for photos in production; local `storage/` folder in development
- **Nodemailer → Amazon SES SMTP** for auto-replies, staff alerts and donor newsletters
- **Anthropic API** (`claude-haiku-5-5`) for inquiry triage and donor update drafts. Optional: the site works with AI off
- **open.er-api.com** for the USD↔SBD exchange rate (cached 12 h, 3 s timeout)

### Hosting (AWS)

- **Elastic Beanstalk** (Node.js platform) behind an Application Load Balancer, HTTP→HTTPS redirect, custom domain
- **RDS PostgreSQL** in private subnets; connection over TLS (`DB_SSL=true`, CA bundle in `database/certs/global-bundle.pem`)
- Secrets (DB password, session/MFA keys, SMTP, Anthropic key) in **Secrets Manager**, passed to the app as Beanstalk environment properties
- VPC `10.20.0.0/16` defined in [infrastructure/vpc-cloudformation.yaml](infrastructure/vpc-cloudformation.yaml): 2 public + 2 private subnets across 2 AZs, S3 gateway endpoint, security groups ALB (80/443 from internet) → app (80 from ALB only) → DB (5432 from app only)
- Database roles in [database/production_permissions.sql](database/production_permissions.sql): `srca_owner` (owns tables, no login), `srca_app` (the app's login, read/write data only), `srca_readonly` (public result views only)

---

## Project layout

| Path | What's in it |
|---|---|
| `index.js` | Starts the server; security headers, field app routes, `/health`, `/health/ready` |
| `db.js` | The shared database connection |
| `routes/` | `public.js` (public pages + inquiry form), `admin.js`, `staff.js` (accounts, invite links), `field.js` (sync API), `media.js` (consent-checked photos), `site.js`, `university-review.js`, `audit-log.js` |
| `services/` | Business logic: `inquiries`, `ai-triage`, `donor-update`, `newsletter`, `email-outbox`, `photo-storage`, `field-entry-review`, `page-content`, `staff-auth`, `admin-security`, `okr`, `exchange-rate`… |
| `views/` | EJS templates: `public/`, `admin/`, `field/` |
| `public/` | Static files. `public/field/` holds the PWA (`service-worker.js`, `offline-db.js`, `manifest.json`) |
| `data/` | Page section text (`page-sections.json`) and impact map places (`places.js`) |
| `database/srca_schema.sql` | Full schema + seed data. **Drops and rebuilds the `srca` schema** |
| `database/migrations/`, `scripts/migrations/` | Upgrades for an existing database (safe to re-run) |
| `scripts/` | Admin and database tools (see below) |
| `tests/` | Integration tests (`node --test`) |
| `docs/` | Email/SES setup, AI notes, page publishing, inquiry follow-up, ERD |
| `infrastructure/` | CloudFormation for the VPC |
| `SRCA-Brand-Kit/` | Logo files and brand guide |

---

## Run it locally

**You need:** Node.js 20 or newer, PostgreSQL 15 or newer, Git.

1. **Get the code**
   ```bash
   git clone https://github.com/CBarlow32/SRCA.git
   cd SRCA
   npm install
   ```
2. **Create the database** (this wipes any existing `srca` schema in that database)
   ```bash
   createdb srca
   psql -d srca -f database/srca_schema.sql
   ```
3. **Configure** — copy `.env.example` to `.env` and fill in the `DB_*` values. Then create the admin secrets without printing them:
   ```bash
   node scripts/configure-admin.js
   ```
4. **Start**
   ```bash
   npm start
   ```
   Open <http://localhost:3000>. Port busy? Set `PORT=3001` (PowerShell: `$env:PORT = 3001`).
5. **Create your staff login** (password and authenticator code are typed hidden):
   ```bash
   node scripts/provision-admin.js --create you@example.org admin "First" "Last"
   ```
   Sign in at <http://localhost:3000/admin>. After that, invite other staff from **Admin → Staff accounts** (one-time setup links, valid 72 hours). Never use the sample password hashes from the seed data.

Check it's working: `/health` → `{"status":"healthy"}`, `/health/ready` → `{"status":"ready","database":"connected"}`.

Local defaults: email stays off (messages wait in **Admin → Email activity**), photos go to `storage/`, AI is off unless `ANTHROPIC_API_KEY` is set. To test the PWA offline, use Chrome DevTools → Network → Offline on `localhost`.

---

## Environment variables

Locally they go in `.env` (git-ignored). On AWS they are **Beanstalk → Configuration → Updates, monitoring, and logging → Environment properties**; 🔒 values come from Secrets Manager.

| Variable | Required | Purpose |
|---|---|---|
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` 🔒 | Yes | PostgreSQL connection. On AWS, `DB_USER` is `srca_app` |
| `DB_SSL` | AWS | `true` on RDS (verifies the Amazon certificate) |
| `ADMIN_SESSION_SECRET` 🔒 | Yes for admin | Signs staff session cookies. Random, long |
| `MFA_ENCRYPTION_KEY` 🔒 | Yes for admin | 64 hex characters. Encrypts authenticator secrets. **Losing it means every staff member re-enrolls MFA** — back it up |
| `NODE_ENV` | AWS | `production` |
| `TRUST_PROXY` | — | `true` (default) behind the load balancer; `false` with no proxy |
| `PUBLIC_BASE_URL` | For email | `https://solomonrise.2-08.is404.net`. Needed for staff links and newsletter unsubscribe links |
| `EMAIL_ENABLED` | — | `true` to send. Off by default; emails queue safely |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER` 🔒, `SMTP_PASSWORD` 🔒 | If email on | SES SMTP endpoint (587 = STARTTLS, 465 = TLS) and SMTP credentials |
| `EMAIL_FROM`, `EMAIL_REPLY_TO` | If email on | Verified SR&C-domain sender; monitored reply inbox |
| `INQUIRY_NOTIFICATION_EMAIL` | — | Central inbox told about every new inquiry |
| `EMAIL_BATCH_SIZE` | — | Emails per 30 s (default 20). Keep under the SES send rate |
| `ANTHROPIC_API_KEY` 🔒 | — | Turns on AI triage and donor update drafts. Empty = AI off |
| `AI_MODEL` | — | Default `claude-haiku-5-5` |
| `PHOTO_BUCKET`, `AWS_REGION` | AWS | Private S3 bucket for photos. **Without it, photos are saved to the server's temporary disk and lost on the next deploy** |
| `MEDIA_BASE_URL` | — | Origin serving library photos under `photos/full/` |
| `PHOTO_STORAGE_DIR`, `PHOTO_LIBRARY_DIR` | — | Local photo folders (default `storage/field-photos`, `storage/photos/full`) |
| `FORM_LIMIT_PER_IP`, `FORM_LIMIT_PER_EMAIL` | — | Inquiry form spam limits (5 per IP per 15 min, 3 per email per 24 h) |
| `OKR_BASELINE_MONTH` | — | `YYYY-MM` the dashboard's inquiry-growth goal is measured from |
| `PUBLIC_DEMO_NOTICE` | — | `false` hides the student-project notice on the public site |
| `EXCHANGE_RATE_URL` | — | Override the exchange-rate API |
| `PORT` | — | Set by Beanstalk; 3000 locally |

---

## Database

- **New, empty database:** `psql -d srca -f database/srca_schema.sql`. It already includes every migration. ⚠️ It **deletes all data** in the `srca` schema — never run it on the live database.
- **Existing database (including AWS):** take a snapshot first, then run only the migrations it hasn't had, in order: `database/migrations/` by number, then the files in `scripts/migrations/`. All of them are safe to run twice.
- **Changing the schema:** in the same pull request, edit `srca_schema.sql` **and** add a new numbered migration in `database/migrations/` (`IF NOT EXISTS`, `ON CONFLICT DO NOTHING`, wrapped in `BEGIN; … COMMIT;`). Test both paths.
- **Check a database against the code:** `node scripts/compare-schema.js` and `node scripts/check-database.js` (both roll back; they change nothing).
- **Production permissions:** after creating the RDS database, run `database/production_permissions.sql` as the master user and give `srca_app` a password from Secrets Manager.
- ERD: [docs/SRCA-ERD.png](docs/SRCA-ERD.png).

## Scripts

| Command | What it does |
|---|---|
| `npm start` | Run the server |
| `npm run test:admin` | Login, roles, MFA, triage overrides, entry review, media, donor updates, university review, audit log |
| `npm run test:inquiry` | Inquiry assignment, repeat submitters, outbox, newsletter, OKR, AI catch-up, field sync log |
| `npm run triage:pending` | AI-triage any inquiries that have no suggestion yet (safe any time) |
| `npm run ai:test` | AI accuracy test on 30+ inquiries → `docs/ai-accuracy-results.*` |
| `node scripts/configure-admin.js` | Fill missing `ADMIN_SESSION_SECRET` / `MFA_ENCRYPTION_KEY` in `.env` |
| `node scripts/provision-admin.js --create EMAIL ROLE "First" "Last"` | Create and enroll a staff account |
| `node scripts/provision-admin.js --reset EMAIL` | New password + new authenticator for an account; signs it out everywhere |
| `node scripts/provision-admin.js --reuse-key EMAIL` | Re-attach a saved authenticator key |
| `node scripts/create-pending-staff.js …` | Create an account to enroll later |
| `node scripts/change-staff-email.js OLD NEW` | Change a staff login email |

Tests need a PostgreSQL user that can create schemas; they run in a throwaway schema and roll back. They never send email. `npm run test:admin` occasionally fails on timing and passes on rerun.

---

## Deploying

1. Work on a feature branch → pull request → merge to `main`.
2. Build the bundle from `main` (exclude `node_modules`, `.env`, `storage/`):
   ```bash
   git archive -o srca-deploy.zip HEAD
   ```
   Upload it in **Elastic Beanstalk → your environment → Upload and deploy** (or `eb deploy` if the EB CLI is set up).
3. If the release includes database changes, snapshot RDS and run the new migrations on the live database.
4. If you changed anything in `public/field/`, bump the cache name in **both** `public/field/service-worker.js` and `public/field/field.js` (currently `srca-field-v15` → `v16`), or phones keep the old app.
5. If you changed `public/site/site.css`, it's inlined at startup — the deploy restarts the app, so that's handled.
6. Check `/health`, `/health/ready`, the home page, an admin sign-in and the field app. See RUNBOOK §2.

## Security notes

HTTPS only (HSTS), MFA for every staff account, four roles (`admin`, `editor`, `viewer`, `field`) checked on every request, CSV export admins-only, audit log of changes and exports (**Admin → Audit log**), consent checked before any photo or story is served, children need guardian consent, no beneficiary personal data sent to the AI. The inquiry rate limiter is per server; add a shared store before running more than one instance.

## Handoff status (December 2026)

### What's done
Public site (all pages), admin site with CRM, site management, stories and consent, field entry review, donor updates and staff accounts, offline field app, AI triage and donor update drafts, email through Amazon SES, deployment on AWS with HTTPS, MFA, roles and audit log. Automated RDS backups are on; a restore was tested on _date_ by Jack Walburger.

### Known issues and not yet built
| Item | Impact | Next step |
|---|---|---|
| Accountability PDFs (Company Profile, Budget summary, Annual Report) and brand-kit logo files may still say "SRCA" inside | Old name visible to donors who open them | Re-export from the source files with "SR&C" and re-upload |
| CSV export always includes all contacts, ignoring the page filters | Admins filter the spreadsheet themselves | Apply the Contacts filters to the export query |
| No self-service password reset or MFA recovery codes | A staff member who loses their phone needs an admin to send a new setup link | Acceptable for a small team; add recovery codes if staff grows |
| Contacts and organizations can't be deleted in the portal | Removal needs database access | SR&C to decide a data-retention policy first |
| Rate limits are kept per server | Fine with one server | Add a shared store before scaling to 2+ instances |
| Email bounces and replies aren't fed back into the CRM | Staff watch the SES dashboard and reply inbox | Connect SES bounce notifications later |
| One admin test sometimes fails and passes on rerun | None for users (test timing) | Investigate when someone next works on the tests |

### Monthly running costs
| Service | Estimate | Notes |
|---|---|---|
| Elastic Beanstalk (EC2 instance) | _Jack_ | One instance at minimum capacity |
| Application Load Balancer | _Jack_ | |
| RDS PostgreSQL + backups | _Jack_ | |
| NAT gateway / data transfer | _Jack_ | |
| S3 (photos) | _Jack_ | Photos are ≤ 300 KB each |
| Amazon SES | ≈ $0.10 per 1,000 emails | Pay-as-you-go; don't buy an SES plan |
| Anthropic API (AI) | < $1 | See [docs/ai.md](docs/ai.md) |
| Domain | _Jack_ | Yearly renewal |
| **Total** | **_Jack_** | Set an AWS Budget alert above this |

### Handing over ownership
- [ ] SR&C has its own **admin** login with MFA (create it in **Admin → Staff accounts**)
- [ ] AWS account transferred to SR&C (or SR&C added as owner), with billing on SR&C's card
- [ ] Domain and DNS transferred to SR&C
- [ ] Anthropic account and API key moved to SR&C, with billing on SR&C's card
- [ ] GitHub repository transferred to an SR&C account or organization
- [ ] `MFA_ENCRYPTION_KEY` and all Secrets Manager values confirmed accessible to SR&C
- [ ] Student admin accounts deactivated after the handover
- [ ] Contacts table in [RUNBOOK.md](RUNBOOK.md) updated with SR&C's people

## More docs

- [RUNBOOK.md](RUNBOOK.md) — what to do when something breaks
- [ADMIN_SETUP.md](ADMIN_SETUP.md) — staff accounts and MFA in depth
- [docs/AWS_EMAIL_SETUP.md](docs/AWS_EMAIL_SETUP.md) — SES, SPF/DKIM/DMARC, newsletters
- [docs/PAGE_PUBLISHING.md](docs/PAGE_PUBLISHING.md) — drafts, publishing, photos, consent
- [docs/INQUIRY_FOLLOWUP.md](docs/INQUIRY_FOLLOWUP.md) — CRM assignment and the email outbox
- [docs/ai.md](docs/ai.md) — AI service, data sent, cost, behavior when it's down
