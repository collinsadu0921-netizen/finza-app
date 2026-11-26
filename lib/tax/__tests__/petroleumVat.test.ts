/**
 * Stage 14 Fix 01 — Ghana petroleum VAT classification.
 *
 * Act 1151 (2025), First Schedule para 15 exempts crude oil, petrol, diesel,
 * LPG, kerosene, residual fuel oil and natural petroleum gas. Exempt supplies
 * are also exempt from NHIL and GETFund. Ordinary lines on a mixed invoice
 * remain taxable.
 */

import { describe, it, expect } from "@jest/globals"
import {
  GHANA_PETROLEUM_VAT_EXEMPT_FROM,
  hasDueSpt,
  isGhanaPetroleumVatExempt,
  splitInvoiceLinesForPetroleumVat,
} from "../petroleumVat"
import { getCanonicalTaxResultFromLineItems } from "@/lib/taxEngine/helpers"

const DATE = "2026-11-24"

describe("isGhanaPetroleumVatExempt", () => {
  it("recognises the First Schedule hydrocarbon product codes", () => {
    for (const code of ["PMS", "AGO", "LPG", "KERO", "ATK", "RFO", "CRUDE", "NPG"]) {
      expect(isGhanaPetroleumVatExempt({ code }, DATE)).toBe(true)
    }
  })

  it("recognises product names, including a test petrol product", () => {
    expect(
      isGhanaPetroleumVatExempt(
        { code: "STG10PMS", name: "STAGE10 Petrol (TEST)" },
        DATE
      )
    ).toBe(true)
    expect(
      isGhanaPetroleumVatExempt(
        { code: "X1", name: "Automotive Gas Oil (Diesel)" },
        DATE
      )
    ).toBe(true)
    expect(
      isGhanaPetroleumVatExempt({ code: "X2", name: "Liquefied Petroleum Gas" }, DATE)
    ).toBe(true)
    expect(
      isGhanaPetroleumVatExempt({ code: "X3", name: "Residual Fuel Oil" }, DATE)
    ).toBe(true)
  })

  it("does not exempt unrelated petroleum-derived products", () => {
    expect(isGhanaPetroleumVatExempt({ code: "LUB", name: "Lubricant" }, DATE)).toBe(false)
    expect(
      isGhanaPetroleumVatExempt({ code: "PJ", name: "Petroleum jelly" }, DATE)
    ).toBe(false)
    expect(isGhanaPetroleumVatExempt({ code: "BIT", name: "Bitumen" }, DATE)).toBe(false)
    expect(isGhanaPetroleumVatExempt(null, DATE)).toBe(false)
  })

  it("fails closed outside the effective period or with an invalid date", () => {
    expect(GHANA_PETROLEUM_VAT_EXEMPT_FROM).toBe("2014-01-01")
    expect(isGhanaPetroleumVatExempt({ code: "PMS" }, "2013-12-31")).toBe(false)
    expect(isGhanaPetroleumVatExempt({ code: "PMS" }, "not-a-date")).toBe(false)
    expect(isGhanaPetroleumVatExempt({ code: "PMS" }, null)).toBe(false)
  })
})

describe("splitInvoiceLinesForPetroleumVat", () => {
  const fuel = { quantity: 1000, unit_price: 115, discount_amount: 0 }
  const consulting = { quantity: 1, unit_price: 1000, discount_amount: 0 }

  it("excludes the exempt fuel line and keeps the ordinary line taxable", () => {
    const { taxableLineItems, exemptSubtotal } = splitInvoiceLinesForPetroleumVat(
      [fuel, consulting],
      new Map([[0, { code: "PMS", name: "Premium Motor Spirit (Petrol)" }]]),
      DATE
    )
    expect(taxableLineItems).toEqual([consulting])
    expect(exemptSubtotal).toBe(115000)
  })

  it("computes VAT only on the ordinary value of a mixed invoice", () => {
    const { taxableLineItems, exemptSubtotal } = splitInvoiceLinesForPetroleumVat(
      [fuel, consulting],
      new Map([[0, { code: "PMS", name: "Petrol" }]]),
      DATE
    )
    const tax = getCanonicalTaxResultFromLineItems(taxableLineItems, {
      jurisdiction: "GH",
      effectiveDate: DATE,
      taxInclusive: true,
    })

    const invoiceSubtotal = tax.base_amount + exemptSubtotal
    const invoiceTotal = tax.total_amount + exemptSubtotal
    expect(invoiceTotal).toBe(116000)
    expect(tax.total_tax).toBeGreaterThan(0)
    // 20% on the whole invoice would be more than 200. Fuel must be excluded.
    expect(tax.total_tax).toBeLessThan(200)
    expect(invoiceSubtotal + tax.total_tax).toBeCloseTo(116000, 2)
  })

  it("charges no VAT on a wholly exempt petroleum invoice", () => {
    const { taxableLineItems, exemptSubtotal } = splitInvoiceLinesForPetroleumVat(
      [fuel],
      new Map([[0, { code: "AGO", name: "Automotive Gas Oil (Diesel)" }]]),
      DATE
    )
    expect(taxableLineItems).toHaveLength(0)
    const tax = getCanonicalTaxResultFromLineItems(taxableLineItems, {
      jurisdiction: "GH",
      effectiveDate: DATE,
      taxInclusive: true,
    })
    expect(tax.total_tax).toBe(0)
    expect(tax.total_amount + exemptSubtotal).toBe(115000)
  })
})

describe("hasDueSpt", () => {
  it("detects a calculated SPT component, including the test code", () => {
    expect(
      hasDueSpt([{ component_code: "SPT", calculated_amount: "15000.00" }])
    ).toBe(true)
    expect(
      hasDueSpt([{ component_code: "SPT_TEST", calculated_amount: "5.00" }])
    ).toBe(true)
  })

  it("ignores other levies and uncalculated or zero SPT", () => {
    expect(
      hasDueSpt([{ component_code: "ESSDRL", calculated_amount: "1930.00" }])
    ).toBe(false)
    expect(hasDueSpt([{ component_code: "SPT", calculated_amount: null }])).toBe(false)
    expect(hasDueSpt([{ component_code: "SPT", calculated_amount: "0.00" }])).toBe(false)
    expect(hasDueSpt([])).toBe(false)
    expect(hasDueSpt(null)).toBe(false)
  })
})
