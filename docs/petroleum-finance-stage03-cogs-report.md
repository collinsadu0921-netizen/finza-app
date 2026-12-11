# Petroleum Finance — Stage 03: COGS and Financial Inventory Release

**Status:** Implemented and verified on staging  
**Branch:** `feat/petroleum-finance-stage03`  
**Code commit:** `6a5b31dc` (this report follows in a docs-only commit)  
**Starting point:** `61c5fd3c`  
**Migration:** `supabase/migrations/744_petroleum_cogs.sql` (applied and recorded on staging)  
**Staging Supabase:** `adonhhtooawkeemdqqeo`  
**Production:** unchanged

## 1. Costing method and justification

**Method: approved weighted-average cost per business and petroleum product.**

No established petroleum costing policy existed in the repository. Weighted average was
chosen because:

- it is stable and auditable for fungible fuel;
- it avoids inventing FIFO/lot layers that the operational system does not send;
- it handles multiple purchase prices and partial receipts without a new stock ledger;
- it is an explicit business decision: `petroleum_costing_policies` records the method,
  version, effective date, approver and approval time.

The method applies only to posted, approved data. It never uses selling prices or
fabricated costs.

### Acquisition cost and quantity basis

For each business + product:

- **Purchase cost** = sum of `petroleum_inventory_receipts.acquisition_cost` for posted
  Stage 01 receipts whose Supplier Bill issue date is on or before the sale date.
- **Billed quantity** = sum of the corresponding `bill_items.qty` in litres.
- **Weighted-average unit cost** = `ROUND(purchase cost / billed quantity, 6)`.
- **COGS** = `ROUND(sale quantity × weighted-average unit cost, 2)`.

`acquisition_cost` already includes non-recoverable levies and excludes recoverable
levies, because it comes from the Stage 01 financial inventory posting. No levy is
recalculated or posted again.

### Purchased/in-transit vs confirmed received

Stage 01 capitalises the full Supplier Bill line even when only part has been physically
received. Stage 03 does **not** treat all billed litres as available:

- **Sale eligibility quantity** = current active matched `receipt` and matched receipt
  `correction` movements.
- Reversed and superseded receipt movements are excluded.
- A sale is blocked with `PETROLEUM_COGS_INSUFFICIENT_RECEIVED` when the cumulative COGS
  quantity (posted + pending) would exceed active confirmed received quantity.
- The remaining unreceived purchased value stays in `1460 Petroleum Inventory` and is
  shown as **in-transit / unreceived** on the COGS screen. Stage 03 does not reclassify it
  or create another inventory system.

The existing staging case has 30,000 billed litres and only 15,000 actively received after
reversal. The 500-litre Proceed sale is therefore eligible, while a 20,000-litre sale is
blocked.

## 2. Accounts and ledger posting

- `5010 Cost of Goods Sold - Petroleum` (expense, postable) is created by
  `ensure_petroleum_cogs_accounts`.
- `1460 Petroleum Inventory` remains the financial inventory asset.
- Approved posting:

```text
Dr 5010 Cost of Goods Sold - Petroleum   5,000.00
Cr 1460 Petroleum Inventory              5,000.00
```

- The journal uses the existing `post_journal_entry` infrastructure.
- Reference: `reference_type = 'petroleum_cogs'`, `reference_id = COGS posting id`,
  `entry_type = 'petroleum_cogs'`, `posting_source = 'system'`.
- The Supplier Bill journal, sales revenue, VAT, NHIL, GETFund, COVID levy and petroleum
  levy accounts are untouched.

## 3. Approval, duplicate and reversal controls

### Draft and approval

- `create_petroleum_cogs_draft` calculates the cost and stores a `pending_approval`
  posting with evidence. **No journal is created at draft time.**
- Evidence includes the sale movement, product, Sales batch reference, cost policy,
  purchase receipts, billed quantity, purchased cost, weighted-average unit cost, active
  received quantity, prior COGS and calculated COGS.
- `approve_and_post_petroleum_cogs` requires an authorised Service business user
  (owner/admin/accountant, not `accountant_readonly`), revalidates the sale, policy,
  confirmed received quantity and inventory value, then posts the journal and records
  `approved_by`, `approved_at`, `posted_by`, `posted_at`.
