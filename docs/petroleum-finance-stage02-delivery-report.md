# Petroleum Finance — Stage 02 Delivery Report

> **Superseded for receipt matching:** migration
> `743_petroleum_partial_receipt_matching.sql` removes the one-live-receipt
> constraint and the exact-quantity requirement. This document remains the
> historical Stage 02 delivery record. See
> `docs/petroleum-finance-stage02-partial-receipts-report.md` for the cumulative
> partial-receipt fix.

**Stage:** 02 — external fuel movement evidence, matching and corrections  
**Branch:** `feat/petroleum-finance-stage02`  
**Commits:** `644e7119` (implementation), `f2048373` (endpoint documentation and replay status)  
**Environment:** staging only (`adonhhtooawkeemdqqeo`) — not deployed to production  
**Stage 02 code commit:** `f2048373` (deployed to staging; report commit follows)  
**Migration:** `supabase/migrations/742_petroleum_fuel_movements.sql` (applied to staging)

## 1. What Stage 02 delivers

Stage 02 lets Finza receive authenticated fuel movements from external OMC/Proceed
software and keep them as immutable operational evidence:

| Movement | Purpose | Financial effect |
|---|---|---|
| `receipt` | Fuel received against a Supplier Bill | Matches one posted Stage 01 inventory receipt; no new posting |
| `sale` | Fuel sold operationally | Evidence only; no COGS, revenue, invoice or stock release |
| `return` | Fuel returned operationally | Evidence only |
| `adjustment` | Signed operational stock adjustment | Evidence only |
| `correction` | Replacement of a previously submitted movement | Original marked `superseded`; replacement requires review |
| `reversal` | Cancellation of a previously submitted movement | Original marked `reversed`; no deletion |

Nothing in Stage 02 posts a journal, changes a Supplier Bill, calculates COGS,
releases inventory value, creates an invoice or changes a financial balance.

## 2. Implemented components

### Database (`742_petroleum_fuel_movements.sql`)

- `petroleum_fuel_movements` — immutable movement evidence with tenant, source,
  external identity/version, movement type, product, quantity, unit, business
  date, supplier bill/line and sales batch references.
- `petroleum_fuel_movement_rejections` — audit of rejected submissions.
- `petroleum_fuel_movement_audit` — append-only insert/update audit history.
- One-active-receipt unique index: one Stage 01 inventory receipt can be linked
  by at most one live receipt movement.
- Immutability trigger: source evidence cannot be edited; only status, match and
  correction/reversal linkage fields may change.
- Tenant RLS for reads; no tenant writes. Authenticated users have `SELECT` only.
- `ingest_petroleum_fuel_movement(...)` — atomic, idempotent, `SECURITY DEFINER`
  RPC, executable only by `service_role`.

### API

- `POST /api/service/petroleum-tax/ingest/v1/fuel-movements`
- `GET /api/service/petroleum-tax/ingest/v1/fuel-movements?external_movement_id=&version=`

Authentication reuses the existing `petroleum_omc_integrations` bearer credential;
the business is derived from the credential. The endpoint reuses the existing
1 MB request limit, validation error mapping and rejection-audit pattern.

### UI and documentation

- Read-only screen at `/service/petroleum-tax/movements` showing movements,
  match reasons, financial links, statuses and rejected submissions.
- Link added to the Petroleum Tax landing page.
- `docs/petroleum-finance-proceed-data-contract.md` extended with the Stage 02
  payload, matching and status rules.
- `docs/petroleum-omc-ingestion-v1.md` extended with the endpoint, responses and
  status lookup.

## 3. Matching and safety rules

Receipt matching is deliberately strict and never guesses:

1. The credential's business must own the posted Stage 01 inventory receipt.
2. The receipt must be `posted`.
3. The supplier bill number must match exactly after trimming and case folding.
4. The petroleum product must match the inventory receipt and the tenant's active
   OMC mapping.
5. The bill-line quantity must equal the submitted quantity exactly, and the unit
   must be `litres`.
