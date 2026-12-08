/**
 * Stage 14 invoice creation integration: petroleum disclosure is persisted,
 * included in the price only, and unresolved/sent or separate treatment is
 * rejected server-side.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { POST } from "../create/route"
import { NextRequest } from "next/server"

jest.mock("@/lib/supabaseServer", () => ({
  createSupabaseServerClient: jest.fn(),
}))
jest.mock("@/lib/business", () => ({
  getCurrentBusiness: jest.fn(),
  resolveBusinessScopeForUser: jest.fn(),
}))
jest.mock("@/lib/archivedBusiness", () => ({
  assertBusinessNotArchived: jest.fn(() => Promise.resolve()),
}))
jest.mock("@/lib/auditLog", () => ({
  createAuditLog: jest.fn(() => Promise.resolve()),
}))
jest.mock("@/lib/growth/recordBusinessActivationEvent", () => ({
  voidRecordBusinessActivationEvent: jest.fn(),
}))
jest.mock("@/lib/serviceWorkspace/enforceServiceIndustryFinancialWrite", () => ({
  enforceServiceIndustryFinancialWrite: jest.fn(() => Promise.resolve(null)),
}))
jest.mock("@/lib/invoices/petroleumLevy", () => {
  const actual = jest.requireActual("@/lib/invoices/petroleumLevy") as Record<string, unknown>
  return { ...actual, calculateInvoicePetroleumLine: jest.fn() }
})
jest.mock("@/lib/tax/ghanaTaxScheduleMetadata", () => ({
  enrichGhanaTaxResultWithScheduleMetadata: (result: unknown) => result,
  fetchGhanaEvatLevyScheduleMetadataMap: jest.fn(async () => new Map()),
}))

import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getCurrentBusiness, resolveBusinessScopeForUser } from "@/lib/business"
import { calculateInvoicePetroleumLine } from "@/lib/invoices/petroleumLevy"

const BUSINESS_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const PRODUCT_ID = "product-pms"
let invoiceInsert: Record<string, unknown> | null
let invoiceUpdate: Record<string, unknown> | null
let itemInsert: Array<Record<string, unknown>> | null

function fakeClient() {
  const chain = (result: unknown) => {
    const builder: Record<string, any> = {}
    builder.select = jest.fn(() => builder)
    builder.eq = jest.fn(() => builder)
    builder.in = jest.fn(() => Promise.resolve({ data: [], error: null }))
    builder.maybeSingle = jest.fn(() => Promise.resolve({ data: null, error: null }))
    builder.single = jest.fn(() => Promise.resolve({ data: result, error: null }))
    return builder
  }
  return {
    auth: {
      getUser: jest.fn(() =>
        Promise.resolve({ data: { user: { id: "user-1" } }, error: null })
      ),
    },
    from: jest.fn((table: string) => {
      if (table === "businesses") {
        return chain({ address_country: "GH", default_currency: "GHS" })
      }
      if (table === "invoice_settings") return chain(null)
      if (table === "invoices") {
        const builder: Record<string, any> = {}
        builder.insert = jest.fn((payload: Record<string, unknown>) => {
          invoiceInsert = payload
          return {
            select: jest.fn(() => ({
              single: jest.fn(() =>
                Promise.resolve({ data: { id: "invoice-1", ...payload }, error: null })
              ),
            })),
          }
        })
        builder.delete = jest.fn(() => ({ eq: jest.fn(() => Promise.resolve({ error: null })) }))
        builder.update = jest.fn((payload: Record<string, unknown>) => {
          invoiceUpdate = payload
          return {
            eq: jest.fn(() => ({
              select: jest.fn(() => ({
                single: jest.fn(() =>
                  Promise.resolve({ data: { id: "invoice-1", ...payload }, error: null })
                ),
              })),
            })),
          }
        })
        return builder
      }
      if (table === "invoice_items") {
        return {
          insert: jest.fn((payload: Array<Record<string, unknown>>) => {
            itemInsert = payload
            return Promise.resolve({ error: null })
          }),
        }
      }
      if (table === "products_services") {
        const builder: Record<string, any> = {}
        builder.select = jest.fn(() => builder)
        builder.in = jest.fn(() => Promise.resolve({ data: [], error: null }))
        return builder
      }
      return chain(null)
    }),
    rpc: jest.fn(() => Promise.resolve({ data: "public-token", error: null })),
  }
}

function request(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/invoices/create", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  })
}

const BASE = {
  business_id: BUSINESS_ID,
  issue_date: "2026-11-24",
  apply_taxes: false,
  status: "draft",
  items: [
    {
      description: "Petrol",
      qty: 1000,
      unit_price: 115,
      discount_amount: 0,
      petroleum_product_id: PRODUCT_ID,
      petroleum_charge_treatment: "included",
    },
  ],
}

function petroleumResult(status: "ready" | "legal_confirmation_required") {
  return {
    ok: true as const,
    value: {
      product_id: PRODUCT_ID,
      product_code: "PMS",
      product_name: "Petrol",
      unit: "litres",
      quantity: "1000.000000",
      transaction_date: "2026-11-24",
      treatment: "included" as const,
      status,
      components: [
        {
          component_code: "ESSDRL",
          component_name: "ESSDRL",
          classification: "statutory_levy",
          applicability_status: "required" as const,
          applicability_id: "app-ess",
          rule_id: status === "ready" ? "rule-ess" : null,
          rule_version: status === "ready" ? 1 : null,
          calculation_basis: "per_unit_fixed",
          basis_unit: "litres",
          fixed_amount: status === "ready" ? "1.93" : null,
          rate_percent: null,
          quantity: "1000.000000",
          unit: "litres",
          calculated_amount: status === "ready" ? "1930.00" : null,
          supplier_reported_amount: null,
          difference: null,
          status: status === "ready" ? ("ready" as const) : ("legal_confirmation_required" as const),
          issues: status === "ready" ? [] : ["unverified"],
          source_reference: null,
        },
      ],
      calculated_total: status === "ready" ? "1930.00" : null,
      supplier_reported_total: null,
      difference_total: null,
      payable_levy_total: null,
      supplier_amounts_complete: true,
      issues: status === "ready" ? [] : ["unverified"],
      config_fingerprint: "f".repeat(64),
    },
    vat: {
      id: "vat-class-pms",
      version: 1,
      treatment: "exempt" as const,
      legalReference: "Act 1151 (2025) First Schedule para 15",
      effectiveStart: "2026-01-01",
      effectiveEnd: "2026-12-31",
    },
  }
}

function petroleumResultWithVat(
  treatment: "standard" | "zero_rated" | "exempt" | "out_of_scope",
  productCode = "PMS",
  productName = "Petrol"
) {
  const base = petroleumResult("ready")
  return {
    ...base,
    value: { ...base.value, product_code: productCode, product_name: productName },
    vat: { ...base.vat, id: `vat-class-${treatment}`, treatment },
  }
}

function petroleumResultWithSpt() {
  const base = petroleumResult("ready")
  return {
    ok: true as const,
    value: {
      ...base.value,
      components: [
        ...base.value.components,
        {
          component_code: "SPT",
          component_name: "Special Petroleum Tax",
          classification: "statutory_tax",
          applicability_status: "required" as const,
          applicability_id: "app-spt",
          rule_id: "rule-spt",
          rule_version: 1,
          calculation_basis: "per_unit_fixed",
          basis_unit: "litres",
          fixed_amount: "15.00",
          rate_percent: null,
          quantity: "1000.000000",
          unit: "litres",
          calculated_amount: "15000.00",
          supplier_reported_amount: null,
          difference: null,
          status: "ready" as const,
          issues: [],
          source_reference: null,
        },
      ],
      calculated_total: "16930.00",
    },
    vat: base.vat,
  }
}

describe("POST /api/invoices/create — petroleum disclosure", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    invoiceInsert = null
    invoiceUpdate = null
    itemInsert = null
    ;(getCurrentBusiness as jest.Mock).mockResolvedValue({
      id: BUSINESS_ID,
      industry: "service",
    })
    ;(resolveBusinessScopeForUser as jest.Mock).mockResolvedValue({
      ok: true,
      businessId: BUSINESS_ID,
    })
    ;(createSupabaseServerClient as jest.Mock).mockResolvedValue(fakeClient())
    ;(calculateInvoicePetroleumLine as jest.Mock).mockResolvedValue(petroleumResult("ready"))
  })

  it("persists included levy evidence without changing the invoice total", async () => {
    const response = await POST(request(BASE))
    expect(response.status).toBe(201)
    expect(Number(invoiceInsert?.total)).toBe(115000)
    expect(Number(invoiceInsert?.subtotal)).toBe(115000)
    expect(itemInsert).toHaveLength(1)
    expect(itemInsert?.[0]).toMatchObject({
      petroleum_product_id: PRODUCT_ID,
      petroleum_product_code: "PMS",
      petroleum_charge_treatment: "included",
      petroleum_calculation_status: "ready",
      petroleum_payable_levy_total: null,
    })
    expect(Number(itemInsert?.[0].line_subtotal)).toBe(115000)
  })

  it("inserts a resolved petroleum invoice as draft and then issues it", async () => {
    const response = await POST(request({ ...BASE, status: "sent" }))
    expect(response.status).toBe(201)
    expect(invoiceInsert?.status).toBe("draft")
    expect(invoiceInsert?.sent_at).toBeUndefined()
    expect(invoiceUpdate?.status).toBe("sent")
    expect(invoiceUpdate?.sent_at).toBeTruthy()
    const body = await response.json()
    expect(body.invoice.status).toBe("sent")
  })

  it("blocks issuing an invoice with an unresolved petroleum line", async () => {
    ;(calculateInvoicePetroleumLine as jest.Mock).mockResolvedValue(
      petroleumResult("legal_confirmation_required")
    )
    const response = await POST(request({ ...BASE, status: "sent" }))
    expect(response.status).toBe(422)
    const body = await response.json()
    expect(body.code).toBe("PETROLEUM_LEVY_UNRESOLVED")
    expect(invoiceInsert).toBeNull()
  })

  it("allows a draft with an unresolved petroleum line", async () => {
    ;(calculateInvoicePetroleumLine as jest.Mock).mockResolvedValue(
      petroleumResult("legal_confirmation_required")
    )
    const response = await POST(request({ ...BASE, status: "draft" }))
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body.petroleum_unresolved).toBe(true)
    expect(invoiceInsert?.status).toBe("draft")
  })

  it("rejects separately charged treatment", async () => {
    const response = await POST(
      request({
        ...BASE,
        items: [{ ...BASE.items[0], petroleum_charge_treatment: "separate" }],
      })
    )
    expect(response.status).toBe(422)
    expect((await response.json()).code).toBe("PETROLEUM_INVOICE_TREATMENT_UNVERIFIED")
    expect(calculateInvoicePetroleumLine).not.toHaveBeenCalled()
  })

  it("leaves an ordinary invoice unchanged", async () => {
    const response = await POST(
      request({
        ...BASE,
        items: [{ description: "Consulting", qty: 1, unit_price: 500, discount_amount: 0 }],
      })
    )
    expect(response.status).toBe(201)
    expect(calculateInvoicePetroleumLine).not.toHaveBeenCalled()
    expect(itemInsert?.[0].petroleum_product_id).toBeUndefined()
    expect(Number(invoiceInsert?.total)).toBe(500)
  })

  it("does not charge VAT/NHIL/GETFund on an exempt petrol line", async () => {
    const response = await POST(request({ ...BASE, apply_taxes: true }))
    expect(response.status).toBe(201)
    expect(Number(invoiceInsert?.total)).toBe(115000)
    expect(Number(invoiceInsert?.subtotal)).toBe(115000)
    expect(Number(invoiceInsert?.total_tax)).toBe(0)
    expect(itemInsert?.[0]).toMatchObject({ petroleum_vat_treatment: "exempt" })
  })

  it("keeps ordinary VAT on a mixed invoice while exempting fuel", async () => {
    const response = await POST(
      request({
        ...BASE,
        apply_taxes: true,
        items: [
          ...BASE.items,
          { description: "Consulting", qty: 1, unit_price: 1000, discount_amount: 0 },
        ],
      })
    )
    expect(response.status).toBe(201)
    const total = Number(invoiceInsert?.total)
    const subtotal = Number(invoiceInsert?.subtotal)
    const totalTax = Number(invoiceInsert?.total_tax)
    expect(total).toBe(116000)
    expect(totalTax).toBeGreaterThan(0)
    // 20% would be 200 on the taxable 1,000; tax on the 115,000 fuel must not appear.
    expect(totalTax).toBeLessThan(200)
    expect(subtotal + totalTax).toBeCloseTo(116000, 2)
    expect(subtotal).toBeGreaterThan(115000)
    expect(subtotal).toBeLessThan(116000)
  })

  it("does not exempt STG10PMS when the approved classification is standard", async () => {
    ;(calculateInvoicePetroleumLine as jest.Mock).mockResolvedValue(
      petroleumResultWithVat("standard", "STG10PMS", "STAGE10 Petrol (TEST)")
    )
    const response = await POST(request({ ...BASE, apply_taxes: true }))
    expect(response.status).toBe(201)
    const totalTax = Number(invoiceInsert?.total_tax)
    expect(totalTax).toBeGreaterThan(0)
    expect(itemInsert?.[0]).toMatchObject({
      petroleum_vat_treatment: "standard",
      petroleum_vat_classification_id: "vat-class-standard",
    })
  })

  it("fails closed when the approved VAT classification is missing", async () => {
    ;(calculateInvoicePetroleumLine as jest.Mock).mockResolvedValue({
      ok: false,
      status: 422,
      code: "VAT_CLASSIFICATION_UNRESOLVED",
      error: "No approved petroleum VAT classification covers this product on 2026-11-24.",
    })
    const response = await POST(request({ ...BASE, status: "draft" }))
    expect(response.status).toBe(422)
    expect((await response.json()).code).toBe("VAT_CLASSIFICATION_UNRESOLVED")
    expect(invoiceInsert).toBeNull()
  })

  it("rejects a line with both ordinary and petroleum product identities", async () => {
    const response = await POST(
      request({
        ...BASE,
        items: [
          {
            ...BASE.items[0],
            product_id: "ordinary-product-1",
          },
        ],
      })
    )
    expect(response.status).toBe(422)
    expect((await response.json()).code).toBe("PETROLEUM_IDENTITY_CONFLICT")
    expect(calculateInvoicePetroleumLine).not.toHaveBeenCalled()
  })

  it("ignores a client-supplied VAT classification and persists the approved one", async () => {
    ;(calculateInvoicePetroleumLine as jest.Mock).mockResolvedValue(
      petroleumResultWithVat("standard")
    )
    const response = await POST(
      request({
        ...BASE,
        apply_taxes: true,
        items: [
          {
            ...BASE.items[0],
            petroleum_vat_treatment: "exempt",
            petroleum_vat_classification_id: "forged",
          },
        ],
      })
    )
    expect(response.status).toBe(201)
    expect(itemInsert?.[0]).toMatchObject({
      petroleum_vat_treatment: "standard",
      petroleum_vat_classification_id: "vat-class-standard",
    })
  })

  it("leaves an ordinary VAT invoice on the existing tax path", async () => {
    const response = await POST(
      request({
        ...BASE,
        apply_taxes: true,
        items: [{ description: "Consulting", qty: 1, unit_price: 1000, discount_amount: 0 }],
      })
    )
    expect(response.status).toBe(201)
    expect(calculateInvoicePetroleumLine).not.toHaveBeenCalled()
    expect(Number(invoiceInsert?.total_tax)).toBeGreaterThan(0)
    expect(Number(invoiceInsert?.total)).toBe(1000)
  })

  it("creates a petroleum invoice as draft even when SPT is disclosed in the price", async () => {
    ;(calculateInvoicePetroleumLine as jest.Mock).mockResolvedValue(petroleumResultWithSpt())
    const response = await POST(request({ ...BASE, status: "sent" }))
    expect(response.status).toBe(201)
    expect(invoiceInsert?.status).toBe("draft")
  })

  it("still allows a draft with SPT due", async () => {
    ;(calculateInvoicePetroleumLine as jest.Mock).mockResolvedValue(petroleumResultWithSpt())
    const response = await POST(request({ ...BASE, status: "draft" }))
    expect(response.status).toBe(201)
    expect(invoiceInsert?.status).toBe("draft")
  })
})
