/**
 * Exact decimal arithmetic for monetary calculations (Stage 05).
 * BigInt-scaled decimal strings, HALF-UP rounding only. No floating point.
 */

import { describe, it, expect } from "@jest/globals"
import {
  addDecimalStrings,
  compareDecimalStrings,
  multiplyDecimals,
  normalizeDecimal,
  percentageOfAmount,
  subtractDecimalStrings,
} from "../decimal"

describe("multiplyDecimals (fixed amount × quantity)", () => {
  it("multiplies per-unit amounts exactly at the configured rounding scale", () => {
    expect(multiplyDecimals("0.18", 6, "1000.000000", 6, 2)).toBe("180.00")
    expect(multiplyDecimals("0.25", 6, "200.500000", 6, 2)).toBe("50.13") // 50.125 half-up
    expect(multiplyDecimals("0.005", 6, "25.000000", 6, 2)).toBe("0.13") // 0.125 half-up
  })

  it("handles refunds with negative quantities symmetrically", () => {
    expect(multiplyDecimals("0.18", 6, "-100.000000", 6, 2)).toBe("-18.00")
    expect(multiplyDecimals("0.005", 6, "-25.000000", 6, 2)).toBe("-0.13")
  })

  it("is exact where floating point would drift", () => {
    expect(multiplyDecimals("0.10", 6, "3.000000", 6, 2)).toBe("0.30")
    expect(multiplyDecimals("1.15", 6, "3.000000", 6, 2)).toBe("3.45")
  })
})

describe("percentageOfAmount (approved percentage basis)", () => {
  it("computes percentages of the approved basis amount", () => {
    expect(percentageOfAmount("1150.00", 2, "2.5", 6, 2)).toBe("28.75")
    expect(percentageOfAmount("1200.00", 2, "2.5", 6, 2)).toBe("30.00")
    expect(percentageOfAmount("100.00", 2, "0.5", 6, 2)).toBe("0.50")
  })

  it("rounds HALF-UP at the configured scale", () => {
    expect(percentageOfAmount("199.99", 2, "7.5", 6, 2)).toBe("15.00") // 14.99925 -> 15.00
    expect(percentageOfAmount("10.00", 2, "1.25", 6, 2)).toBe("0.13") // 0.125 -> 0.13
    expect(percentageOfAmount("10.00", 2, "1.25", 6, 0)).toBe("0")
  })
})

describe("compare/subtract/normalize", () => {
  it("compares exact decimal values", () => {
    expect(compareDecimalStrings("180.00", "180.0", 2)).toBe(0)
    expect(compareDecimalStrings("180.01", "180.00", 2)).toBe(1)
    expect(compareDecimalStrings("-1.00", "0.00", 2)).toBe(-1)
  })

  it("subtracts exactly", () => {
    expect(subtractDecimalStrings("180.00", "170.00", 2)).toBe("10.00")
    expect(subtractDecimalStrings("0.30", "0.10", 2)).toBe("0.20")
  })

  it("normalizes to a fixed scale", () => {
    expect(normalizeDecimal("100", 2)).toBe("100.00")
    expect(normalizeDecimal("100.5", 2)).toBe("100.50")
    expect(normalizeDecimal("10", 6)).toBe("10.000000")
  })
})