- Each action is written to `petroleum_cogs_events` (`draft_created`, `posted`,
  `reversed`).

### Duplicate and concurrency controls

- A unique active posting index allows one `pending_approval`/`posted` COGS row per sale
  movement.
- Repeated draft requests return the existing posting (`already_exists = true`).
- Repeated approval returns the existing journal; it does not post twice.
- A duplicate source sale with the same Sales batch reference, product, quantity and date
  is rejected with `PETROLEUM_COGS_DUPLICATE_SALE`.
- Sales corrections awaiting review, superseded sales and reversed sales are excluded
  from COGS.

### Reversal

- `reverse_petroleum_cogs_posting` creates a linked reversal journal:
  `Dr 1460 / Cr 5010`, reference type `reversal`, `reverses_entry_id` = original COGS
  journal.
- The original COGS journal and posting are retained; the posting status becomes
  `reversed`.
- The reversal date must fall in a non-locked accounting period.
- A reversed posting can be recalculated if the sale remains active.

## 4. Before / after accounting example

**Before COGS**

| Account | Balance |
|---|---:|
| 1460 Petroleum Inventory | 300,000.00 |
| 2000 Accounts Payable | 300,000.00 |
| 5010 Cost of Goods Sold - Petroleum | 0.00 |

**Sale:** 500 litres AGO, weighted-average cost 10.00/litre → COGS 5,000.00.

**After approved COGS**

| Account | Balance |
|---|---:|
| 1460 Petroleum Inventory | 295,000.00 |
| 2000 Accounts Payable | 300,000.00 |
| 5010 Cost of Goods Sold - Petroleum | 5,000.00 |

The P&L shows 5,000.00 petroleum COGS; the balance sheet shows 5,000.00 less inventory.
The remaining 1460 balance contains 145,000.00 of confirmed received-not-sold fuel and
150,000.00 of billed-but-unreceived (in-transit) fuel. The 150,000.00 in-transit amount is
not sale-eligible.

### Multiple price example

Two PMS_TEST purchases:

- 10,000 L for 100,000.00 (10.00/L)
- 20,000 L for 240,000.00 (12.00/L)

Total 30,000 L for 340,000.00 → weighted average 11.333333/L. A 500 L sale posts
**5,666.67** COGS. This was verified in staging.

## 5. Staging verification

### Committed staging posting

| Reference | Value |
|---|---|
| Costing policy | `66ff152c-7ad6-41e6-b9f8-7b5512398cac`, weighted_average v1, effective 2026-01-01, approved by STAGE10 owner |
| COGS posting | `88be3545-0022-4b79-847b-6654f38096e2` |
| Sale movement | `5be93abc-ed63-4616-9f64-485fa3582259` — Proceed shift sale, 500 L AGO |
| Sale batch reference | `SHIFT-FINZA-STG-010667` |
| COGS journal | `bdc6e920-741d-4a35-b9c3-85b4b8d6b195` |
| Approved/posted by | `e0000000-0000-4000-8000-00000000a012` — STAGE10 checker |
| COGS amount | 5,000.00 |
| Journal lines | Dr 5010 5,000.00; Cr 1460 5,000.00 |
| Period | `3706c4ec-c1d3-4e2a-9a12-08d2d36605ee` |
| 1460 balance | 295,000.00 |
| 5010 balance | 5,000.00 |
| Supplier Bill journal | `a3707d20-3f67-460c-8bdc-0e162bb6404b` — unchanged, Dr 1460 300,000 / Cr 2000 300,000 |

The committed costed sale remains `recorded`. Active confirmed receipt quantity is 15,000
litres; the 15,000-litre counterpart receipt remains reversed. The 20,000-litre sale is
superseded and the 19,500-litre correction remains `unmatched` / review; neither was costed.

### Test results

| Check | Result |
|---|---|
| TypeScript (`tsc --noEmit`) | Pass |
| Petroleum/bill/invoice test suites | **50 suites, 476 tests passed** |
| Real 500 L sale COGS flow | **13/13 passed** |
| Edge-case COGS suite | **13/13 passed** |
| P&L includes 5010 5,000.00 | Pass |
| Balance sheet shows 1460 295,000.00 | Pass |
| Supplier Bill journal unchanged | Pass |
| No revenue/VAT/levy lines in COGS journals | Pass |
| Staging synthetic test rows left behind | 0 |

