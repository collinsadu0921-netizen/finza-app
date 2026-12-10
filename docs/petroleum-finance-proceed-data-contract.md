# Petroleum Finance — Proceed Integration Data Contract (Stage 01 + Stage 02)

**Status:** Stage 01 implemented (financial inventory). Stage 02 implemented (external fuel movement evidence and receipt matching). No COGS engine is implemented.

## Boundary

- **External OMC / Proceed** is the system of record for physical fuel stock: tanks, depots, pumps, litres purchased and sold, stock reconciliation and operational COGS.
- **Finza** is the system of record for financial accounting: inventory value, ledger postings, tax liabilities, CIT and financial statements.
- Finza must not create a second stock ledger or duplicate litre-level movements.

## Minimum data contract

The future Proceed integration should send authenticated, business-scoped financial events. Finza derives the business from the integration credential, never from the payload.

### Identity and idempotency

| Field | Required | Notes |
|---|---|---|
| `source_system` | Yes | Stable lower-case source identifier, e.g. `proceed`. |
| `external_event_id` | Yes | Unique source transaction/receipt/sale identifier. |
| `external_version` | Yes | Integer, starts at 1; corrections use a new version. |
| `event_type` | Yes | `purchase_receipt`, `sale`, `cogs_summary`, `inventory_value`, `adjustment`, `reversal`. |
| `correction_of_event_id` | For corrections | References the original event. |
| `payload_digest` | Yes | Server-computed canonical SHA-256 of the payload. |
| `checksum` | Yes | Source-declared digest; must match Finza’s canonical digest. |

### Business and product mapping

| Field | Required | Notes |
|---|---|---|
| `business_id` | No (derived) | Derived from the bearer credential. |
| `omc_product_code` | Yes | Resolved through the tenant’s active `petroleum_product_omc_mappings`. |
| `product_id` | Yes | Must match the mapping and the petroleum catalogue. |
| `unit` | Yes | `litres` or `kilograms`; never converted. |

### Quantities and dates

| Field | Required | Notes |
|---|---|---|
| `receipt_quantity` | Purchase receipt | Approved receipt quantity. |
| `sale_quantity` | Sale | Approved sold quantity. |
| `business_date` | Yes | Transaction date in the source system. |
| `period_start_date` / `period_end_date` | Summary events | Financial period covered. |
| `timezone` | Yes | IANA timezone used by the source. |
| `currency_code` | Yes | Must match the business default currency for the current stage. |

### Financial amounts

| Field | Required | Notes |
|---|---|---|
| `inventory_value` | Inventory value event | Financial value of fuel purchased for resale. |
| `cogs_amount` | COGS summary event | Operational COGS supplied by the OMC. |
| `declared_net` | Sales/receipt summary | Net financial amount. |
| `levy_components` | Optional | Array of `{ component_code, amount }`; informational and reconciled to approved configuration. |
| `source_reference` | Optional | Supplier invoice, receipt, depot document or external batch reference. |
| `evidence_reference` | Optional | Supporting evidence reference. |

### Corrections and reversals

- A correction must reference the original event and use a new `external_version`.
- The original event is never overwritten; the correction supersedes it.
- A reversal must reference the original event and state the reason.
- Finza must reject a correction/reversal that would leave a posted period inconsistent without an explicit open-period correction.

### Validation rules

1. The business is derived from the credential; payload `business_id` is ignored or must match.
2. The product must resolve through an active tenant OMC mapping.
3. Quantity and unit must match the catalogue product unit.
4. Declared totals must equal the sum of line values exactly at the declared decimal scale.
5. Duplicate `source_system + external_event_id + external_version` with the same digest is an idempotent replay; different content is a conflict.
6. Posting must respect the Finza accounting period lock.
7. Physical stock quantities are accepted only as operational context; Finza must not create tank, pump or litre stock records.

## Stage 02 scope

Implemented now:

