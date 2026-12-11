# Proceed–Finza Petroleum Architecture Review

**Status:** Read-only design assessment  
**Finza worktree:** `finza-petroleum-stage11` (staging branch after Stage 03 and security fix)  
**Proceed repository:** `C:\projects\Proceed Investment` at `6e3ca58`  
**No implementation in this review.** Production unchanged.

## 1. Executive recommendation

Keep the intended separation:

- **Proceed owns physical and operational truth**: supply/lifting, transport, station receiving, tank stock, shifts, meter sales, collections, commercial orders, dispatches, deliveries and customer acceptance.
- **Finza owns financial truth**: supplier bills and AP, customer invoices and AR, inventory valuation, COGS, taxes and levies, periods, journals, approvals and financial statements.

The current implementation does **not** yet satisfy that boundary cleanly:

1. Finza creates petroleum inventory from **Supplier Bill posting**, which is a cost/AP event, not necessarily the point where ownership transfers.
2. Finza posts **COGS from sale movement evidence even though no revenue is posted**, producing a P&L with cost but no matching revenue.
3. Proceed sends **quantity-only movement evidence**; it does not send station, customer, invoice, price, discount, collection or acceptance value.
4. Finza's weighted-average COGS is reconstructed from bills and receipts as of the sale date. It has no explicit cost-event ledger, so backdated bills, late receipts and true-ups are not handled robustly.
5. Proceed computes operational expected values and collection differences. Those are useful controls but must not become a second ledger or be mistaken for revenue.
6. The data contract still describes Proceed as owning “operational COGS”. That should be retired: COGS is a financial measurement owned by Finza.

Recommended architecture: **event-driven operational evidence → Finza financial documents → Finza cost subledger → journal**. Supplier Bills and customer invoices are financial documents, not physical ownership triggers. Physical events determine **when** value enters inventory, becomes sale-eligible, or is released to COGS.

## 2. Current state — evidence

### Proceed

- No purchase-order, supplier-invoice, AP, payment, receivable or accounting tables. `fuel_supplies` stores only `supplier_bill_number` and `supplier_bill_line_reference`.
  `src/modules/fuel-supply/db/schema.ts`
- Retail supply/lifting records: `fuel_supplies`; station receiving: `fuel_receipts`, `fuel_receipt_tank_lines`, dips and quality inspections.
  `src/modules/fuel-supply/db/schema.ts`
- Station operations: `shifts`, `meter_readings`, `shift_sales`, `collection_reports`, `collection_lines`, `tank_measurements`, `shift_closeouts`, `stock_adjustments`.
  `src/modules/station-operations/db/schema.ts`
- Commercial: `commercial_orders`, `commercial_liftings`, dispatches, deliveries, confirmations, reconciliations, corrections, discrepancies.
  `src/modules/commercial/db/schema.ts`
- Append-only `stock_movements` is Proceed's physical stock ledger.
  `src/modules/inventory/db/schema.ts`
- Finza outbox/worker sends `receipt`, `reversal`, `sale`, `return`, `adjustment`, `correction` movements.
  `src/modules/integration-finza/`, `db/migrations/0037_slimy_lyja.sql`
- Sales are emitted on **shift approval** and **commercial delivery confirmed/closed**; receipts on **receipt approval**. Payload has no station, customer, supplier invoice amount, price, discount, collection or invoice reference.
  `src/modules/integration-finza/internal/service.ts`, `docs/FINZA-INTEGRATION-01-REPORT.md`
- No ownership-transfer or title field exists.
- Proceed computes `expected_value`, `verified_total`, `collection_difference` and operational margin-like values, but no ledger.
  `src/modules/station-operations/internal/sales.ts`, `collection-service.ts`, `shift-service.ts`

### Finza

- Supplier Bill posting creates `petroleum_inventory_receipts` and Dr 1460 / Cr 2000 at bill posting time.
  `supabase/migrations/741_petroleum_financial_inventory.sql`, `745_petroleum_inventory_write_security.sql`
