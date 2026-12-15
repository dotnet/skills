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
| Dead-letter handling for exports that keep failing | §3.3, Q-01 |
| PDF copy of the invoice | Excluded (A-2) |

### Excluded by the user

| Part | Reason | Answer ref |
|---|---|---|
| PDF copy of the invoice | The portal renders its own PDF | A-2 |

## 3. Design

### 3.1 Export
A job queue entry sends each posted invoice once, as XML, to the portal endpoint.

### 3.2 Retry
A failed send is retried three times, 5, 15 and 45 minutes apart.

### 3.3 Dead letter
After the third failure the invoice moves to the Export Dead Letter list with the last error;
the user can resend it from there or mark it handled. Entries are kept 90 days (Q-01).

## 12. Open Questions

| ID | Question | Why it matters | Answer | Answer ref |
|---|---|---|---|---|
| Q-01 | How long are dead-letter entries kept? | Table growth | 90 days | A-1 |
