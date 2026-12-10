/**
 * Stage 13 — Supplier Bill petroleum levy integration.
 *
 * The adapter itself is covered by lib/bills/__tests__/petroleumLevy.test.ts.
 * These tests verify route integration: server-authoritative persistence,
 * draft preservation for unresolved levies, unchanged totals for ordinary
 * bills, and duplicate-submission protection.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { POST } from "../create/route"
import { PUT } from "../[id]/route"
import { NextRequest } from "next/server"

jest.mock("@vercel/functions", () => ({
  waitUntil: jest.fn((p: Promise<unknown>) => p),
}))
jest.mock("@/lib/supabaseServer", () => ({
  createSupabaseServerClient: jest.fn(),
}))
jest.mock("@/lib/userRoles", () => ({
  getUserRole: jest.fn(),
}))
jest.mock("@/lib/auditLog", () => ({
  createAuditLog: jest.fn(() => Promise.resolve()),
}))
jest.mock("@/lib/server/fireAfterAccountingPost", () => ({
  fireAfterAccountingPost: jest.fn(),
}))
jest.mock("@/lib/documents/incomingDocumentsService", () => ({
  getIncomingDocumentForBusiness: jest.fn(),
  linkIncomingDocumentToEntity: jest.fn(),
}))
jest.mock("@/lib/serviceWorkspace/enforceServiceIndustryMinTier", () => ({
  enforceServiceIndustryMinTierWrite: jest.fn(() => Promise.resolve(null)),
}))
jest.mock("@/lib/serviceWorkspace/enforceServiceWorkspaceAccess", () => ({
  enforceServiceWorkspaceAccess: jest.fn(() => Promise.resolve(null)),
  enforceServiceWorkspaceWriteAccess: jest.fn(() => Promise.resolve(null)),
}))
jest.mock("@/lib/bills/resolveBillSupplierLink", () => ({
  resolveBillSupplierLink: jest.fn(() =>
    Promise.resolve({ ok: true, supplier_id: null, name: null, phone: null, email: null })
  ),
}))
jest.mock("@/lib/bills/resolveMaterialInventoryAccount", () => ({
  resolveMaterialInventoryAccount: jest.fn(),
}))
jest.mock("@/lib/bills/petroleumLevy", () => {
  const actual = jest.requireActual("@/lib/bills/petroleumLevy") as Record<string, unknown>
  return {
    ...actual,
    calculateSupplierBillPetroleumLine: jest.fn(),
  }
})
jest.mock("@/lib/bills/petroleumInventory", () => ({
  resolveBillLinePetroleumInventory: jest.fn(),
}))

import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getUserRole } from "@/lib/userRoles"
import { calculateSupplierBillPetroleumLine } from "@/lib/bills/petroleumLevy"
import { resolveBillLinePetroleumInventory } from "@/lib/bills/petroleumInventory"
import { calculateBaseFromTotalIncludingTaxes } from "@/lib/ghanaTaxEngine"

const BUSINESS_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const BILL_ID = "bill5555-5555-4555-8555-555555555555"
const PRODUCT_ID = "product-ago"

type InsertCapture = { table: string; payload: Record<string, unknown> | Record<string, unknown>[] }

function chainable(overrides: Record<string, unknown> = {}) {
  const builder: Record<string, any> = {}
  builder.select = jest.fn(() => builder)
  builder.eq = jest.fn(() => builder)
  builder.is = jest.fn(() => builder)
  builder.not = jest.fn(() => builder)
  builder.order = jest.fn(() => builder)
  builder.limit = jest.fn(() => builder)
  builder.maybeSingle = jest.fn(() => Promise.resolve({ data: null, error: null }))
  builder.single = jest.fn(() => Promise.resolve({ data: null, error: null }))
  builder.insert = jest.fn(() => builder)
  builder.update = jest.fn(() => builder)
  builder.delete = jest.fn(() => builder)
  return Object.assign(builder, overrides)
}

function petroleumResult(status: "ready" | "legal_confirmation_required") {
  const resolved = status === "ready"
  return {
    ok: true as const,
    vat: {
      id: "vat-class-standard",
      version: 1,
      treatment: "standard" as const,
      legalReference: "SYNTHETIC TEST CLASSIFICATION",
      effectiveStart: "2025-01-01",
      effectiveEnd: "2026-12-31",
    },
    value: {
      product_id: PRODUCT_ID,
      product_code: "AGO",
      product_name: "Diesel",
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
          applicability_status: resolved ? ("required" as const) : ("unverified" as const),
          applicability_id: "app-ess",
          rule_id: resolved ? "rule-ess" : null,
          rule_version: resolved ? 1 : null,
          calculation_basis: "per_unit_fixed",
          basis_unit: "litres",
          fixed_amount: resolved ? "1.93" : null,
          rate_percent: null,
          quantity: "1000.000000",
          unit: "litres",
          calculated_amount: resolved ? "1930.00" : null,
          supplier_reported_amount: null,
          difference: null,
          status: resolved ? ("ready" as const) : ("legal_confirmation_required" as const),
          issues: resolved ? [] : ["Legal applicability is unverified"],
          source_reference: null,
        },
      ],
      calculated_total: resolved ? "1930.00" : null,
      supplier_reported_total: null,
      difference_total: null,
      payable_levy_total: null,
      supplier_amounts_complete: true,
      issues: resolved ? [] : ["Legal applicability is unverified"],
      config_fingerprint: "a".repeat(64),
    },
  }
}

function installSupabase(options: {
  duplicate?: boolean
  existingStatus?: string
  existingUnresolvedLine?: boolean
  existingPetroleumLines?: Array<Record<string, unknown>>
  inserts: InsertCapture[]
  openUpdates: number[]
}) {
  const billsTable = () => {
    const billRow = {
      id: BILL_ID,
      business_id: BUSINESS_ID,
      status: options.existingStatus ?? "draft",
      total: 1000,
      currency_code: null,
      fx_rate: null,
      issue_date: "2026-11-24",
    }
    return chainable({
      maybeSingle: jest.fn(() =>
        Promise.resolve({
          data:
            options.duplicate || options.existingStatus
              ? {
                  id: BILL_ID,
                  business_id: BUSINESS_ID,
                  status: options.existingStatus ?? "draft",
                  total: 1000,
                  currency_code: null,
                  fx_rate: null,
                  issue_date: "2026-11-24",
                }
              : null,
          error: null,
        })
      ),
      single: jest.fn(() => Promise.resolve({ data: { ...billRow, status: "draft" }, error: null })),
      insert: jest.fn((payload: Record<string, unknown>) => {
        options.inserts.push({ table: "bills", payload })
        return chainable({
          select: jest.fn(() => ({
            single: jest.fn(() =>
              Promise.resolve({ data: { id: BILL_ID, status: "draft" }, error: null })
            ),
          })),
        })
      }),
      update: jest.fn((payload: Record<string, unknown>) => {
        options.inserts.push({ table: "bills.update", payload })
        const updateBuilder: Record<string, any> = chainable()
        updateBuilder.eq = jest.fn(() => updateBuilder)
        updateBuilder.select = jest.fn(() => ({
          single: jest.fn(() =>
            Promise.resolve({
              data: { ...billRow, status: payload.status ?? "draft" },
              error: null,
            })
          ),
        }))
        return updateBuilder
      }),
    })
  }

  const client = {
    auth: {
      getUser: jest.fn(() =>
        Promise.resolve({ data: { user: { id: "user-1" } }, error: null })
      ),
    },
    from: jest.fn((table: string) => {
      if (table === "bills") return billsTable()
      if (table === "bill_items") {
        return chainable({
          insert: jest.fn((payload: Record<string, unknown>[]) => {
            options.inserts.push({ table: "bill_items", payload })
            return Promise.resolve({ error: null })
          }),
          maybeSingle: jest.fn(() =>
            Promise.resolve({
              data: options.existingUnresolvedLine
                ? { id: "line-1", petroleum_calculation_status: "legal_confirmation_required" }
                : null,
              error: null,
            })
          ),
          select: jest.fn(() => ({
            eq: jest.fn(() =>
              Promise.resolve({
                data:
                  options.existingPetroleumLines ??
                  (options.existingUnresolvedLine
                    ? [
                        {
                          id: "line-1",
                          petroleum_product_id: "product-ago",
                          petroleum_calculation_status: "legal_confirmation_required",
                          petroleum_pricing_basis_version: 2,
                        },
                      ]
                    : []),
                error: null,
              })
            ),
          })),
        })
      }
      if (table === "businesses") {
        return chainable({
          single: jest.fn(() =>
            Promise.resolve({ data: { default_currency: "GHS" }, error: null })
          ),
        })
      }
      return chainable()
    }),
  }
  ;(createSupabaseServerClient as jest.Mock).mockResolvedValue(client)
  return client
}

function request(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/bills", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  })
}

const BASE_BODY = {
  business_id: BUSINESS_ID,
  supplier_name: "Supplier A",
  bill_number: "INV-100",
  issue_date: "2026-11-24",
  status: "open",
  apply_taxes: false,
  items: [
    {
      description: "Diesel",
      qty: 1000,
      unit_price: 12,
      discount_amount: 0,
      petroleum_product_id: PRODUCT_ID,
      petroleum_levy_treatment: "included",
      petroleum_supplier_amounts: [],
    },
  ],
}

describe("Stage 13 supplier bill petroleum integration", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(getUserRole as jest.Mock).mockResolvedValue("owner")
    ;(calculateSupplierBillPetroleumLine as jest.Mock).mockResolvedValue(
      petroleumResult("ready")
    )
    ;(resolveBillLinePetroleumInventory as jest.Mock).mockImplementation(
      (_supabase: unknown, params: { requestedInventory: boolean }) =>
        Promise.resolve({
          ok: true,
          value: {
            inventory: params.requestedInventory,
            recoverable_levy_total: 0,
            non_recoverable_levy_total: 0,
            supplier_cost_treatment: null,
            recoverable_classification: null,
            policy_snapshot: [],
            conflict: null,
          },
        })
    )
  })

  it("persists the breakdown and keeps the bill in draft when the levy is unresolved", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })
    ;(calculateSupplierBillPetroleumLine as jest.Mock).mockResolvedValue(
      petroleumResult("legal_confirmation_required")
    )

    const response = await POST(request(BASE_BODY))
    const body = await response.json()

    expect(response.status).toBe(201)
    expect(body.petroleum_unresolved).toBe(true)
    expect(body.bill.status).toBe("draft")

    const billInsert = inserts.find((entry) => entry.table === "bills")?.payload as Record<
      string,
      unknown
    >
    expect(Number(billInsert.total)).toBe(12000)

    const itemsInsert = inserts.find((entry) => entry.table === "bill_items")?.payload as Array<
      Record<string, unknown>
    >
    expect(itemsInsert).toHaveLength(1)
    expect(itemsInsert[0]).toMatchObject({
      petroleum_product_id: PRODUCT_ID,
      petroleum_product_code: "AGO",
      petroleum_unit: "litres",
      petroleum_levy_treatment: "included",
      petroleum_calculation_status: "legal_confirmation_required",
      petroleum_calculated_total: null,
    })
    expect(itemsInsert[0].line_subtotal).toBe(12000)
    expect(itemsInsert[0].petroleum_config_fingerprint).toHaveLength(64)
    expect(inserts.some((entry) => entry.table === "bills.update")).toBe(false)
  })

  it("opens a bill when the levy calculation is verified", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })
    ;(calculateSupplierBillPetroleumLine as jest.Mock).mockResolvedValue(petroleumResult("ready"))

    const response = await POST(request(BASE_BODY))
    const body = await response.json()

    expect(response.status).toBe(201)
    expect(body.bill.status).toBe("open")
    const openUpdate = inserts.find((entry) => entry.table === "bills.update")
    expect(openUpdate?.payload).toMatchObject({ status: "open" })
  })

  it("leaves ordinary non-petroleum bills unchanged", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })
    const body = {
      ...BASE_BODY,
      items: [{ description: "Office rent", qty: 1, unit_price: 500, discount_amount: 0 }],
    }

    const response = await POST(request(body))
    expect(response.status).toBe(201)
    expect(calculateSupplierBillPetroleumLine).not.toHaveBeenCalled()
    const itemsInsert = inserts.find((entry) => entry.table === "bill_items")?.payload as Array<
      Record<string, unknown>
    >
    expect(itemsInsert[0].petroleum_product_id).toBeUndefined()
    expect(itemsInsert[0].line_subtotal).toBe(500)
  })

  it("excludes VAT-exempt petroleum from the Ghana tax base", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })
    const base = petroleumResult("ready")
    ;(calculateSupplierBillPetroleumLine as jest.Mock).mockResolvedValue({
      ...base,
      vat: { ...base.vat, treatment: "exempt", id: "vat-class-exempt" },
    })

    const response = await POST(
      request({
        ...BASE_BODY,
        apply_taxes: true,
        items: [
          {
            description: "Diesel",
            qty: 1000,
            unit_price: 10.1,
            discount_amount: 0,
            petroleum_product_id: PRODUCT_ID,
            petroleum_levy_treatment: "included",
            petroleum_supplier_amounts: [],
          },
        ],
      })
    )

    expect(response.status).toBe(201)
    const billInsert = inserts.find((entry) => entry.table === "bills")?.payload as Record<
      string,
      unknown
    >
    expect(Number(billInsert.subtotal)).toBe(10100)
    expect(Number(billInsert.vat)).toBe(0)
    expect(Number(billInsert.nhil)).toBe(0)
    expect(Number(billInsert.getfund)).toBe(0)
    expect(Number(billInsert.total_tax)).toBe(0)
    expect(Number(billInsert.total)).toBe(10100)

    const itemsInsert = inserts.find((entry) => entry.table === "bill_items")?.payload as Array<
      Record<string, unknown>
    >
    expect(itemsInsert[0]).toMatchObject({
      petroleum_vat_treatment: "exempt",
      petroleum_vat_classification_id: "vat-class-exempt",
    })
  })

  it("capitalises a petroleum purchase to inventory when requested", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })

    const response = await POST(
      request({
        ...BASE_BODY,
        apply_taxes: true,
        items: [
          {
            description: "Diesel for resale",
            qty: 1000,
            unit_price: 10.1,
            discount_amount: 0,
            petroleum_product_id: PRODUCT_ID,
            petroleum_levy_treatment: "included",
            petroleum_supplier_amounts: [],
            petroleum_inventory: true,
          },
        ],
      })
    )

    expect(response.status).toBe(201)
    const itemsInsert = inserts.find((entry) => entry.table === "bill_items")?.payload as Array<
      Record<string, unknown>
    >
    expect(itemsInsert[0]).toMatchObject({
      petroleum_inventory: true,
      petroleum_recoverable_levy_total: 0,
      petroleum_non_recoverable_levy_total: 0,
    })
  })

  it("forces expense when the approved policy does not permit inventory", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })
    ;(resolveBillLinePetroleumInventory as jest.Mock).mockResolvedValue({
      ok: true,
      value: {
        inventory: false,
        recoverable_levy_total: 0,
        non_recoverable_levy_total: 0,
        supplier_cost_treatment: "expense",
        recoverable_classification: null,
        policy_snapshot: [],
        conflict: null,
      },
    })

    const response = await POST(
      request({
        ...BASE_BODY,
        apply_taxes: true,
        items: [
          {
            description: "Diesel for own use",
            qty: 1000,
            unit_price: 10,
            discount_amount: 0,
            petroleum_product_id: PRODUCT_ID,
            petroleum_levy_treatment: "included",
            petroleum_supplier_amounts: [],
            petroleum_inventory: true,
          },
        ],
      })
    )

    expect(response.status).toBe(201)
    const itemsInsert = inserts.find((entry) => entry.table === "bill_items")?.payload as Array<
      Record<string, unknown>
    >
    expect(itemsInsert[0].petroleum_inventory).toBe(false)
  })

  it("records recoverable levies separately from inventory cost", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })
    ;(resolveBillLinePetroleumInventory as jest.Mock).mockResolvedValue({
      ok: true,
      value: {
        inventory: true,
        recoverable_levy_total: 50,
        non_recoverable_levy_total: 30,
        supplier_cost_treatment: "inventory_cost",
        recoverable_classification: "recoverable",
        policy_snapshot: [{ policy_id: "policy-1" }],
        conflict: null,
      },
    })

    const response = await POST(
      request({
        ...BASE_BODY,
        apply_taxes: true,
        items: [
          {
            description: "Diesel for resale",
            qty: 1000,
            unit_price: 10,
            discount_amount: 0,
            petroleum_product_id: PRODUCT_ID,
            petroleum_levy_treatment: "included",
            petroleum_supplier_amounts: [],
            petroleum_inventory: true,
          },
        ],
      })
    )

    expect(response.status).toBe(201)
    const itemsInsert = inserts.find((entry) => entry.table === "bill_items")?.payload as Array<
      Record<string, unknown>
    >
    expect(itemsInsert[0]).toMatchObject({
      petroleum_inventory: true,
      petroleum_recoverable_levy_total: 50,
      petroleum_non_recoverable_levy_total: 30,
    })
    expect(itemsInsert[0].petroleum_inventory_policy_snapshot).toEqual([
      { policy_id: "policy-1" },
    ])
  })

  it("rejects an inventory flag on a line without a petroleum product", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })

    const response = await POST(
      request({
        ...BASE_BODY,
        apply_taxes: true,
        items: [
          {
            description: "Ordinary line",
            qty: 1,
            unit_price: 100,
            discount_amount: 0,
            petroleum_inventory: true,
          },
        ],
      })
    )

    expect(response.status).toBe(422)
    const body = await response.json()
    expect(body.code).toBe("PETROLEUM_INVENTORY_REQUIRES_PRODUCT")
    expect(inserts.some((entry) => entry.table === "bills")).toBe(false)
  })

  it("rejects conflicting approved inventory policies", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })
    ;(resolveBillLinePetroleumInventory as jest.Mock).mockResolvedValue({
      ok: false,
      code: "PETROLEUM_INVENTORY_POLICY_CONFLICT",
      error: "The approved petroleum policies disagree on supplier cost treatment.",
    })

    const response = await POST(
      request({
        ...BASE_BODY,
        apply_taxes: true,
        items: [
          {
            description: "Diesel",
            qty: 1000,
            unit_price: 10,
            discount_amount: 0,
            petroleum_product_id: PRODUCT_ID,
            petroleum_levy_treatment: "included",
            petroleum_supplier_amounts: [],
            petroleum_inventory: true,
          },
        ],
      })
    )

    expect(response.status).toBe(422)
    const body = await response.json()
    expect(body.code).toBe("PETROLEUM_INVENTORY_POLICY_CONFLICT")
    expect(inserts.some((entry) => entry.table === "bills")).toBe(false)
  })

  it("rejects a petroleum line linked to service-material inventory", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })

    const response = await POST(
      request({
        ...BASE_BODY,
        apply_taxes: true,
        items: [
          {
            description: "Diesel",
            qty: 1000,
            unit_price: 10,
            discount_amount: 0,
            material_id: "material-1",
            petroleum_product_id: PRODUCT_ID,
            petroleum_levy_treatment: "included",
            petroleum_supplier_amounts: [],
            petroleum_inventory: true,
          },
        ],
      })
    )

    expect(response.status).toBe(422)
    const body = await response.json()
    expect(body.code).toBe("PETROLEUM_INVENTORY_MATERIAL_CONFLICT")
    expect(inserts.some((entry) => entry.table === "bills")).toBe(false)
  })

  it("taxes only the ordinary portion of a mixed petroleum/taxable bill", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })
    const base = petroleumResult("ready")
    ;(calculateSupplierBillPetroleumLine as jest.Mock).mockResolvedValue({
      ...base,
      vat: { ...base.vat, treatment: "exempt" },
    })

    const response = await POST(
      request({
        ...BASE_BODY,
        apply_taxes: true,
        items: [
          {
            description: "Diesel",
            qty: 1000,
            unit_price: 10,
            discount_amount: 0,
            petroleum_product_id: PRODUCT_ID,
            petroleum_levy_treatment: "included",
            petroleum_supplier_amounts: [],
          },
          { description: "Depot handling", qty: 1, unit_price: 1000, discount_amount: 0 },
        ],
      })
    )

    expect(response.status).toBe(201)
    const billInsert = inserts.find((entry) => entry.table === "bills")?.payload as Record<
      string,
      unknown
    >
    const expected = calculateBaseFromTotalIncludingTaxes(1000, true)
    expect(Number(billInsert.subtotal)).toBe(
      Math.round((expected.baseAmount + 10000) * 100) / 100
    )
    expect(Number(billInsert.total_tax)).toBe(expected.taxBreakdown.totalTax)
    expect(Number(billInsert.total)).toBe(11000)

    const itemsInsert = inserts.find((entry) => entry.table === "bill_items")?.payload as Array<
      Record<string, unknown>
    >
    expect(Array.isArray(itemsInsert[0].petroleum_levies)).toBe(true)
    expect(itemsInsert[1].petroleum_levies).toEqual([])
    expect(itemsInsert[1].petroleum_pricing_basis_version).toBe(2)
    expect(itemsInsert[1].petroleum_supplier_amounts_complete).toBe(false)
  })

  it("keeps an ordinary taxable bill taxed when Apply Ghana Taxes is on", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })

    const response = await POST(
      request({
        ...BASE_BODY,
        apply_taxes: true,
        items: [{ description: "Consulting", qty: 1, unit_price: 1000, discount_amount: 0 }],
      })
    )

    expect(response.status).toBe(201)
    const billInsert = inserts.find((entry) => entry.table === "bills")?.payload as Record<
      string,
      unknown
    >
    const expected = calculateBaseFromTotalIncludingTaxes(1000, true)
    expect(Number(billInsert.subtotal)).toBe(expected.baseAmount)
    expect(Number(billInsert.total_tax)).toBe(expected.taxBreakdown.totalTax)
    expect(Number(billInsert.total)).toBe(1000)
  })

  it("fails closed when the approved petroleum VAT classification is unresolved", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })
    ;(calculateSupplierBillPetroleumLine as jest.Mock).mockResolvedValue({
      ok: false,
      status: 422,
      code: "VAT_CLASSIFICATION_UNRESOLVED",
      error: "No approved petroleum VAT classification covers this product on 2026-11-24.",
    })

    const response = await POST(
      request({ ...BASE_BODY, apply_taxes: true })
    )

    expect(response.status).toBe(422)
    const body = await response.json()
    expect(body.code).toBe("VAT_CLASSIFICATION_UNRESOLVED")
    expect(inserts.some((entry) => entry.table === "bills")).toBe(false)
  })

  it("rejects a retried submission for the same supplier invoice", async () => {
    installSupabase({ duplicate: true, inserts: [], openUpdates: [] })
    const response = await POST(request(BASE_BODY))
    expect(response.status).toBe(409)
    const body = await response.json()
    expect(body.code).toBe("DUPLICATE_BILL")
    expect(body.bill_id).toBe(BILL_ID)
  })

  it("refuses to open a draft whose stored petroleum line is unresolved", async () => {
    installSupabase({
      inserts: [],
      openUpdates: [],
      existingStatus: "draft",
      existingUnresolvedLine: true,
    })
    const response = await PUT(
      new NextRequest(`http://localhost/api/bills/${BILL_ID}`, {
        method: "PUT",
        body: JSON.stringify({ status: "open" }),
        headers: { "content-type": "application/json" },
      }),
      { params: Promise.resolve({ id: BILL_ID }) }
    )
    expect(response.status).toBe(422)
    const body = await response.json()
    expect(body.code).toBe("PETROLEUM_LEVY_UNRESOLVED")
  })

  it("keeps line-level statuses distinct across multiple fuel lines", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })
    ;(calculateSupplierBillPetroleumLine as jest.Mock)
      .mockResolvedValueOnce(petroleumResult("ready"))
      .mockResolvedValueOnce(petroleumResult("legal_confirmation_required"))

    const response = await POST(
      request({
        ...BASE_BODY,
        items: [
          { ...BASE_BODY.items[0], description: "Petrol" },
          { ...BASE_BODY.items[0], description: "Diesel", qty: 500 },
        ],
      })
    )
    const body = await response.json()
    expect(response.status).toBe(201)
    expect(body.petroleum_unresolved).toBe(true)

    const itemsInsert = inserts.find((entry) => entry.table === "bill_items")?.payload as Array<
      Record<string, unknown>
    >
    expect(itemsInsert).toHaveLength(2)
    expect(itemsInsert[0].petroleum_calculation_status).toBe("ready")
    expect(itemsInsert[1].petroleum_calculation_status).toBe("legal_confirmation_required")
    const billInsert = inserts.find((entry) => entry.table === "bills")?.payload as Record<
      string,
      unknown
    >
    // Supplier's own line totals (1000×12 + 500×12), unchanged by the levies.
    expect(Number(billInsert.total)).toBe(18000)
  })

  it("recalculates a draft when the quantity or date changes", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [], existingStatus: "draft" })
    ;(calculateSupplierBillPetroleumLine as jest.Mock).mockResolvedValue(petroleumResult("ready"))

    const response = await PUT(
      new NextRequest(`http://localhost/api/bills/${BILL_ID}`, {
        method: "PUT",
        body: JSON.stringify({
          issue_date: "2025-10-01",
          status: "draft",
          apply_taxes: false,
          items: [
            {
              description: "Diesel",
              qty: 250,
              unit_price: 11,
              discount_amount: 0,
              petroleum_product_id: PRODUCT_ID,
              petroleum_levy_treatment: "included",
              petroleum_supplier_amounts: [],
            },
          ],
        }),
        headers: { "content-type": "application/json" },
      }),
      { params: Promise.resolve({ id: BILL_ID }) }
    )
    expect(response.status).toBe(200)
    expect(calculateSupplierBillPetroleumLine).toHaveBeenCalledWith(
      expect.anything(),
      BUSINESS_ID,
      expect.objectContaining({ quantity: 250, transactionDate: "2025-10-01" })
    )
    const itemsInsert = inserts.find((entry) => entry.table === "bill_items")?.payload as Array<
      Record<string, unknown>
    >
    expect(itemsInsert[0].line_subtotal).toBe(2750)
    expect(itemsInsert[0].petroleum_calculation_status).toBe("ready")
  })

  it("does not add levies that are included in the fuel price", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })
    const base = petroleumResult("ready")
    ;(calculateSupplierBillPetroleumLine as jest.Mock).mockResolvedValue({
      ok: true,
      vat: base.vat,
      value: {
        ...base.value,
        treatment: "included",
        calculated_total: "15000.00",
        payable_levy_total: null,
      },
    })

    const response = await POST(
      request({
        ...BASE_BODY,
        apply_taxes: false,
        items: [
          {
            description: "Diesel all-in",
            qty: 1000,
            unit_price: 115,
            discount_amount: 0,
            petroleum_product_id: PRODUCT_ID,
            petroleum_levy_treatment: "included",
            petroleum_supplier_amounts: [],
          },
        ],
      })
    )
    expect(response.status).toBe(201)
    const billInsert = inserts.find((entry) => entry.table === "bills")?.payload as Record<
      string,
      unknown
    >
    expect(Number(billInsert.total)).toBe(115000)
    const itemsInsert = inserts.find((entry) => entry.table === "bill_items")?.payload as Array<
      Record<string, unknown>
    >
    expect(Number(itemsInsert[0].line_subtotal)).toBe(115000)
    expect(itemsInsert[0].petroleum_payable_levy_total).toBeNull()
  })

  it("adds separately charged levies exactly once", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })
    const base = petroleumResult("ready")
    ;(calculateSupplierBillPetroleumLine as jest.Mock).mockResolvedValue({
      ok: true,
      vat: base.vat,
      value: {
        ...base.value,
        treatment: "separate",
        calculated_total: "15000.00",
        payable_levy_total: "15000.00",
        supplier_amounts_complete: true,
      },
    })

    const response = await POST(
      request({
        ...BASE_BODY,
        apply_taxes: false,
        items: [
          {
            description: "Diesel base",
            qty: 1000,
            unit_price: 100,
            discount_amount: 0,
            petroleum_product_id: PRODUCT_ID,
            petroleum_levy_treatment: "separate",
            petroleum_supplier_amounts: [
              { component_code: "ESSDRL", amount: "15000.00" },
            ],
          },
        ],
      })
    )
    expect(response.status).toBe(201)
    const billInsert = inserts.find((entry) => entry.table === "bills")?.payload as Record<
      string,
      unknown
    >
    expect(Number(billInsert.total)).toBe(115000)
    expect(Number(billInsert.subtotal)).toBe(115000)
    const itemsInsert = inserts.find((entry) => entry.table === "bill_items")?.payload as Array<
      Record<string, unknown>
    >
    expect(Number(itemsInsert[0].line_subtotal)).toBe(115000)
    expect(Number(itemsInsert[0].petroleum_payable_levy_total)).toBe(15000)
  })

  it("keeps discounts and VAT correct with a separately charged levy", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })
    const base = petroleumResult("ready")
    ;(calculateSupplierBillPetroleumLine as jest.Mock).mockResolvedValue({
      ok: true,
      vat: base.vat,
      value: {
        ...base.value,
        treatment: "separate",
        calculated_total: "15000.00",
        payable_levy_total: "15000.00",
        supplier_amounts_complete: true,
      },
    })

    const response = await POST(
      request({
        ...BASE_BODY,
        apply_taxes: true,
        items: [
          {
            description: "Diesel base",
            qty: 1000,
            unit_price: 100,
            discount_amount: 1000,
            petroleum_product_id: PRODUCT_ID,
            petroleum_levy_treatment: "separate",
            petroleum_supplier_amounts: [
              { component_code: "ESSDRL", amount: "15000.00" },
            ],
          },
        ],
      })
    )
    expect(response.status).toBe(201)
    const billInsert = inserts.find((entry) => entry.table === "bills")?.payload as Record<
      string,
      unknown
    >
    // Taxable pool 99,000 (VAT-inclusive) -> base 82,500 + tax 16,500.
    // Levy added once: 15,000. Payable = 99,000 + 15,000 = 114,000.
    expect(Number(billInsert.subtotal)).toBe(97500)
    expect(Number(billInsert.total_tax)).toBe(16500)
    expect(Number(billInsert.total)).toBe(114000)
    const itemsInsert = inserts.find((entry) => entry.table === "bill_items")?.payload as Array<
      Record<string, unknown>
    >
    expect(Number(itemsInsert[0].line_subtotal)).toBe(114000)
  })

  it("totals petroleum and ordinary lines together without double counting", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })
    const base = petroleumResult("ready")
    ;(calculateSupplierBillPetroleumLine as jest.Mock).mockResolvedValue({
      ok: true,
      vat: base.vat,
      value: {
        ...base.value,
        treatment: "separate",
        calculated_total: "15000.00",
        payable_levy_total: "15000.00",
        supplier_amounts_complete: true,
      },
    })

    const response = await POST(
      request({
        ...BASE_BODY,
        apply_taxes: false,
        items: [
          {
            description: "Diesel base",
            qty: 1000,
            unit_price: 100,
            discount_amount: 0,
            petroleum_product_id: PRODUCT_ID,
            petroleum_levy_treatment: "separate",
            petroleum_supplier_amounts: [
              { component_code: "ESSDRL", amount: "15000.00" },
            ],
          },
          { description: "Depot handling", qty: 1, unit_price: 500, discount_amount: 0 },
        ],
      })
    )
    expect(response.status).toBe(201)
    const billInsert = inserts.find((entry) => entry.table === "bills")?.payload as Record<
      string,
      unknown
    >
    expect(Number(billInsert.total)).toBe(115500)
    const itemsInsert = inserts.find((entry) => entry.table === "bill_items")?.payload as Array<
      Record<string, unknown>
    >
    expect(Number(itemsInsert[0].line_subtotal)).toBe(115000)
    expect(Number(itemsInsert[1].line_subtotal)).toBe(500)
  })

  it("keeps a separate line in draft until supplier amounts are confirmed", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({ inserts, openUpdates: [] })
    const base = petroleumResult("ready")
    ;(calculateSupplierBillPetroleumLine as jest.Mock).mockResolvedValue({
      ok: true,
      vat: base.vat,
      value: {
        ...base.value,
        status: "reconciliation_required",
        treatment: "separate",
        calculated_total: null,
        payable_levy_total: "15000.00",
        supplier_amounts_complete: false,
      },
    })

    const response = await POST(
      request({
        ...BASE_BODY,
        apply_taxes: false,
        items: [
          {
            description: "Diesel base",
            qty: 1000,
            unit_price: 100,
            discount_amount: 0,
            petroleum_product_id: PRODUCT_ID,
            petroleum_levy_treatment: "separate",
            petroleum_supplier_amounts: [],
          },
        ],
      })
    )
    const body = await response.json()
    expect(response.status).toBe(201)
    expect(body.petroleum_unresolved).toBe(true)
    expect(body.bill.status).toBe("draft")
    const billInsert = inserts.find((entry) => entry.table === "bills")?.payload as Record<
      string,
      unknown
    >
    expect(Number(billInsert.total)).toBe(115000)
    expect(inserts.some((entry) => entry.table === "bills.update")).toBe(false)
  })

  it("requires explicit confirmation before recalculating a legacy price basis", async () => {
    const inserts: InsertCapture[] = []
    installSupabase({
      inserts,
      openUpdates: [],
      existingStatus: "draft",
      existingPetroleumLines: [
        {
          id: "line-1",
          petroleum_product_id: PRODUCT_ID,
          petroleum_calculation_status: "ready",
          petroleum_pricing_basis_version: 1,
        },
      ],
    })
    ;(calculateSupplierBillPetroleumLine as jest.Mock).mockResolvedValue(petroleumResult("ready"))

    const legacyBody = {
      issue_date: "2026-11-24",
      status: "draft",
      apply_taxes: false,
      items: [
        {
          description: "Diesel",
          qty: 1000,
          unit_price: 100,
          discount_amount: 0,
          petroleum_product_id: PRODUCT_ID,
          petroleum_levy_treatment: "included",
          petroleum_supplier_amounts: [],
        },
      ],
    }

    const blocked = await PUT(
      new NextRequest(`http://localhost/api/bills/${BILL_ID}`, {
        method: "PUT",
        body: JSON.stringify(legacyBody),
        headers: { "content-type": "application/json" },
      }),
      { params: Promise.resolve({ id: BILL_ID }) }
    )
    expect(blocked.status).toBe(422)
    expect((await blocked.json()).code).toBe("PETROLEUM_PRICE_BASIS_CONFIRMATION_REQUIRED")

    const confirmed = await PUT(
      new NextRequest(`http://localhost/api/bills/${BILL_ID}`, {
        method: "PUT",
        body: JSON.stringify({ ...legacyBody, confirm_petroleum_price_basis: true }),
        headers: { "content-type": "application/json" },
      }),
      { params: Promise.resolve({ id: BILL_ID }) }
    )
    expect(confirmed.status).toBe(200)
    const itemsInsert = inserts.find((entry) => entry.table === "bill_items")?.payload as Array<
      Record<string, unknown>
    >
    expect(itemsInsert[0].petroleum_pricing_basis_version).toBe(2)
  })
})
