# Staff portal setup

How to switch on the staff portal (`/admin`), create the first administrator, and manage staff accounts and access. This is for whoever installs or looks after the system. SR&C staff using the portal day to day should read the admin guide. When something breaks, use [RUNBOOK.md](RUNBOOK.md).

> ⚠️ Never run `database/srca_schema.sql` on a database that has real data. It drops and rebuilds the whole `srca` schema, including every staff account.

---

## 1. Roles

| Role | Can do |
|---|---|
| **admin** | Everything: CRM, site content, stories and consent, field entry review, donor updates, email activity, **CSV export**, **staff accounts**, audit log |
| **editor** | Edit contacts, notes, owners and statuses; edit and publish site content and stories; review field entries; use the field app |
| **viewer** | Read-only access to the staff portal |
| **field** | Field app only (`/field`), for recording visits. Cannot open the staff portal |

Every account must set up an authenticator app (MFA). Each request checks that the account is active, has MFA, and has the right role. So a deactivated account or a changed role takes effect immediately.

Built-in safeguards:
- Nobody can change their own role or deactivate their own account.
- The last active administrator can't be demoted or deactivated, so SR&C can't lock itself out.

---

## 2. One-time setup

### 2.1 Secrets

The portal stays switched off until these two values are set:

| Variable | What it is |
|---|---|
| `ADMIN_SESSION_SECRET` | Signs staff sign-in cookies. A long random value |
| `MFA_ENCRYPTION_KEY` | Encrypts every staff authenticator secret. Exactly **64 hexadecimal characters** (32 bytes) |

- **On AWS:** store both in Secrets Manager and add them as Elastic Beanstalk environment properties (Configuration → Updates, monitoring, and logging → Environment properties). Also set `NODE_ENV=production` and `TRUST_PROXY=true`.
- **Locally:** run `node scripts/configure-admin.js`. It fills in any missing values in `.env` without printing them, and never overwrites existing ones. It refuses to create a new MFA key if staff already have encrypted secrets.

> 🔑 **Back up `MFA_ENCRYPTION_KEY`.** If it's lost or changed, no one can pass MFA and every account has to be set up again. Don't rotate it unless it has leaked.

### 2.2 Database

The staff tables (`staff_user`, `role`, `staff_invite`, sessions, `audit_log`) come with `srca_schema.sql` on a new database.

On an **existing** database, take an RDS snapshot first. Then make sure `scripts/migrations/staff_invite_migration.sql` has been run; it's safe to run twice. To confirm the database matches the code without changing anything, run:

```bash
node scripts/compare-schema.js
node scripts/check-database.js
```

`scripts/migrations/admin_migration.sql` is only for very old databases that are missing the MFA and photo columns. Read [docs/SCHEMA_COMPARISON.md](docs/SCHEMA_COMPARISON.md) before using it.

### 2.3 Create the first administrator

The seed data includes sample staff with placeholder password hashes. **They are not real logins. Never use them.**

From a trusted computer that can reach the database (the app's `DB_*` and `MFA_ENCRYPTION_KEY` values must be in `.env`), run:

```bash
node scripts/provision-admin.js --create admin@example.org admin "First" "Last"
```

1. Choose a password (at least 14 characters). What you type is hidden.
2. Add the key it shows to an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password…).
3. Enter the current 6-digit code. The account is saved only after the code checks out.
4. Wait for the **next** code, then sign in at `/admin/login`.

The setup key is as sensitive as a password. Don't screenshot it, paste it into chat, or keep the terminal output.

After this, add everyone else from the portal (section 3). Two active admins are better than one.

---

## 3. Managing staff in the portal

Admins only: **Admin → Staff accounts**.

### Add a person
1. Enter their first name, last name and email, and choose a role.
2. Select **Create setup link**.
3. Copy the link shown and send it to them yourself (Slack, text, email). **The system never emails passwords or links.**
4. They open the link, choose a password (14+ characters), scan the authenticator key and enter a code. They can then sign in.

Links work **once** and expire after **72 hours**. Unused links are listed under open invites, where you can **Cancel link**. If someone already has an account with that email, use **Reset access** on their row instead.

### Someone forgot their password or lost their phone
Select **Reset access** on their row (it says **Send setup link** if they never finished setting up) and send them the new link. They choose a new password and set up the authenticator again. Their old sign-ins stop working. An account has to be active before you can reset it.

### Change a role
Choose the new role on their row → **Save**. It takes effect on their next click.

### Someone leaves
Select **Deactivate** on their row. Access stops straight away, and their history (notes, approvals, audit entries) is kept. **Reactivate** restores the account.

Every invite, reset, role change, deactivation and CSV export is recorded in **Admin → Audit log**.

---

## 4. Terminal tools (when the portal can't be used)

Run these from a trusted computer with database access. Passwords, keys and codes are always typed hidden.

| Situation | Command |
|---|---|
| Create and enroll an account directly | `node scripts/provision-admin.js --create EMAIL ROLE "First" "Last"` |
| Create an account to enroll later | `node scripts/create-pending-staff.js EMAIL ROLE "First" "Last"`, then `--reset` |
| New password and authenticator, signs them out everywhere (e.g. the **only** admin is locked out) | `node scripts/provision-admin.js --reset EMAIL` |
| Re-attach an authenticator key they still have saved | `node scripts/provision-admin.js --reuse-key EMAIL` |
| Change someone's login email | `node scripts/change-staff-email.js OLD NEW` (password and authenticator keep working) |

`ROLE` is `admin`, `editor`, `viewer` or `field`.

---

## 5. Sign-in and security details

| Setting | Value |
|---|---|
| Password | 14–72 characters, stored as a bcrypt hash |
| MFA | 6-digit authenticator (TOTP) code at every sign-in; each code works only once |
| Session | Signs out after 8 hours; stored in PostgreSQL; secure, HTTP-only cookie (`srca.staff.sid`) |
| Sign-in limit | 10 attempts per 15 minutes per visitor; setup links 15 per 15 minutes |
| Error messages | Sign-in errors never say whether the email, password or code was wrong |
| Export | CSV export of contacts is admin-only and logged |

On AWS the app must run behind HTTPS with `TRUST_PROXY=true`, or the secure cookie isn't sent and sign-in loops back to the login page.

---

## 6. Checking it works

- `npm run test:admin` tests sign-in, MFA, roles, triage overrides, entry review, media, donor updates, university review and the audit log. It runs in a temporary schema that is rolled back, and needs a database user that can create schemas. It occasionally fails on timing and passes on rerun.
- Manual check after setup: sign in as an admin, create a setup link for a test viewer, complete it in a private window, confirm the viewer can't edit or export, then deactivate it.

---

## 7. Known gaps

- No self-service "forgot password" and no MFA recovery codes. An admin resets access instead (section 3).
- The sign-in rate limit is per server. Add a shared store before running more than one instance.
- CSV export always includes all contacts. It ignores the filters on the Contacts page.
- Contacts and organizations can't be deleted from the portal. Removing them needs a data-retention decision from SR&C.
- Inquiry types and pillars come from inquiries, so a contact added by hand with no inquiry can't be filtered by them.
