/**
 * Canonical OMC payload digest (Stage 05 correction of Stage 04).
 *
 * Finza computes a SHA-256 digest from a documented canonical representation
 * of the validated payload and verifies the sender-declared checksum against
 * it. Duplicate detection compares this server-computed digest — never a
 * sender-supplied value or the batch identifier alone.
 *
 * Canonical form: JSON with explicitly ordered fields (see the object below),
 * decimal amounts normalized to exactly 2 decimal places and quantities to
 * exactly 6 decimal places. Line order is preserved. A `null` for an optional
 * field is significant.
 */

import { createHash } from "crypto"
import type { IngestionBatchInput } from "./ingestionValidation"
import { normalizeDecimal } from "./decimal"

export function canonicalBatchPayload(input: IngestionBatchInput): string {
  const amount = (value: string) => normalizeDecimal(value, 2)
  const quantity = (value: string) => normalizeDecimal(value, 6)

  return JSON.stringify({
    external_batch_id: input.external_batch_id,
    external_version: input.external_version,
    batch_kind: input.batch_kind,
    business_date: input.business_date,
    timezone: input.timezone,
    currency_code: input.currency_code,
    outlet_ref: input.outlet_ref,
    npa_pricing_window_id: input.npa_pricing_window_id,
    source_reference: input.source_reference,
    record_count: input.record_count,
    declared_totals: {
      gross: amount(input.declared.gross),
      discounts: amount(input.declared.discounts),
      refunds: amount(input.declared.refunds),
      net: amount(input.declared.net),
      cash: amount(input.declared.cash),
      bank: amount(input.declared.bank),
      card: amount(input.declared.card),
      momo: amount(input.declared.momo),
    },
    lines: input.lines.map((line) => ({
      line_no: line.line_no,
      product_id: line.product_id,
      omc_product_code: line.omc_product_code,
      unit: line.unit,
      quantity: quantity(line.quantity),
      gross_sales: amount(line.gross_sales),
      discounts: amount(line.discounts),
      refunds: amount(line.refunds),
      net_sales: amount(line.net_sales),
      transaction_classification: line.transaction_classification,
      component_amounts: line.component_amounts
        ? line.component_amounts.map((component) => ({
            component_code: component.component_code,
            amount: amount(component.amount),
          }))
        : null,
    })),
    correction_of_batch_id: input.correction_of_batch_id,
  })
}

export function computeBatchPayloadDigest(input: IngestionBatchInput): string {
  return createHash("sha256")
    .update(canonicalBatchPayload(input), "utf8")
    .digest("hex")
}
