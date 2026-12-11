# Petroleum Finance — Stage 02 Fix: Partial Fuel Receipt Matching

**Status:** Implemented and verified on staging  
**Branch:** `feat/petroleum-finance-stage02`  
**Code commit:** `29d038d0` (this report follows in a docs-only commit)  
**Starting point:** `5adc56a7`  
**Migration:** `supabase/migrations/743_petroleum_partial_receipt_matching.sql` (applied to staging)  
**Staging Supabase:** `adonhhtooawkeemdqqeo`  
**Staging deployment:** commit `99681963`; Vercel preview deployment
`dpl_GoBPcHqRBGLkhfQPa8YE3bZVXuyH`
(`https://finza-59mjmgok1-collins-projects-f49524b8.vercel.app`) reported
**Ready** and aliased to the staging branch URL  
**Production:** not changed

## 1. Root cause

Stage 02 required one receipt movement to equal the entire Supplier Bill line
quantity. Two constraints enforced that assumption:

1. `petroleum_fuel_movements_one_active_receipt_idx` — a unique index allowing
   only one live receipt movement per `petroleum_inventory_receipts` row.
2. The matching query required `bill_items.qty = p_quantity`.

A genuine fuel movement is usually one tanker or compartment delivery, so a
30,000-litre Supplier Bill line could never be matched by two 15,000-litre
receipts. The first receipt matched only if it was the full 30,000 litres;
partial receipts were stored as `PRODUCT_QUANTITY_MISMATCH`.

## 2. Exact change

`743_petroleum_partial_receipt_matching.sql`:

- Drops `petroleum_fuel_movements_one_active_receipt_idx`.
- Adds the non-unique `petroleum_fuel_movements_receipt_match_idx` for active
  matched receipt/receipt-correction rows.
- Replaces `ingest_petroleum_fuel_movement(...)` with cumulative matching:
  - locks the posted Stage 01 inventory receipt;
  - reads the bill-line billed quantity;
  - sums active matched receipt and receipt-correction quantities;
  - matches only when the submitted quantity is positive and does not exceed
    the remaining quantity;
  - flags `BILL_LINE_FULLY_RECEIVED` and `EXCESS_RECEIPT_QUANTITY` without
    changing the bill or existing matches.
- Re-matches receipt corrections against the same bill line after superseding
  the original, so the corrected quantity becomes the active quantity.
- Adds `petroleum_fuel_receipt_positions` (security-invoker view) exposing
  `billed_quantity`, `received_quantity`, `remaining_quantity` and
  `active_receipt_count`.

No new tables, financial postings, Supplier Bills, inventory receipts, levy/VAT
changes or COGS logic were introduced. The Stage 01 inventory receipt remains
the single financial anchor for the bill line.

## 3. Files changed

| File | Change |
|---|---|
| `supabase/migrations/743_petroleum_partial_receipt_matching.sql` | Drops the unique receipt index, adds cumulative index/view, replaces the RPC |
| `app/api/service/petroleum-tax/ingest/v1/fuel-movements/route.ts` | Returns `match_position` for matched receipts |
| `app/service/petroleum-tax/movements/page.tsx` | Loads receipt positions for the movements screen |
| `components/service/petroleumTax/PetroleumFuelMovementsScreen.tsx` | Shows billed, cumulative received and remaining quantities |
| `docs/petroleum-finance-proceed-data-contract.md` | Documents cumulative matching and new status reasons |
| `docs/petroleum-omc-ingestion-v1.md` | Documents partial receipts and `match_position` |
| `lib/service/petroleumTax/__tests__/migration743.test.ts` | Migration guard tests |
| `app/api/service/petroleum-tax/ingest/v1/fuel-movements/__tests__/route.test.ts` | Partial-match response and position tests |

## 4. Before and after

**Before**

| Receipt | Quantity | Result |
|---|---:|---|
| Receipt 1 | 15,000 | `unmatched` / `PRODUCT_QUANTITY_MISMATCH` |
| Receipt 2 | 15,000 | `unmatched` / `PRODUCT_QUANTITY_MISMATCH` |

**After**

| Event | Quantity | Active received | Remaining | Result |
|---|---:|---:|---:|---|
| Receipt 1 | 15,000 | 15,000 | 15,000 | `matched` / `MATCHED_PARTIAL_RECEIPT` |
| Receipt 2 | 15,000 | 30,000 | 0 | `matched` / `MATCHED_TO_SUPPLIER_BILL_LINE` |
| Receipt 3 | 1,000 | 30,000 | 0 | `unmatched` / `BILL_LINE_FULLY_RECEIVED` |

A receipt above the remaining quantity is stored as `unmatched` /
`EXCESS_RECEIPT_QUANTITY`; it does not alter the bill, the inventory receipt or
the active received total.

## 5. Corrections and reversals

