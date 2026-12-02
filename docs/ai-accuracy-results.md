# AI triage accuracy test

- **Date:** 2026-12-01 22:12 UTC
- **Model:** claude-haiku-5-5
- **Inquiries tested:** 33 (30 real, 3 spam)
- **Answer key:** `srca.ai_eval_label`, written by the team before the test; the model never sees it.
- **Spam rule:** flagged when spam_score is 0.5 or higher.

## Results

| Measure | Result |
|---|---|
| Inquiry type correct (real inquiries) | 28 of 30 (93%) |
| Main pillar correct (real inquiries) | 27 of 30 (90%) |
| Likely value correct (real inquiries) | 26 of 30 (87%) |
| Spam caught | 3 of 3 |
| Real inquiries wrongly flagged as spam | 0 of 30 |
| Average response time | 1.9 s |
| Tokens used (whole test) | 56,770 in, 11,096 out |
| Average tokens per inquiry | 1720 in, 336 out |

Use the average tokens per inquiry with the model's current price per million tokens to estimate the monthly cost in the AI doc.

## Every inquiry

| # | Expected type / pillar / value | AI type / pillar / value | Spam (expected → AI score) | Type | Pillar | Value |
|---|---|---|---|---|---|---|
| 1 | donor / education / medium | donor / education / medium | real → 0.02 | yes | yes | yes |
| 2 | donor / basic-needs / medium | donor / basic-needs / medium | real → 0.02 | yes | yes | yes |
| 3 | donor / basic-needs / low | donor / basic-needs / low | real → 0.02 | yes | yes | yes |
| 4 | donor / job-creation / high | funder / job-creation / high | real → 0.10 | **no** | yes | yes |
| 5 | donor / education / medium | donor / education / medium | real → 0.02 | yes | yes | yes |
| 6 | funder / education / high | funder / education / high | real → 0.02 | yes | yes | yes |
| 7 | funder / basic-needs / high | funder / basic-needs / high | real → 0.05 | yes | yes | yes |
| 8 | university / job-creation / medium | university / job-creation / medium | real → 0.05 | yes | yes | yes |
| 9 | university / job-creation / medium | university / job-creation / medium | real → 0.05 | yes | yes | yes |
| 10 | university / basic-needs / medium | university / basic-needs / medium | real → 0.02 | yes | yes | yes |
| 11 | business / basic-needs / high | business / basic-needs / medium | real → 0.05 | yes | yes | **no** |
| 12 | business / job-creation / medium | business / job-creation / medium | real → 0.20 | yes | yes | yes |
| 13 | volunteer/mentor / job-creation / medium | volunteer/mentor / job-creation / medium | real → 0.02 | yes | yes | yes |
| 14 | volunteer/mentor / education / low | volunteer/mentor / education / medium | real → 0.02 | yes | yes | **no** |
| 15 | other / job-creation / low | other / job-creation / low | real → 0.02 | yes | yes | yes |
| 16 | other / education / medium | other / basic-needs / low | real → 0.05 | yes | **no** | **no** |
| 17 | other / - / none | other / education / low | spam → 0.97 |  |  |  |
| 18 | other / - / none | funder / job-creation / low | spam → 0.97 |  |  |  |
| 19 | other / - / none | other / education / low | spam → 0.97 |  |  |  |
| 20 | donor / job-creation / low | donor / job-creation / low | real → 0.02 | yes | yes | yes |
| 21 | donor / job-creation / low | donor / basic-needs / low | real → 0.05 | yes | **no** | yes |
| 22 | donor / education / low | donor / basic-needs / low | real → 0.02 | yes | **no** | yes |
| 23 | business / basic-needs / medium | business / basic-needs / medium | real → 0.10 | yes | yes | yes |
| 24 | funder / job-creation / high | funder / job-creation / high | real → 0.02 | yes | yes | yes |
| 25 | funder / basic-needs / high | funder / basic-needs / high | real → 0.05 | yes | yes | yes |
| 26 | funder / education / high | funder / education / high | real → 0.02 | yes | yes | yes |
| 27 | university / job-creation / medium | university / job-creation / medium | real → 0.02 | yes | yes | yes |
| 28 | university / job-creation / low | university / job-creation / medium | real → 0.02 | yes | yes | **no** |
| 29 | business / job-creation / medium | volunteer/mentor / job-creation / medium | real → 0.10 | **no** | yes | yes |
| 30 | donor / education / low | donor / education / low | real → 0.05 | yes | yes | yes |
| 31 | volunteer/mentor / basic-needs / medium | volunteer/mentor / basic-needs / medium | real → 0.02 | yes | yes | yes |
| 32 | other / education / medium | other / education / medium | real → 0.05 | yes | yes | yes |
| 33 | donor / job-creation / medium | donor / job-creation / medium | real → 0.02 | yes | yes | yes |

