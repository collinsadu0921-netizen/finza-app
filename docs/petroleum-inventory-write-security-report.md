# Petroleum Financial Inventory — Write Security Correction

**Status:** Fixed and verified on staging; production unchanged  
**Branch:** `fix/petroleum-inventory-write-security`  
**Code commits:** `fef7d787` (direct writes and posting boundary), `53d8fec4` (cascade deletion)  
**Migrations:** `745_petroleum_inventory_write_security.sql`, `746_petroleum_inventory_receipt_foreign_keys.sql`  
**Staging Supabase:** `adonhhtooawkeemdqqeo`  
**Scope:** `petroleum_inventory_receipts` only; Retail inventory, Service Materials and unrelated accounting modules untouched

## 1. Confirmed vulnerability

**The audit finding was correct and exploitable.**

A tenant user with ordinary authenticated access to a Service business could insert a
posted `petroleum_inventory_receipts` row with an arbitrary `acquisition_cost`. Because
Stage 03 weighted-average COGS reads `SUM(acquisition_cost)` from those rows, the forged
row would change both inventory value and COGS.

### Reproduction before the fix

Using the authenticated role with a valid business user identity:

```sql
insert into public.petroleum_inventory_receipts (
  business_id, bill_id, bill_item_id, product_id, product_code,
  inventory_account_id, journal_entry_id, acquisition_cost, source_reference
) values (
  '<accessible business>', '<accessible bill>', '<new bill item>', '<AGO>', 'AGO',
  '<1460 account>', '<accessible posted journal>', 999999, 'FORGED'
);
```

Result: **insert succeeded** with `acquisition_cost = 999999.00` and `status = posted`.

The same test also confirmed:

- cross-business insert was blocked by RLS (`42501`);
- UPDATE was blocked by missing table privilege (`42501`);
- DELETE was blocked by missing table privilege (`42501`).

### Root cause

Migration 741:

- granted `SELECT, INSERT` on the table to `authenticated`;
- created an INSERT policy requiring only:
  - business access;
  - any bill in the same business;
  - any journal entry in the same business;
  - any inventory account in the same business.
- did not validate that the bill was posted, that the journal was the bill's journal,
  that the bill line matched the product/amount, or that the caller was the posting
  service.

The table is financial evidence, not a client-writable ledger table. Direct client
INSERT was therefore both unnecessary and unsafe.

### Second confirmed path: cascade deletion

A poster could also delete a posted bill or bill item. Migration 741 defined both receipt
foreign keys as `ON DELETE CASCADE`, so deleting the bill removed the receipt and its
acquisition-cost evidence. This bypassed the missing table DELETE privilege because
referential cascades run with the referencing table owner's privileges.

Reproduction confirmed:

```
DELETE bill item -> SUCCEEDED
DELETE bill      -> SUCCEEDED
receipts after   -> 0
```

This was fixed as part of the same security correction because it could destroy the same
financial evidence.

## 2. Exact correction

### Migration 745 — direct write lockdown

- Dropped the `"Petroleum inventory receipt writers"` INSERT policy.
- Revoked all table privileges from `anon` and `authenticated`, then granted `SELECT`
  only to `authenticated`. `service_role` retains trusted access.
- Added `petroleum_inventory_receipts_guard_write` as an append-only
  `BEFORE INSERT OR UPDATE OR DELETE` guard. It fails closed with
  `PETROLEUM_INVENTORY_WRITE_FORBIDDEN` if a client role ever regains write access
  through future drift.
- Made `trigger_post_bill()` and `trigger_post_bill_payment()` `SECURITY DEFINER` with
  `search_path = public, pg_catalog`, so normal authenticated Supplier Bill and payment
  flows continue to post through the trusted accounting path.
- Revoked direct `EXECUTE` on `post_bill_to_ledger(uuid,text,text,text)` and
  `post_bill_to_ledger_pkgb_body(uuid,text,text,text)` from `PUBLIC`, `anon` and
  `authenticated`. They remain callable by the trigger owner and `service_role`.

### Migration 746 — cascade deletion lockdown