- A receipt correction supersedes the original, then the corrected quantity is
  re-matched against the same bill line. If the corrected quantity is valid, the
  correction becomes the active evidence. If it exceeds the remaining quantity,
  the correction is flagged and the line is left for review.
- A non-receipt correction remains `CORRECTION_REQUIRES_REVIEW`.
- A reversal marks the original movement `reversed` and removes its quantity
  from the active received total. History is retained.
- A superseded or reversed movement cannot be corrected or reversed again.
- One correction/reversal chain cannot create a second financial link.

## 6. Proceed compatibility

**The existing Proceed integration can send partial receipts without changes.**

- Proceed can continue to send its existing whole-receipt events, one event per
  tanker or compartment, with `movement_type: "receipt"`.
- It does not need to split or merge movements. If a tanker has multiple
  compartments and Proceed sends one event per compartment, each event
  accumulates; if it sends one event for the whole tanker, that also works.
- `supplier_bill_number` remains the Finza Supplier Bill number (trimmed,
  case-insensitive). It identifies the posted Stage 01 inventory receipt with
  the petroleum product.
- `supplier_line_reference` remains audit evidence. It is not required for
  matching in this version.
- `sales_batch_reference` remains operational evidence for sales.
- `business_date` is the operational date. It does not select the bill line or
  change the accounting period.
- Product mapping remains tenant-scoped through the active
  `petroleum_product_omc_mappings` row; `product_id` must equal the mapped
  catalogue product and the unit must be `litres`.

**Required contract change:** none for sending partial receipts. The only
semantic change is that `quantity` no longer has to equal the whole bill line;
it must not exceed the remaining quantity. The new `match_position` response and
status reasons are additive.

## 7. Verification

| Check | Result |
|---|---|
| TypeScript (`tsc --noEmit`) | Pass |
| Stage 01 + Stage 02 petroleum/bill/invoice suites | **48 suites, 466 tests passed** |
| New/updated Stage 02 tests | **4 suites, 30 tests passed** |
| Live staging DB partial-receipt scenarios | **11/11 passed** |
| Live staging concurrency check | **3/3 passed** |
| Live staging HTTP checks | **7/7 passed** |
| Cleanup | **0** temporary movements, rejections, integrations, bills, receipts or journals |

### Live staging database scenarios

1. One receipt matches the whole line.
2. Two partial receipts total the billed quantity.
3. Three receipts total the billed quantity.
4. Partial receipt leaves an outstanding quantity.
5. Excess receipt is flagged without corrupting existing matches.
6. Receipt correction changes the cumulative quantity.
7. Reversal reduces the active received quantity.
8. Duplicate replay adds no received quantity.
9. Concurrent submissions cannot overmatch: first 8,000 matches, second 8,000
   is `EXCESS_RECEIPT_QUANTITY`, cumulative stays at 8,000.
10. Multi-compartment receipts accumulate to the billed quantity.
11. Wrong product is rejected; no movement journals or Supplier Bill postings
    are created.

### Live staging HTTP checks

1. First partial receipt → `201` / `MATCHED_PARTIAL_RECEIPT` with
   `match_position` `30000 / 15000 / 15000`.
2. Second partial receipt → `201` / `MATCHED_TO_SUPPLIER_BILL_LINE` with
   `30000 / 30000 / 0`.
3. Excess after full receipt → `201` / `BILL_LINE_FULLY_RECEIVED`.
4. Over-receipt → `201` / `EXCESS_RECEIPT_QUANTITY`; line stays at
   `20000 / 10000`.
5. Correction → `201` / `MATCHED_PARTIAL_RECEIPT`; line becomes
   `12000 / 18000`.
6. Reversal of the correction → `201` / `recorded`; line returns to
   `0 / 30000`.
7. No movement journals were created.

The staging URL is protected by Vercel Authentication, so the HTTP checks ran
through the same Next.js route locally with the staging environment. The
database-level checks and concurrency checks ran directly against staging.

## 8. Remaining limitations

- Excess and unresolved differences are flagged for review; there is no manual
  resolution UI in this fix.
- If one Supplier Bill contains more than one line for the same petroleum
  product, a receipt is `AMBIGUOUS_INVENTORY_RECEIPT` rather than guessing the
  line. `supplier_line_reference` is retained but is not used to guess a line.
- Existing unmatched historical movements are not rewritten. Staging had no
  existing movement evidence or posted petroleum inventory receipts at the time
  of this fix, so no backfill was required.
- No COGS engine, physical stock ledger, inventory release, revenue posting,
  VAT/levy recalculation or production deployment is included.

## 9. Readiness

**Yes — the existing Proceed integration can send partial fuel receipts without
changes, and Finza now matches them cumulatively to the correct posted Supplier
Bill line while preserving immutable evidence, audit history and unchanged
financial balances.**

The only remaining operational condition is that receipts must reference a
posted Supplier Bill line for the same tenant and product; otherwise they are
stored as `unmatched` with an explicit reason for review.
