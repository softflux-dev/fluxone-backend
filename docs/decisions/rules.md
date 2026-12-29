# Billing rules (subscriptions, invoices, plan limits)

Source: meeting of 23 Dec with Hammad (documentation by Zainab Bibi), and the decisions taken after it.
Status column: **Built** = implemented on `development` in fluxone-backend and fluxone-super-admin.
**Pending** = agreed, not yet implemented.

The backend code cites decision numbers (D22, D34, R10 and so on). Those numbers came from an earlier decision log that is not in this repository. This file states the rules directly, so each rule can be checked without that log.

## 1. Plan limits

| # | Rule | Status |
|---|------|--------|
| L1 | Limits are per company: employees and products count across the whole company, not per branch. | Built |
| L2 | Trigger points: branches, branch managers, inventory managers, cashiers (and total employees), products, bundles. | Built |
| L3 | A sales-per-day limit is **not** part of the plan. | Agreed |
| L4 | A limit is enforced on the server. The UI only shows it. | Built |
| L5 | Usage is counted from the records, not stored. | Built |

## 2. When a plan change takes effect

| # | Change | Rule | Status |
|---|--------|------|--------|
| P1 | Standard → standard | Always from the next billing cycle. No immediate or chosen-time option, on the server or in the UI. | Built |
| P2 | Standard → custom | The Super Admin chooses: next billing cycle, immediately, or a chosen date and time (with timezone). | Built |
| P3 | Custom → standard | Next billing cycle. | Built |
| P4 | Custom → custom | The three options, as in P2. | Built |
| P5 | Chosen date and time | Must be in the future, and no later than the next billing date. | Built |
| P6 | Nothing changes before the effective moment. A scheduled change is visible to both the Super Admin and the Company Admin. | Built |
| P7 | A scheduled change can be cancelled by the Super Admin before it takes effect. | Built |
| P8 | Every plan change is written to the company's plan history, with who made it and when. | Built |

## 3. Money for plan changes

| # | Rule | Status |
|---|------|--------|
| M1 | Prepaid: a plan is paid for its current period. Nothing already paid is refunded. | Built |
| M2 | Immediate upgrade: the difference is invoiced at once, on an adjustment invoice. | Built |
| M3 | **Immediate adjustment invoices are due 48 hours after issue.** Cycle invoices use the billing payment term (default 7 days). Chosen-time changes use the payment term. | Built |
| M4 | Immediate downgrade: nothing is charged and nothing is refunded. The difference is a credit, applied to the next invoice. If the credit is larger than that invoice, the rest carries to the following invoice. | Built |
| M5 | Chosen-time change: the adjustment is made at the chosen moment, the same way as an immediate change. | Built |
| M6 | A PKR 0 invoice is recorded as Paid automatically (it needs no payment). | Built |
| M7 | Upcoming invoices show the price of the current plan. A tier edit updates the upcoming invoice's price (see T2). | Built |

## 4. Going live

| # | Rule | Status |
|---|------|--------|
| G1 | A paid plan is not in force until its activation invoice is paid. Until then the previous plan stays in force. | Built |
| G2 | A free plan, or a change with nothing to pay, is in force at once. | Built |

## 5. Over-limit handling

| # | Rule | Status |
|---|------|--------|
| O1 | A company above a limit gets a warning, and the 48-hour window starts at the moment the new limit takes effect. | Built |
| O2 | During the 48 hours the Company Admin chooses which branches, employees and desktop app users stay active. The screen shows used against limit and does not save a selection still over the limit. | Built (server rule), UI partly |
| O3 | After 48 hours the system blocks the excess, keeping the oldest items by system ID. Blocked data is kept, nothing is deleted. | Built |
| O4 | A reminder is sent 24 hours before the window ends. | Built |
| O5 | A blocked user sees only a message that the company has exceeded its plan limit, with the support contact. | Built |
| O6 | Upgrading the plan removes system blocks, as far as the new limits allow. | Built |

