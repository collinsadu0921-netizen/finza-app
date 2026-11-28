/**
 * Stage 14 Fix 03 — ordinary status-only update regression.
 *
 * The invoice has ordinary line items only. A status-only PUT must not run
 * petroleum unresolved checks or return a petroleum error.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { NextRequest } from "next/server"
import { PUT } from "../[id]/route"

jest.mock("@/lib/supabaseServer", () => ({
  createSupabaseServerClient: jest.fn(),
}))
jest.mock("@/lib/business", () => {
  const actual = jest.requireActual("@/lib/business") as Record<string, unknown>
  return { ...actual, resolveBusinessScopeForUser: jest.fn() }
})
jest.mock("@/lib/serviceWorkspace/enforceServiceIndustryFinancialWrite", () => ({
  enforceServiceIndustryFinancialWrite: jest.fn(() => Promise.resolve(null)),
}))
jest.mock("@/lib/auditLog", () => {
  const actual = jest.requireActual("@/lib/auditLog") as Record<string, unknown>
  return { ...actual, createAuditLog: jest.fn(() => Promise.resolve()) }
})

import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { resolveBusinessScopeForUser } from "@/lib/business"

const BUSINESS = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const INVOICE_ID = "invoice-1"

function request() {
  return new NextRequest(`http://localhost/api/invoices/${INVOICE_ID}?business_id=${BUSINESS}`, {
    method: "PUT",
    body: JSON.stringify({ status: "sent" }),
    headers: { "content-type": "application/json" },
  })
}

function fakeClient() {
  const existing = {
    id: INVOICE_ID,
    business_id: BUSINESS,
    status: "draft",
    sent_at: null,
    paid_at: null,
    apply_taxes: true,
    invoice_number: null,
    issue_date: "2026-11-24",
  }
  const ordinaryItem = {
    id: "item-1",
    petroleum_product_id: null,
    petroleum_calculation_status: null,
    petroleum_charge_treatment: null,
    petroleum_levies: [],
  }
  return {
    auth: {
      getUser: jest.fn(() =>
        Promise.resolve({ data: { user: { id: "user-1" } }, error: null })
      ),
    },
    from: jest.fn((table: string) => {
      if (table === "invoices") {
        const builder: Record<string, any> = {}
        builder.select = jest.fn(() => builder)
        builder.eq = jest.fn(() => builder)
        builder.single = jest.fn(() => Promise.resolve({ data: existing, error: null }))
        builder.maybeSingle = jest.fn(() => Promise.resolve({ data: existing, error: null }))
        builder.update = jest.fn((payload: Record<string, unknown>) => ({
          eq: jest.fn(() => ({
            select: jest.fn(() => ({
              single: jest.fn(() =>
                Promise.resolve({ data: { ...existing, ...payload }, error: null })
              ),
            })),
          })),
        }))
        return builder
      }
      if (table === "invoice_items") {
        const builder: Record<string, any> = {}
        builder.select = jest.fn(() => builder)
        builder.eq = jest.fn(() => builder)
        // The Fix 03 helper filters out ordinary lines at the database level.
        builder.not = jest.fn(() => Promise.resolve({ data: [], error: null }))
        // Baseline code awaited select().eq() directly; return the ordinary row
        // so this test fails on the pre-Fix-03 route.
        builder.then = (onFulfilled: (value: unknown) => unknown) =>
          Promise.resolve({ data: [ordinaryItem], error: null }).then(onFulfilled)
        return builder
      }
      throw new Error(`Unexpected table ${table}`)
    }),
    rpc: jest.fn(() => Promise.resolve({ data: "INV-1", error: null })),
  } as any
}

describe("PUT /api/invoices/[id] — ordinary status-only update", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(resolveBusinessScopeForUser as jest.Mock).mockResolvedValue({
      ok: true,
      businessId: BUSINESS,
    })
    ;(createSupabaseServerClient as jest.Mock).mockResolvedValue(fakeClient())
  })

  it("does not return a petroleum error for an ordinary draft", async () => {
    const response = await PUT(request(), { params: Promise.resolve({ id: INVOICE_ID }) })
    const body = await response.json()
    expect(response.status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.invoice.status).toBe("sent")
    expect(body.code).not.toBe("PETROLEUM_LEVY_UNRESOLVED")
  })
})