- Movement ingestion/matching: `supabase/migrations/742_petroleum_fuel_movements.sql`, `743_petroleum_partial_receipt_matching.sql`; endpoint `app/api/service/petroleum-tax/ingest/v1/fuel-movements/route.ts`.
- COGS: `supabase/migrations/744_petroleum_cogs.sql`; policy is business/product `weighted_average`; amount is `ROUND(sale_qty × ROUND(SUM(acquisition_cost)/SUM(billed_qty), 6), 2)`; posting is Dr 5010 / Cr 1460.
- Current COGS eligibility uses active matched receipt quantity, so purchased-but-unreceived litres are not sale-eligible. That control is correct and should be retained.
- Current COGS posting is triggered by a **sale movement** and an authorised approval; the sale movement carries quantity but no revenue, customer, price or invoice.
- Customer invoices support petroleum levies/VAT/SPT. `supabase/migrations/727`–`735`, `app/api/invoices/create/route.ts`.
- Supplier Bills and customer invoices are separate document flows. There is no link from a Proceed shift/delivery to a Finza customer invoice or revenue posting.
- Period locking, journal reversal, approval and audit already exist and should remain the accounting control plane.
- Live staging evidence confirms Proceed movements are ingested as evidence only; no revenue, invoice or COGS journal was created by ingestion itself.
  `docs/petroleum-finance-proceed-data-contract.md`, Proceed `docs/FINZA-LIVE-STAGING-INTEGRATION-REPORT.md`
- Stage 03 did post one real 500 L AGO sale COGS (5,000.00) with **no corresponding revenue posting**. That demonstrates the cost engine, but it is not a complete P&L event and must not be rolled out as production revenue accounting.

### 2.1 Material findings that must not be carried forward

1. **Three unlinked sales/revenue pathways**
   - `petroleum_sales_batches` → review → revenue/tax journal;
   - customer invoice → standard invoice revenue/AR;
   - Proceed sale movement → evidence only, with a separate manual COGS posting.
   The same economic sale can appear in more than one pathway with no cross-reference or reconciliation.

2. **COGS is not paired with revenue.** A sale movement can be costed before any revenue is posted, and an invoice or sales batch can post revenue with no COGS. There is no `revenue_posted` or sale-to-COGS matching control.

3. **COGS maker/checker is not enforced.** `create_petroleum_cogs_draft` and `approve_and_post_petroleum_cogs` do not compare creator and approver. The costing policy is also self-approved. Sales-batch and financial-event reviews already enforce distinct preparer/approver, so the control is inconsistent.

4. **Cost basis is bill-based and total-average.** The calculation includes all posted bill lines up to the sale date, including unreceived litres, while received quantity is not date-scoped. There is no moving cost layer and no true-up when a backdated bill arrives.

5. **Supplier Bill is the inventory trigger, not the title event.** `1460` is debited at bill posting. A bill may precede or follow the physical lifting, cover several liftings, or arrive after the sale. This is not a reliable ownership model.

6. **Receipt matching does not use supplier identity or supplier line reference.** The match is business + bill number + product. A single candidate is accepted even if it belongs to the wrong supplier; same-product multiple lines are ambiguous. Quantity is matched, not value.

7. **Return and correction gaps.** Proceed returns carry no required parent sale, so returned litres cannot be safely netted against COGS. Non-receipt corrections remain `CORRECTION_REQUIRES_REVIEW`; sale reversals do not automatically reverse COGS.

8. **No petroleum inventory reversal workflow.** Generic journal reversal is blocked for bills linked to petroleum inventory, but no source workflow updates `petroleum_inventory_receipts.status='reversed'`. `1465` recoverable levies have no clearance workflow.

9. **Repository reproducibility risk.** The latest repo definition of `post_bill_to_ledger` is in `548_bill_material_inventory_posting.sql` and does not contain 1460/1465 logic; `741` defines `post_bill_to_ledger_pkgb_body`, and no repo migration calls it. The live staging database clearly has a different wrapper than the migration chain. This must be reconciled before relying on a fresh environment.

10. **Financial inventory quantity evidence is borrowed from `bill_items.qty`.** The receipt table intentionally stores no litres, but COGS depends on the bill quantity. A bill correction, credit note or supplier return therefore needs an explicit financial workflow; there is none today.

## 3. Target ownership matrix