6. Exactly one match → `matched`; zero or multiple matches → `unmatched` with
   `SUPPLIER_BILL_NOT_FOUND`, `PRODUCT_QUANTITY_MISMATCH`,
   `AMBIGUOUS_INVENTORY_RECEIPT` or `INVENTORY_RECEIPT_ALREADY_MATCHED`.
7. A product name, amount or date alone never creates a match.

Corrections and reversals:

- A correction references the original external movement and marks it
  `superseded`; the correction is stored as `unmatched` /
  `CORRECTION_REQUIRES_REVIEW` and does not auto-re-match.
- A reversal references the original, carries quantity `0` and a reason, and
  marks the original `reversed`.
- A movement can only be reversed or superseded once.
- History is retained; no movement row is deleted by the API.
- A correction/reversal cannot link an operational transaction to a second
  financial record.

Idempotency:

- Identity is `(business, source_system, external_movement_id, external_version)`.
- Same identity + same canonical digest → stored movement returned with
  `duplicate: true` (HTTP 200).
- Same identity + different digest → `409 MOVEMENT_CONFLICT`.
- The declared `checksum` must equal Finza's canonical SHA-256 digest of the
  validated movement fields.

## 4. Test evidence

### Static and unit/integration tests

| Check | Result |
|---|---|
| TypeScript (`tsc --noEmit`) | Pass |
| Stage 01 + Stage 02 petroleum/bill/invoice test suites | 47 suites, 460 tests passed |
| New Stage 02 suites (validation, migration, HTTP route) | 3 suites, 23 tests passed |
| ESLint | Not runnable: pre-existing `.eslintrc.json` schema error (`no-restricted-imports`), unrelated to Stage 02 |

### Live staging database checks (transactional, rolled back)

16/16 checks passed on staging, covering:

1. Exact receipt match to the correct Stage 01 inventory receipt, bill and line.
2. Idempotent replay.
3. Same identity with different content → conflict.
4. Quantity mismatch → unmatched (`PRODUCT_QUANTITY_MISMATCH`).
5. Unknown supplier bill → unmatched (`SUPPLIER_BILL_NOT_FOUND`).
6. Second movement cannot re-use an already matched inventory receipt.
7. Multiple candidate receipts → unmatched (`AMBIGUOUS_INVENTORY_RECEIPT`).
8. Sale recorded as evidence only.
9. Correction supersedes the original and requires review.
10. Reversal marks the original reversed without deletion.
11. A movement can only be reversed once.
12. Product outside the tenant mapping is rejected.
13. Non-litre unit is rejected.
14. Source evidence cannot be edited.
15. No journal, COGS or Supplier Bill posting is produced.
16. Audit history is written.

All temporary rows were rolled back; existing accounting records were untouched.

### Live staging HTTP checks

Executed through the real Next.js route against the staging Supabase project with
a temporary integration and a synthetic posted Stage 01 inventory receipt.
12/13 assertions passed; the single reported failure was a test-harness
threshold that expected three rejection rows when the two rejection scenarios
produce exactly two. All endpoint behaviours passed:

| Check | Result |
|---|---|
| Missing bearer credentials | `401 UNAUTHORIZED` |
| Receipt without supplier bill | `422 VALIDATION_FAILED` |
| Declared checksum mismatch | `422 CHECKSUM_MISMATCH` |
| Receipt matching the posted inventory receipt | `201 matched`, correct receipt/bill/line IDs |
| Idempotent replay | `200 duplicate: true` |
| Quantity mismatch | `201 unmatched` / `PRODUCT_QUANTITY_MISMATCH` |
| Unknown supplier bill | `201 unmatched` / `SUPPLIER_BILL_NOT_FOUND` |
| Sale | `201 recorded` / `SALES_EVIDENCE_RECORDED` |
| Correction | `201 unmatched` / `CORRECTION_REQUIRES_REVIEW` |
| Reversal | `201 recorded` |
| Status lookup after reversal | `200`, status `reversed` |
| Financial side effects | 0 movement journals, 0 Supplier Bill postings, receipt unchanged |
| Audit evidence | 8 movement audit rows, 2 rejection rows (both rejected submissions) |

