/**
 * Stage 14 Fix 02 — petroleum VAT treatment mapping.
 *
 * Statutory classification is resolved by the invoice adapter from the
 * tenant-approved `petroleum_vat_product_classifications` row. This pure helper
 * only maps the resolved treatment into the tax base.
 */

import { describe, it, expect } from "@jest/globals"
import {
  isPetroleumVatTreatment,
  isPetroleumVatTreatmentTaxable,
  splitInvoiceLinesForPetroleumVat,
  splitBillLinesForPetroleumVat,
} from "../petroleumVat"

describe("petroleum VAT treatment mapping", () => {
  it("recognises only the four approved treatments", () => {
    expect(isPetroleumVatTreatment("standard")).toBe(true)
    expect(isPetroleumVatTreatment("zero_rated")).toBe(true)
    expect(isPetroleumVatTreatment("exempt")).toBe(true)
    expect(isPetroleumVatTreatment("out_of_scope")).toBe(true)
    expect(isPetroleumVatTreatment("taxable")).toBe(false)
    expect(isPetroleumVatTreatment("petrol")).toBe(false)
    expect(isPetroleumVatTreatment(null)).toBe(false)
  })

  it("maps only standard (and legacy taxable) into the VAT base", () => {
    expect(isPetroleumVatTreatmentTaxable("standard")).toBe(true)
    expect(isPetroleumVatTreatmentTaxable("taxable")).toBe(true)
    expect(isPetroleumVatTreatmentTaxable(null)).toBe(true)
    expect(isPetroleumVatTreatmentTaxable(undefined)).toBe(true)
    expect(isPetroleumVatTreatmentTaxable("zero_rated")).toBe(false)
    expect(isPetroleumVatTreatmentTaxable("exempt")).toBe(false)
    expect(isPetroleumVatTreatmentTaxable("out_of_scope")).toBe(false)
  })
})

describe("splitInvoiceLinesForPetroleumVat", () => {
  const fuel = { quantity: 1000, unit_price: 115, discount_amount: 0 }
  const consulting = { quantity: 1, unit_price: 1000, discount_amount: 0 }

  it("removes exempt fuel and keeps the ordinary line taxable", () => {
    const { taxableLineItems, exemptSubtotal } = splitInvoiceLinesForPetroleumVat(
      [fuel, consulting],
      new Map([[0, "exempt"]])
    )
    expect(taxableLineItems).toEqual([consulting])
    expect(exemptSubtotal).toBe(115000)
  })

  it("keeps standard-rated petroleum in the VAT base", () => {
    const { taxableLineItems, exemptSubtotal } = splitInvoiceLinesForPetroleumVat(
      [fuel, consulting],
      new Map([[0, "standard"]])
    )
    expect(taxableLineItems).toEqual([fuel, consulting])
    expect(exemptSubtotal).toBe(0)
  })

  it("treats zero-rated and out-of-scope as no output VAT, distinct from standard", () => {
    for (const treatment of ["zero_rated", "out_of_scope"] as const) {
      const { taxableLineItems, exemptSubtotal } = splitInvoiceLinesForPetroleumVat(
        [fuel],
        new Map([[0, treatment]])
      )
      expect(taxableLineItems).toHaveLength(0)
      expect(exemptSubtotal).toBe(115000)
    }
  })

  it("defaults a missing treatment to taxable, never silent exemption", () => {
    const { taxableLineItems, exemptSubtotal } = splitInvoiceLinesForPetroleumVat(
      [fuel],
      new Map()
    )
    expect(taxableLineItems).toEqual([fuel])
    expect(exemptSubtotal).toBe(0)
  })
})

describe("splitBillLinesForPetroleumVat", () => {
  const fuel = { qty: 1000, unit_price: 10, discount_amount: 0 }
  const handling = { qty: 1, unit_price: 500, discount_amount: 0 }

  it("removes exempt fuel and keeps the ordinary line taxable", () => {
    const { taxableLines, exemptSubtotal } = splitBillLinesForPetroleumVat(
      [fuel, handling],
      new Map([[0, "exempt"]])
    )
    expect(taxableLines).toEqual([handling])
    expect(exemptSubtotal).toBe(10000)
  })

  it("keeps standard-rated petroleum in the VAT base", () => {
    const { taxableLines, exemptSubtotal } = splitBillLinesForPetroleumVat(
      [fuel, handling],
      new Map([[0, "standard"]])
    )
    expect(taxableLines).toEqual([fuel, handling])
    expect(exemptSubtotal).toBe(0)
  })

  it("uses the bill qty field and line-level discount", () => {
    const { taxableLines, exemptSubtotal } = splitBillLinesForPetroleumVat(
      [{ qty: 10, unit_price: 100, discount_amount: 50 }],
      new Map([[0, "exempt"]])
    )
    expect(taxableLines).toHaveLength(0)
    expect(exemptSubtotal).toBe(950)
  })

  it("defaults a missing treatment to taxable", () => {
    const { taxableLines, exemptSubtotal } = splitBillLinesForPetroleumVat(
      [fuel],
      new Map()
    )
    expect(taxableLines).toEqual([fuel])
    expect(exemptSubtotal).toBe(0)
  })
})