| Capability | Proceed | Finza |
|---|---|---|
| Product/supplier/station/customer operational master | Owns operational records; keeps Finza IDs | Owns financial customer/supplier/tax master; publishes mapping IDs |
| Purchase order / depot authorization | Owns operational purchase/lifting approval if required | May own commercial purchase commitment/AP policy; do not duplicate |
| BDC/depot lifting and title transfer evidence | Owns loading, compartments, seals, documents, actual loaded quantity, transfer terms | Owns accounting recognition at the contractual title point |
| Fuel in transit | Tracks truck/lifting status and physical location | Owns value-in-transit and cost pool |
| Station receipt, dips, quality, shortages | Owns receipt, accepted quantity, tank lines, evidence | Owns financial effect: inventory availability, loss/claim, true-up |
| Supplier Bill / AP | Not an accounting system; may store reference | Owns bill, AP, tax, matching, payment |
| Retail shift, meters, sales, collections | Owns shift, meter, custody, prices, collections, closeout | Owns revenue, discounts, over/short, VAT/levies, COGS |
| Commercial order/delivery/acceptance | Owns order, dispatch, delivery, customer acceptance evidence | Owns invoice, AR, credit control, revenue, COGS, credit note |
| Inventory quantity ledger | Owns physical stock movements | Must not create a second litre stock ledger; keeps only financial quantity projection |
| Weighted-average cost / COGS | No financial COGS | Owns cost subledger and COGS |
| Taxes and levies | Captures operational price components and supplier invoice references | Owns tax determination, posting, filings and reconciliation |
| Period close, journals, statements | No | Owns |

## 4. Recommended end-to-end workflows

### 4.1 Fuel purchasing and BDC/depot liftings

**Proceed owns**

1. Operational purchase/lifting request and approval (optional PO/authorization).
2. Supplier, depot/BDC, product, planned and actual loaded quantity, compartments, truck, driver, seals, loading reference, documents.
3. Explicit **title transfer basis** per supply/contract:
   - `ex_depot` / FOB loading;
   - `delivered_station` / destination;
   - other contractual basis.
4. Lifting approval event with actual loaded quantity and evidence.
5. Transit status and station receiving.
6. Station receipt: accepted quantity by tank line, dips, quality inspection, variance, shortage/loss evidence, reversal.
7. Supplier invoice reference; not the AP ledger.

**Finza owns**

1. Receive `fuel_lifting` / `station_receipt` events and decide the accounting date from the title basis.
2. If title passes at lifting:
   - Dr 1460 Petroleum Inventory (in-transit) at invoice cost or approved provisional cost;
   - Cr 2000 AP accrual / supplier clearing;
   - recoverable levies to 1465; non-recoverable levies in 1460.
3. If title passes at station receipt:
   - recognise inventory only when the receipt is approved;
   - keep lifting as memo/transit evidence.
4. Convert in-transit to at-station value without changing total inventory when title already passed.
5. Account for transit shortage/loss separately:
   - supplier/transporter claim receivable where risk is theirs;
   - inventory loss expense where the OMC bears it.
6. Match the Supplier Bill to the lifting/receipt and true-up provisional cost.
7. Never use Supplier Bill posting as the universal ownership trigger.

**Required event fields**

`purchase_reference`, `supplier_finza_id`, `depot_id`, `station_id`, `product_id`, `loaded_quantity`,
`accepted_quantity`, `unit`, `title_transfer_basis`, `transfer_at`, `business_date`,
`supplier_bill_number`, `supplier_invoice_reference`, `currency`, `document_refs`,
`approval`, `correction/reversal links`.

**Why the current design should change**

- A Supplier Bill can arrive before or after the physical lifting and may cover multiple liftings.
- Posting inventory at bill posting can recognise fuel the OMC does not own yet, and can miss fuel it owns but has not been billed for.
- The current 1460 balance therefore mixes at-station and in-transit fuel without an explicit title/transit policy.

### 4.2 Partial receipts, shortages, losses and returns

**Proceed** records accepted quantity by tank line, variance against loaded quantity, quality outcome, dips, and approved stock adjustments. It never edits an approved receipt; it reverses or posts a separate adjustment.

**Finza**:

- Partial receipt events accumulate against the purchase/lifting line. Only accepted quantity becomes sale-eligible.
- If title already passed, partial receipt is a **reclassification**, not a second inventory increase.
- Shortage between lifted and accepted:
  - if supplier/transporter bears it: Dr claim receivable / Cr 1460 in-transit;
  - if OMC bears it: Dr inventory loss / Cr 1460 in-transit.
- Reversal of a receipt reverses the financial effect by a new journal, not by deleting history.
- Supplier returns/claims are separate financial documents; never edit the original bill.

### 4.3 Retail station shifts, sales and collections

**Proceed owns**

- Shift, attendance, custody, opening/closing meters, meter corrections, tank measurements, selling prices, shift sales, collection reports and closeout.
- Approved shift is immutable; corrections are separate approved records.
- Collections by cash/MoMo/card/other; verified total and discrepancy.
- Per-product sales quantity, price, expected value and discount fields when introduced.

**Finza owns**

- Revenue recognition on the **approved shift event** (or a Finza sales batch linked to it). Recommended: shift-level batch, not a daily head-office summary.
- Debits: cash/MoMo/card clearing/bank, AR for credit sales, over/short or discount as appropriate.
- Credits: fuel sales revenue (net of discounts), output VAT/levies/SPT per approved tax rules.
- COGS in the same posting batch: Dr 5010 / Cr 1460, per product/station.
- Payment differences: explicit over/short account, not netted into revenue.
- Period cut-off: post in the period containing the shift `business_date`; after close, post a linked correction in the next open period.

**Event requirements**

`shift_id`, `station_id`, `business_date`, `approved_at`, `product_lines[]` with quantity, unit price, gross amount, discount, net amount, tax/levy components, `collections[]` by method with verified amount, `difference_reason`, `correction_of`, `evidence_refs`, `approval`.

**Challenge to current behavior**

- A **daily sales summary** is weaker than the immutable approved shift already held by Proceed. It hides corrections, shift boundaries and cash differences. Prefer approved shift batches; use daily summaries only for reporting.
- Do **not** let Proceed calculate COGS. Operational expected margin is a management metric, not a ledger value.
- Do **not** post Finza COGS from a sale movement without a matched revenue event. The Stage 03 demonstration did exactly that and is not a complete P&L posting.
- Do **not** aggregate away station/product detail; station-level gross margin and stock loss are core OMC controls.

### 4.4 Commercial depot-to-customer deliveries

**Proceed owns**

- Customer order and head-office authorization.
- Lifting, dispatch, delivery, telephone confirmation, customer acceptance, rejected/disputed quantity, delivery note and evidence.
- Credit-limit check attestation only; no receivable ledger.
- Correction and discrepancy workflow.

**Finza owns**

- Customer invoice from the **accepted delivery quantity**, not dispatch quantity.
- AR, credit limit, terms, aging, statements and receipts.
- Revenue, VAT/levies/SPT and COGS at accepted quantity.
- Credit note/return for rejected or returned fuel; inventory reinstatement only if resalable, otherwise loss.
- No COGS on dispatched but unaccepted fuel; it remains in-transit/customer-site inventory value until acceptance or return.

**Event requirements**

`order_id`, `delivery_id`, `customer_finza_id`, `delivery_note_ref`, `product_lines[]` with dispatched/accepted/rejected/disputed quantity, contract price, discount, tax treatment, accepted_at, evidence, correction_of.

**Challenge to current behavior**

- The integration currently emits the commercial sale on `confirmed`/`closed` with fallback to dispatched/reported/customer-reported quantity. Financial COGS/revenue must use **accepted** quantity only; fallback quantities are operational, not financial.
- Invoicing before acceptance creates a mismatch. Invoice after acceptance, or use an explicitly linked provisional invoice with adjustment.
- Rejected and disputed quantities need return/credit-note events, not silent quantity reduction.

### 4.5 Financial documents and matching

**Supplier Bill**

- Entered in Finza from supplier invoice and linked to purchase/lifting/receipts.
- Three-way match: approved purchase/lifting, approved receipt, supplier invoice.
- Posting: Dr 1460/1465/input tax, Cr AP; clear provisional accrual; price/quantity variance to inventory or variance account per approved policy.
- Supplier Bill posting is not the title trigger.

