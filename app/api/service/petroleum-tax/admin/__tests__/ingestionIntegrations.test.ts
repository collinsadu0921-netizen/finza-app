/**
 * Platform-admin OMC ingestion credential management (Stage 04).
 *
 * Covers: platform-admin gate, secret issuance (hash stored, raw returned
 * once), service-industry/module gating, duplicate active credentials,
 * revocation, and that tenant owners cannot manage credentials.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { POST, PUT } from "../integrations/route"

jest.mock("@/lib/service/petroleumTax/ruleAdminAuth", () => ({
  getPetroleumTaxRuleAdminContext: jest.fn(),
}))

import { getPetroleumTaxRuleAdminContext } from "@/lib/service/petroleumTax/ruleAdminAuth"

const ADMIN_USER = "user-1111-1111-1111-111111111111"
const BUSINESS = "bbbbbbb0-0000-4000-8000-0000000000b1"

type AdminConfig = {
  businessRow?: Record<string, unknown> | null
  moduleEnabled?: boolean
  insertResult?: { data: Record<string, unknown> | null; error: { code?: string; message: string } | null }
  revokeResult?: { data: Record<string, unknown> | null; error: { code?: string; message: string } | null }
}

function createMockAdmin(config: AdminConfig = {}) {
  const insertSingle = jest.fn().mockResolvedValue(
    config.insertResult ?? {
      data: { id: "int-1", business_id: BUSINESS, source_system: "omc_system", key_hint: "fptk_abc1234" },
      error: null,
    }
  )
  const insert = jest.fn().mockReturnValue({
    select: jest.fn().mockReturnValue({ single: insertSingle }),
  })
  const revokeSingle = jest.fn().mockResolvedValue(
    config.revokeResult ?? { data: { id: "int-1", revoked_at: "2026-01-01T00:00:00Z" }, error: null }
  )
  const update = jest.fn().mockReturnValue({
    eq: jest.fn().mockReturnThis(),
    is: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnValue({ single: revokeSingle }),
  })

  const from = jest.fn((table: string) => {
    if (table === "businesses") {
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        is: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn().mockResolvedValue({
          data:
            config.businessRow === undefined
              ? { id: BUSINESS, industry: "service", archived_at: null }
              : config.businessRow,
          error: null,
        }),
      }
    }
    if (table === "petroleum_tax_module_settings") {
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn().mockResolvedValue({
          data: config.moduleEnabled === false ? null : { enabled: true },
          error: null,
        }),
      }
    }
    if (table === "petroleum_omc_integrations") {
      return { insert, update }
    }
    return {}
  })

  return { from, insert, update }
}

function adminContext(admin: ReturnType<typeof createMockAdmin>) {
  jest.mocked(getPetroleumTaxRuleAdminContext).mockResolvedValue({
    ok: true as const,
    user: { id: ADMIN_USER } as never,
    admin: admin as never,
  })
}

function postRequest(body: unknown) {
  return { url: "http://localhost/api/service/petroleum-tax/admin/integrations", json: async () => body } as never
}

beforeEach(() => {
  jest.mocked(getPetroleumTaxRuleAdminContext).mockReset()
})

describe("POST /api/service/petroleum-tax/admin/integrations", () => {
  it("rejects unauthenticated and non-platform-admin callers", async () => {
    jest.mocked(getPetroleumTaxRuleAdminContext).mockResolvedValue({
      ok: false,
      response: { status: 401, json: async () => ({}) } as never,
    })
    expect((await POST(postRequest({ business_id: BUSINESS, source_system: "omc" }))).status).toBe(401)

    jest.mocked(getPetroleumTaxRuleAdminContext).mockResolvedValue({
      ok: false,
      response: { status: 403, json: async () => ({ code: "PLATFORM_ADMIN_REQUIRED" }) } as never,
    })
    expect((await POST(postRequest({ business_id: BUSINESS, source_system: "omc" }))).status).toBe(403)
  })

  it("validates the source system naming", async () => {
    adminContext(createMockAdmin())
    expect((await POST(postRequest({ business_id: BUSINESS, source_system: "OMC System!" }))).status).toBe(400)
  })

  it("rejects non-Service businesses and disabled modules", async () => {
    adminContext(createMockAdmin({ businessRow: { id: BUSINESS, industry: "retail", archived_at: null } }))
    const retail = await POST(postRequest({ business_id: BUSINESS, source_system: "omc_system" }))
    expect(retail.status).toBe(403)

    adminContext(createMockAdmin({ moduleEnabled: false }))
    const disabled = await POST(postRequest({ business_id: BUSINESS, source_system: "omc_system" }))
    expect(disabled.status).toBe(403)
    expect((await disabled.json()).code).toBe("MODULE_DISABLED")
  })

  it("issues a secret once and stores only its SHA-256 hash", async () => {
    const admin = createMockAdmin()
    adminContext(admin)
    const res = await POST(postRequest({ business_id: BUSINESS, source_system: "omc_system" }))
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.secret).toMatch(/^fptk_/)
    expect(body.integration).toBeTruthy()

    const insertPayload = (admin.insert as jest.Mock).mock.calls[0][0] as Record<string, string>
    expect(insertPayload.secret_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(insertPayload.secret_hash).not.toContain(body.secret)
    expect(insertPayload.business_id).toBe(BUSINESS)
    expect(insertPayload.created_by).toBe(ADMIN_USER)
  })

  it("maps a duplicate active credential to 409", async () => {
    adminContext(createMockAdmin({ insertResult: { data: null, error: { code: "23505", message: "dup" } } }))
    const res = await POST(postRequest({ business_id: BUSINESS, source_system: "omc_system" }))
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe("INTEGRATION_EXISTS")
  })
})

describe("PUT /api/service/petroleum-tax/admin/integrations (revocation)", () => {
  it("requires the platform-admin gate", async () => {
    jest.mocked(getPetroleumTaxRuleAdminContext).mockResolvedValue({
      ok: false,
      response: { status: 403, json: async () => ({}) } as never,
    })
    expect((await PUT(postRequest({ integration_id: "int-1" }))).status).toBe(403)
  })

  it("revokes an active credential (200) and reports missing/already-revoked as 404", async () => {
    adminContext(createMockAdmin())
    const ok = await PUT(postRequest({ integration_id: "int-1" }))
    expect(ok.status).toBe(200)

    adminContext(createMockAdmin({ revokeResult: { data: null, error: { message: "no rows" } } }))
    const missing = await PUT(postRequest({ integration_id: "int-1" }))
    expect(missing.status).toBe(404)
  })
})
