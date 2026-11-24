/**
 * Stage 13 — bill petroleum endpoints: tenant isolation and server authority.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { NextRequest } from "next/server"
import { POST as preview } from "../petroleum-levies/route"
import { GET as products } from "../petroleum-products/route"

jest.mock("@/lib/supabaseServer", () => ({
  createSupabaseServerClient: jest.fn(),
}))
jest.mock("@/lib/userRoles", () => ({
  getUserRole: jest.fn(),
}))
jest.mock("@/lib/service/petroleumTax/moduleAvailability", () => ({
  isPetroleumTaxModuleEnabled: jest.fn(),
}))
jest.mock("@/lib/bills/petroleumLevy", () => ({
  calculateSupplierBillPetroleumLine: jest.fn(),
}))

import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getUserRole } from "@/lib/userRoles"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import { calculateSupplierBillPetroleumLine } from "@/lib/bills/petroleumLevy"

const BUSINESS_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"

function client(user: { id: string } | null, data: unknown[] = []) {
  return {
    auth: {
      getUser: jest.fn(() => Promise.resolve({ data: { user }, error: null })),
    },
    from: jest.fn(() => ({
      select: jest.fn(() => ({
        eq: jest.fn(() => ({
          eq: jest.fn(() => Promise.resolve({ data, error: null })),
        })),
      })),
    })),
  }
}

describe("bill petroleum endpoints", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(isPetroleumTaxModuleEnabled as jest.Mock).mockResolvedValue(true)
  })

  it("rejects an unauthenticated levy preview", async () => {
    ;(createSupabaseServerClient as jest.Mock).mockResolvedValue(client(null))
    const response = await preview(
      new NextRequest("http://localhost/api/bills/petroleum-levies", {
        method: "POST",
        body: JSON.stringify({ business_id: BUSINESS_ID }),
        headers: { "content-type": "application/json" },
      })
    )
    expect(response.status).toBe(401)
  })

  it("rejects a preview for a business the caller cannot access", async () => {
    ;(createSupabaseServerClient as jest.Mock).mockResolvedValue(client({ id: "user-1" }))
    ;(getUserRole as jest.Mock).mockResolvedValue(null)
    const response = await preview(
      new NextRequest("http://localhost/api/bills/petroleum-levies", {
        method: "POST",
        body: JSON.stringify({ business_id: BUSINESS_ID }),
        headers: { "content-type": "application/json" },
      })
    )
    expect(response.status).toBe(403)
    expect(calculateSupplierBillPetroleumLine).not.toHaveBeenCalled()
  })

  it("returns a server-calculated breakdown", async () => {
    ;(createSupabaseServerClient as jest.Mock).mockResolvedValue(client({ id: "user-1" }))
    ;(getUserRole as jest.Mock).mockResolvedValue("member")
    ;(calculateSupplierBillPetroleumLine as jest.Mock).mockResolvedValue({
      ok: true,
      value: { status: "ready", components: [], calculated_total: "0.00" },
    })
    const response = await preview(
      new NextRequest("http://localhost/api/bills/petroleum-levies", {
        method: "POST",
        body: JSON.stringify({
          business_id: BUSINESS_ID,
          product_id: "p1",
          quantity: 1000,
          transaction_date: "2026-11-24",
          treatment: "included",
        }),
        headers: { "content-type": "application/json" },
      })
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.petroleum.status).toBe("ready")
    expect(calculateSupplierBillPetroleumLine).toHaveBeenCalledWith(
      expect.anything(),
      BUSINESS_ID,
      expect.objectContaining({ productId: "p1", quantity: 1000 })
    )
  })

  it("returns no products when the module is disabled", async () => {
    ;(createSupabaseServerClient as jest.Mock).mockResolvedValue(client({ id: "user-1" }))
    ;(getUserRole as jest.Mock).mockResolvedValue("member")
    ;(isPetroleumTaxModuleEnabled as jest.Mock).mockResolvedValue(false)
    const response = await products(
      new NextRequest(
        `http://localhost/api/bills/petroleum-products?business_id=${BUSINESS_ID}`
      )
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.products).toEqual([])
    expect(body.module_enabled).toBe(false)
  })

  it("rejects a products request for an unauthorized business", async () => {
    ;(createSupabaseServerClient as jest.Mock).mockResolvedValue(client({ id: "user-1" }))
    ;(getUserRole as jest.Mock).mockResolvedValue(null)
    const response = await products(
      new NextRequest(
        `http://localhost/api/bills/petroleum-products?business_id=${BUSINESS_ID}`
      )
    )
    expect(response.status).toBe(403)
  })
})