**Customer invoice**

- Created in Finza from accepted delivery or approved shift batch.
- Posting: Dr AR/cash clearing, Cr revenue, Cr tax/levy liabilities.
- Invoice must carry `proceed_delivery_id` / `proceed_shift_id` and be unique per financial event.

**Credit note / return**

- Linked to original invoice/delivery; reverses revenue/tax and COGS only for resalable fuel; otherwise posts loss.
- Never delete the original invoice or journal.

## 5. Costing and inventory value

### Recommended model

Maintain an explicit **petroleum cost subledger** per business, product and (optionally) station:

- `cost_in`: purchase/lifting at invoice or provisional cost; bill true-up; supplier return.
- `cost_out`: sale/delivery COGS; loss; transfer.
- `adjustment`: price/quantity correction.
- Each event stores quantity, unit cost, value, source document, posting date, period and journal link.

Use a documented **moving weighted average** at business/product level (or business/product/station if management requires station P&L). Do not reconstruct cost only from current bill rows.

### Why the current COGS model is insufficient

`744_petroleum_cogs.sql` uses:

```text
purchased_cost = SUM(receipt.acquisition_cost) for bills issued on/before sale date
billed_qty     = SUM(bill_items.qty)
unit_cost      = ROUND(purchased_cost / billed_qty, 6)
COGS           = ROUND(sale_qty × unit_cost, 2)
```

Risks:

- a backdated bill changes historical cost but prior COGS is not restated;
- a bill covering multiple liftings or a partial receipt has no explicit cost layer;
- provisional costs and later invoice true-ups are not represented;
- cost is mixed across stations and in-transit fuel;
- a sale movement can post COGS with no revenue, and no cost/revenue pairing control exists;
- no loss/return cost event.

Recommended sequence:

1. Introduce cost events and a moving-average position.
2. Post COGS only from a financial sale/delivery event that also has revenue (or an approved accrual policy).
3. Store the unit cost and cost-event references used for each COGS posting.
4. If a later bill true-up changes cost, post a cost adjustment in the open period; do not rewrite closed COGS.

## 6. Accounting controls

### Period cut-off

- Every operational event carries `occurred_at` UTC and `business_date` Africa/Accra.
- Finza chooses the accounting date and period. It must reject locked periods.
- Late approved events after close post in the next open period with a link to the original operational date and a disclosed reason.
- Overnight shifts use the shift business date; month-end must not silently move a shift into the next month without a cut-off rule.

### Duplicate prevention

- Idempotency key and immutable source ID on every event.
- Unique constraint for one revenue posting per sale/delivery and one COGS posting per sale/delivery.
- Unique invoice per accepted delivery; unique credit note per return.
- Proceed retries must replay, not duplicate.
- A corrected/reversed source event cannot be posted again.

### Approvals and segregation

- Proceed: operational approval of receipt, shift, delivery and correction with separate approver where required.
- Finza: bill approval, COGS approval, invoice issuance, journal approval and period close with maker-checker.
- No user may create and approve the same COGS/bill/journal.
- Approval identity and timestamp are retained in both systems.

### Reconciliation

Minimum daily/monthly controls:

1. Lifting vs station receipt vs supplier bill (quantity and value).
2. Shift meter sales vs tank movement vs collections vs bank/MoMo settlement.
3. COGS subledger vs 5010; inventory subledger vs 1460/1465.
4. Customer invoices vs accepted deliveries; AR vs statements.
5. Tax/levy returns vs GL and supplier/customer documents.
6. Period close checklist: unresolved receipts, unmatched movements, unreconciled shifts, open corrections, negative stock/value.

### Taxes and levies

- Proceed supplies product, quantity, price components, customer/supplier tax status and invoice references.
- Finza determines VAT/levy/SPT treatment from approved rules and product classifications.
- Supplier invoice tax amounts are evidence and must reconcile to Finza's expected treatment; differences are investigated, not silently accepted.
- Recoverable levies to 1465; non-recoverable levies capitalised in inventory; output taxes/levies payable on sales.
- Do not let Proceed post tax or create tax liabilities.

