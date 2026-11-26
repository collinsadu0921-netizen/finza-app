/**
 * Ghana VAT classification for petroleum hydrocarbon products.
 *
 * Value Added Tax Act, 2025 (Act 1151), section 35 and First Schedule
 * paragraph 15 (commenced 1 January 2026) exempt:
 *
 *   "A supply of crude oil and the following hydrocarbon products:
 *    (a) petrol; (b) diesel; (c) liquefied petroleum gas; (d) kerosene;
 *    (e) residual fuel oil; and (f) natural petroleum gas."
 *
 * GRA guidance confirms that supplies exempt from VAT are also exempt from
 * NHIL and GETFund. The same products were already listed as exempt under the
 * Value Added Tax Act, 2013 (Act 870).
 *
 * This module only classifies a product for the existing tax engine. It does
 * not calculate a rate and does not hardcode a statutory amount. Unknown
 * products remain taxable so ordinary VAT rules continue to apply.
 */

/** Act 870 already exempted these products; Act 1151 restates the exemption. */
export const GHANA_PETROLEUM_VAT_EXEMPT_FROM = "2014-01-01"

const EXEMPT_PRODUCT_CODES = new Set([
  "PMS",
  "AGO",
  "LPG",
  "KERO",
  "KEROSENE",
  "ATK",
  "RFO",
  "RESIDUAL_FUEL_OIL",
  "NPG",
  "NATURAL_PETROLEUM_GAS",
  "CRUDE",
  "CRUDE_OIL",
])

/**
 * Whole-word/phrase matches avoid treating "petroleum jelly" or a lubricant
 * as the exempt hydrocarbon products listed in the First Schedule.
 */
const EXEMPT_PRODUCT_NAME_PATTERNS: RegExp[] = [
  /\bpetrol\b/,
  /\bgasoline\b/,
  /\bpremium motor spirit\b/,
  /\bdiesel\b/,
  /\bautomotive gas oil\b/,
  /\bliquefied petroleum gas\b/,
  /\blpg\b/,
  /\bkerosene\b/,
  /\baviation turbine kerosene\b/,
  /\bresidual fuel oil\b/,
  /\bnatural petroleum gas\b/,
  /\bcrude oil\b/,
]

function normalizeCode(code: string | null | undefined): string {
  return String(code ?? "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
}

function normalizeName(name: string | null | undefined): string {
  return String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
}

function isIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
}

/**
 * True when the product is a First Schedule paragraph 15 hydrocarbon product
 * and the supply date is inside the exemption period.
 *
 * Fails closed for an invalid date or unknown product: the line remains
 * taxable rather than silently omitting VAT.
 */
export function isGhanaPetroleumVatExempt(
  product: { code?: string | null; name?: string | null } | null | undefined,
  effectiveDate: string | null | undefined
): boolean {
  if (!product) return false
  const date = String(effectiveDate ?? "").slice(0, 10)
  if (!isIsoDate(date) || date < GHANA_PETROLEUM_VAT_EXEMPT_FROM) return false

  const code = normalizeCode(product.code)
  if (code && EXEMPT_PRODUCT_CODES.has(code)) return true

  const name = normalizeName(product.name)
  if (name && EXEMPT_PRODUCT_NAME_PATTERNS.some((pattern) => pattern.test(name))) {
    return true
  }
  return false
}

/** Component codes used for Special Petroleum Tax in the existing engine. */
export function isSptComponentCode(code: string | null | undefined): boolean {
  const normalized = normalizeCode(code)
  return (
    normalized === "SPT" ||
    normalized.startsWith("SPT_") ||
    normalized.includes("SPECIAL_PETROLEUM")
  )
}

export type PetroleumVatLine = {
  quantity: number
  unit_price: number
  discount_amount: number
}

/**
 * Split invoice lines into the ordinary VAT base and exempt petroleum value.
 * The existing Ghana tax engine is then run only on the taxable lines, so
 * VAT/NHIL/GETFund are never charged on exempt petrol or diesel while mixed
 * invoices keep ordinary tax on their non-petroleum lines.
 */
export function splitInvoiceLinesForPetroleumVat<T extends PetroleumVatLine>(
  lineItems: T[],
  petroleumByIndex: Map<number, { code?: string | null; name?: string | null }>,
  effectiveDate: string
): { taxableLineItems: T[]; exemptSubtotal: number } {
  const taxableLineItems: T[] = []
  let exemptSubtotal = 0

  lineItems.forEach((line, index) => {
    const product = petroleumByIndex.get(index)
    const exempt = product ? isGhanaPetroleumVatExempt(product, effectiveDate) : false
    if (!exempt) {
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

export type PetroleumSptComponent = {
  component_code: string
  calculated_amount?: string | null
}

/**
 * True when an SPT component is actually calculated on the line. Used to fail
 * closed where the invoice would otherwise post the SPT-bearing price wholly
 * to revenue without recognising the OMC's statutory liability.
 */
export function hasDueSpt(components: PetroleumSptComponent[] | null | undefined): boolean {
  if (!Array.isArray(components)) return false
  return components.some((component) => {
    if (!isSptComponentCode(component.component_code)) return false
    const amount = Number(component.calculated_amount)
    return component.calculated_amount != null && Number.isFinite(amount) && amount > 0
  })
}
