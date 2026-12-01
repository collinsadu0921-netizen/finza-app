/**
 * Save & Activate endpoint.
 *
 * Covers the business-manager gate, required reason, self-activation (no
 * maker/checker rejection), ID-only activation and the form upsert+activate
 * path.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { POST as POSTActivate } from "../activate/route"

jest.mock("@/lib/service/petroleumTax/levyRateApiAuth", () => ({
  requireLevyRateApiContext: jest.fn(),
  isLevyRateAuthFailure: (value: Record<string, unknown>) => "response" in value,
}))

jest.mock("@/lib/service/petroleumTax/moduleAvailability", () => ({
  isPetroleumTaxModuleEnabled: jest.fn(async () => true),
}))

import { requireLevyRateApiContext } from "@/lib/service/petroleumTax/levyRateApiAuth"

const OWNER = "user-owner-1111-1111-111111111111"
const BIZ = "e0000000-0000-4000-8000-00000000a001"
const PRODUCT = "22222222-2222-4222-8222-222222222222"
const SPT = "11111111-1111-4111-8111-111111111111"
const SOURCE = "33333333-3333-4333-8333-333333333333"
const RULE = "66666666-6666-4666-8666-666666666666"
const APP = "77777777-7777-4777-8777-777777777777"

function chain(table: string, tables: Record<string, any[]>) {
  let rows = tables[table] ?? []
  const result = () => ({ data: rows, error: null })
  const builder: any = {
    select: () => builder,
    eq: (column: string, value: unknown) => {
      rows = rows.filter((row) => row[column] === value)
      return builder
    },
    maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
    then: (resolve: any, reject: any) => Promise.resolve(result()).then(resolve, reject),
  }
  return builder
}

function createAdmin(rpcImpl?: (name: string, args: Record<string, unknown>) => any) {
  const from = jest.fn((table: string) =>
    chain(table, {
      petroleum_products: [{ id: PRODUCT, unit: "litres", is_active: true }],
      petroleum_price_components: [{ id: SPT, code: "SPT" }],
    })
  )
  const rpc = jest.fn(async (name: string, args: Record<string, unknown>) => {
    if (rpcImpl) return rpcImpl(name, args)
    if (name === "upsert_petroleum_tax_rule_draft") return { data: [{ id: RULE }], error: null }
    if (name === "upsert_petroleum_levy_applicability") return { data: [{ id: APP }], error: null }
    return {
      data: [{ id: RULE, business_id: BIZ, status: "approved", previous_rate: null, new_rate: "1.25" }],
      error: null,
    }
  })
  return { from, rpc }
}

function authSuccess(admin: ReturnType<typeof createAdmin>) {
  jest.mocked(requireLevyRateApiContext).mockResolvedValue({
    userId: OWNER,
    businessId: BIZ,
    role: "owner",
    admin: admin as never,
  })
}

function postRequest(body: unknown) {
  return { json: async () => body } as never
}

const formBody = {
  business_id: BIZ,
  product_id: PRODUCT,
  component_id: SPT,
  source_id: SOURCE,
  fixed_amount: "1.25",
  effective_start_date: "2026-10-01",
  effective_end_date: "9999-12-31",
  applicability: "required",
  notes: "Activation test",
  reason: "Budget update",
}

beforeEach(() => {
  jest.mocked(requireLevyRateApiContext).mockReset()
})

describe("POST /api/service/petroleum-tax/levy-rates/activate", () => {
  it("rejects unauthenticated and unauthorized callers", async () => {
    jest.mocked(requireLevyRateApiContext).mockResolvedValue({
      response: { status: 401, json: async () => ({ error: "Unauthorized" }) } as never,
    })
    expect((await POSTActivate(postRequest(formBody))).status).toBe(401)

    jest.mocked(requireLevyRateApiContext).mockResolvedValue({
      response: { status: 403, json: async () => ({ error: "Forbidden" }) } as never,
    })
    expect((await POSTActivate(postRequest(formBody))).status).toBe(403)
  })

  it("requires a reason before touching the database", async () => {
    const admin = createAdmin()
    authSuccess(admin)
    const res = await POSTActivate(postRequest({ ...formBody, reason: " " }))
    expect(res.status).toBe(400)
    expect(admin.rpc).not.toHaveBeenCalled()
  })

  it("activates an existing draft for the maker without a checker", async () => {
    const admin = createAdmin()
    authSuccess(admin)
    const res = await POSTActivate(
      postRequest({
        business_id: BIZ,
        rule_id: RULE,
        applicability_id: APP,
        reason: "Owner activates own rate",
      })
    )
    expect(res.status).toBe(200)
    expect(admin.rpc).toHaveBeenCalledWith("activate_petroleum_levy_rate", {
      p_business_id: BIZ,
      p_rule_id: RULE,
      p_applicability_id: APP,
      p_performed_by: OWNER,
      p_reason: "Owner activates own rate",
    })
  })

  it("creates the draft then activates it from the form values", async () => {
    const admin = createAdmin()
    authSuccess(admin)
    const res = await POSTActivate(postRequest(formBody))
    expect(res.status).toBe(200)
    expect(admin.rpc).toHaveBeenCalledWith(
      "upsert_petroleum_tax_rule_draft",
      expect.objectContaining({
        p_business_id: BIZ,
        p_product_id: PRODUCT,
        p_component_id: SPT,
        p_fixed_amount: "1.25",
        p_submit_for_review: false,
      })
    )
    expect(admin.rpc).toHaveBeenCalledWith(
      "upsert_petroleum_levy_applicability",
      expect.objectContaining({ p_business_id: BIZ, p_submit_for_review: false })
    )
    expect(admin.rpc).toHaveBeenCalledWith(
      "activate_petroleum_levy_rate",
      expect.objectContaining({
        p_rule_id: RULE,
        p_applicability_id: APP,
        p_performed_by: OWNER,
        p_reason: "Budget update",
      })
    )
  })

  it("does not activate an unverified or not-applicable rate", async () => {
    const admin = createAdmin()
    authSuccess(admin)
    const res = await POSTActivate(postRequest({ ...formBody, applicability: "unverified" }))
    expect(res.status).toBe(400)
    expect(admin.rpc).not.toHaveBeenCalled()
  })
})