- Authenticated endpoint `POST /api/service/petroleum-tax/ingest/v1/fuel-movements` for one movement per request, plus `GET` status lookup by `external_movement_id` + `version`.
- Immutable movement evidence for `receipt`, `sale`, `return`, `adjustment`, `correction` and `reversal`.
- Receipt matching to exactly one posted Stage 01 `petroleum_inventory_receipts` row using supplier bill number + petroleum product + quantity + litres. Ambiguous or unmatched receipts are stored as `unmatched` with an explicit reason and never guess.
- Correction/reversal linkage with immutable history (`superseded_by_movement_id` / `reversed_by_movement_id`); a corrected or reversed movement can no longer be matched or corrected again.
- Rejection audit for invalid submissions.
- Read-only UI at `/service/petroleum-tax/movements`.

### Fuel movement payload (contract v1)

| Field | Required | Notes |
|---|---|---|
| `external_movement_id` | Yes | Stable source identifier, 1-128 characters. |
| `external_version` | Yes | Integer `>= 1`. |
| `movement_type` | Yes | `receipt`, `sale`, `return`, `adjustment`, `correction`, `reversal`. |
| `omc_product_code` | Yes | Must resolve through an active tenant OMC mapping. |
| `product_id` | Yes | Must equal the mapped petroleum product. |
| `quantity` | Yes | Decimal string, max 6 dp. Receipts/sales/returns `> 0`; adjustments and corrections non-zero (adjustments may be signed); reversals `0`. |
| `unit` | Yes | `litres` only. |
| `business_date` | Yes | ISO date. |
| `supplier_bill_number` | Receipt | Required for receipts; used with product + quantity for the financial match. |
| `supplier_line_reference` | No | Supplier line reference evidence. |
| `sales_batch_reference` | No | Link to an operational sales batch. |
| `source_reference` | No | Depot document, meter ticket or external batch reference. |
| `parent_external_movement_id` / `parent_external_version` | Return / adjustment / reversal | References the original movement. |
| `correction_of_external_movement_id` / `correction_of_external_version` | Correction | References the superseded movement. |
| `reversal_reason` | Reversal | Required reason text. |
| `notes` | No | Free text up to 1000 characters. |
| `checksum` | Yes | Must equal Finza’s canonical SHA-256 digest of the movement fields. |

### Matching and status rules

1. A receipt match requires the business’s posted inventory receipt, the same petroleum product, the exact same quantity and a case-insensitive supplier bill number. A product name, amount or date alone never matches.
2. Exactly one match → `matched` with the inventory receipt, bill and bill line recorded.
3. Zero or multiple matches → `unmatched` with `SUPPLIER_BILL_NOT_FOUND`, `PRODUCT_QUANTITY_MISMATCH`, `AMBIGUOUS_INVENTORY_RECEIPT` or `INVENTORY_RECEIPT_ALREADY_MATCHED`.
4. `sale`, `return` and `adjustment` are `recorded` evidence only. They never create a journal, invoice, COGS entry, inventory release or Supplier Bill change.
5. `correction` is stored as `unmatched` / `CORRECTION_REQUIRES_REVIEW` and marks the corrected movement `superseded`. It does not automatically re-match.
6. `reversal` is stored as `recorded` and marks the original movement `reversed`; a movement can be reversed only once.
7. Replaying the same identity with the same digest returns the stored movement with `duplicate: true`. Different content under the same identity is a `409` conflict.

## Stage 01 scope

Implemented now:

- Financial inventory account `1460 Petroleum Inventory`.
- Supplier Bill capitalisation for fuel purchased for resale.
- Recoverable levy receivable `1465`.
- Financial inventory receipt evidence linked to the bill line, product, policy, journal and accounting period.

Not implemented now:

- COGS calculation engine.
- Physical stock or litre-level movement ledger.
- Automated sale-to-COGS matching.

Those are later-stage deliverables.
