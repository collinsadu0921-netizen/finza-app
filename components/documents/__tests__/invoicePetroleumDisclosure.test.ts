/**
 * Invoice document renderer: petroleum disclosure is shown without changing
 * the invoice total.
 */

import { describe, it, expect } from "@jest/globals"
import { generateFinancialDocumentHTML } from "../FinancialDocument"

const baseProps = {
  documentType: "invoice" as const,
  business: { name: "OMC Ltd" },
  customer: { name: "Customer Ltd" },
  meta: { document_number: "INV-1", issue_date: "2026-11-24" },
  currency_symbol: "GH₵",
  currency_code: "GHS",
  apply_taxes: false,
}

describe("invoice petroleum disclosure renderer", () => {
  it("shows included levies and keeps the total unchanged", () => {
    const html = generateFinancialDocumentHTML({
      ...baseProps,
      items: [
        {
          description: "Petrol",
          qty: 1000,
          unit_price: 115,
          line_subtotal: 115000,
          petroleum: {
            product_code: "PMS",
            product_name: "PMS",
            unit: "litres",
            quantity: 1000,
            treatment: "included",
            levies: [
              {
                component_code: "ESSDRL",
                component_name: "ESSDRL",
                fixed_amount: "1.93",
                basis_unit: "litres",
                calculated_amount: "1930.00",
              },
            ],
            calculated_total: 1930,
          },
        },
      ],
      totals: { subtotal: 115000, total_tax: 0, total: 115000 },
    })

    expect(html).toContain("Petroleum levies included in fuel price")
    expect(html).toContain("ESSDRL")
    expect(html).toContain("1,930")
    expect(html).toContain("115,000")
    expect(html).toContain("not added to the invoice total")
  })

  it("does not show the section for ordinary invoices", () => {
    const html = generateFinancialDocumentHTML({
      ...baseProps,
      items: [{ description: "Consulting", qty: 1, unit_price: 500, line_subtotal: 500 }],
      totals: { subtotal: 500, total_tax: 0, total: 500 },
    })
    expect(html).not.toContain("Petroleum levies included in fuel price")
  })

  it("uses an authoritative empty tax result instead of inventing taxes", () => {
    const html = generateFinancialDocumentHTML({
      ...baseProps,
      apply_taxes: true,
      tax_lines: [],
      tax_lines_authoritative: true,
      items: [
        {
          description: "Automotive Gas Oil (Diesel)",
          qty: 1000,
          unit_price: 10,
          line_subtotal: 10000,
          petroleum: {
            product_code: "AGO",
            product_name: "Automotive Gas Oil (Diesel)",
            unit: "litres",
            quantity: 1000,
            treatment: "included",
            levies: [
              {
                component_code: "ESSDRL",
                component_name: "ESSDRL",
                fixed_amount: "2.13",
                basis_unit: "litres",
                calculated_amount: "2130.00",
              },
            ],
            calculated_total: 3080,
          },
        },
      ],
      totals: { subtotal: 10100, total_tax: 0, total: 10100 },
    })

    expect(html).toContain("Petroleum levies included in fuel price")
    expect(html).toContain("10,100")
    expect(html).not.toContain("Amount before taxes")
    expect(html).not.toContain("Taxes (total)")
    expect(html).not.toContain("NHIL")
    expect(html).not.toContain("GETFund")
  })
})
