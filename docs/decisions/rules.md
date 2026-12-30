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

## 11. Editing custom plans (Flow 8.6)

| # | Rule | Status |
|---|------|--------|
| C1 | A custom plan, including an Enterprise License, is edited only in the Subscriptions module (Custom tiers tab). | Built (Super Admin) |
| C2 | The B2B account's Subscription tab shows a banner for a custom plan: it can only be edited in the Subscriptions module, with a link to it. | Built (Super Admin) |

## 12. Enterprise White-Label License (Flow 8)

A one-time licence. Its fee is paid in named milestones. Each milestone is invoiced, reminded and tracked on its own.

| # | Rule | Status |
|---|------|--------|
| E1 | A licence is one-time: no recurring invoices. | Built |
| E2 | The licence fee is split into milestones. Each has a name and a price. One milestone means one invoice for the whole fee. | Built |
| E3 | Milestone prices must add up exactly to the licence fee. Saving is refused until the remaining amount is 0. | Built |
| E4 | Only the first milestone is invoiced at creation (Flow 8.1), or at the effective moment for an existing company (Flow 8.2). The due date is the payment term after issue. A due date later than the licence issue date is refused, with a message. | Built |
| E5 | Other milestones are shown as scheduled, with no invoice. When a milestone is marked paid, the Super Admin is asked for the date the next milestone is sent to the Company Admin. The date cannot be in the past or after the licence issue date. If it is today the invoice is issued at once; otherwise the daily job issues it on that date. | Built |
| E6 | When the next milestone is scheduled, its price can be edited and later milestones are rebalanced so the total equals the fee. The last milestone is the remainder and cannot be edited. Issued or paid milestones are never edited. | Built |
| E7 | When the last milestone is paid, no prompt appears. The licence is Fully Paid and the Company Admin gets a confirmation. | Built (Fully Paid flag and confirmation email) |
| E8 | The licence issue date is the end date by which the full amount must be cleared. It is chosen, with no default of "now", and must be after creation. | Built |
| E9 | If the issue date is reached with a milestone unpaid or not yet issued, the licence is flagged "Payment incomplete at license issue date". The Super Admin gets an in-app alert and the Company Admin a reminder email. Nothing is blocked. | Built (flag, Company Admin reminder email, and the alert on the Super Admin invoices screen) |
| E10 | A milestone that is not paid by its due date becomes Overdue, with the normal overdue reminders. A milestone that is not issued cannot be overdue. | Built (invoice rules apply per invoice) |
| E11 | A cancelled milestone invoice does not count as paid. The milestones must be rebalanced to the fee. | Built |
| E12 | Limits: six, each defaulting to Unlimited and settable to a number. They are enforced as plan limits. | Built (set in the creation form and editable later, logged; enforced on the server once live) |
| E13 | Branding (product name, logo, colour, domain), environment notes and delivery type (hosting or source code) are optional and stored. The provisioning status is removed. | Built (editable from the Subscriptions module; provisioning removed from the form; the column stays in the database until a later migration) |
| E14 | A contract PDF is uploaded when the licence is created (required). It is sent with the first milestone invoice. | Built (contract upload; email attachment) |
| E17 | When the first milestone is marked paid, the signed contract and the signed NDA are each uploaded as a PDF. The first milestone cannot be marked paid without both. | Built (tested) |
| E18 | The contract and the NDA are uploaded as PDFs when the licence is created, and both are sent with the first invoice. Contract and NDA templates with placeholders and versions (spec 8.5) are **not** part of the build. | Built (uploaded PDFs; 8.5 templates not required) |
| E15 | For an existing company, "Effective from" is Next billing cycle, or Immediate, or a chosen future date and time with timezone. At that moment the current recurring subscription ends and its upcoming invoice is cancelled. Nothing already paid is refunded. | Built (scheduled path and tests; the Effective from choice is in the form) |
| E16 | Changing the licence fee never changes an issued invoice. Unissued milestones are rebalanced to the new fee. | Built (fee change rebalances the unissued milestones; issued invoices unchanged) |
| E19 | Add Company can save the Enterprise White-Label License with the company, in one transaction. If the form is closed, or the licence is refused, nothing is stored. | Built (tested) |
| E20 | The plus button on Add Company opens the same chooser as the Subscription tab: Custom Limits or Enterprise White-Label License. | Built |
| E21 | A review step shows the fee, milestones, limits, issue date and the start (with time zone) before anything is saved. | Built |
| E22 | Each milestone has its own note, kept on the milestone and shown on its invoice. It can be changed until the milestone is issued, and the next milestone's note is set when it is scheduled. | Built (tested) |
| E23 | A live licence is edited from the Subscriptions module (Custom tiers): name, branding, domain, notes, delivery type, limits and fee. Every change is logged. | Built (tested) |
| E24 | The licence badge (name, company, licence ID, issue date, product name and logo) appears on the Super Admin licence record and the Company Admin plan card. | Built |
| E25 | Limits are checked on the server when an item is added. Over-limit adds are refused with the usual message. | Built (tested) |
| E26 | Milestone invoices get the usual payment reminders: 7 and 1 days before due, on the due date, and overdue on days 1, 7 and 14. | Built (tested) |
| E27 | Branch managers and inventory managers are not typed. Each branch has one of each, so both limits follow the Branches limit automatically, on save and on read. The "daily sales" limit is not part of the system and is not added. "Total employees" stays as an optional extra limit. | Decided by the user (built, tested) |
| E28 | A licence PDF can be any PDF file up to 5 MB. Only the file type and size are checked, not the contents. | Built (tested) |
| E29 | The four licence documents (contract, NDA, signed contract, signed NDA) are listed with a download on the Super Admin licence panel and on the Company Admin plan card. | Built |