## 7. Component disposition

### Keep

- Proceed fuel-supply, inventory, station-operations, commercial and integration outbox modules.
- Proceed append-only stock movements, approval workflows and evidence.
- Finza Supplier Bills/AP, customer invoices/AR, tax engine, period lock, journal/reversal, audit.
- Finza 1460/1465/5010 and the **concept** of weighted average.
- Finza movement evidence, cumulative receipt matching and confirmed-received eligibility.
- Finza Stage 03 COGS UI/approval, provided revenue pairing and cost events are added.

### Modify

- Integration contract v2: add station/depot/customer/supplier IDs, title basis, price/discount/collection/acceptance fields, invoice links, richer corrections.
- Finza inventory trigger: configurable title-transfer policy instead of universal Supplier Bill trigger.
- Finza COGS: explicit cost subledger, revenue pairing, station/product dimension, true-up/correction events.
- Finza revenue: ingest approved shift batches and accepted commercial deliveries; create/link invoices.
- Proceed events: sale only on financial acceptance/approval; no fallback dispatched quantity for COGS/revenue; consistent business dates.
- Reconciliation screens and exception queues in both systems.
- Proceed docs that still describe Finza as reserved/not connected.

### Retire or simplify

- “Operational COGS” as a Proceed-owned output.
- Supplier Bill posting as the universal inventory ownership trigger.
- Daily sales summary as the only revenue/COGS source when approved shift-level events exist.
- Any duplicate revenue posting from both a shift summary and an invoice.
- Any Finza creation of tank/pump/litre stock records.
- Guessing unmatched receipts or corrections; keep explicit exceptions.
- Any use of dispatched or reported quantity for financial COGS when accepted quantity is available.

## 8. Financial risks and unresolved business decisions

1. **Title transfer basis** by supplier/contract (ex-depot, delivered station, destination) and who bears transit loss.
2. **Provisional vs invoice cost** policy when fuel is lifted before the supplier bill arrives.
3. **Purchasing ownership**: does Proceed need a PO/BDC authorization, or does Finza own purchase commitments? Avoid duplicate approval.
4. **Retail revenue timing**: shift approval, cash collection, or fiscal receipt issuance; Ghana VAT/levy invoice obligations for retail.
5. **Retail invoicing**: whether Finza creates a summarized sales document per shift or relies on Proceed receipts; customer-level invoicing only for credit/B2B.
6. **Commercial acceptance**: invoice at acceptance vs dispatch; treatment of disputed quantities and credit notes.
7. **Credit control ownership**: Finza limits/AR; how Proceed receives a real-time credit decision.
8. **Station-level vs business-level weighted average** and whether station P&L is required.
9. **In-transit presentation**: separate GL account (e.g. 1461) vs dimension on 1460.
10. **Loss/return treatment**: resalable vs contaminated; supplier/transporter claim vs OMC loss.
11. **Discounts, promotions and rebates**: contra-revenue vs cost; approval and tax treatment.
12. **Over/short and bank/MoMo fees**: separate accounts and reconciliation ownership.
13. **Cut-off for overnight shifts and late approvals**, especially at month-end.
14. **Data retention and audit access** across two systems; customer/supplier/station mapping governance.
15. **Production COGS rollout**: current Stage 03 can post cost without revenue; do not enable production COGS until revenue pairing and cost-event controls are in place.
16. **Single revenue source per economic sale**: choose sales batch, customer invoice, or a unified financial sale event; do not let all three post independently.
17. **Matching identity**: should receipt matching include supplier identity and supplier line reference? If yes, the Proceed payload and Finza bills must carry stable supplier IDs.
18. **Approval policy**: require a distinct COGS approver and a distinct costing-policy approver, matching the existing sales-batch control.
19. **Migration reproducibility**: reconstruct or formally baseline the live `post_bill_to_ledger` wrapper so a new environment can reproduce the staging financial inventory behaviour.

## 9. Prioritised implementation stages

