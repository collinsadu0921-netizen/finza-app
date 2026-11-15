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

/** Normalizes a decimal string to exactly `decimals` decimal places. */
export function normalizeDecimal(value: string, decimals: number): string {
  return unscale(scale(value, decimals), decimals)
}

function pow10(exponent: number): bigint {
  let result = BigInt(1)
  for (let i = 0; i < exponent; i += 1) result *= BigInt(10)
  return result
}

/**
 * Rounds a scaled BigInt to `targetScale` using HALF-UP (the only supported
 * rounding method). Works for negative values (refund amounts) symmetrically.
 */
function roundHalfUp(value: bigint, fromScale: number, targetScale: number): bigint {
  if (targetScale >= fromScale) return value * pow10(targetScale - fromScale)
  const divisor = pow10(fromScale - targetScale)
  const negative = value < BigInt(0)
  const magnitude = negative ? -value : value
  const rounded = (magnitude + divisor / BigInt(2)) / divisor
  return negative ? -rounded : rounded
}

/**
 * Exact decimal multiplication: a × b with the result rounded HALF-UP to
 * `resultScale`. Never uses floating point.
 */
export function multiplyDecimals(
  a: string,
  aScale: number,
  b: string,
  bScale: number,
  resultScale: number
): string {
  const product = scale(a, aScale) * scale(b, bScale)
  const rounded = roundHalfUp(product, aScale + bScale, resultScale)
  return unscale(rounded, resultScale)
}

/**
 * Exact percentage of an amount: amount × ratePercent / 100, rounded HALF-UP
 * to `resultScale`. The basis is always supplied by approved configuration.
 */
export function percentageOfAmount(
  amount: string,
  amountScale: number,
  ratePercent: string,
  rateScale: number,
  resultScale: number
): string {
  // amount × rate / 100 = (amount × rate) scaled by (amountScale+rateScale+2)
  const product = scale(amount, amountScale) * scale(ratePercent, rateScale)
  const rounded = roundHalfUp(product, amountScale + rateScale + 2, resultScale)
  return unscale(rounded, resultScale)
}

/** Exact comparison of two decimal strings at a common scale. */
export function compareDecimalStrings(a: string, b: string, decimals: number): number {
  const sa = scale(a, decimals)
  const sb = scale(b, decimals)
  return sa === sb ? 0 : sa > sb ? 1 : -1
}

/** Exact subtraction at `decimals` places. */
export function subtractDecimalStrings(a: string, b: string, decimals: number): string {
  return unscale(scale(a, decimals) - scale(b, decimals), decimals)
}
