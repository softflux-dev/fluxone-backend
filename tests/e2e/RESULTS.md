# Automated test results

Run on 2026-12-10T15:42:42.222Z against a throwaway in-memory Postgres (fresh database for every suite). Staging and production are never touched.

## super-admin-core — 58/58 passed

| Area | Test case | Result |
|---|---|---|
| login | Wrong password is refused | PASS |
| login | Sign-in works and ignores capital letters in the email | PASS |
| login | Signed-in Super Admin can load their own profile | PASS |
| create company | Super Admin creates a company | PASS |
| create company | New company has the right status, currency and admin details | PASS |
| create company | Company ID is the 3-letter code made from its name (Acme Traders = ACM) | PASS |
| create company | Companies can be searched by their ID | PASS |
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

## Unit tests (validators, email templates, HTTP smoke, live-push hub)

8 passed, 0 failed.

**Totals: 107 passed, 0 failed.**