## What it got wrong (type, pillar or spam)

- **#4**: expected donor / job-creation, AI said funder / job-creation. AI's reason: "Sender is a Managing Partner evaluating year-end gifts and requesting due-diligence documents (financials, board list, 501(c)(3) confirmation), which fits a funder reviewing SRCA; the form's "donor" selection is overridden since they're evaluating an institutional gift, and the $5,000-$24,999 range "
  - Message: "I run a small wealth-management firm and am evaluating year-end gifts. Please send your most recent financials, board list and confirmation of 501(c)(3) status...."
  - *Why:* Borderline case. The sender owns a firm and asks for financials, a board list and 501(c)(3) proof, which is how a funder behaves, but they are giving personally and picked "donor" on the form. The AI's reasoning is defensible; staff would set the final type. Pillar and value were both right.
- **#16**: expected other / education, AI said other / basic-needs. AI's reason: "A reporter from Deseret News requesting an interview with SRCA founders for a feature, which fits the media category rather than any donor or partner type."
  - Message: "I'm writing a feature on Utah families serving in the Pacific and would like to interview your founders about SRCA. Deadline is mid-December."
  - *Why:* The message isn't about any one pillar. The reporter wants a general feature on the founders. Our answer key picked education somewhat arbitrarily. Type ("other") was correct, which is what matters for routing a media request.
- **#21**: expected donor / job-creation, AI said donor / basic-needs. AI's reason: "Individual donor (giving under $500) asking whether SRCA issues year-end tax receipts; follow-up to an earlier question, no pillar signal beyond general accountability."
  - Message: "Following up on my earlier question. Also, does SRCA send year-end tax receipts?"
  - *Why:* The only pillar clue is in this person's earlier inquiry (about the farm pilot), which the AI doesn't see; it only reads the current message. Possible improvement: include the pillars the person ticked on the form and their previous inquiry.
- **#22**: expected donor / education, AI said donor / basic-needs. AI's reason: "Individual from New Zealand asking whether non-US residents can donate and whether NZD is accepted; giving range under $500, so low value, and the sender has no pillar-specific ask."
  - Message: "Kia ora, I'm Samoan-Kiwi with family in the Solomons. Can people outside the US donate, and in NZD?"
  - *Why:* The message names no pillar; the person ticked education on the form, but the AI isn't given the ticked pillars. Same improvement as #21.
- **#29**: expected business / job-creation, AI said volunteer/mentor / job-creation. AI's reason: "Sender offers personal poultry expertise and monthly video advice for SRCA's chicken operation, so it is volunteer/mentor rather than the form's business selection; no product or in-kind goods are offered."
  - Message: "I run a 3rd-generation poultry farm. Happy to advise on brooding, feed costs and disease prevention for your chicken operation. Could do video calls monthly."
  - *Why:* Borderline case. The sender owns a business but offers their own time and advice, not products or goods, which matches our definition of volunteer/mentor. The answer key used "business" because they picked it on the form. Either label routes the inquiry to the right person.

Value (low/medium/high) is a judgment call, so value misses are listed in the table above but not here.

## Takeaways

- **Spam:** caught all 3 with no real inquiries flagged, which matters most for a small staff.
- **Most misses are judgment calls**, not clear errors: 2 of the 5 are inquiries where a person could reasonably pick either label (#4, #29), and 3 are pillar misses on messages that don't mention a pillar (#16, #21, #22).
- **Value misses (4)** were all one step off (low vs medium, medium vs high), never low vs high.
- **Improvement for next version:** send the AI the pillars the person ticked on the form. This would likely fix #21 and #22 without sending any personal information.
- **Staff stay in control:** every suggestion can be changed in the admin site, and changes are logged so accuracy can be tracked over time.