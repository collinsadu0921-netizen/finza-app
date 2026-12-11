# Petroleum Tax — OMC Ingestion API (contract v1)

Stage 04 ingestion and staging only. The API never calculates petroleum tax,
recognises liabilities, creates invoices or posts journals. Accepted batches
remain staged until a later authorised processing stage.

## Authentication

Server-to-server bearer authentication, one credential per business + source
system:

```
Authorization: Bearer fptk_<secret>
```

- Secrets are issued once by a Finza platform administrator
  (`POST /api/service/petroleum-tax/admin/integrations`) and only their
  SHA-256 hash is stored. Finza never sends its Supabase credentials to an
  external system.
- The **authorized business is derived from the credential**, never from the
  request body. A body field named `business_id` (if present) is ignored.
- Revoked credentials fail with `401 UNAUTHORIZED`. Unknown, missing and
  revoked credentials return the same response.
- The Petroleum Tax module must be enabled for the business, otherwise
  `403 MODULE_DISABLED`.
- Request bodies are limited to 1,000,000 bytes (`413 PAYLOAD_TOO_LARGE`).

## Submit a daily sales batch

`POST /api/service/petroleum-tax/ingest/v1/sales-batches`

```json
{
  "external_batch_id": "OMC-2026-01-15-001",
  "external_version": 1,
  "batch_kind": "daily_sales_summary",
  "business_date": "2026-01-15",
  "timezone": "Africa/Accra",
  "currency_code": "GHS",
  "outlet_ref": "STATION-01",
  "npa_pricing_window_id": null,
  "source_reference": "POS export 2026-01-15 23:59",
  "record_count": 2,
  "checksum": "9f2c1d7a4b3e5c6f8a0b1c2d3e4f5a6b",
  "declared_totals": {
    "gross": "2000.00",
    "discounts": "50.00",
    "refunds": "0.00",
    "net": "1950.00",
    "cash": "1000.00",
    "bank": "500.00",
    "card": "300.00",
    "momo": "150.00"
  },
  "lines": [
    {
      "product_id": "22222222-2222-4222-8222-222222222222",
      "omc_product_code": "PMS-001",
      "unit": "litres",
      "quantity": "1000.000000",
      "gross_sales": "1200.00",
      "discounts": "50.00",
      "refunds": "0.00",
      "net_sales": "1150.00",
      "transaction_classification": "sale",
      "component_amounts": [
        { "component_code": "SPT", "amount": "180.00" }
      ]
    },
    {
      "product_id": "33333333-3333-4333-8333-333333333333",
      "omc_product_code": "AGO-002",
      "unit": "litres",
      "quantity": "500.000000",
      "gross_sales": "800.00",
      "discounts": "0.00",
      "refunds": "0.00",
      "net_sales": "800.00",
      "transaction_classification": "sale"
    }
  ],
  "correction_of_batch_id": null
}
```

### Field rules

| Field | Rule |
|---|---|
| `external_batch_id` | 1–128 chars, immutable for the identity |
| `external_version` | integer ≥ 1 |
| `batch_kind` | `daily_sales_summary` only in v1 |
| `business_date` | ISO date |
| `timezone` | valid IANA name |
| `currency_code` | must equal the business default currency |
| `record_count` | must equal the number of lines |
| `checksum` | 16–64 lowercase hex chars of the source payload |
| `declared_totals.*` | decimal strings, ≤ 2 dp |
| `lines[].quantity` | decimal string ≥ 0, ≤ 6 dp |
| `lines[].*_sales/discounts/refunds` | signed decimal strings, ≤ 2 dp |
| `lines[].unit` | `litres` or `kilograms` — must match the catalogue product unit; never converted |
| `lines[].transaction_classification` | `sale` (net ≥ 0), `refund` (net ≤ 0), `correction` |
| `lines[].component_amounts` | optional `[{component_code, amount}]`, catalogue codes only; stored as declared — never validated against rates |

### Validation performed server-side (PostgreSQL, one transaction)

- Auth business, enabled module, valid timezone/currency/checksum, date.
- Active OMC product mapping for **this business** + `product_id` must match
  the mapping; unit must match the catalogue product.
- `net_sales = gross_sales − discounts − refunds` per line;
  `declared_net = declared_gross − declared_discounts − declared_refunds`;
  `cash + bank + card + momo = declared_net`; line sums equal declared totals;
  `record_count` equals the line count.
- Optional NPA pricing window must exist, be current and cover the date.
- Corrections: `correction_of_batch_id` must reference an accepted batch of
  the same business and source system; the original is superseded atomically.

### Responses

| Status | Meaning |
|---|---|
| `201` | `{ "batch": {...}, "duplicate": false }` — accepted |
| `200` | `{ "batch": {...}, "duplicate": true }` — identical retry (no new batch) |
| `409 BATCH_CONFLICT` | same identity, different checksum |
| `422 VALIDATION_FAILED` | `{ "errors": [{ "code", "message" }] }` — nothing stored |
| `401 UNAUTHORIZED` | missing/invalid/revoked credentials |
| `403 MODULE_DISABLED` | module not enabled for the credential's business |
| `413 PAYLOAD_TOO_LARGE` | body over 1 MB |
| `400 MALFORMED_JSON` | invalid JSON |

