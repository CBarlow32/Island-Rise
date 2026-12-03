# SR&C runbook — what to do when something breaks

For whoever looks after the SR&C site after the student team hands it over. Start with **§1 Triage**, then jump to the matching problem. Setup and code details are in [README.md](README.md).

**Live site:** <https://solomonrise.2-08.is404.net>  **Health:** `/health`  **Database check:** `/health/ready`

## Who to contact

| Area | Owner |
|---|---|
| AWS account (Beanstalk, RDS, S3, SES, Secrets Manager) | Jack Walburger |
| Domain and DNS | Jack Walburger |
| Anthropic (AI) account and billing | Carter Barlow |
| Staff accounts (admin rights) | Carter Barlow, Lizzy Hess, Rebeca Mousser, Jack Walburger |
| Original dev team (INTEX 02-08) | Carter Barlow, Lizzy Hess, Rebeca Mousser, Jack Walburger |

At handoff, SR&C should take ownership of the AWS, domain and Anthropic accounts and update this table.

**Golden rules**

1. **Never run `database/srca_schema.sql` on the live database.** It deletes everything.
2. **Snapshot RDS before any database change** (RDS → database → Actions → Take snapshot).
3. **Never paste secrets** (passwords, keys, authenticator codes) into chat, email, GitHub issues or code.
4. Change one thing at a time, then re-check.

---

## 1. Triage (5 minutes)

| Check | How | Good result |
|---|---|---|
| Is the app running? | Open `/health` | `{"status":"healthy"}` |
| Can it reach the database? | Open `/health/ready` | `{"status":"ready","database":"connected"}` |
| Beanstalk health | AWS console → Elastic Beanstalk → environment | Green / **Ok** |
| Recent deploy? | Beanstalk → **Events** | Nothing failed in the last hour |
| App errors | Beanstalk → **Logs → Request logs → Last 100 lines** (look in `web.stdout.log`) | No repeated errors |
| Database | RDS → database | Status **Available**, CPU and storage not maxed |

Then find the symptom below:

| Symptom | Go to |
|---|---|
| Whole site down / 502 / 503 / 504 | §3 |
| `/health` OK but `/health/ready` says disconnected; pages error | §4 |
| Staff can't sign in | §5 |
| Emails not arriving | §6 |
| Photos missing ("Photo not available", broken images) | §7 |
| Field app won't sync, or shows an old version | §8 |
| AI triage / donor drafts say "not available" | §9 |
| Something wrong on a public page (wording, results, map) | §10 |
| Data lost or wrongly changed | §11 |
| Possible security incident | §12 |

---

## 2. After every deploy

1. Beanstalk Events show the deploy succeeded and health is **Ok**.
2. `/health` and `/health/ready` both pass.
3. Home page loads, results show an as-of date, `http://` redirects to `https://`.
4. Sign in to `/admin` with an authenticator code.
5. Open `/field` on a phone; if `public/field/` changed, confirm the cache name was bumped (§8).
6. If there were migrations, confirm they ran (the changed page works, no errors in logs).

**Rolling back:** Beanstalk → **Application versions** → select the last good version → **Deploy**. Code rollbacks do not undo database migrations; migrations only add things, so the older code normally still works.

---

## 3. Site is down (502 / 503 / 504, or Beanstalk red)

The load balancer checks `/health`, which does not touch the database, so red health means the Node app itself isn't running or answering.

1. **Beanstalk → Events.** A failed deploy? Roll back (§2).
2. **Logs → `web.stdout.log`.** Common causes:
   - `Cannot find module …` → `package.json`/`package-lock.json` missing from the bundle, or an install failed. Rebuild the zip with `git archive` from `main` and redeploy.
   - `ENOENT … global-bundle.pem` → `database/certs/` missing from the bundle.
   - `Port … already in use` / `Unable to start the server` → restart the app server (next step).
3. **Restart:** Beanstalk → **Actions → Restart app server(s)**. If that fails, **Rebuild environment** (keeps RDS because the database is separate; confirm before clicking).
4. Still down → check the EC2 instance in the EC2 console (status checks) and the target group in EC2 → Target groups (targets **healthy**?).
5. Site loads but the browser says "not secure" or the domain doesn't resolve → see §13.

## 4. Database problems

`/health/ready` returns `database: disconnected`, or pages show an error while `/health` is fine.

1. **RDS console:** status **Available**? If **Stopped**, start it. If **Storage full**, increase allocated storage (Modify → apply immediately).
2. **Credentials:** did someone rotate the DB password in Secrets Manager without updating Beanstalk? The app reads `DB_PASSWORD` only at startup — update the environment property, which restarts the app.
3. **Network:** the DB security group must allow port 5432 from the app's security group. The VPC layout is in `infrastructure/vpc-cloudformation.yaml`.
4. **TLS errors** (`self-signed certificate`, `unable to verify`) → `DB_SSL=true` with the current `database/certs/global-bundle.pem`. If Amazon rotated its CA, download the new global bundle from AWS and redeploy.
5. **Too many connections** → each server uses at most 5. Check how many instances Beanstalk is running and RDS `DatabaseConnections` in CloudWatch.
6. **Error after a deploy, e.g. `column … does not exist` / `relation … does not exist`** → a migration wasn't run. Snapshot, then run the missing file from `database/migrations/` or `scripts/migrations/` (all safe to re-run).

