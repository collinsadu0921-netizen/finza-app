/**
 * Exact decimal-string arithmetic for display aggregation (Stage 04).
 *
 * Financial amounts and quantities are transported as decimal strings and
 * summed here with integer-scaled BigInt arithmetic — never JavaScript
 * floating point. (Authoritative validation and totals live in PostgreSQL
 * NUMERIC inside the ingestion RPC.)
 */

function scale(value: string, decimals: number): bigint {
  const trimmed = value.trim()
  const negative = trimmed.startsWith("-")
  const unsigned = negative ? trimmed.slice(1) : trimmed
  const [whole = "0", fraction = ""] = unsigned.split(".")
  const paddedFraction = (fraction + "0".repeat(decimals)).slice(0, decimals)
  const digits = `${whole || "0"}${paddedFraction}`.replace(/^0+(?=\d)/, "")
  const scaled = BigInt(digits || "0")
  return negative ? -scaled : scaled
}

function unscale(value: bigint, decimals: number): string {
  const zero = BigInt(0)
  const negative = value < zero
  const digits = (negative ? -value : value).toString().padStart(decimals + 1, "0")
  const whole = digits.slice(0, digits.length - decimals) || "0"
  const fraction = decimals > 0 ? `.${digits.slice(digits.length - decimals)}` : ""
  return `${negative ? "-" : ""}${whole}${fraction}`
}

/** Exact sum of decimal strings (e.g. NUMERIC values from PostgreSQL). */
export function addDecimalStrings(values: string[], decimals: number): string {
  const total = values.reduce((acc, value) => acc + scale(value, decimals), BigInt(0))
  return unscale(total, decimals)
}
