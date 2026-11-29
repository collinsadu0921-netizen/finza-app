/**
 * Levy Rates API (Stage 14 rate management).
 *
 * Covers the platform-administrator gate, catalogue shaping, levy whitelist,
 * atomic RPC usage for drafts, and the approve/reject workflow guards.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { GET as GETRates, POST as POSTRate } from "../route"
import { POST as POSTApprove } from "../approve/route"
import { POST as POSTReject } from "../reject/route"

jest.mock("@/lib/service/petroleumTax/ruleAdminAuth", () => ({
  getPetroleumTaxRuleAdminContext: jest.fn(),
}))

import { getPetroleumTaxRuleAdminContext } from "@/lib/service/petroleumTax/ruleAdminAuth"

const MAKER = "user-1111-1111-1111-111111111111"
const CHECKER = "user-2222-2222-2222-222222222222"
const PRODUCT = "22222222-2222-4222-8222-222222222222"
const SPT = "11111111-1111-4111-8111-111111111111"
const VAT = "99999999-9999-4999-8999-999999999999"
const SOURCE = "33333333-3333-4333-8333-333333333333"
const RULE = "66666666-6666-4666-8666-666666666666"
const APPLICABILITY = "77777777-7777-4777-8777-777777777777"

function chain(table: string, tables: Record<string, any[]>) {
  let rows = tables[table] ?? []
  const result = () => ({ data: rows, error: null })
  const builder: any = {
    select: () => builder,
    in: (column: string, values: unknown[]) => {
      rows = rows.filter((row) => values.includes(row[column]))
      return builder
    },
    eq: (column: string, value: unknown) => {
      rows = rows.filter((row) => row[column] === value)
      return builder
    },
    order: async () => result(),
    maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
    then: (resolve: any, reject: any) => Promise.resolve(result()).then(resolve, reject),
  }
  return builder
}

function createAdmin(
  tables: Record<string, any[]>,
  rpcImpl?: (name: string, args: Record<string, unknown>) => any
) {
  const from = jest.fn((table: string) => chain(table, tables))
  const rpc = jest.fn(async (name: string, args: Record<string, unknown>) =>
    rpcImpl ? rpcImpl(name, args) : { data: [{ id: RULE }], error: null }
  )
  return { from, rpc }
}

function adminContext(admin: ReturnType<typeof createAdmin>, user = { id: MAKER }) {
  jest.mocked(getPetroleumTaxRuleAdminContext).mockResolvedValue({
    ok: true as const,
    user: user as never,
    admin: admin as never,
  })
}

function postRequest(body: unknown) {
  return { json: async () => body } as never
}

const products = [
  { id: PRODUCT, code: "AGO", name: "AGO (Diesel)", unit: "litres", is_active: true },
]
const components = [
  { id: SPT, code: "SPT", name: "Special Petroleum Tax", classification: "statutory_tax" },
  { id: VAT, code: "VAT", name: "Value Added Tax", classification: "statutory_tax" },
]
const sources = [
  {
    id: SOURCE,
    issuing_authority: "GRA",
    document_title: "Act 1179",
    version_label: null,
  },
]
const pendingRule = {
  id: RULE,
  component_id: SPT,
  product_id: PRODUCT,
  source_id: SOURCE,
  version: 2,
  calculation_basis: "per_unit_fixed",
  basis_unit: "litres",
  rate_percent: null,
  fixed_amount: "0.46",
  currency_code: "GHS",
  effective_start_date: "2026-10-01",
  effective_end_date: "9999-12-31",
  legal_confirmation_required: false,
  status: "pending_review",
  created_by: MAKER,
  submitted_by: MAKER,
  approved_by: null,
  created_at: "2026-09-01T00:00:00Z",
  approved_at: null,
}
const pendingApplicability = {
  id: APPLICABILITY,
  product_id: PRODUCT,
  component_id: SPT,
  source_id: SOURCE,
  version: 2,
  effective_start_date: "2026-10-01",
  effective_end_date: "9999-12-31",
  applicability: "required",
  legal_position: "confirmed",
  status: "pending_review",
  notes: "Act 1179 s.136",
  created_by: MAKER,
  submitted_by: MAKER,
  approved_by: null,
  created_at: "2026-09-01T00:00:00Z",
  approved_at: null,
}

const validBody = {
  product_id: PRODUCT,
  component_id: SPT,
  source_id: SOURCE,
  fixed_amount: "0.46",
  effective_start_date: "2026-10-01",
  effective_end_date: "9999-12-31",
  applicability: "required",
  submit_for_review: true,
}

beforeEach(() => {
  jest.mocked(getPetroleumTaxRuleAdminContext).mockReset()
})

describe("platform-administrator gate", () => {
  const routes = [
    ["GET rates", () => GETRates()],
    ["POST rate", () => POSTRate(postRequest(validBody))],
    ["POST approve", () => POSTApprove(postRequest({ rule_id: RULE, applicability_id: APPLICABILITY }))],
    ["POST reject", () => POSTReject(postRequest({ rule_id: RULE, applicability_id: APPLICABILITY }))],
  ] as const

  it.each(routes)("rejects an unauthenticated caller on %s", async (_name, call) => {
    jest.mocked(getPetroleumTaxRuleAdminContext).mockResolvedValue({
      ok: false,
      response: { status: 401, json: async () => ({ error: "Unauthorized" }) } as never,
    })
    const res = await call()
    expect(res.status).toBe(401)
  })

  it.each(routes)("rejects a non-platform-admin on %s", async (_name, call) => {
    jest.mocked(getPetroleumTaxRuleAdminContext).mockResolvedValue({
      ok: false,
      response: { status: 403, json: async () => ({ error: "Forbidden" }) } as never,
    })
    const res = await call()
    expect(res.status).toBe(403)
  })
})

describe("GET /api/service/petroleum-tax/levy-rates", () => {
  it("shapes the catalogue and surfaces pending approval with history", async () => {
    const approvedRule = {
      ...pendingRule,
      id: "88888888-8888-4888-8888-888888888888",
      version: 1,
      fixed_amount: "0.40",
      status: "approved",
      approved_by: CHECKER,
    }
    const approvedApplicability = {
      ...pendingApplicability,
      id: "99999999-9999-4999-8999-999999999998",
      version: 1,
      status: "approved",
      approved_by: CHECKER,
    }
    const admin = createAdmin({
      petroleum_products: products,
      petroleum_price_components: components,
      petroleum_reference_sources: sources,
      petroleum_tax_rules: [pendingRule, approvedRule],
      petroleum_product_levy_applicability: [pendingApplicability, approvedApplicability],
    })
    adminContext(admin)

    const res = await GETRates()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.products).toHaveLength(1)
    expect(body.rates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          product: "AGO",
          component: "SPT",
          fixed_amount: "0.46",
          status: "pending_review",
          effective_start_date: "2026-10-01",
        }),
      ])
    )
  })

  it("marks an unverified applicability as pending confirmation, never approved", async () => {
    const admin = createAdmin({
      petroleum_products: products,
      petroleum_price_components: components,
      petroleum_reference_sources: sources,
      petroleum_tax_rules: [],
      petroleum_product_levy_applicability: [
        {
          ...pendingApplicability,
          status: "approved",
          applicability: "unverified",
          legal_position: "legal_confirmation_required",
        },
      ],
    })
    adminContext(admin)

    const res = await GETRates()
    const body = await res.json()
    expect(body.rates[0].status).toBe("unverified")
  })
})

describe("POST /api/service/petroleum-tax/levy-rates", () => {
  it("rejects a component that is not one of the managed levies", async () => {
    const admin = createAdmin({
      petroleum_products: products,
      petroleum_price_components: [components[1]],
    })
    adminContext(admin)

    const res = await POSTRate(postRequest({ ...validBody, component_id: VAT }))
    expect(res.status).toBe(400)
    expect(admin.rpc).not.toHaveBeenCalled()
  })

  it("rejects an invalid rate before writing", async () => {
    const admin = createAdmin({ petroleum_products: products, petroleum_price_components: components })
    adminContext(admin)

    const res = await POSTRate(postRequest({ ...validBody, fixed_amount: "-1" }))
    expect(res.status).toBe(400)
    expect(admin.rpc).not.toHaveBeenCalled()
  })

  it("writes the rate and applicability through the atomic RPCs", async () => {
    const admin = createAdmin({ petroleum_products: products, petroleum_price_components: components })
    adminContext(admin)

    const res = await POSTRate(postRequest(validBody))
    expect(res.status).toBe(201)
    expect(admin.rpc).toHaveBeenCalledWith(
      "upsert_petroleum_tax_rule_draft",
      expect.objectContaining({
        p_product_id: PRODUCT,
        p_component_id: SPT,
        p_fixed_amount: "0.46",
        p_effective_start_date: "2026-10-01",
        p_legal_confirmation_required: false,
        p_submit_for_review: true,
        p_performed_by: MAKER,
      })
    )
    expect(admin.rpc).toHaveBeenCalledWith(
      "upsert_petroleum_levy_applicability",
      expect.objectContaining({
        p_applicability: "required",
        p_legal_position: "confirmed",
        p_submit_for_review: true,
        p_performed_by: MAKER,
      })
    )
  })

  it("flags a pending-confirmation rate for legal confirmation", async () => {
    const admin = createAdmin({ petroleum_products: products, petroleum_price_components: components })
    adminContext(admin)

    await POSTRate(postRequest({ ...validBody, applicability: "unverified" }))
    expect(admin.rpc).toHaveBeenCalledWith(
      "upsert_petroleum_tax_rule_draft",
      expect.objectContaining({ p_legal_confirmation_required: true })
    )
    expect(admin.rpc).toHaveBeenCalledWith(
      "upsert_petroleum_levy_applicability",
      expect.objectContaining({ p_legal_position: "legal_confirmation_required" })
    )
  })
})

describe("approve / reject", () => {
  it("requires both records before approving", async () => {
    const admin = createAdmin({})
    adminContext(admin)
    const res = await POSTApprove(postRequest({ rule_id: RULE }))
    expect(res.status).toBe(400)
    expect(admin.rpc).not.toHaveBeenCalled()
  })

  it("approves a pending rate with maker/checker separation and supersedes the overlap", async () => {
    const oldRule = {
      ...pendingRule,
      id: "88888888-8888-4888-8888-888888888888",
      version: 1,
      fixed_amount: "0.40",
      status: "approved",
      effective_start_date: "2026-01-01",
      effective_end_date: "2026-12-31",
    }
    const oldApplicability = {
      ...pendingApplicability,
      id: "99999999-9999-4999-8999-999999999998",
      version: 1,
      status: "approved",
      effective_start_date: "2026-01-01",
      effective_end_date: "2026-12-31",
    }
    const admin = createAdmin({
      petroleum_tax_rules: [pendingRule, oldRule],
      petroleum_product_levy_applicability: [pendingApplicability, oldApplicability],
    })
    adminContext(admin, { id: CHECKER })

    const res = await POSTApprove(
      postRequest({ rule_id: RULE, applicability_id: APPLICABILITY })
    )
    expect(res.status).toBe(200)
    expect(admin.rpc).toHaveBeenCalledWith(
      "approve_petroleum_tax_rule",
      expect.objectContaining({
        p_rule_id: RULE,
        p_approved_by: CHECKER,
        p_supersedes_rule_id: oldRule.id,
      })
    )
    expect(admin.rpc).toHaveBeenCalledWith(
      "approve_petroleum_levy_applicability",
      expect.objectContaining({
        p_applicability_id: APPLICABILITY,
        p_approved_by: CHECKER,
        p_supersedes_applicability_id: oldApplicability.id,
      })
    )
  })

  it("returns a pending rate to draft and records the rejection reason", async () => {
    const updates: Array<{ table: string; values: Record<string, unknown> }> = []
    const make = (table: string) => {
      const builder: any = {
        select: () => builder,
        eq: () => builder,
        maybeSingle: async () => ({
          data: table === "petroleum_product_levy_applicability" ? pendingApplicability : null,
          error: null,
        }),
        update: (values: Record<string, unknown>) => {
          updates.push({ table, values })
          return builder
        },
      }
      return builder
    }
    const admin = { from: jest.fn((t: string) => make(t)), rpc: jest.fn() }
    adminContext(admin as never)

    const res = await POSTReject(
      postRequest({ rule_id: RULE, applicability_id: APPLICABILITY, reason: "Wrong source" })
    )
    expect(res.status).toBe(200)
    const applicabilityUpdate = updates.find(
      (u) => u.table === "petroleum_product_levy_applicability"
    )
    expect(applicabilityUpdate?.values).toMatchObject({ status: "draft" })
    expect(String(applicabilityUpdate?.values.notes)).toContain("Wrong source")
    expect(String(applicabilityUpdate?.values.notes)).toContain(MAKER)
    expect(updates.some((u) => u.table === "petroleum_tax_rules")).toBe(true)
  })
})
