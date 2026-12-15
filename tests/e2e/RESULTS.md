# Automated test results

Run on 2026-12-15T15:46:23.065Z against a throwaway in-memory Postgres (fresh database for every suite). Staging and production are never touched.

## super-admin-core — 60/60 passed

| Area | Test case | Result |
|---|---|---|
| login | Wrong password is refused | PASS |
| login | Sign-in works and ignores capital letters in the email | PASS |
| login | Signed-in Super Admin can load their own profile | PASS |
| create company | Super Admin creates a company | PASS |
| create company | New company has the right status, currency and admin details | PASS |
| create company | Company ID follows the standard format: code from the name + CMP (Acme Traders = ACM-CMP-00001) | PASS |
| create company | The Company Admin gets an ID in the same format (ACM-ADM-00001) | PASS |
| create company | Companies can be searched by their ID | PASS |
| create company | Companies can be found by their admin's ID | PASS |
| create company | A set-password email is sent to the admin | PASS |
| duplicates are generic and normalised | Same company name with different capitals/spaces gets one generic duplicate message | PASS |
| duplicates are generic and normalised | Same admin email in capitals gets the same generic duplicate message | PASS |
| duplicates are generic and normalised | A currency the platform does not support is refused | PASS |
| admin cannot log in before setting a password; invite flow | Admin cannot sign in before setting a password | PASS |
| admin cannot log in before setting a password; invite flow | The set-password link shows the company name | PASS |
| admin cannot log in before setting a password; invite flow | Resending the link works and says 72 hours | PASS |
| admin cannot log in before setting a password; invite flow | Resending creates a new link | PASS |
| admin cannot log in before setting a password; invite flow | The old link stops working after a resend | PASS |
| admin cannot log in before setting a password; invite flow | A weak password is refused | PASS |
| admin cannot log in before setting a password; invite flow | Admin sets a password with the link | PASS |
| admin cannot log in before setting a password; invite flow | The link cannot be used a second time | PASS |
| admin cannot log in before setting a password; invite flow | Resend is refused once the password is set | PASS |
| admin cannot log in before setting a password; invite flow | Company Admin can sign in after setting the password | PASS |
| list / detail / dashboard | Search finds a company by its admin name | PASS |
| list / detail / dashboard | Blocked filter shows nothing when nothing is blocked | PASS |
| list / detail / dashboard | Company detail loads with admin and currency | PASS |
| list / detail / dashboard | A malformed company ID is refused | PASS |
| list / detail / dashboard | Dashboard totals are correct | PASS |
| edit: currency + admin email | Saving without changes does nothing and does not fail | PASS |
| edit: currency + admin email | Company, currency and admin changes are saved | PASS |
| edit: currency + admin email | Changing the admin email signs the admin out | PASS |
| edit: currency + admin email | The old email can no longer sign in | PASS |
| edit: currency + admin email | The new email signs in | PASS |
| edit: currency + admin email | Company can be renamed | PASS |
| edit: currency + admin email | Changing only capital letters of the company name is allowed | PASS |
| edit: currency + admin email | Renaming to another company's name gets the generic duplicate message | PASS |
| block / unblock | Super Admin blocks a company | PASS |
| block / unblock | A signed-in user of the blocked company is stopped | PASS |
| block / unblock | Nobody from the blocked company can sign in | PASS |
| block / unblock | Blocking an already blocked company is refused | PASS |
| block / unblock | Super Admin unblocks the company | PASS |
| block / unblock | Sign-in works again after unblock | PASS |
| history (role only, no names) | History records "Account Created" | PASS |
| history (role only, no names) | History records "Set-Password Link Resent" | PASS |
| history (role only, no names) | History records "Details Updated" | PASS |
| history (role only, no names) | History records "Account Blocked" | PASS |
| history (role only, no names) | History records "Account Unblocked" | PASS |
| history (role only, no names) | History shows only the role (Super Admin), never a person's name | PASS |
| history (role only, no names) | History note mentions the currency change and the sign-out | PASS |
| settings | Super Admin can update their own profile | PASS |
| settings | Changing email asks for the current password | PASS |
| settings | A 6-digit code is sent to the new email | PASS |
| settings | A wrong code is refused | PASS |
| settings | The right code changes the email | PASS |
| settings | Super Admin is signed out after changing email | PASS |
| settings | Signing in with the new email works | PASS |
| settings | Super Admin can change their password | PASS |
| settings | Super Admin is signed out after changing password | PASS |
| settings | The new password works | PASS |
| settings | Logging out ends the session | PASS |

## change-requests — 24/24 passed