## 6. Tier edits (Flow 6)

| # | Rule | Status |
|---|------|--------|
| T1 | A tier edit takes effect from each company's **next billing cycle**. Until then the company keeps its current price and limits. | Built |
| T2 | At the edit, each company's upcoming invoice shows the new price. Invoices already issued never change. | Built |
| T3 | Each company gets a notice (email) and a plan-history entry ("Tier limits upgraded", "Tier limits downgraded", "Tier price changed", or both). | Built (email, history); in-app banner shown on Company Admin invoices page |
| T4 | A limit lowered below current usage follows O1–O3 from the effective date. | Built |
| T5 | Before saving, the Super Admin sees the companies on the tier and how many are already above a lowered limit. | Built |
| T6 | A free tier that becomes paid, or a paid tier that becomes free, follows T1 and T2. A PKR 0 invoice is issued from the cycle date. | Built |
| T7 | Free plans have no billing cycle and no recurring invoices. A limit change on a free plan applies on the next monthly date after the company's start. | Built |

## 7. Free plans

| # | Rule | Status |
|---|------|--------|
| F1 | Every free plan (standard or custom) gets a PKR 0 invoice, recorded as Paid, **at the start**: on assignment, or when an immediate change moves the company onto it. | Built |
| F2 | Free plans get no recurring PKR 0 invoices. | Agreed |

## 8. Default tier

| # | Rule | Status |
|---|------|--------|
| D1 | One standard tier is the default, given to every new company. It is initially Free. | Built (first tier becomes default) |
| D2 | The default tier must always exist. | Built |
| D3 | The default is pre-selected in the Add Company plan dropdown. | Built |
| D4 | The default tier cannot be deactivated or deleted. To change it, make another Active tier the default first. | Built (Flow 7) |
| D5 | An Inactive tier cannot be made the default. | Built |

## 9. Tier lifecycle (Flow 7)

| # | Action | Rule | Status |
|---|--------|------|--------|
| A1 | Deactivate | Allowed only if no company is on the tier. A company is "on" the tier if its current subscription is on it, or it has a scheduled change to it. Otherwise the server refuses, and the dialog says how many companies are on it and that it cannot be deactivated. | Built |
| A2 | After deactivation | The tier leaves the Add Company and Change Plan dropdowns. It stays in the Tiers table with Inactive status. | Built |
| A3 | Activate | The tier returns to the plan dropdowns. | Built |
| A4 | No company can ever be on an inactive tier. Assignment, scheduling and edits to an inactive standard tier are refused. | Built |
| A5 | Delete | Allowed only if no company has ever used the tier: no subscription (current, ended or scheduled) refers to it. A tier with any history cannot be deleted. Tiers never assigned can be deleted. | Built |
| A6 | Every activate, deactivate, delete and default change is written to the audit log, with who and when. | Built |
| A7 | All these rules are checked on the server. The UI only shows them. If a company moves onto the tier while the dialog is open, the server refuses and asks the user to refresh. | Built |

**Open points (to confirm):**
- A1: scheduled changes count as "on the tier", so a pending change cannot land on an inactive tier.
- A5: the sentence "if a history exists … the tier can be deleted but history is kept" conflicts with the delete rule and the blocked case. This file follows the delete rule: a tier with any history cannot be deleted.
- A5: invoices count as history when they belong to a subscription of the tier.
- Editing an Inactive tier is allowed, so it can be prepared before it is re-activated.

## 10. Payment terms

| # | Rule | Status |
|---|------|--------|
| PT1 | Billing payment term is set in Billing settings (0 to 90 days, default 7). | Built |
| PT2 | Immediate adjustment invoices: 48 hours (M3). | Built |

## Change log
- 2026-12-29: first version, written from the meeting notes and the answers given since then.
- 2026-12-29: Flow 7 (tier lifecycle, default tier) built and tested; A1 to A7 and D4 marked Built.
