# Automated test results

Run on 2026-12-17T09:29:22.303Z against a throwaway in-memory Postgres (fresh database for every suite). Staging and production are never touched.

## admin-dashboard — 49/49 passed

| Area | Test case | Result |
|---|---|---|
| all branches | dashboard loads for all branches | PASS |
| all branches | Total Sale = transactions in the selected range (4), got 4 | PASS |
| all branches | Today Earning = 1000 + 1644 + (500 - 100) + 300 = 3344, got 3344 | PASS |
| all branches | critical alerts = 1 out of stock at Alpha (the low item is not critical), got 1 | PASS |
| all branches | empty branch: 0 SKUs, 0 out of stock, health N/A (not 100) | PASS |
| all branches | Alpha: 3 SKUs, 1 out, health 33.3, got 3/1/33.3 | PASS |
| all branches | branch list = all branches + the All entry | PASS |
| one branch | Alpha only: 1000 + 1644 + 400 = 3044, got 3044 | PASS |
| one branch | one branch reported as the single filter | PASS |
| several branches (branch_ids) | Alpha + Beta = 3344, got 3344 | PASS |
| several branches (branch_ids) | stock table lists only the chosen branches | PASS |
| several branches (branch_ids) | a branch outside the company gives 404 | PASS |
| one branch view (branch detail) | branch detail loads for Alpha | PASS |
| one branch view (branch detail) | Alpha revenue today = 1000 + 1644 + 500 = 3144, got 3144 | PASS |
| one branch view (branch detail) | average of Alpha (3144) and Beta (300) = 1722, got 1722 | PASS |
| one branch view (branch detail) | heatmap squares add up to Alpha revenue 3144, got 3144 | PASS |
| one branch view (branch detail) | top cashier is Ali: 2 items, 1000 revenue, got | PASS |
| one branch view (branch detail) | Sara is listed with her 1 sale and 0 items | PASS |
| one branch view (branch detail) | items add up to 2 (exchanges and cashier-less sales excluded) | PASS |
| one branch view (branch detail) | every listed cashier has a name | PASS |
| one branch view (branch detail) | top product at Alpha is A-OK: 2 units, 1000 | PASS |
| one branch view (branch detail) | only one product sold at Alpha, so no separate lowest list | PASS |
| one branch view (branch detail) | seed: Alpha has 1 pending leave, company has 2 (Alpha and Beta) | PASS |
| one branch view (branch detail) | Beta: revenue 300, same company average 1722 | PASS |
| one branch view (branch detail) | branch outside the company gives 404 | PASS |
| one branch view (branch detail) | company margin today = item profit 1270 / all sales 3444 = 36.9 %, got 36.9 | PASS |
| one branch view (branch detail) | Alpha top staff are Ali, Sara, Omar (Zed is at Beta), got Ali,Sara,Omar | PASS |
| one branch view (branch detail) | Ali: score 90, rank 2 of 4 in company, got 90 2/4 | PASS |
| one branch view (branch detail) | Ali handled 1000 of sales, got 1000 | PASS |
| one branch view (branch detail) | Beta: only Zed, ranked 1 of 4 in company | PASS |
| employee ranking follows the selected range | 40-day range: Old (99, scored 40 days ago) ranks first, got Old,Ali,Sara,Omar | PASS |
| employee ranking follows the selected range | 40-day range: Ali is 3 of 5 in company, got 3 of 5 | PASS |
| employee ranking follows the selected range | today only: Old (scored 40 days ago) is not ranked | PASS |
| all branches extras (company endpoint) | company endpoint loads | PASS |
| all branches extras (company endpoint) | daily by branch: Alpha first with 3144 from 3 sales, got Alpha 3144 3 | PASS |
| all branches extras (company endpoint) | daily by branch: Beta second with 300 | PASS |
| all branches extras (company endpoint) | day total = 3444, got 3444 | PASS |
| all branches extras (company endpoint) | top product A-OK 1000, split by branch (Alpha) | PASS |
| all branches extras (company endpoint) | company top staff by score: Zed, Ali, Sara, Omar; got Zed,Ali,Sara,Omar | PASS |
| all branches extras (company endpoint) | needs attention: 2 waiting, soonest start date first, plain date | PASS |
| all branches extras (company endpoint) | branch_ids filter: only Beta in the daily list | PASS |
| all branches extras (company endpoint) | branch_ids filter: Zed only; Beta has 1 waiting request | PASS |
| approve and reject leave requests | before: Alpha 1 waiting, company 2, got 1/2 | PASS |
| approve and reject leave requests | leave dates are plain YYYY-MM-DD, got 2026-12-22 | PASS |
| approve and reject leave requests | reject without a reason is allowed (dev notes: optional), got 200 | PASS |
| approve and reject leave requests | second decision on the same leave is refused (400), got 400 | PASS |
| approve and reject leave requests | after reject: Alpha 0 waiting, company 1 | PASS |
| approve and reject leave requests | approve Beta leave (200), got 200 | PASS |
| approve and reject leave requests | after approve: no leave requests waiting in the company | PASS |

## Unit tests (validators, email templates, HTTP smoke, live-push hub)

1 passed, 0 failed.

**Totals: 50 passed, 0 failed.**
