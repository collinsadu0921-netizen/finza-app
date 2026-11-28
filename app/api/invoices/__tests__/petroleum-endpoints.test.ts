/**
 * Stage 14 invoice petroleum preview endpoint: tenant isolation and
 * server-authoritative included-only treatment.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { NextRequest } from "next/server"
import { POST } from "../petroleum-levies/route"

jest.mock("@/lib/supabaseServer", () => ({
  createSupabaseServerClient: jest.fn(),
}))
jest.mock("@/lib/userRoles", () => ({
  getUserRole: jest.fn(),
}))
jest.mock("@/lib/invoices/petroleumLevy", () => ({
  calculateInvoicePetroleumLine: jest.fn(),
}))

import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getUserRole } from "@/lib/userRoles"
import { calculateInvoicePetroleumLine } from "@/lib/invoices/petroleumLevy"

const BUSINESS = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"

function client(user: { id: string } | null) {
  return { auth: { getUser: jest.fn(() => Promise.resolve({ data: { user }, error: null })) } }
}

function request(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/invoices/petroleum-levies", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  })
}

describe("POST /api/invoices/petroleum-levies", () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it("rejects unauthenticated requests", async () => {
    ;(createSupabaseServerClient as jest.Mock).mockResolvedValue(client(null))
    const response = await POST(request({ business_id: BUSINESS }))
    expect(response.status).toBe(401)
  })

  it("rejects a business the caller cannot access", async () => {
    ;(createSupabaseServerClient as jest.Mock).mockResolvedValue(client({ id: "user-1" }))
    ;(getUserRole as jest.Mock).mockResolvedValue(null)
    const response = await POST(request({ business_id: BUSINESS }))
    expect(response.status).toBe(403)
    expect(calculateInvoicePetroleumLine).not.toHaveBeenCalled()
  })

  it("rejects separately charged customer treatment", async () => {
    ;(createSupabaseServerClient as jest.Mock).mockResolvedValue(client({ id: "user-1" }))
    ;(getUserRole as jest.Mock).mockResolvedValue("member")
    const response = await POST(
      request({
        business_id: BUSINESS,
        product_id: "p1",
        quantity: 1000,
        transaction_date: "2026-11-24",
        treatment: "separate",
      })
    )
    expect(response.status).toBe(422)
    expect((await response.json()).code).toBe("PETROLEUM_INVOICE_TREATMENT_UNVERIFIED")
  })

  it("returns the server-calculated included breakdown", async () => {
    ;(createSupabaseServerClient as jest.Mock).mockResolvedValue(client({ id: "user-1" }))
    ;(getUserRole as jest.Mock).mockResolvedValue("member")
    ;(calculateInvoicePetroleumLine as jest.Mock).mockResolvedValue({
      ok: true,
      value: { status: "ready", components: [], calculated_total: "0.00" },
      vat: {
        id: "vat-class-1",
        version: 1,
        treatment: "exempt",
        legalReference: "Act 1151 (2025) First Schedule para 15",
        effectiveStart: "2026-01-01",
        effectiveEnd: "2026-12-31",
      },
    })
    const response = await POST(
      request({
        business_id: BUSINESS,
        product_id: "p1",
        quantity: 1000,
        transaction_date: "2026-11-24",
        treatment: "included",
      })
    )
    expect(response.status).toBe(200)
    expect((await response.json()).petroleum.status).toBe("ready")
    expect(calculateInvoicePetroleumLine).toHaveBeenCalledWith(
      expect.anything(),
      BUSINESS,
      expect.objectContaining({ productId: "p1", quantity: 1000 })
    )
  })
})
