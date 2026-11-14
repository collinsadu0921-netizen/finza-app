/**
 * Stage 03 platform-admin rule & liability-config APIs.
 *
 * Covers: platform-administrator gate (tenant owner/admin rejected), input
 * validation, RPC error mapping (self-approval, legal confirmation, conflicts,
 * immutability, missing references), successful lifecycle calls, and that
 * POST performs no direct table writes (everything is one atomic RPC).
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { GET as GETRules, POST as POSTRule } from "../rules/route"
import { POST as POSTRuleApprove } from "../rules/approve/route"
import {
  GET as GETConfigs,
  POST as POSTConfig,
} from "../liability-configs/route"
import { POST as POSTConfigApprove } from "../liability-configs/approve/route"

jest.mock("@/lib/service/petroleumTax/ruleAdminAuth", () => ({
  getPetroleumTaxRuleAdminContext: jest.fn(),
}))

import { getPetroleumTaxRuleAdminContext } from "@/lib/service/petroleumTax/ruleAdminAuth"

const MAKER = "user-1111-1111-1111-111111111111"
const CHECKER = "user-2222-2222-2222-222222222222"
const COMPONENT = "11111111-1111-4111-8111-111111111111"
const PRODUCT = "22222222-2222-4222-8222-222222222222"
const SOURCE = "33333333-3333-4333-8333-333333333333"
const RULE = "66666666-6666-4666-8666-666666666666"

const NEW_RULE = {
  id: RULE,
  component_id: COMPONENT,
  product_id: PRODUCT,
  version: 1,
  calculation_basis: "per_unit_fixed",
  basis_unit: "litres",
  rate_percent: null,
  fixed_amount: "0.18",
  currency_code: "GHS",
  effective_start_date: "2026-01-01",
  effective_end_date: "2026-01-15",
  status: "draft",
}

function createMockAdmin(rpcResult: { data?: unknown; error?: { code?: string; message: string } | null } = {}) {
  const from = jest.fn().mockReturnValue({
    select: jest.fn().mockReturnThis(),
    in: jest.fn().mockReturnThis(),
    eq: jest.fn().mockReturnThis(),
    order: jest.fn().mockResolvedValue({ data: [], error: null }),
  })
  const resolved =
    rpcResult.error != null || rpcResult.data !== undefined
      ? rpcResult
      : { data: [NEW_RULE], error: null }
  const rpc = jest.fn().mockResolvedValue(resolved)
  return { from, rpc }
}

function adminContext(admin: ReturnType<typeof createMockAdmin>, user = { id: MAKER }) {
  jest.mocked(getPetroleumTaxRuleAdminContext).mockResolvedValue({
    ok: true as const,
    user: user as never,
    admin: admin as never,
  })
}

function postRequest(body: unknown) {
  return { url: "http://localhost/api", json: async () => body } as never
}

const validRuleBody = {
  component_id: COMPONENT,
  product_id: PRODUCT,
  source_id: SOURCE,
  calculation_basis: "per_unit_fixed",
  basis_unit: "litres",
  fixed_amount: "0.18",
  effective_start_date: "2026-01-01",
  effective_end_date: "2026-01-15",
  submit_for_review: true,
}

beforeEach(() => {
  jest.mocked(getPetroleumTaxRuleAdminContext).mockReset()
})

describe("platform-administrator gate (all Stage 03 rule routes)", () => {
  const routes = [
    ["rules GET", () => GETRules()],
    ["rules POST", () => POSTRule(postRequest(validRuleBody))],
    ["rules approve", () => POSTRuleApprove(postRequest({ rule_id: RULE }))],
    ["liability GET", () => GETConfigs()],
    ["liability POST", () => POSTConfig(postRequest({}))],
    ["liability approve", () => POSTConfigApprove(postRequest({ config_id: RULE }))],
  ] as const

  it.each(routes)("rejects an unauthenticated caller on %s", async (_name, call) => {
    jest.mocked(getPetroleumTaxRuleAdminContext).mockResolvedValue({
      ok: false,
      response: { status: 401, json: async () => ({ error: "Unauthorized" }) } as never,
    })
    const res = await call()
    expect(res.status).toBe(401)
  })

  it.each(routes)("rejects a tenant owner/admin (non-platform-admin) on %s", async (_name, call) => {
    jest.mocked(getPetroleumTaxRuleAdminContext).mockResolvedValue({
      ok: false,
      response: {
        status: 403,
        json: async () => ({ error: "Forbidden", code: "PLATFORM_ADMIN_REQUIRED" }),
      } as never,
    })
    const res = await call()
    expect(res.status).toBe(403)
  })
})

describe("POST /api/service/petroleum-tax/admin/rules", () => {
  it("returns 400 for invalid basis pairing or dates before touching the database", async () => {
    const admin = createMockAdmin()
    adminContext(admin)
    const res = await POSTRule(
      postRequest({ ...validRuleBody, fixed_amount: undefined, rate_percent: "1" })
    )
    expect(res.status).toBe(400)
    expect(admin.rpc).not.toHaveBeenCalled()
  })

  it("creates a draft (optionally submitted) through one atomic RPC (201)", async () => {
    const admin = createMockAdmin()
    adminContext(admin)
    const res = await POSTRule(postRequest(validRuleBody))
    expect(res.status).toBe(201)
    expect(admin.rpc).toHaveBeenCalledWith(
      "upsert_petroleum_tax_rule_draft",
      expect.objectContaining({
        p_fixed_amount: "0.18",
        p_submit_for_review: true,
        p_performed_by: MAKER,
      })
    )
    // Atomicity: no direct table writes — the whole lifecycle is the RPC.
    expect(admin.from).not.toHaveBeenCalled()
  })

  it("maps RPC errors: immutability (409), invalid reference (400), not found (404)", async () => {
    const immutable = createMockAdmin({
      error: { message: "PETROLEUM_RULE_IMMUTABLE: only draft rules can be edited" },
    })
    adminContext(immutable)
    expect((await POSTRule(postRequest(validRuleBody))).status).toBe(409)

    const invalidRef = createMockAdmin({
      error: { message: "PETROLEUM_REFERENCE_INVALID: component_id is not in the catalogue" },
    })
    adminContext(invalidRef)
    const refRes = await POSTRule(postRequest(validRuleBody))
    expect(refRes.status).toBe(400)
    expect((await refRes.json()).code).toBe("INVALID_REFERENCE")

    const notFound = createMockAdmin({
      error: { message: "PETROLEUM_RULE_NOT_FOUND: rule not found" },
    })
    adminContext(notFound)
    expect((await POSTRule(postRequest({ ...validRuleBody, rule_id: RULE }))).status).toBe(404)
  })
})

describe("POST /api/service/petroleum-tax/admin/rules/approve", () => {
  it("approves as a distinct checker through the RPC (200)", async () => {
    const admin = createMockAdmin({ data: [{ id: RULE, status: "approved" }] })
    adminContext(admin, { id: CHECKER })
    const res = await POSTRuleApprove(postRequest({ rule_id: RULE }))
    expect(res.status).toBe(200)
    expect(admin.rpc).toHaveBeenCalledWith("approve_petroleum_tax_rule", {
      p_rule_id: RULE,
      p_approved_by: CHECKER,
      p_supersedes_rule_id: null,
    })
    expect(admin.from).not.toHaveBeenCalled()
  })

  it("maps self-approval, confirmation gates and conflicts", async () => {
    const selfApproval = createMockAdmin({
      error: { message: "PETROLEUM_SELF_APPROVAL_NOT_ALLOWED: the approver must differ from the maker" },
    })
    adminContext(selfApproval)
    const selfRes = await POSTRuleApprove(postRequest({ rule_id: RULE }))
    expect(selfRes.status).toBe(403)
    expect((await selfRes.json()).code).toBe("SELF_APPROVAL_NOT_ALLOWED")

    const legal = createMockAdmin({
      error: { message: "PETROLEUM_LEGAL_CONFIRMATION_REQUIRED: cannot be approved" },
    })
    adminContext(legal)
    const legalRes = await POSTRuleApprove(postRequest({ rule_id: RULE }))
    expect(legalRes.status).toBe(403)
    expect((await legalRes.json()).code).toBe("PETROLEUM_LEGAL_CONFIRMATION_REQUIRED")

    const conflict = createMockAdmin({ error: { code: "23P01", message: "exclusion" } })
    adminContext(conflict)
    const conflictRes = await POSTRuleApprove(postRequest({ rule_id: RULE }))
    expect(conflictRes.status).toBe(409)
    expect((await conflictRes.json()).code).toBe("CONFLICTING_RULE")
  })
})

describe("POST /api/service/petroleum-tax/admin/liability-configs", () => {
  const validConfigBody = {
    component_id: COMPONENT,
    product_id: PRODUCT,
    source_id: SOURCE,
    effective_start_date: "2026-01-01",
    effective_end_date: "2026-12-31",
    liable_party: "omc",
    payee_authority: "Ghana Revenue Authority",
    tax_point: "importation",
    legal_position: "legal_confirmation_required",
    submit_for_review: true,
  }

  it("returns 400 for invalid parties or tax points", async () => {
    const admin = createMockAdmin()
    adminContext(admin)
    const res = await POSTConfig(postRequest({ ...validConfigBody, liable_party: "gra" }))
    expect(res.status).toBe(400)
    expect(admin.rpc).not.toHaveBeenCalled()
  })

  it("creates an unconfirmed liability config through one atomic RPC (201)", async () => {
    const admin = createMockAdmin({ data: [{ id: RULE, status: "draft" }] })
    adminContext(admin)
    const res = await POSTConfig(postRequest(validConfigBody))
    expect(res.status).toBe(201)
    expect(admin.rpc).toHaveBeenCalledWith(
      "upsert_petroleum_tax_liability_config",
      expect.objectContaining({ p_legal_position: "legal_confirmation_required" })
    )
    expect(admin.from).not.toHaveBeenCalled()
  })
})

describe("POST /api/service/petroleum-tax/admin/liability-configs/approve", () => {
  it("rejects unconfirmed legal positions (Customs Act 1179 positions stay blocked)", async () => {
    const admin = createMockAdmin({
      error: { message: "PETROLEUM_LEGAL_CONFIRMATION_REQUIRED: the legal position requires confirmation before approval" },
    })
    adminContext(admin, { id: CHECKER })
    const res = await POSTConfigApprove(postRequest({ config_id: RULE }))
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe("PETROLEUM_LEGAL_CONFIRMATION_REQUIRED")
  })

  it("approves a confirmed configuration as a distinct checker (200)", async () => {
    const admin = createMockAdmin({ data: [{ id: RULE, status: "approved" }] })
    adminContext(admin, { id: CHECKER })
    const res = await POSTConfigApprove(
      postRequest({ config_id: RULE, supersedes_id: "99999999-9999-4999-8999-999999999999" })
    )
    expect(res.status).toBe(200)
    expect(admin.rpc).toHaveBeenCalledWith(
      "approve_petroleum_tax_liability_config",
      expect.objectContaining({ p_approved_by: CHECKER })
    )
  })
})

describe("maker/checker identity trust boundary (forged actor identifiers)", () => {
  it("ignores client-supplied actor identities when creating rules — the RPC receives the session user only", async () => {
    const admin = createMockAdmin()
    adminContext(admin, { id: MAKER })
    const res = await POSTRule(
      postRequest({
        ...validRuleBody,
        // Forged identities in the body must never reach the database.
        performed_by: CHECKER,
        created_by: CHECKER,
        submitted_by: CHECKER,
        p_performed_by: CHECKER,
      })
    )
    expect(res.status).toBe(201)
    const call = (admin.rpc as jest.Mock).mock.calls[0]
    expect(call[0]).toBe("upsert_petroleum_tax_rule_draft")
    expect(call[1].p_performed_by).toBe(MAKER) // session-derived, not the forged value
  })

  it("ignores client-supplied approver identities — the RPC receives the session user only", async () => {
    const admin = createMockAdmin({ data: [{ id: RULE, status: "approved" }] })
    adminContext(admin, { id: CHECKER })
    const res = await POSTRuleApprove(
      postRequest({
        rule_id: RULE,
        // A forged approver identity (pretending to be someone else to slip
        // past separation of duties) must be ignored.
        approved_by: MAKER,
        p_approved_by: MAKER,
        performed_by: MAKER,
      })
    )
    expect(res.status).toBe(200)
    const call = (admin.rpc as jest.Mock).mock.calls[0]
    expect(call[0]).toBe("approve_petroleum_tax_rule")
    expect(call[1].p_approved_by).toBe(CHECKER) // session-derived
  })

  it("surfaces the RPC's same-user maker/checker rejection (403)", async () => {
    // The database RPC — not just the route — rejects an approver equal to
    // the maker or the submitter (verified live against PostgreSQL).
    const admin = createMockAdmin({
      error: { message: "PETROLEUM_SELF_APPROVAL_NOT_ALLOWED: the approver must differ from the maker" },
    })
    adminContext(admin, { id: CHECKER })
    const res = await POSTRuleApprove(postRequest({ rule_id: RULE }))
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe("SELF_APPROVAL_NOT_ALLOWED")
  })

  it("valid approval by two distinct authorized users passes session identities end-to-end", async () => {
    const makerAdmin = createMockAdmin()
    adminContext(makerAdmin, { id: MAKER })
    await POSTRule(postRequest(validRuleBody))
    expect((makerAdmin.rpc as jest.Mock).mock.calls[0][1].p_performed_by).toBe(MAKER)

    const checkerAdmin = createMockAdmin({ data: [{ id: RULE, status: "approved" }] })
    adminContext(checkerAdmin, { id: CHECKER })
    const res = await POSTRuleApprove(postRequest({ rule_id: RULE }))
    expect(res.status).toBe(200)
    expect((checkerAdmin.rpc as jest.Mock).mock.calls[0][1].p_approved_by).toBe(CHECKER)
  })
})
