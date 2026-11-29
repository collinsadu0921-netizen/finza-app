/**
 * Stage 14 Fix 03 — the send route delegates petroleum validation to the
 * shared evidence revalidation helper. Ordinary invoices (no petroleum lines)
 * proceed, and stale petroleum evidence fails closed before any send.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { NextRequest } from "next/server"
import { POST } from "../[id]/send/route"

jest.mock("@/lib/supabaseServer", () => ({
  createSupabaseServerClient: jest.fn(),
}))
jest.mock("@/lib/business", () => {
  const actual = jest.requireActual("@/lib/business") as Record<string, unknown>
  return { ...actual, resolveBusinessScopeForUser: jest.fn() }
})
jest.mock("@/lib/archivedBusiness", () => ({
  assertBusinessNotArchived: jest.fn(() => Promise.resolve()),
}))
jest.mock("@/lib/serviceWorkspace/enforceServiceIndustryFinancialWrite", () => ({
  enforceServiceIndustryFinancialWrite: jest.fn(() => Promise.resolve(null)),
}))
jest.mock("@/lib/auditLog", () => {
  const actual = jest.requireActual("@/lib/auditLog") as Record<string, unknown>
  return {
    ...actual,
    createAuditLog: jest.fn(() => Promise.resolve()),
    getIpAddress: jest.fn(() => "127.0.0.1"),
    getUserAgent: jest.fn(() => "jest"),
  }
})
jest.mock("@/lib/invoices/petroleumEvidenceRevalidation", () => ({
  revalidatePetroleumInvoiceEvidence: jest.fn(),
}))

import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { resolveBusinessScopeForUser } from "@/lib/business"
import { revalidatePetroleumInvoiceEvidence } from "@/lib/invoices/petroleumEvidenceRevalidation"

const BUSINESS = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const INVOICE_ID = "invoice-1"

function request() {
  return new NextRequest(`http://localhost/api/invoices/${INVOICE_ID}/send?business_id=${BUSINESS}`, {
    method: "POST",
    body: JSON.stringify({ copyLink: true, business_id: BUSINESS, sendMethod: "link" }),
    headers: { "content-type": "application/json" },
  })
}

function fakeClient() {
  const invoice = {
    id: INVOICE_ID,
    business_id: BUSINESS,
    status: "draft",
    issue_date: "2026-11-24",
    invoice_number: null,
    sent_at: null,
    public_token: "public-token-1",
    customers: { id: "customer-1", name: "Acme", email: "acme@example.com" },
    businesses: { trading_name: "Finza" },
    invoice_items: [
      {
        id: "item-1",
        description: "Consulting",
        qty: 1,
        unit_price: 100,
        line_subtotal: 100,
        petroleum_product_id: null,
        petroleum_charge_treatment: null,
        petroleum_calculation_status: null,
        petroleum_levies: [],
      },
    ],
  }
  const invoices: Record<string, any> = {}
  invoices.select = jest.fn(() => invoices)
  invoices.eq = jest.fn(() => invoices)
  invoices.single = jest.fn(() => Promise.resolve({ data: invoice, error: null }))
  invoices.update = jest.fn(() => ({
    eq: jest.fn(() => Promise.resolve({ error: null })),
  }))
  return {
    auth: {
      getUser: jest.fn(() =>
        Promise.resolve({ data: { user: { id: "user-1" } }, error: null })
      ),
    },
    from: jest.fn((table: string) => {
      if (table === "invoices") return invoices
      throw new Error(`Unexpected table ${table}`)
    }),
  } as any
}

describe("POST /api/invoices/[id]/send — petroleum evidence gate", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(resolveBusinessScopeForUser as jest.Mock).mockResolvedValue({
      ok: true,
      businessId: BUSINESS,
    })
    ;(createSupabaseServerClient as jest.Mock).mockResolvedValue(fakeClient())
    ;(revalidatePetroleumInvoiceEvidence as jest.Mock).mockResolvedValue({
      ok: true,
      hasPetroleumLines: false,
      sptDue: false,
    })
  })

  it("sends an ordinary invoice without a petroleum error", async () => {
    const response = await POST(request(), { params: Promise.resolve({ id: INVOICE_ID }) })
    const body = await response.json()
    expect(response.status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.code).toBeUndefined()
    expect(revalidatePetroleumInvoiceEvidence).toHaveBeenCalledWith(
      expect.anything(),
      BUSINESS,
      INVOICE_ID,
      "2026-11-24"
    )
  })

  it("fails closed when stored petroleum evidence is stale", async () => {
    ;(revalidatePetroleumInvoiceEvidence as jest.Mock).mockResolvedValue({
      ok: false,
      status: 422,
      code: "PETROLEUM_VAT_EVIDENCE_STALE",
      error: "The stored petroleum VAT classification is stale.",
    })
    const response = await POST(request(), { params: Promise.resolve({ id: INVOICE_ID }) })
    const body = await response.json()
    expect(response.status).toBe(422)
    expect(body.code).toBe("PETROLEUM_VAT_EVIDENCE_STALE")
    expect(body.success).toBe(false)
  })

  it("allows SPT when the approved policy has resolved the accounting treatment", async () => {
    ;(revalidatePetroleumInvoiceEvidence as jest.Mock).mockResolvedValue({
      ok: true,
      hasPetroleumLines: true,
      sptDue: true,
      sptTreatments: ["omc_remits"],
    })
    const response = await POST(request(), { params: Promise.resolve({ id: INVOICE_ID }) })
    const body = await response.json()
    expect(response.status).toBe(200)
    expect(body.success).toBe(true)
  })

  it("fails closed when the SPT policy is unresolved", async () => {
    ;(revalidatePetroleumInvoiceEvidence as jest.Mock).mockResolvedValue({
      ok: false,
      status: 422,
      code: "PETROLEUM_SPT_POLICY_UNRESOLVED",
      error: "No approved SPT policy covers this product and date.",
    })
    const response = await POST(request(), { params: Promise.resolve({ id: INVOICE_ID }) })
    const body = await response.json()
    expect(response.status).toBe(422)
    expect(body.code).toBe("PETROLEUM_SPT_POLICY_UNRESOLVED")
  })
})