## Idempotency

Identity: `(business, source_system, external_batch_id, external_version)`.

- Identical retries (same checksum) return the existing batch with
  `duplicate: true` and never create a second batch.
- The same identity with a different checksum is rejected
  (`409 BATCH_CONFLICT`); corrections must reference the original.
- Concurrent submissions are serialised by the database unique constraint:
  exactly one batch is created; the loser receives the winner's result
  (identical) or the conflict response.
- Accepted batches are immutable; corrections create a new batch and mark the
  original superseded. Nothing is overwritten or deleted.

## Processing status

`GET /api/service/petroleum-tax/ingest/v1/sales-batches?external_batch_id=<id>&version=<n>`

Returns `{ "batch": {...} | null, "rejection": { "errors": [...] } | null }`
scoped to the credential's business and source system.

## Submit an external fuel movement (Stage 02)

`POST /api/service/petroleum-tax/ingest/v1/fuel-movements`

One immutable movement per request. The full field list and matching rules are in
`docs/petroleum-finance-proceed-data-contract.md`.

```json
{
  "external_movement_id": "PROCEED-RCPT-2026-0001",
  "external_version": 1,
  "movement_type": "receipt",
  "omc_product_code": "AGO",
  "product_id": "22222222-2222-4222-8222-222222222222",
  "quantity": "1000.000000",
  "unit": "litres",
  "business_date": "2026-01-15",
  "supplier_bill_number": "SUP-BILL-0042",
  "supplier_line_reference": "1",
  "source_reference": "DEPOT-TICKET-991",
  "checksum": "<canonical SHA-256>"
}
```

- `movement_type` is `receipt`, `sale`, `return`, `adjustment`, `correction` or `reversal`.
- The `checksum` must equal Finza's canonical SHA-256 digest (field order and
  6-decimal quantity normalisation are defined in the data contract). A
  mismatch is `422 CHECKSUM_MISMATCH`.
- Receipts require `supplier_bill_number`. Finza matches the posted Stage 01
  inventory receipt by bill number + product and accumulates approved receipts
  against the bill-line quantity. A receipt may cover part or all of the
  remaining quantity; it never matches on name, amount or date alone.
- Receipts may arrive as whole tanker or compartment events. Finza does not
  require Proceed to split or merge movements.
- Sales, returns and adjustments are evidence only. Finza creates no journal,
  COGS, invoice, inventory release or Supplier Bill change.
- Corrections reference `correction_of_external_movement_id`; receipt
  corrections supersede the original and are re-matched against the same bill
  line. Reversals reference `parent_external_movement_id` and
  `reversal_reason`. The original row is retained and marked `superseded` or
  `reversed`; reversed quantity no longer counts as received.

### Responses

| Status | Meaning |
|---|---|
| `201` | `{ "movement": {...}, "duplicate": false }` — new movement stored |
| `200` | `{ "movement": {...}, "duplicate": true }` — identical retry, no new movement |
| `409 MOVEMENT_CONFLICT` | same identity, different payload digest |
| `422 MOVEMENT_REJECTED` | database validation failed; nothing stored |
| `422 VALIDATION_FAILED` | malformed/invalid payload; nothing stored |
| `422 CHECKSUM_MISMATCH` | declared checksum differs from Finza's canonical digest |
| `401 UNAUTHORIZED` | missing/invalid/revoked credentials |
| `403 MODULE_DISABLED` | module not enabled for the credential's business |
| `413 PAYLOAD_TOO_LARGE` | body over 1 MB |
| `400 MALFORMED_JSON` | invalid JSON |

Receipt movements return `status: "matched"` with the inventory receipt, bill
and bill line IDs, plus a `match_position` object:
`{ billed_quantity, received_quantity, remaining_quantity, active_receipt_count }`.
A partial receipt is `MATCHED_PARTIAL_RECEIPT`; a receipt that completes the
line is `MATCHED_TO_SUPPLIER_BILL_LINE`.

Unmatched receipts return a reason such as `SUPPLIER_BILL_NOT_FOUND`,
`SUPPLIER_BILL_NOT_POSTED`, `PRODUCT_LINE_NOT_FOUND`,
`AMBIGUOUS_INVENTORY_RECEIPT`, `BILL_LINE_FULLY_RECEIVED` or
`EXCESS_RECEIPT_QUANTITY`. An excess receipt is stored as evidence only and
never changes the bill, the Stage 01 inventory receipt or any active match.

### Processing status

`GET /api/service/petroleum-tax/ingest/v1/fuel-movements?external_movement_id=<id>&version=<n>`

Returns the movement's status scoped to the credential's business and source
system.

## Tenant visibility

Business members can read their own batches, lines and rejection audit rows
(RLS-enforced) via the module's **Data Imports** screen and
`GET /api/service/petroleum-tax/batches?business_id=...`. There are no tenant
write endpoints.