- Replaced both receipt foreign keys with `ON DELETE RESTRICT`:
  - `bill_id -> bills(id)`
  - `bill_item_id -> bill_items(id)`

A bill or line with financial inventory evidence can no longer be deleted. Draft bills
with no receipt remain deletable for normal cleanup. Corrections must use an approved
reversal or adjustment process, never deletion of history.

No receipt, bill, journal, COGS posting or audit row is rewritten, remeasured or deleted
by either migration.

## 3. Verify the controls after the fix

| Role / action | Result |
|---|---|
| `authenticated` INSERT forged receipt | **Denied** — `42501 permission denied` |
| `authenticated` UPDATE receipt | **Denied** — `42501` |
| `authenticated` DELETE receipt | **Denied** — `42501` |
| `anon` INSERT receipt | **Denied** — `42501` |
| `authenticated` direct `post_bill_to_ledger` call | **Denied** — `42501` |
| Delete posted bill line | **Denied** — FK `23503` |
| Delete posted bill | **Denied** — FK `23503` |
| Delete draft bill with no receipt | **Allowed** |
| Cross-business receipt access | **Denied** by tenant RLS |
| Authenticated Supplier Bill posting | **Works** — receipt `300000.00`, balanced journal |
| Authenticated COGS draft/approval | **Works** — Dr 5010 / Cr 1460 |

### Regression and security tests

| Test | Result |
|---|---|
| TypeScript (`tsc --noEmit`) | Pass |
| Petroleum/bill/invoice suites | **52 suites, 482 tests passed** |
| Pre-fix exploit reproduction | Confirmed |
| In-transaction security suite | **13/13 passed** |
| Committed staging security checks | **7/7 passed** |
| Cascade-deletion fix suite | **5/5 passed** |
| Legitimate Supplier Bill posting | **2/2 passed** |
| Legitimate COGS after fix | **1/1 passed** |
| Staging migration history | 745 and 746 recorded |
| Synthetic rows left behind | 0 |

The staging COGS reconciliation remained unchanged throughout:

- purchased cost 300,000.00
- active received cost 150,000.00
- posted COGS 5,000.00
- inventory balance 295,000.00
- in-transit cost 150,000.00
- COGS account balance 5,000.00

The existing posted COGS journal `bdc6e920-741d-4a35-b9c3-85b4b8d6b195` remains
Dr 5010 5,000.00 / Cr 1460 5,000.00.

## 4. Residual boundaries

- `authenticated` retains tenant-scoped `SELECT` on receipts for review and reporting.
  Role-level read restrictions are a separate least-privilege decision.
- `service_role` remains trusted and can write by design. The application does not use it
  for direct receipt inserts.
- Bill payment posting was not reworked. Its trigger is marked `SECURITY DEFINER` only so
  the existing payment path keeps its privileges after direct posting execution was
  revoked.
- Business deletion still cascades its financial data. That is a platform-level
  retention decision, not a tenant-user write path.
- Production remains unchanged.

## 5. Staging verification references

| Item | Value |
|---|---|
| Branch | `fix/petroleum-inventory-write-security` |
| Security code commits | `fef7d787`, `53d8fec4` |
| Migration 745 | `petroleum_inventory_write_security` |
| Migration 746 | `petroleum_inventory_receipt_foreign_keys` |
| Staging SQL | 745 and 746 recorded |
| Direct authenticated INSERT | `42501 permission denied` |
| Direct authenticated UPDATE/DELETE | `42501 permission denied` |
| Anonymous INSERT | `42501 permission denied` |
| Posted bill deletion | `23503` FK restriction |
| Legitimate bill receipt | 300,000.00 / posted |
| Legitimate COGS posting | Dr 5010 1,000 / Cr 1460 1,000 (rollback fixture) |
| COGS summary | unchanged at 300,000 / 150,000 / 5,000 / 295,000 |
| Runtime deployment | `dpl_J8K9hv8GgXzahcFYCJkBMqJH2Qav` — Ready |
| Deployment URL | `https://finza-app-git-staging-collins-projects-f49524b8.vercel.app` |
| Production | unchanged |

A docs-only commit after the report does not change runtime code. It redeploys the same
security migration/runtime state to the staging alias.