| Stage | Scope | Depends on |
|---|---|---|
| 0 | **Security fix** — receipt write/cascade lockdown (done on staging) | — |
| 1 | **Contract v2 and master-data mapping** — event envelope, product/station/supplier/customer/tax IDs, title basis, price/collection/acceptance fields; sandbox and reconciliation IDs | Business decisions 1, 3, 4, 5 |
| 2 | **Purchase/title + cost subledger** — lifting/receipt events, provisional cost, supplier bill matching/true-up, in-transit vs at-station value, loss/claim postings | Stage 1; decisions 1–2, 9–10 |
| 3 | **Retail revenue + COGS** — approved shift batches, collections, discounts/over-short, VAT/levies, revenue and COGS pairing, distinct approver, cut-off/corrections | Stage 2; decisions 4–5, 8, 12–13, 16–18 |
| 4 | **Commercial invoice + COGS** — accepted delivery, invoice/AR, credit notes/returns, customer mapping, single revenue source | Stage 2; decisions 6–7, 10–11, 16–18 |
| 5 | **Reconciliation and close controls** — three-way match, subledger-to-GL, sales-pathway reconciliation, daily station reconciliation, exception queues, late-event policy | Stages 2–4 |
| 6 | **Tax/levy automation and reporting** — rate/classification lifecycle, supplier/customer evidence, filings and CIT integration | Stage 3–5 |
| 7 | **Retire legacy paths and backfill** — remove Supplier-Bill-as-ownership default, daily-summary-only posting, stale docs; controlled migration of existing balances | All prior |

**Do not implement Stage 2+ in Finza before the contract and title policy are agreed.** A fast COGS rollout on the current contract would create unmatched cost, wrong inventory classification and irreconcilable revenue.

## 10. Direct answers

1. **Should Supplier Bill posting remain the inventory ownership trigger?**  
   **No, not as a universal rule.** Ownership should follow the contractual title-transfer event (lifting or receipt), with Supplier Bill used for cost evidence, AP and true-up. A configurable policy is required because supplier terms differ.

2. **Should Finza use daily sales summaries?**  
   **Not as the primary source.** Use immutable approved shift batches; daily summaries are reporting roll-ups. If a daily summary is ever used, it must be traceable to shifts and corrections and must not double-count invoices.

3. **Should Proceed calculate COGS?**  
   **No.** Proceed may calculate operational expected margin for management, clearly non-GAAP, but Finza must own inventory cost and COGS.

4. **Can Finza post COGS from current Proceed sale evidence?**  
   **Technically yes, but not safely as a complete accounting event.** There is no revenue, customer, price or invoice in the sale payload, and the Stage 03 demonstration posted cost without revenue. Pair revenue and COGS in a financial sales event before production rollout.

5. **Is the current weighted-average model sufficient?**  
   **As a first control, yes; as a production cost subledger, no.** It lacks cost events, true-ups, station dimension and late-bill handling.

6. **What is the highest-risk current gap?**  
   **Unpaired COGS and title ambiguity.** Finza can relieve inventory and recognise cost for a sale without revenue, while inventory may have been recognised at bill posting before ownership transferred.

## 11. Evidence index

- Proceed operational schemas: `C:\projects\Proceed Investment\src\modules\{fuel-supply,inventory,station-operations,commercial}\db\schema.ts`
- Proceed Finza integration: `src/modules/integration-finza/`, `db/migrations/0037_slimy_lyja.sql`
- Proceed integration reports: `docs/FINZA-INTEGRATION-01-REPORT.md`, `docs/FINZA-LIVE-STAGING-INTEGRATION-REPORT.md`
- Finza Stage 01 inventory: `supabase/migrations/741_petroleum_financial_inventory.sql`
- Finza movement matching: `supabase/migrations/742_petroleum_fuel_movements.sql`, `743_petroleum_partial_receipt_matching.sql`
- Finza COGS: `supabase/migrations/744_petroleum_cogs.sql`, `docs/petroleum-finance-stage03-cogs-report.md`
- Finza security fix: `supabase/migrations/745_petroleum_inventory_write_security.sql`, `746_petroleum_inventory_receipt_foreign_keys.sql`
- Finza customer invoice petroleum handling: `supabase/migrations/727`–`735`, `app/api/invoices/create/route.ts`
- Finza/Proceed contract: `docs/petroleum-finance-proceed-data-contract.md`
