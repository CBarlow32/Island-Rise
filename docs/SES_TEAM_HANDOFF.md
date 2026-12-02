# Amazon SES setup for SRCA emails (inquiries and donor update newsletters)

The application can send inquiry acknowledgments and staff notifications through an SMTP service. Email delivery is disabled by default; inquiries and their notification jobs are saved while it is off. No AWS resources have been created by this project.

## For the AWS teammate

1. Sign in to the AWS account intended for SRCA and choose an SES-supported region. Keep the region consistent throughout these steps. Confirm the account owner accepts the service's [current pricing](https://aws.amazon.com/ses/pricing/) and intended sending volume.
2. In the [Amazon SES console](https://console.aws.amazon.com/ses/), create a verified sending identity. Prefer a domain SRCA controls, and publish SES's DNS/DKIM records with whoever manages that domain. A verified individual email address is an option for initial testing. See [AWS identity verification](https://docs.aws.amazon.com/ses/latest/dg/creating-identities.html). Choose an actual address authorized for that identity as the `EMAIL_FROM` value; don't assume the existing public Gmail address can be used for production domain authentication.
3. Check the account's SES status in **Account dashboard**. If it is in the sandbox, request production access for transactional website inquiry responses and staff notifications. Describe the website, expected volume, how addresses are collected with consent, and how bounces and complaints will be handled. Until AWS approves production access, SES generally only sends to verified recipients and the mailbox simulator. See [AWS's production-access instructions](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html).
4. Under **SMTP settings**, obtain the regional SMTP endpoint and create dedicated SMTP credentials using a method supported in that region. Use least-privilege permissions restricted to the intended verified sender where possible. SES SMTP credentials are not the same as the AWS console password. Store them immediately in your approved secret manager; never put them in source control, an issue, or chat. See [AWS SMTP credentials](https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html) and [SMTP connection guidance](https://docs.aws.amazon.com/ses/latest/dg/smtp-connect.html).
5. Make the following runtime environment variables available privately to the Node application. Port 587 uses STARTTLS; port 465 uses TLS immediately. Use the actual endpoint for the selected SES region.

   ```text
   EMAIL_ENABLED=false
   SMTP_HOST=<regional SES SMTP endpoint>
   SMTP_PORT=587
   SMTP_USER=<SES SMTP username>
   SMTP_PASSWORD=<SES SMTP password>
   EMAIL_FROM=<verified sending address>
   EMAIL_REPLY_TO=<monitored staff inbox, optional>
   PUBLIC_BASE_URL=<public HTTPS site origin, optional>
   ```

   The application reads environment variables; it does not directly fetch AWS Secrets Manager values. Arrange for the deployment environment to inject the secrets. Do not place credentials in `.env.example` or commit a local `.env`.
6. With delivery still disabled, restart the app and review **Email activity** in the admin portal. Cancel any test or stale pending messages you do not intend to send. Ensure the additive database migration has been applied to the target environment. Then test with addresses approved for the account's current SES status; use the SES mailbox simulator where appropriate. Coordinate a real end-to-end send with the team, enable `EMAIL_ENABLED=true`, and restart the app. When enabled, the worker automatically processes pending messages, including those queued while delivery was disabled.
7. Set up monitoring for bounces, complaints, delivery problems and SES sending limits. The current application records whether the SMTP service accepted a message; it does not yet ingest bounce or complaint notifications or confirm inbox delivery. Do not promise production deliverability based solely on a `sent` status.

The worker retries temporary failures and records final failures for staff review. A failure after the provider accepts a message can result in a duplicate on retry. Staff notifications include an inquiry number and, if configured, a link to the HTTPS admin site; they do not include the submitter's message. An automated acknowledgment does not count as a human response. Configure `EMAIL_REPLY_TO` to a monitored inbox if recipients should be able to reply to the acknowledgment; inbound replies are not automatically logged in the CRM.

## Donor update newsletters

The full, step-by-step AWS checklist for email (including newsletters, DNS records, production access, environment variables, testing and a sign-off checklist) is in [AWS_EMAIL_SETUP.md](AWS_EMAIL_SETUP.md). Follow that guide; it supersedes the steps above where they differ.