| Area | Test case | Result |
|---|---|---|
| Setup | Admin sets a password with the link | PASS |
| Setup | Company Admin signs in | PASS |
| Setup | The live stream starts with the current pending count | PASS |
| submit | A request with no changes is refused | PASS |
| submit | Currency cannot be requested by a Company Admin | PASS |
| submit | An invalid phone number is refused | PASS |
| submit | Company Admin submits a change request | PASS |
| submit | A second request is refused while one is pending | PASS |
| submit | The live stream pushes "1 pending" at once | PASS |
| list | Super Admin sees the pending request with company and admin | PASS |
| list | Searching requests by company name works | PASS |
| list | A Company Admin cannot open Super Admin pages | PASS |
| reject needs reason, then cancel path | Rejecting needs a reason | PASS |
| reject needs reason, then cancel path | Company Admin sees their own requests and current details | PASS |
| reject needs reason, then cancel path | Company Admin cancels a pending request | PASS |
| reject needs reason, then cancel path | A cancelled request cannot be approved | PASS |
| approve | Company Admin can send a new request after cancelling | PASS |
| approve | Super Admin approves a request | PASS |
| approve | Approved changes appear on the admin account | PASS |
| approve | Approving an email change signs the admin out | PASS |
| approve | A request cannot be approved twice | PASS |
| approve | History records submitted, cancelled and approved requests with the right role | PASS |
| approve | The live stream pushes "0 pending" after approval | PASS |
| approve | Super Admin rejects a request with a reason | PASS |

## block-and-session — 10/10 passed

| Area | Test case | Result |
|---|---|---|
| Blocking a company stops every user and the POS | Company Admin session works before the block | PASS |
| Blocking a company stops every user and the POS | Super Admin blocks the company | PASS |
| Blocking a company stops every user and the POS | Old session now answers 403 TENANT_BLOCKED (so an offline POS learns why on reconnect) | PASS |
| Blocking a company stops every user and the POS | POS sync stream reconnect answers 403 TENANT_BLOCKED | PASS |
| Blocking a company stops every user and the POS | Company Admin cannot sign in while blocked | PASS |
| Blocking a company stops every user and the POS | Blocking twice is refused | PASS |
| Unblocking restores access | Super Admin unblocks the company | PASS |
| Unblocking restores access | Old session stays dead after unblock (user signs in again) | PASS |
| Unblocking restores access | Company Admin signs in again after unblock | PASS |
| Unblocking restores access | History records both actions | PASS |

## profile-photo — 7/7 passed

| Area | Test case | Result |
|---|---|---|
| Profile photo upload | A file that only claims to be a PNG is rejected | PASS |
| Profile photo upload | A PDF is rejected | PASS |
| Profile photo upload | A real PNG uploads and returns a URL | PASS |
| Profile photo upload | A non-URL value for the photo is rejected | PASS |
| Photo change request is reviewed | Photo change request is submitted | PASS |
| Photo change request is reviewed | Super Admin approves it | PASS |
| Photo change request is reviewed | The approved photo shows on the admin profile at next sign-in | PASS |

## notifications — 14/14 passed

| Area | Test case | Result |
|---|---|---|
| block and unblock emails | Super Admin blocks a company | PASS |
| block and unblock emails | Blocking a company emails its Company Admin (suspended) | PASS |
| block and unblock emails | Super Admin unblocks the company | PASS |
| block and unblock emails | Unblocking a company emails its Company Admin (restored) | PASS |
| new request reaches the Super Admin | A change request gets a REQ- ID | PASS |
| new request reaches the Super Admin | The Super Admin is emailed when a Company Admin submits a request | PASS |
| approval | Super Admin approves a request | PASS |
| approval | Approving a request emails the Company Admin | PASS |
| approval | Approval appears in the Company Admin in-app notifications | PASS |
| rejection | second request | PASS |
| rejection | Super Admin rejects a request with a reason | PASS |
| rejection | Rejecting a request emails the Company Admin with the reason | PASS |
| rejection | Rejection appears in the in-app notifications with the reason | PASS |
| rejection | The unread count includes both notices | PASS |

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
| approve and reject leave requests | leave dates are plain YYYY-MM-DD, got 2026-12-20 | PASS |
| approve and reject leave requests | reject without a reason is allowed (dev notes: optional), got 200 | PASS |
| approve and reject leave requests | second decision on the same leave is refused (400), got 400 | PASS |
| approve and reject leave requests | after reject: Alpha 0 waiting, company 1 | PASS |
| approve and reject leave requests | approve Beta leave (200), got 200 | PASS |
| approve and reject leave requests | after approve: no leave requests waiting in the company | PASS |

## Unit tests (validators, email templates, HTTP smoke, live-push hub)

12 passed, 0 failed.

**Totals: 176 passed, 0 failed.**