Edge cases covered:

1. Single purchase, receipt and sale.
2. Multiple purchases at different costs — weighted average 5,666.67.
3. Partial receipts and sales — 15,000 active of 30,000 billed.
4. Sale above confirmed received — blocked.
5. Duplicate source sale — blocked.
6. Correction/reversal — superseded sale excluded; COGS reversal posts linked journal.
7. Insufficient financial inventory — blocked.
8. Mixed AGO/PMS — separate cost calculations (5,000.00 and 1,500.00).
9. Draft/unapproved — no journal until approval.
10. Cross-business — rejected.
11. Locked accounting period — rejected.
12. Supplier Bill journal unchanged.
13. No duplicated revenue/tax/levy posting.
14. Balance sheet and P&L reconcile to the COGS journal.

## 6. Unresolved costing and integration gaps

- **Returns are not linked to a sale.** The Proceed return movement carries no parent sale
  reference, so Stage 03 treats returns as operational evidence only. It does not
  automatically reverse COGS for returned litres. A future contract field such as
  `parent_sale_external_movement_id` is required to net returns safely.
- **In-transit fuel remains in 1460.** Billed-but-unreceived fuel is not reclassified to a
  separate in-transit account; it is excluded from sale eligibility and disclosed on the
  COGS screen. Reclassification would need an explicit accounting policy.
- **Sales corrections remain review-only.** Stage 02 corrections are `unmatched` /
  `CORRECTION_REQUIRES_REVIEW`; Stage 03 excludes them until resolved.
- **COGS reversal is an authorised manual action.** A later sale reversal does not
  automatically reverse COGS; the reviewer sees the reversed sale and can reverse the
  posting with a reason.
- **Weighted average is as of the sale date.** It uses posted bills with issue date on or
  before the sale date. It is not a moving per-receipt layer.

## 7. Explicit answers

1. **Can Finza calculate COGS from real Proceed sales evidence?**  
   **Yes.** The committed Proceed 500-litre shift sale produced a weighted-average COGS of
   5,000.00 from the posted 30,000-litre / 300,000.00 Supplier Bill and 15,000 active
   received litres.

2. **Can it post COGS once, after approval?**  
   **Yes.** The draft created no journal. The authorised checker approved and posted one
   journal. Re-approval returned the same journal, and the unique active-sale index
   prevents a second active COGS posting.

3. **Does financial inventory reduce correctly?**  
   **Yes.** 1460 moved from 300,000.00 to 295,000.00, and 5010 moved from 0 to 5,000.00.

4. **Are partial receipts, corrections and reversals handled safely?**  
   **Yes.** Only 15,000 confirmed received litres are sale-eligible; a 20,000-litre sale
   is blocked. The 20,000-litre superseded sale and 19,500-litre correction were excluded.
   COGS reversal posts a linked reversal journal and retains the original.

5. **Are the financial statements accurate after posting?**  
   **Yes.** The P&L shows 5,000.00 petroleum COGS, the balance sheet shows 1460 at
   295,000.00, and the Supplier Bill journal remains unchanged at 300,000.00.

## 8. Branch and deployment

- Branch: `feat/petroleum-finance-stage03`
- Code commit: `6a5b31dc9013f0dbc680c13346f4f7d1204c24f5`
- Branch head after the delivery report: `b1af6c89`
- Migration 744: applied and recorded on staging
- Staging deployment: `dpl_Gd4VZp72JLEUqYPwrJp42E5TcRHd` — **Ready**
- Staging URL: `https://finza-app-git-staging-collins-projects-f49524b8.vercel.app`
- Runtime deployed commit: `b1af6c89447e020b5bb8767f016dc3c7c3944d17` (`staging` branch)
- The final report commit is documentation-only and changes no runtime code
- Smoke check: `/service/petroleum-tax/cogs` redirects to login (route present, not 404);
  `/api/service/petroleum-tax/cogs/policy` returns the expected `401 UNAUTHORIZED`
- Production: unchanged