**Cleanup:** `CLEANUP { movements: 0, rejections: 0, bills: 0, integrations: 0 }`.
The synthetic journal entry was also removed and the journal immutability
trigger was restored. No pre-existing accounting record was modified.

The staging deployment URL is protected by Vercel Authentication, so
unauthenticated HTTP requests return Vercel's login page rather than the app.
The endpoint was therefore exercised against the same staging database through
the same Next.js route running locally with the staging environment. The
deployed `staging` branch is at `f2048373`.

## 5. Readiness for real Proceed events

**Verdict: Finza is ready to receive real Proceed fuel-movement events on
staging, subject to Proceed implementing the contract exactly.**

Finza is not ready to be treated as the physical stock system or to calculate
COGS. Stage 02 answers “what operational movement did the OMC report, and does a
receipt match a posted Supplier Bill line?” It does not answer “what is the cost
of fuel sold?”.

### What Proceed must implement

1. **Credential and scope**
   - Use the bearer secret issued by a Finza platform administrator for the
     business/source pair.
   - Never send `business_id`; Finza derives it from the credential.
   - Treat `401`/`403` as configuration errors, not retryable business errors.

2. **Stable identities**
   - Generate an `external_movement_id` that is stable and unique per movement
     (1–128 characters) and an `external_version` starting at `1`.
   - Never reuse an identity for different content; send a correction or reversal
     instead.

3. **Canonical checksum**
   - Serialize the canonical object with this exact field order:
     `external_movement_id`, `external_version`, `movement_type`,
     `omc_product_code`, `product_id`, `quantity`, `unit`, `business_date`,
     `source_reference`, `supplier_bill_number`, `supplier_line_reference`,
     `sales_batch_reference`, `parent_external_movement_id`,
     `parent_external_version`, `correction_of_external_movement_id`,
     `correction_of_external_version`, `reversal_reason`, `notes`.
   - Use `null` for absent optional fields; omit `checksum` itself.
   - Normalize `quantity` to exactly 6 decimal places before hashing.
   - Hash the UTF-8 JSON with SHA-256 and send lowercase hex.

4. **Receipt matching data**
   - Send the supplier bill number exactly as it appears in Finza (case/space
     differences are tolerated; nothing else is).
   - Send the mapped `omc_product_code` and `product_id` for the tenant.
   - Send quantity in litres with the same value as the posted bill line.
     Because matching is exact, a rounded or converted quantity will be
     `unmatched`.
   - Send receipts only after the Supplier Bill has been posted in Finza;
     otherwise the movement will be stored as unmatched.

5. **Movement semantics**
   - Send sales, returns and adjustments as their own movements.
   - Use `correction` with `correction_of_external_movement_id` for replacements.
   - Use `reversal` with `parent_external_movement_id`, quantity `0` and
     `reversal_reason` for cancellations.
   - Do not expect Finza to calculate COGS, create an invoice or release
     inventory value from these movements.

6. **Retry and reconciliation**
   - Retry on network/5xx errors with backoff.
   - Treat `200 duplicate: true` and `201` as success; store the returned
     `movement_id`.
   - Handle `409` by correcting/reversing rather than retrying the same content.
   - Handle `422` as a data problem; fix the payload or the Finza master data.
   - Use the `GET` status endpoint to reconcile ambiguous outcomes.

7. **Operational controls**
   - One movement per request; keep the body under 1 MB.
   - Monitor unmatched movements and `PRODUCT_QUANTITY_MISMATCH`,
     `SUPPLIER_BILL_NOT_FOUND`, `AMBIGUOUS_INVENTORY_RECEIPT` and
     `INVENTORY_RECEIPT_ALREADY_MATCHED` reasons.
   - Ensure only one live receipt movement exists per posted inventory receipt.

## 6. Explicitly out of scope

- COGS calculation and posting.
- Physical stock, tank, pump or litre-level stock ledger.
- Automatic sale-to-COGS matching.
- Inventory release or valuation changes.
- Invoice, revenue or tax postings from movements.
- Historical correction of pre-Stage-02 data.
- Production deployment.

Those remain later-stage deliverables.
