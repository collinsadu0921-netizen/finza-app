/**
 * Business-scoped Levy Rates API.
 *
 * Covers the existing business-role guard, tenant scoping on every query/RPC,
 * levy whitelist validation, maker/checker approval and database rejection.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { GET as GETRates, POST as POSTRate } from "../route"
import { POST as POSTApprove } from "../approve/route"
import { POST as POSTReject } from "../reject/route"

jest.mock("@/lib/service/petroleumTax/levyRateApiAuth", () => ({
  requireLevyRateApiContext: jest.fn(),
  isLevyRateAuthFailure: (value: Record<string, unknown>) => "response" in value,
}))

jest.mock("@/lib/service/petroleumTax/moduleAvailability", () => ({
  isPetroleumTaxModuleEnabled: jest.fn(async () => true),
}))

import { requireLevyRateApiContext } from "@/lib/service/petroleumTax/levyRateApiAuth"

const OWNER = "user-owner-1111-1111-111111111111"
const ACCOUNTANT = "user-accountant-2222-2222-222222"
const BIZ = "e0000000-0000-4000-8000-00000000a001"
const OTHER_BIZ = "e0000000-0000-4000-8000-00000000a002"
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
    in: () => builder,
    or: (expression: string) => {
      builder.lastOr = expression
      return builder
    },
    eq: (column: string, value: unknown) => {
      rows = rows.filter((row) => row[column] === value)
      return builder
    },
    order: () => builder,
    limit: () => builder,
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

function authSuccess(admin: ReturnType<typeof createAdmin>, options?: { businessId?: string; role?: string; userId?: string }) {
  jest.mocked(requireLevyRateApiContext).mockResolvedValue({
    userId: options?.userId ?? OWNER,
    businessId: options?.businessId ?? BIZ,
    role: options?.role ?? "owner",
    admin: admin as never,
  })
}

function authFailure(status: number) {
  jest.mocked(requireLevyRateApiContext).mockResolvedValue({
    response: { status, json: async () => ({ error: "Forbidden" }) } as never,
  })
}

function postRequest(body: unknown) {
  return { json: async () => body } as never
}

function getRequest(businessId: string | null) {
  return {
    nextUrl: new URL(
      `http://localhost/api/service/petroleum-tax/levy-rates${
        businessId ? `?business_id=${businessId}` : ""
      }`
    ),
  } as never
}

const products = [
  { id: PRODUCT, code: "AGO", name: "AGO (Diesel)", unit: "litres", is_active: true },
]
const components = [
  { id: SPT, code: "SPT", name: "Special Petroleum Tax", classification: "statutory_tax" },
  { id: VAT, code: "VAT", name: "Value Added Tax", classification: "statutory_tax" },
]
const sources = [
  { id: SOURCE, issuing_authority: "GRA", document_title: "Act 1179", version_label: null },
]
const pendingRule = {
  id: RULE,
  business_id: BIZ,
  component_id: SPT,
  product_id: PRODUCT,
  source_id: SOURCE,
  version: 1,
  calculation_basis: "per_unit_fixed",
  basis_unit: "litres",
  rate_percent: null,
  fixed_amount: "0.46",
  currency_code: "GHS",
  effective_start_date: "2026-10-01",
  effective_end_date: "9999-12-31",
  legal_confirmation_required: false,
  status: "pending_review",
  created_by: OWNER,
  submitted_by: OWNER,
  approved_by: null,
  created_at: "2026-09-01T00:00:00Z",
  approved_at: null,
}
const pendingApplicability = {
  id: APPLICABILITY,
  business_id: BIZ,
  product_id: PRODUCT,
  component_id: SPT,
  source_id: SOURCE,
  version: 1,
  effective_start_date: "2026-10-01",
  effective_end_date: "9999-12-31",
  applicability: "required",
  legal_position: "confirmed",
  status: "pending_review",
  notes: "Act 1179 s.136",
  created_by: OWNER,
  submitted_by: OWNER,
  approved_by: null,
  created_at: "2026-09-01T00:00:00Z",
  approved_at: null,
}

const validBody = {
  business_id: BIZ,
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
  jest.mocked(requireLevyRateApiContext).mockReset()
})

describe("business authorization gate", () => {
  const routes = [
    ["GET rates", () => GETRates(getRequest(BIZ))],
    ["POST rate", () => POSTRate(postRequest(validBody))],
    [
      "POST approve",
      () =>
        POSTApprove(
          postRequest({ business_id: BIZ, rule_id: RULE, applicability_id: APPLICABILITY })
        ),
    ],
    [
      "POST reject",
      () =>
        POSTReject(
          postRequest({ business_id: BIZ, rule_id: RULE, applicability_id: APPLICABILITY })
        ),
    ],
  ] as const

  it.each(routes)("rejects an unauthenticated caller on %s", async (_name, call) => {
    authFailure(401)
    const res = await call()
    expect(res.status).toBe(401)
  })

  it.each(routes)("rejects unauthorized staff on %s", async (_name, call) => {
    authFailure(403)
    const res = await call()
    expect(res.status).toBe(403)
  })
})

describe("GET /api/service/petroleum-tax/levy-rates", () => {
  it("requires and passes the business id from the query", async () => {
    const admin = createAdmin({
      petroleum_products: products,
      petroleum_price_components: components,
      petroleum_reference_sources: sources,
      petroleum_tax_rules: [],
      petroleum_product_levy_applicability: [],
    })
    authSuccess(admin)

    await GETRates(getRequest(BIZ))
    expect(requireLevyRateApiContext).toHaveBeenCalledWith(BIZ, {
      allowedRoles: ["owner", "admin", "accountant"],
    })
  })

  it("scopes reads to this business plus the platform baseline", async () => {
    const builders: any[] = []
    const admin = {
      from: jest.fn((table: string) => {
        const builder = chain(table, {
          petroleum_products: products,
          petroleum_price_components: components,
          petroleum_reference_sources: sources,
          petroleum_tax_rules: [pendingRule],
          petroleum_product_levy_applicability: [pendingApplicability],
        })
        builders.push(builder)
        return builder
      }),
      rpc: jest.fn(),
    }
    authSuccess(admin as never)

    const res = await GETRates(getRequest(BIZ))
    expect(res.status).toBe(200)
    const scopes = builders.map((b) => b.lastOr).filter(Boolean)
    expect(scopes).toContain(`business_id.is.null,business_id.eq.${BIZ}`)
    const body = await res.json()
    expect(body.business_id).toBe(BIZ)
    expect(body.rates[0].business_id).toBe(BIZ)
  })

  it("does not accept another business id supplied by the caller without membership", async () => {
    authFailure(403)
    const res = await GETRates(getRequest(OTHER_BIZ))
    expect(res.status).toBe(403)
    expect(requireLevyRateApiContext).toHaveBeenCalledWith(OTHER_BIZ, expect.anything())
  })
})

describe("POST /api/service/petroleum-tax/levy-rates", () => {
  it("rejects a component that is not one of the managed levies", async () => {
    const admin = createAdmin({
      petroleum_products: products,
      petroleum_price_components: [components[1]],
    })
    authSuccess(admin)

    const res = await POSTRate(postRequest({ ...validBody, component_id: VAT }))
    expect(res.status).toBe(400)
    expect(admin.rpc).not.toHaveBeenCalled()
  })

  it("rejects an invalid rate before writing", async () => {
    const admin = createAdmin({
      petroleum_products: products,
      petroleum_price_components: components,
    })
    authSuccess(admin)

    const res = await POSTRate(postRequest({ ...validBody, fixed_amount: "-1" }))
    expect(res.status).toBe(400)
    expect(admin.rpc).not.toHaveBeenCalled()
  })

  it("writes both records with the resolved business scope", async () => {
    const admin = createAdmin({
      petroleum_products: products,
      petroleum_price_components: components,
    })
    authSuccess(admin)

    const res = await POSTRate(postRequest(validBody))
    expect(res.status).toBe(201)
    expect(admin.rpc).toHaveBeenCalledWith(
      "upsert_petroleum_tax_rule_draft",
      expect.objectContaining({
        p_business_id: BIZ,
        p_product_id: PRODUCT,
        p_component_id: SPT,
        p_fixed_amount: "0.46",
        p_performed_by: OWNER,
      })
    )
    expect(admin.rpc).toHaveBeenCalledWith(
      "upsert_petroleum_levy_applicability",
      expect.objectContaining({
        p_business_id: BIZ,
        p_applicability: "required",
        p_performed_by: OWNER,
      })
    )
  })
})

describe("approve / reject", () => {
  it("requires owner or accountant approval", async () => {
    const admin = createAdmin({})
    authSuccess(admin, { role: "accountant", userId: ACCOUNTANT })

    await POSTApprove(
      postRequest({ business_id: BIZ, rule_id: RULE, applicability_id: APPLICABILITY })
    )
    expect(requireLevyRateApiContext).toHaveBeenCalledWith(BIZ, {
      allowedRoles: ["owner", "accountant"],
    })
  })

  it("cannot approve a rate belonging to another business", async () => {
    const admin = createAdmin({
      petroleum_tax_rules: [{ ...pendingRule, business_id: OTHER_BIZ }],
      petroleum_product_levy_applicability: [
        { ...pendingApplicability, business_id: OTHER_BIZ },
      ],
    })
    authSuccess(admin)

    const res = await POSTApprove(
      postRequest({ business_id: BIZ, rule_id: RULE, applicability_id: APPLICABILITY })
    )
    expect(res.status).toBe(404)
    expect(admin.rpc).not.toHaveBeenCalled()
  })

  it("approves with the checker's own business scope and supersedes the overlap", async () => {
    const oldRule = {
      ...pendingRule,
      id: "88888888-8888-4888-8888-888888888888",
      status: "approved",
      effective_start_date: "2026-01-01",
      effective_end_date: "2026-12-31",
    }
    const oldApplicability = {
      ...pendingApplicability,
      id: "99999999-9999-4999-8999-999999999998",
      status: "approved",
      effective_start_date: "2026-01-01",
      effective_end_date: "2026-12-31",
    }
    const admin = createAdmin({
      petroleum_tax_rules: [pendingRule, oldRule],
      petroleum_product_levy_applicability: [pendingApplicability, oldApplicability],
    })
    authSuccess(admin, { role: "accountant", userId: ACCOUNTANT })

    const res = await POSTApprove(
      postRequest({ business_id: BIZ, rule_id: RULE, applicability_id: APPLICABILITY })
    )
    expect(res.status).toBe(200)
    expect(admin.rpc).toHaveBeenCalledWith(
      "approve_petroleum_tax_rule",
      expect.objectContaining({
        p_business_id: BIZ,
        p_rule_id: RULE,
        p_approved_by: ACCOUNTANT,
        p_supersedes_rule_id: oldRule.id,
      })
    )
    expect(admin.rpc).toHaveBeenCalledWith(
      "approve_petroleum_levy_applicability",
      expect.objectContaining({
        p_business_id: BIZ,
        p_approved_by: ACCOUNTANT,
        p_supersedes_applicability_id: oldApplicability.id,
      })
    )
  })

  it("rejects through the database RPC with the acting administrator", async () => {
    const admin = createAdmin({})
    authSuccess(admin, { role: "owner" })

    const res = await POSTReject(
      postRequest({
        business_id: BIZ,
        rule_id: RULE,
        applicability_id: APPLICABILITY,
        reason: "Wrong source",
      })
    )
    expect(res.status).toBe(200)
    expect(admin.rpc).toHaveBeenCalledWith("reject_petroleum_levy_rate", {
      p_business_id: BIZ,
      p_rule_id: RULE,
      p_applicability_id: APPLICABILITY,
      p_performed_by: OWNER,
      p_reason: "Wrong source",
    })
  })
})
