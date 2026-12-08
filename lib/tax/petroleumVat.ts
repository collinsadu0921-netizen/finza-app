/**
 * Petroleum VAT treatment helpers for the invoice tax split.
 *
 * Statutory classification is deliberately NOT inferred from product names or
 * codes here. The authoritative source is the tenant-approved, effective-dated
 * `petroleum_vat_product_classifications` row resolved by the invoice adapter.
 * This module only maps an already-resolved treatment to taxable/non-taxable.
 */

export type PetroleumVatTreatment =
  | "standard"
  | "zero_rated"
  | "exempt"
  | "out_of_scope"

const PETROLEUM_VAT_TREATMENTS = new Set<string>([
  "standard",
  "zero_rated",
  "exempt",
  "out_of_scope",
])

export function isPetroleumVatTreatment(
  value: unknown
): value is PetroleumVatTreatment {
  return typeof value === "string" && PETROLEUM_VAT_TREATMENTS.has(value)
}

/**
 * `taxable` is accepted only as a legacy value on rows created before Fix 02.
 * New rows must use `standard`.
 */
export function isPetroleumVatTreatmentTaxable(
  value: string | null | undefined
): boolean {
  if (value == null) return true
  return value === "standard" || value === "taxable"
}

export type PetroleumVatLine = {
  quantity: number
  unit_price: number
  discount_amount: number
}

/**
 * Split invoice lines into the ordinary VAT base and non-taxable petroleum
 * value using the treatments already resolved from approved configuration.
 *
 * A missing treatment is treated as taxable for display safety. The server
 * create/update path blocks missing approved classifications, so this fallback
 * never silently exempts a petroleum line.
 */
export function splitInvoiceLinesForPetroleumVat<T extends PetroleumVatLine>(
  lineItems: T[],
  treatmentByIndex: Map<number, string | null | undefined>
): { taxableLineItems: T[]; exemptSubtotal: number } {
  const taxableLineItems: T[] = []
  let exemptSubtotal = 0

  lineItems.forEach((line, index) => {
    const treatment = treatmentByIndex.get(index)
    if (isPetroleumVatTreatmentTaxable(treatment)) {
      taxableLineItems.push(line)
      return
    }
    const lineTotal =
      Math.round(
        ((Number(line.quantity) || 0) * (Number(line.unit_price) || 0) -
          (Number(line.discount_amount) || 0)) *
          100
      ) / 100
    exemptSubtotal = Math.round((exemptSubtotal + lineTotal) * 100) / 100
  })

  return { taxableLineItems, exemptSubtotal }
}

export type PetroleumVatBillLine = {
  qty: number | string
  unit_price: number | string
  discount_amount?: number | string | null
}

/**
 * Supplier Bill lines use `qty` rather than `quantity`. The treatment map is
 * keyed by the line index and comes from the tenant-approved classification
 * resolved server-side, never from the client payload.
 */
export function splitBillLinesForPetroleumVat<T extends PetroleumVatBillLine>(
  lineItems: T[],
  treatmentByIndex: Map<number, string | null | undefined>
): { taxableLines: T[]; exemptSubtotal: number } {
  const taxableLines: T[] = []
  let exemptSubtotal = 0

  lineItems.forEach((line, index) => {
    const treatment = treatmentByIndex.get(index)
    if (isPetroleumVatTreatmentTaxable(treatment)) {
      taxableLines.push(line)
      return
    }
    const lineTotal =
      Math.round(
        ((Number(line.qty) || 0) * (Number(line.unit_price) || 0) -
          (Number(line.discount_amount) || 0)) *
          100
      ) / 100
    exemptSubtotal = Math.round((exemptSubtotal + lineTotal) * 100) / 100
  })

  return { taxableLines, exemptSubtotal }
}
