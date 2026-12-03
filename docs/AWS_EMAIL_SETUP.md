# AWS setup: email, donor updates and newsletters

**Who this is for:** whoever deploys SRCA to AWS, now (the student team) or later (SRCA or a volunteer).
**What it turns on:** inquiry auto-replies, staff notification emails, and sending approved **donor updates** to everyone who signed up for updates on the website.
**Time:** about 1 hour of work, plus waiting for DNS (minutes to hours) and AWS's review of production access (usually about a day).

Everything in the app already works locally without this. Until these steps are done on AWS, emails are **saved in a queue, not lost**: staff can see them in **Admin → Email activity**, and they go out automatically once email is turned on.

> **Do the steps in order and complete every "Check" before moving on.** At the end, fill in the [sign-off checklist](#sign-off-checklist) and give it to the team or SRCA, so everyone knows it was done right.

---

## What you need before starting

| You need | Why |
|---|---|
| Admin access to SRCA's AWS account | To set up Amazon SES (the email service) and the app's settings |
| Access to the DNS settings for SRCA's domain (e.g. at the domain registrar or Route 53) | Email providers check DNS records to trust SRCA's email |
| A way to run SQL on the AWS database (RDS) | One database update (step 1) |
| An email inbox you can check (Gmail works) | For the final test |
| The app already deployed on Elastic Beanstalk with HTTPS on SRCA's domain | Unsubscribe links must point to the live site |

---

## Overview

| Step | What | Required for |
|---|---|---|
| 1 | Update the database | Everything below (the app **errors** on donor update pages without it) |
| 2 | Choose the sending address | Email |
| 3 | Verify SRCA's domain in SES (DKIM) | Email |
| 4 | Add SPF and DMARC records | Email landing in inboxes, not spam |
| 5 | Create SMTP credentials | Email |
| 6 | Request production access | Emailing anyone who isn't pre-verified |
| 7 | Set the app's environment variables | Turning it all on |
| 8 | Turn on bounce and complaint protection | Keeping SRCA's email account in good standing |
| 9 | Test end to end | Proving it works |

---

## Step 1. Update the database

The donor update and newsletter features added columns to the database.

- **New database built from `database/srca_schema.sql`?** It already has everything. Skip to the check.
- **Existing database with real data?** Back it up first (RDS console → your database → **Actions → Take snapshot**), then run:

  ```bash
  psql "host=<RDS endpoint> dbname=srca user=<admin user> sslmode=require" \
       -f scripts/migrations/newsletter_migration.sql
  ```

  It only adds things (no data is deleted), sends nothing, and is safe to run twice.

> ⚠️ **Never run `database/srca_schema.sql` on a database with real data.** It deletes everything and rebuilds from sample data.

**Check:** run this. All three numbers must be `1`.

```sql
SELECT
  (SELECT count(*) FROM information_schema.columns WHERE table_schema='srca' AND table_name='contact'      AND column_name='unsubscribe_token') AS contact_ok,
  (SELECT count(*) FROM information_schema.columns WHERE table_schema='srca' AND table_name='email_outbox' AND column_name='donor_update_id')   AS outbox_ok,
  (SELECT count(*) FROM information_schema.columns WHERE table_schema='srca' AND table_name='donor_update' AND column_name='sent_at')           AS update_ok;
```

---

## Step 2. Choose the sending address

Emails must come **from an address on SRCA's own domain**, for example `updates@srca-domain.org`.

> ⚠️ **Do not use the Gmail address** (`solomonriseassociation@gmail.com`) as the sender. Gmail rejects or spam-folders bulk email that claims to be from a gmail.com address but is sent through another service.

The Gmail address is fine as the **reply-to** address (`EMAIL_REPLY_TO`), so donor replies still reach staff.

Write down:
- Sending address (`EMAIL_FROM`): ____________________
- Reply-to inbox (`EMAIL_REPLY_TO`): ____________________

---

## Step 3. Verify SRCA's domain in SES (DKIM)

1. Open the [Amazon SES console](https://console.aws.amazon.com/ses/). **Pick one AWS Region and use it for every SES step.** Ideally the same region as the app.
2. Go to **Configuration → Identities → Create identity**.
3. Choose **Domain**, enter SRCA's domain (e.g. `srca-domain.org`), and keep **Easy DKIM** selected (RSA 2048-bit).
4. Under **Custom MAIL FROM domain**, tick **Use a custom MAIL FROM domain** and enter `mail.srca-domain.org`. This is what makes SPF line up with SRCA's domain (step 4).
5. Create the identity. SES shows **3 CNAME records** (DKIM) and **1 MX + 1 TXT record** (MAIL FROM).
6. Add all five records at the domain's DNS provider exactly as shown. If the domain is in Route 53, SES can add them for you with one click.

**Check:** in SES → Identities → your domain, after DNS updates (can take up to 72 hours, usually much less):
- Identity status: **Verified**
- DKIM configuration: **Successful**
- Custom MAIL FROM domain: **Successful**

---

## Step 4. Add SPF and DMARC records

Gmail and Yahoo require SPF, DKIM **and** DMARC from anyone sending bulk email. Step 3 set up DKIM and SPF for `mail.srca-domain.org`. Now add DMARC on the main domain:

| Type | Name | Value |
|---|---|---|
| TXT | `_dmarc.srca-domain.org` | `v=DMARC1; p=none; rua=mailto:<an SRCA inbox>` |

`p=none` means "report problems but don't block anything yet," which is the safe starting point. The `rua` inbox will get daily reports; it can be the Gmail address.

If SRCA's domain already has an SPF record (a TXT starting with `v=spf1`, for example from Google Workspace), leave it as is. The SES one lives on the `mail.` subdomain, so they don't clash.

**Check:** from any terminal (or use an online DNS lookup like [MXToolbox](https://mxtoolbox.com/SuperTool.aspx)):

```bash
dig +short TXT _dmarc.srca-domain.org        # shows v=DMARC1; p=none; ...
dig +short TXT mail.srca-domain.org          # shows v=spf1 include:amazonses.com ~all
dig +short MX  mail.srca-domain.org          # shows feedback-smtp.<region>.amazonses.com
```

---

## Step 5. Create SMTP credentials

1. In the SES console (same region): **SMTP settings → Create SMTP credentials**.
2. Accept the suggested IAM user name, or name it `srca-ses-smtp`. Its permission should only allow sending email (`ses:SendRawEmail`). Don't give it any other AWS permissions.
3. **Copy the SMTP username and password immediately.** The password is shown only once.
4. Store them in **AWS Secrets Manager**, the same way the team stored the database password. **Never** put them in GitHub, `.env.example`, Slack, chat or a screenshot.
5. Note the **SMTP endpoint** shown on the SMTP settings page, e.g. `email-smtp.us-west-2.amazonaws.com`.

> SMTP credentials are **not** your AWS console login.

**Check:** Secrets Manager shows a secret holding the SMTP username and password, and you know the SMTP endpoint.

---

## Step 6. Request production access

New SES accounts start in a **sandbox**: they can only email addresses you've verified one by one, and at most 200 emails a day. Donors can't receive anything until this step is approved.

1. SES console → **Account dashboard → Request production access**.
2. **Mail type:** choose **Marketing**. The newsletter is marketing email, even though the inquiry auto-replies are transactional. Choosing the wrong type can get the request denied or the account paused later.
3. **Website URL:** the live SRCA site.
4. **Use case description:** you can paste and adjust this:

   > Solomon Rise & Care Association is a small non-profit. We send (1) an automatic acknowledgment when someone submits an inquiry on our website, (2) a notification to the staff member assigned to it, and (3) an occasional donor update newsletter, only to people who ticked "Send me occasional updates" on our website form. Every newsletter includes a visible unsubscribe link, one-click unsubscribe headers (RFC 8058) and our mailing address. Unsubscribes take effect immediately and cancel any queued messages. We expect a few hundred emails a month at first. We monitor bounces and complaints in the SES console and use the SES account-level suppression list.

5. Submit. AWS usually replies within about a day. They may ask questions; answer them in the same case.

**Check:** the Account dashboard no longer says "Your Amazon SES account is in the sandbox," and shows a daily sending quota and maximum send rate. Write down the **maximum send rate**: ________ emails per second.

---

## Step 7. Set the app's environment variables

In **Elastic Beanstalk → your environment → Configuration → Updates, monitoring, and logging → Environment properties**, set the values below. Secrets (marked 🔒) should come from Secrets Manager the same way the team did the database password.

| Variable | Set to | Notes |
|---|---|---|
| `EMAIL_ENABLED` | `true` | Turns sending on. Set this **last** (see check below). |
| `SMTP_HOST` | SES SMTP endpoint from step 5 | e.g. `email-smtp.us-west-2.amazonaws.com` |
| `SMTP_PORT` | `587` | |
| `SMTP_USER` 🔒 | SMTP username from step 5 | |
| `SMTP_PASSWORD` 🔒 | SMTP password from step 5 | |
| `EMAIL_FROM` | Sending address from step 2 | Must be on the domain verified in step 3 |
| `EMAIL_REPLY_TO` | Reply-to inbox from step 2 | Optional, but recommended |
| `PUBLIC_BASE_URL` | `https://` + SRCA's site address, e.g. `https://srca-domain.org` | **Required for newsletters.** Builds every unsubscribe link. Must be `https`, no trailing slash. |
| `EMAIL_BATCH_SIZE` | `20` to start | Emails sent every 30 seconds. Keep `EMAIL_BATCH_SIZE ÷ 30` **below** the max send rate from step 6. `20` (40 a minute) is safe for any new account. |
| `ANTHROPIC_API_KEY` 🔒 | SRCA's Anthropic API key | For AI inquiry triage and donor update drafts. Leave empty to turn AI off (everything else still works). |
| `AI_MODEL` | leave empty | Defaults to `claude-haiku-5-5`. |

**Turn it on safely:**
1. First save everything **except** `EMAIL_ENABLED` (leave it `false`). The app restarts.
2. Open **Admin → Email activity**. **Cancel** any old or test emails in the queue that shouldn't go out. Once email is on, everything still pending is sent automatically.
3. Then set `EMAIL_ENABLED=true` and save.

**Check:**
- The banner "Email delivery is not configured" is **gone** from Admin → Email activity.
- On any approved donor update page, there's **no** warning about `PUBLIC_BASE_URL`.
- Beanstalk → **Logs → Request logs** shows no line saying `Email is enabled but SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD or EMAIL_FROM is invalid`.

---

## Step 8. Turn on bounce and complaint protection

The app doesn't read bounce or complaint reports back from SES yet, so let SES protect the account:

1. SES console → **Configuration → Suppression list**: turn on **account-level suppression** for **Bounces and Complaints**. SES will then stop sending to addresses that bounced or marked SRCA as spam.
2. Watch **Account dashboard → Reputation metrics** after each newsletter. Keep the **bounce rate under 5%** and **complaint rate under 0.1%**. If they get much higher, AWS can pause sending for the account.
3. In **AWS Billing → Budgets**, create a monthly budget (e.g. $10) with an email alert, so a mistake can't run up a bill.
4. In the [Anthropic console](https://console.anthropic.com/), set a **monthly spend limit** (e.g. $5) on the API key.

**Check:** suppression list shows Bounces and Complaints enabled; a budget alert exists.

---

## Step 9. Test end to end

Use real inboxes you control. Don't test on donors.

1. On the live site, submit the **Get involved** form with your own email and tick **"Send me occasional updates."**
   **Check:** an acknowledgment email arrives.
2. In the admin site, open **Field entries** and make sure at least one entry is **approved**.
3. Open **Donor updates → Draft an update**, pick a date range covering that entry, and create it.
   **Check:** each highlighted number opens a list of the entries it came from.
4. **Approve** it, then click **Send to N subscribers**.
   > The button sends to **everyone** who opted in, and each update can only be sent once. Do this test **before** real donors have signed up (only your team's test addresses opted in), or every subscriber gets the test.
   **Check:** within about a minute, the update page shows **Sent** going up, and Email activity shows your email as `sent`.
5. Open the email in Gmail.
   **Check:**
   - It's in the **inbox**, not spam.
   - It starts with your first name, the numbers match the update, and SRCA's mailing address is at the bottom.
   - Gmail shows an **Unsubscribe** link next to the sender's name.
   - **⋮ → Show original** shows **SPF: PASS, DKIM: PASS, DMARC: PASS**.
6. Click the unsubscribe link in the email, then **Unsubscribe**.
   **Check:** the page says "You're unsubscribed," and your contact in the admin site no longer has **Newsletter opt-in** ticked.


---

## Troubleshooting

| What you see | Likely cause | Fix |
|---|---|---|
| Donor update pages show an error | Step 1 not done | Run the migration |
| Emails stay **pending** forever | `EMAIL_ENABLED` isn't `true`, or the SMTP settings are invalid (banner on Email activity) | Step 7; check Beanstalk logs |
| Newsletter emails **failed**: "PUBLIC_BASE_URL is not set" | `PUBLIC_BASE_URL` missing or not `https` | Set it (step 7), then retry: in Email activity click the person's name and use **Retry delivery** on the failed email |
| Emails **failed**: "Email delivery failed" | Wrong SMTP credentials, wrong region, sender not verified, or still in the sandbox | Steps 3, 5, 6. SMTP endpoint, identity and credentials must all be in the **same region** |
| Only some people receive it | Account still in the sandbox (only verified addresses get mail) | Step 6 |
| Emails land in **spam** | SPF/DKIM/DMARC not passing, or `EMAIL_FROM` is a gmail.com address | Steps 2–4; check "Show original" |
| Emails go out slowly | `EMAIL_BATCH_SIZE` is low (by design) | Raise it, staying under the SES max send rate |
| SES errors about sending rate | `EMAIL_BATCH_SIZE` too high for the account | Lower it |

"Sent" in the admin site means SES **accepted** the email. It doesn't prove it reached the inbox. Use the SES reputation dashboard for that.

---

## Monthly cost

| Service | Cost |
|---|---|
| Amazon SES | About **$0.10 per 1,000 emails** on the default pay-as-you-go pricing. 1,000 subscribers × 1 newsletter a month ≈ $0.10. **Don't sign up for an SES "plan"** (Essentials/Pro/Enterprise): they cost more per email, and Pro and Enterprise add a monthly fee. |
| Anthropic (AI drafts and triage) | Well under $1 a month at SRCA's volume (about $0.0003 per donor update draft, $0.0003 per inquiry). See `docs/ai.md`. |

Prices as of December 2026. Check [SES pricing](https://aws.amazon.com/ses/pricing/) before budget reviews.

---

## Sign-off checklist

Copy this, fill it in, and send it to the team / SRCA when done.

```
SRCA email setup sign-off
Done by: __________________   Date: __________   AWS Region: __________

[ ] 1. Database migration run; check query returned 1 / 1 / 1
[ ] 2. Sending address on SRCA's domain: __________________ (not gmail.com)
[ ] 3. SES domain identity Verified; DKIM Successful; MAIL FROM Successful
[ ] 4. DMARC record published (dig shows v=DMARC1)
[ ] 5. SMTP credentials created; stored in Secrets Manager (not in GitHub/chat)
[ ] 6. Production access approved (mail type: Marketing); max send rate: ____/sec
[ ] 7. Environment variables set; "not configured" banner gone; PUBLIC_BASE_URL = https://__________
[ ] 8. Account-level suppression on (bounces + complaints); AWS budget alert; Anthropic spend limit
[ ] 9. Test newsletter: inbox (not spam), SPF/DKIM/DMARC PASS, unsubscribe worked
Notes / anything not done:
```

---

## Sources

- [Amazon SES: request production access](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html)
- [Amazon SES: verifying a domain identity (Easy DKIM)](https://docs.aws.amazon.com/ses/latest/dg/creating-identities.html)
- [Amazon SES: SMTP credentials](https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html)
- [Amazon SES pricing](https://aws.amazon.com/ses/pricing/)
- [Gmail email sender guidelines](https://support.google.com/a/answer/81126)
