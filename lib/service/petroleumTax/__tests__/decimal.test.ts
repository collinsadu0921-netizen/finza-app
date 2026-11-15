/**
 * Exact decimal-string arithmetic used for display aggregation (Stage 04).
 * No JavaScript floating point.
 */

import { describe, it, expect } from "@jest/globals"
import { addDecimalStrings } from "../decimal"

describe("addDecimalStrings", () => {
  it("sums amounts exactly at 2 decimal places", () => {
    expect(addDecimalStrings(["0.10", "0.20"], 2)).toBe("0.30")
    expect(addDecimalStrings(["1150.00", "800.00"], 2)).toBe("1950.00")
    expect(addDecimalStrings(["0.01"], 2)).toBe("0.01")
  })

  it("sums quantities exactly at 6 decimal places", () => {
    expect(addDecimalStrings(["1000.000000", "0.000001"], 6)).toBe("1000.000001")
    expect(addDecimalStrings(["0.500000", "0.500000"], 6)).toBe("1.000000")
  })

  it("handles negative values (refund lines) exactly", () => {
    expect(addDecimalStrings(["100.00", "-25.00"], 2)).toBe("75.00")
    expect(addDecimalStrings(["-10.00", "-0.01"], 2)).toBe("-10.01")
  })

  it("is exact where floating point would drift", () => {
    // 0.1 + 0.2 !== 0.3 in float arithmetic.
    expect(addDecimalStrings(["0.1", "0.2"], 2)).toBe("0.30")
    // Large values stay exact.
    expect(addDecimalStrings(["900719925474.99", "0.01"], 2)).toBe("900719925475.00")
  })
})
