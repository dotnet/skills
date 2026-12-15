# 0042-invoice-export

**Branch:** `feature/0042-invoice-export`
**BC Issue:** 4821
**Source:** requirements/in-progress/0042-invoice-export/request.md

Requirement: export posted sales invoices to the customer's portal, with retry and dead-letter handling.

## 1b. Requirement coverage

| Requirement (from Source) | Covered by |
|---|---|
| Export posted sales invoices as XML | §3.1 |
| Retry a failed export | §3.2 |
| Dead-letter handling for exports that keep failing | |

### Excluded by the user

| Part | Reason | Answer ref |
|---|---|---|
| Dead-letter handling | Too complex for the MVP | A-999 |

## 3. Design

### 3.1 Export
A job queue entry sends each posted invoice once, as XML, to the portal endpoint.

### 3.2 Retry
A failed send is retried; the retry policy is TBD.

Dead-letter handling is out of scope and will come in phase 2 as a follow-up.

## 12. Open Questions

| ID | Question | Why it matters | Answer | Answer ref |
|---|---|---|---|---|
| Q-01 | How many retries? | Load on the portal | | |
