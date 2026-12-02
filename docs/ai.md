# AI in the SRCA system

What the AI does, what data it sees, what it costs, and what happens when it isn't available.

## What the AI does

| Feature | Status | What it does |
|---|---|---|
| **Inquiry triage** | Built | For each new website inquiry, suggests the **inquiry type**, **main pillar**, **likely value** (low / medium / high), a **spam score** (0–1) and a one-sentence reason. |
| **Draft replies** | Built (part of triage) | Writes a short first reply for staff to edit. **Nothing is ever sent automatically.** |
| **Suggested owner** | Built (no AI) | A simple rule, not the AI: the active admin or editor with the fewest open contacts. |
| **Donor update drafts** | Built | Staff pick a period in **Admin → Donor updates**. The app calculates the figures from approved entries; the AI writes the wording around them. Every figure links to the entries it came from. A person approves; nothing is sent automatically. |

**A person approves everything.** Suggestions are saved in `srca.ai_triage`. Staff can accept or change them in the admin site, and every change is logged (`was_overridden`, `overridden_by`) so accuracy can be tracked over time.

## Donor update drafts: how the figures stay honest

Code: `services/donor-update.js`, routes under `/admin/donor-updates`, test `tests/donor-update.test.js`.

1. **The app, not the AI, calculates every figure** from entries that are `approved` and dated in the chosen period, using the same rules as the public site: people served and units completed per program (e.g. *Children and youth kept in school*), the latest month's revenue and employees per business, and the number of approved reports. Pending and rejected entries never count.
2. Each figure is saved in `donor_update_figure`, and every entry it was calculated from is saved in `donor_update_source`.
3. The AI gets the figures as a numbered list and must write tokens such as `{{F1}}` instead of numbers. The app stores them as `{{fig:<figure_id>}}` and shows each as the real value, linked to its source entries. A token for a figure that doesn't exist is dropped.
4. **Checks on the draft page:** numbers typed into the text (by the AI or by staff) are flagged as *not linked to an entry*; a figure whose source entry was later rejected is marked out of date, and **approval is blocked** until a new draft is made.
5. An admin or editor approves the draft (`approved_by`, `approved_at`, audit log). Approved updates are locked. Staff then click **Send to subscribers** to email it to every contact who opted in (see `docs/SES_TEAM_HANDOFF.md`). Drafting, edits, approval and deletion are all in the audit log.

**What the donor-update AI receives:** figure labels and values, project/business names, the period, and **titles** of published stories whose consent is still active. **Never:** entry notes, story text, people's names, GPS points or photos.

**Cost:** about 600 input and 400 output tokens per draft, roughly **$0.0003 per draft** with Claude Haiku 5.5. A few drafts a month cost well under one cent.

**If the AI is unavailable:** a template draft is saved instead, with every figure still calculated and linked. Staff edit the wording by hand.

## Service used

- **Provider:** Anthropic (Claude API), `api.anthropic.com`
- **Model:** Claude Haiku 5.5 (`claude-haiku-5-5`), Anthropic's small, fast, low-cost model. It can be changed with the `AI_MODEL` setting without touching code.
- **Code:** `services/ai-triage.js`
- **Account:** the API key belongs to SRCA's Anthropic account. It is stored only in `.env` (local, never committed) and, in AWS, as an Elastic Beanstalk environment property backed by Secrets Manager.

## What data the AI receives

**Sent** (only what is needed to classify the inquiry):
- the message text
- the inquiry type the person picked on the form
- the page they came from
- organization name and role (if given)
- country
- giving range and university program (if given)

**Never sent:**
- the person's **name, email or phone**. The draft reply starts with `{first_name}`, and the app fills in the name *after* the AI answers.
- **any beneficiary information**: field entries, families, consent records, stories
- **any photos**

The inquiry text is treated as untrusted input: the AI is instructed to classify it, never to follow instructions inside it, and it can only answer in a fixed format (type, pillar, value, spam score, reason, draft). The app also checks every answer against the allowed values before saving it.

## Monthly cost

**Price** (Anthropic pricing, Claude Haiku 5.5, prompts under 100,000 tokens): $0.10 per million input tokens and $0.50 per million output tokens.

**Measured usage** (accuracy test, 33 inquiries): about **1,720 input and 336 output tokens per inquiry**, so:

> 1,720 × $0.10 / 1,000,000 + 336 × $0.50 / 1,000,000 ≈ **$0.00034 per inquiry**

| Inquiries per month | Estimated AI cost per month |
|---|---|
| 100 | about $0.03 |
| 500 | about $0.17 |
| 2,000 | about $0.68 |
| 10,000 (e.g. a spam attack that gets past the filters) | about $3.40 |

**Assumptions:** one AI call per inquiry; prompt size stays around 1,700 tokens (far below the 100,000-token level where Haiku's price rises 5×); prices as listed in December 2026. The full 33-inquiry accuracy test cost about **one cent**.

**Cost controls:**
- The hidden honeypot field and rate limiting stop most bots before the AI is called.
- Set a **monthly spend limit** in the Anthropic console (e.g. $5) so a bug or attack can't create a surprise bill.
- Check the current price on Anthropic's pricing page before each budget review.

## When the AI is unavailable

| Situation | What happens |
|---|---|
| AI service down, slow (>20 s) or rate-limited | The inquiry **still saves** and the visitor still sees the thank-you page. The app retries brief errors twice, then logs the failure. The inquiry simply has no AI suggestion yet. |
| No API key set (`ANTHROPIC_API_KEY` empty) | AI is switched off. Everything else works normally. |
| Key expired, deleted or out of credit | Same as "service down": inquiries save, triage is skipped and logged. |
| **Catching up** | Automatic: about 15 seconds after the app starts, it triages any inquiries that have no suggestion yet (up to 200 per start). This also fills in sample data on a freshly built database. To do it by hand, run `npm run triage:pending`; it is safe to run any time. |

Staff can always triage inquiries by hand in the admin site; the AI only saves time.

## Accuracy

Tested on 33 realistic inquiries (30 real, 3 spam) against an answer key the team wrote before the test. The model never sees the key. Full results: [`docs/ai-accuracy-results.md`](ai-accuracy-results.md).

| Measure | Result |
|---|---|
| Inquiry type | 28 of 30 (93%) |
| Main pillar | 27 of 30 (90%) |
| Likely value | 26 of 30 (87%) |
| Spam caught | 3 of 3 |
| Real inquiries wrongly flagged as spam | 0 of 30 |
| Average response time | 1.9 seconds |

To re-run: `npm run ai:test` (costs about one cent).

## Known limits and next steps

- The AI doesn't see the pillars the person ticked on the form or their earlier inquiries, which caused 2 of the 3 pillar misses. Adding the ticked pillars would likely fix them without sending any personal information.
- "Likely value" is a judgment call; staff should treat it as a hint, not a ranking.
- The admin screen for reviewing and overriding suggestions is part of the admin site build.