## 5. Staff can't sign in

| Situation | Fix |
|---|---|
| Admin site shows it's unavailable / not configured | `ADMIN_SESSION_SECRET` or `MFA_ENCRYPTION_KEY` is missing in Beanstalk. Restore from Secrets Manager. |
| One person: forgot password or lost phone | Another admin: **Admin → Staff accounts → Reset access** sends a one-time setup link (valid 72 h). Or in a trusted terminal: `node scripts/provision-admin.js --reset their@email`. |
| Authenticator code always "invalid" | Phone clock is wrong — turn on automatic time. Codes can't be reused; wait for the next one. |
| **Nobody** can pass MFA after a config change | `MFA_ENCRYPTION_KEY` was changed or lost. Put the original key back from Secrets Manager. If it's truly lost, every account must be re-enrolled with `--reset`. |
| Login loops back to the sign-in page on AWS | `TRUST_PROXY` must be `true` behind the load balancer (secure cookies). |
| The only admin is locked out | Someone with database access runs `node scripts/provision-admin.js --reset admin@email` with the production `.env` values in a private terminal. |
| Someone left SR&C | **Admin → Staff accounts** → deactivate their account. Sessions are checked on every request, so access stops immediately. |

## 6. Emails not arriving

Open **Admin → Email activity** first. Nothing is lost: emails wait there until they send.

| What you see | Cause | Fix |
|---|---|---|
| Stuck at **pending** | `EMAIL_ENABLED` isn't `true`, or SMTP settings invalid (banner at top of the page) | Fix the Beanstalk properties; the app restarts and sends the queue |
| **Failed**: "PUBLIC_BASE_URL is not set" | Missing or not `https` | Set it, then **Retry delivery** on the failed emails |
| **Failed**: "Email delivery failed" | Wrong SMTP credentials, wrong region, unverified sender, or SES sandbox | SMTP endpoint, verified identity and credentials must be in the **same SES region**; check the SES account dashboard |
| Only some people get them | SES still in the sandbox | Request production access in SES |
| Lands in spam | SPF/DKIM/DMARC failing | Check DNS records; see `docs/AWS_EMAIL_SETUP.md` §2–4 |
| "Sent" but person says they didn't get it | "Sent" means SES accepted it | Check SES → Reputation / suppression list for bounces |

Bounces and complaints are not fed back into the CRM — watch the SES dashboard and the reply inbox. Full setup: [docs/AWS_EMAIL_SETUP.md](docs/AWS_EMAIL_SETUP.md).

## 7. Photos missing

Photos never come straight from storage; the app checks consent first. So a missing photo is either a **file** problem or a **consent** problem.

1. **Files on AWS:** `PHOTO_BUCKET` and `AWS_REGION` must be set in Beanstalk. Without them photos go to the server's temporary disk and vanish on the next deploy.
2. **Library photos** (`/media/photos/11` etc. return 404): upload `photo-01.webp … photo-41.webp` to the bucket under `photos/full/`, and set `MEDIA_BASE_URL` or `PHOTO_LIBRARY_DIR` as described in `docs/PAGE_PUBLISHING.md`.
3. **Access denied in logs:** the Beanstalk instance role needs `s3:GetObject` and `s3:PutObject` on that bucket (and `s3:DeleteObject` for removals).
4. **Consent:** if the file exists but the photo is hidden, check **Admin → Stories & consent**. Photos need a consent record for every person shown, and guardian consent for each child. A withdrawn consent hides every linked photo and story — that's intended.
5. Upload rejected → only JPG, PNG or WebP up to 10 MB.

## 8. Field app problems

| Problem | Fix |
|---|---|
| Entries stay "waiting to sync" | Normal while offline; they sync when the phone reconnects. If online and stuck: is the officer still signed in? (Sessions expire; sign in again — saved entries stay on the phone.) Check the site is up (§1). |
| "Not allowed" when syncing | Account role must be `field`, `editor` or `admin` and active, with MFA set up. |
| Phone shows an old version after a deploy | The cache name wasn't bumped. Change `srca-field-vNN` in **both** `public/field/service-worker.js` and `public/field/field.js`, redeploy. On the phone: close and reopen the app. |
| Two versions of the same entry | Expected after offline edits on two devices: staff pick the right version in **Admin → Field entries**; nothing is overwritten silently. |
| Photos upload slowly or pause | They resume on their own after an interruption. Leave the app open on Wi-Fi if possible. |
| **Do not** tell field staff to clear browser data or uninstall the app while entries are unsynced — that deletes them. |