**Open points (for discussion with Sir Kamran):**
- E8: whether the licence is handed over only when fully paid, or on the issue date regardless.
- E5: the next milestone date is taken as the date the invoice is sent, not the due date.
- E13: whether branding shows in the Company Admin portal and the client login page, or is stored only for setup.
- Whether the Company Admin signs or accepts the Contract and NDA, and whether a signed copy is stored.
- Ending or replacing a licence (moving back to a standard tier): not covered, as there is no billing cycle for a one-time licence.
- Whether provisioning waits for payment.

## Change log
- 2026-12-29: first version, written from the meeting notes and the answers given since then.
- 2026-12-29: Flow 7 (tier lifecycle, default tier) built and tested; A1 to A7 and D4 marked Built.
- 2026-12-29: Section 11 (custom plan editing banner, C1 and C2) added. Section 12 (Flow 8 enterprise licence) added as the agreed spec; its milestone, limit, document and effective-date rules are Pending.
- 2026-12-30: Milestones built (E2 to E8, E10, E11, E16): creation with milestones, first invoice at creation, mark paid, next send date with rebalance, daily issue, cancel unlinks, fully paid and incomplete flags. Contract PDF upload and signed copy built (E14, E17). Contract and NDA templates (E18) deferred. Provisioning status removed from the screens (the column stays in the database until a later migration drops it). Still pending: limits (E12), the effective-date option for existing companies (E15), and branding on the Company Admin side.
- 2026-12-30 (later): Effective-date option for existing companies built (E15): a scheduled licence keeps the current plan until its start, invoices nothing before it, and cancels the old upcoming invoices when it starts. Licence limits built in the creation form and enforced once live (E12). Payment schedule added to the licence invoice and PDF. Notices built: licence incomplete at issue date (once per licence) and licence fully paid, both with the contract and invoice attached where relevant. Company Admin view built: licence card with progress, milestone schedule, contract and signed-copy downloads, and the incomplete banner. Licence suite 18/18 passing. Still pending: in-app Super Admin alert (E9), editing limits of an enterprise licence, and effective-date for licence fee changes (E16).
- 2026-12-30 (verification round): Checked Flow 8 against the pasted spec (8.1 to 8.6; 8.5 templates not required). Built: Add Company saves the licence in the same transaction (E19); the plus button uses the shared chooser (E20); review step (E21); per-milestone notes (E22); licence edit with fee rebalance and logging (E16, E23); the in-app incomplete alert (E9); the licence badge (E24); the enterprise tier edit opens the licence editor. Backend suites: pricing 9, planblock 5, golive 8, flows 21, licence 25, all passing. Browser test and the push and merge come next. Open decisions: E27.
- 2026-12-30 (documents and limits): Branch managers and inventory managers now follow the Branches limit (E27); the daily sales limit is not added. The NDA is a second uploaded PDF, sent with the contract on the first invoice (E18). Both signed copies are uploaded when the first milestone is paid (E17). Uploaded PDFs are checked for type and size only (E28). The four documents are shown on both screens (E29). Browser test still pending.