New entries show on the public site only after someone approves them in **Admin → Field entries**.

## 9. AI not working

The site keeps working without AI: inquiries save, staff triage by hand, donor updates can be written manually.

1. Is `ANTHROPIC_API_KEY` set in Beanstalk? Empty = AI deliberately off.
2. Key expired, revoked or out of credit → check the Anthropic console; add credit or create a new key, update Secrets Manager and Beanstalk.
3. Anthropic outage → nothing to do; wait.
4. After it's fixed, inquiries that arrived meanwhile are triaged automatically ~15 s after the app starts (up to 200), or run `npm run triage:pending`.

Cost, data sent and limits: [docs/ai.md](docs/ai.md).

## 10. Something wrong on a public page

| Problem | Fix |
|---|---|
| Wrong headline or intro text | **Admin → Site management → [page]** → edit → Save draft → Publish. Or **Restore** an earlier version. |
| Results number looks wrong | Numbers come from **approved** field entries. Find the entry in **Admin → Field entries** and fix or reject it. Don't edit numbers into page text. |
| A story or photo must come down now | **Admin → Stories & consent** → **Withdraw this item**, or withdraw the consent to remove everything linked to it. |
| Spending figures wrong | **Admin → Site management → Spending** → edit the entry → Publish. |
| Map is blank | The map library loads from unpkg; if that's down, the numbered place list beside the map still works. |
| Exchange rate missing | The rate API is down; the site retries after 5 minutes and pages still load. |
| Wrong name "SRCA" shown | Visible text must say **SR&C**. Edit in Site management; PDFs must be re-exported from their source files. |

## 11. Data lost or wrongly changed

1. **Find out what happened:** **Admin → Audit log** shows who changed or exported what, and when.
2. **Page content:** restore an earlier version from the page's history.
3. **Database restore:** RDS → database → **Actions → Restore to point in time** (or restore a snapshot). This creates a **new** database; it does not overwrite the old one.
   1. Pick a time just before the problem.
   2. Use the same VPC, subnet group and security group as the current database.
   3. When it's Available, either copy the missing rows back, or point the app at it: update `DB_HOST` in Beanstalk (the app restarts).
   4. Re-run `database/production_permissions.sql` if `srca_app` can't read tables.
   5. Delete the old database only after the team agrees everything is right.
4. Restore drill: practice this once a quarter on a test copy so it isn't new in an emergency. Record the date: _last tested ____ _.

**Automated backups are on** (RDS → database → **Maintenance & backups**). Keep retention at 7 days or more.

## 12. Security incident

Signs: unknown staff account, unexpected CSV export in the audit log, defaced page, leaked key.

1. **Contain:** deactivate the suspicious account (**Admin → Staff accounts**). If an admin account is compromised, reset it with `provision-admin.js --reset`.
2. **Rotate secrets** that may be exposed, in Secrets Manager then Beanstalk: DB password (also `ALTER ROLE srca_app PASSWORD …`), SMTP credentials (create new in SES, delete old), Anthropic key, `ADMIN_SESSION_SECRET` (signs everyone out — fine). **Do not rotate `MFA_ENCRYPTION_KEY`** unless it leaked; if you do, every staff member must re-enroll.
3. **Review** the audit log for what was viewed, changed or exported. Keep a copy.
4. **Restore** changed content (§10, §11).
5. **Tell** SR&C leadership. If donor or beneficiary personal data was exposed, they decide who must be notified.

## 13. Domain and certificate

- Domain doesn't resolve → check the DNS record pointing to the load balancer (Route 53 or wherever the domain is managed). Domain renewal lapsed?
- Certificate error → AWS Certificate Manager: certificate **Issued** and attached to the load balancer's HTTPS (443) listener. ACM renews automatically only while its DNS validation record still exists.
- HTTP not redirecting → the load balancer's port-80 listener must redirect to HTTPS.

## 14. Costs jump

AWS Billing → **Cost Explorer**, grouped by service. Usual suspects: Beanstalk scaled to more instances (check min/max in Configuration → Capacity), NAT gateway data, RDS instance size, SES volume. Anthropic spend: Anthropic console (normally well under $1/month). Set an **AWS Budget** alert so surprises arrive by email.

---

## Routine checks

| How often | Task |
|---|---|
| Weekly | **Admin → Email activity**: retry or clear failed emails. Dashboard: overdue inquiries (no response after 5 business days). |
| Monthly | Beanstalk health and logs; RDS storage and backups; AWS and Anthropic bills; SES bounce/complaint rates. |
| Quarterly | Practice a database restore (§11). Review staff accounts and remove anyone who left. Run `npm audit` and update dependencies on a branch. |
| Yearly | Domain renewal; review `docs/ai.md` costs; check the AWS Node.js platform version is still supported. |
