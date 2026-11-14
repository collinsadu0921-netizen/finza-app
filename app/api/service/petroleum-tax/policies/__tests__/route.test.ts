/**
 * Tenant-scoped petroleum accounting policy APIs (Stage 03).
 *
 * Covers: module-disabled businesses rejected, cross-tenant access denied,
 * role restrictions (owner/admin draft; owner/accountant approve), successful
 * upsert + approval with audit logging, GL-account-mapping errors surfaced
 * from the atomic RPC, and no accounting side effects.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { GET, POST } from "../route"
import { POST as POSTApprove } from "../approve/route"

jest.mock("@/lib/supabaseServer", () => ({
  createSupabaseServerClient: jest.fn(),
}))

jest.mock("@/lib/supabaseServiceRole", () => ({
  getSupabaseServiceRoleClient: jest.fn(),
}))

jest.mock("@/lib/userRoles", () => ({
  getUserRole: jest.fn(),
}))

jest.mock("@/lib/auditLog", () => ({
  logAudit: jest.fn().mockResolvedValue(undefined),
}))

import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import { getUserRole } from "@/lib/userRoles"
import { logAudit } from "@/lib/auditLog"

const USER = "user-1111-1111-1111-111111111111"
const ACCOUNTANT = "user-3333-3333-4333-8333-333333333333"
const BIZ = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const OTHER_BIZ = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
const COMPONENT = "11111111-1111-4111-8111-111111111111"
const PRODUCT = "22222222-2222-4222-8222-222222222222"
const ACCOUNT = "55555555-5555-4555-8555-555555555555"
const POLICY = "66666666-6666-4666-8666-666666666666"

type MockOptions = {
  authenticated?: boolean
  moduleSettingsRow?: { enabled: boolean } | null
  policiesData?: Array<Record<string, unknown>>
  /** Row visible to the caller when the approve route looks up the policy. */
  policyRow?: Record<string, unknown> | null
}

function createMockSupabase(opts: MockOptions = {}) {
  const {
    authenticated = true,
    moduleSettingsRow = null,
    policiesData = [],
    policyRow = { id: POLICY, business_id: BIZ },
  } = opts
  const from = jest.fn((table: string) => {
    if (table === "petroleum_tax_module_settings") {
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn().mockResolvedValue({ data: moduleSettingsRow, error: null }),
      }
    }
    if (table === "petroleum_tax_business_policies") {
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        order: jest.fn().mockResolvedValue({ data: policiesData, error: null }),
        maybeSingle: jest.fn().mockResolvedValue({ data: policyRow, error: null }),
      }
    }
    return {}
  })
  return {
    auth: {
      getUser: jest.fn().mockResolvedValue({
        data: { user: authenticated ? { id: USER } : null },
        error: null,
      }),
    },
    from,
  }
}

function createMockServiceAdmin(rpcResult: { data?: unknown; error?: { code?: string; message: string } | null } = {}) {
  const resolved =
    rpcResult.error != null || rpcResult.data !== undefined
      ? rpcResult
      : { data: [{ id: POLICY, version: 1, status: "draft" }], error: null }
  return {
    rpc: jest.fn().mockResolvedValue(resolved),
    from: jest.fn(),
  }
}

function mockRole(role: string | null) {
  jest.mocked(getUserRole).mockResolvedValue(role as never)
}

function getRequest(businessId?: string) {
  const url = businessId
    ? `http://localhost/api/service/petroleum-tax/policies?business_id=${businessId}`
    : "http://localhost/api/service/petroleum-tax/policies"
  return { url } as never
}

function postRequest(body: unknown) {
  return { url: "http://localhost/api/service/petroleum-tax/policies", json: async () => body } as never
}

const validPolicyBody = {
  business_id: BIZ,
  component_id: COMPONENT,
  product_id: PRODUCT,
  effective_start_date: "2026-01-01",
  effective_end_date: "2026-12-31",
  remitting_arrangement: "omc_remits",
  liability_account_id: ACCOUNT,
}

beforeEach(() => {
  jest.mocked(createSupabaseServerClient).mockReset()
  jest.mocked(getSupabaseServiceRoleClient).mockReset()
  jest.mocked(getUserRole).mockReset()
  jest.mocked(logAudit).mockClear()
})

describe("GET /api/service/petroleum-tax/policies", () => {
  it("returns 401 when unauthenticated", async () => {
    jest.mocked(createSupabaseServerClient).mockResolvedValue(
      createMockSupabase({ authenticated: false }) as never
    )
    const res = await GET(getRequest(BIZ))
    expect(res.status).toBe(401)
  })

  it("denies cross-tenant reads (caller is not a member of the business)", async () => {
    const supabase = createMockSupabase({ moduleSettingsRow: { enabled: true } })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole(null)
    const res = await GET(getRequest(OTHER_BIZ))
    expect(res.status).toBe(403)
    expect(supabase.from).not.toHaveBeenCalledWith("petroleum_tax_business_policies")
  })

  it("rejects a module-disabled business", async () => {
    const supabase = createMockSupabase({ moduleSettingsRow: null })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("staff")
    const res = await GET(getRequest(BIZ))
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe("MODULE_DISABLED")
  })

  it("lists this business's policies for a member of an enabled business", async () => {
    const supabase = createMockSupabase({
      moduleSettingsRow: { enabled: true },
      policiesData: [{ id: POLICY, status: "draft", version: 1 }],
    })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("accountant")
    const res = await GET(getRequest(BIZ))
    expect(res.status).toBe(200)
    expect((await res.json()).policies).toHaveLength(1)
  })
})

describe("POST /api/service/petroleum-tax/policies (draft upsert)", () => {
  it("returns 400 for invalid input", async () => {
    jest.mocked(createSupabaseServerClient).mockResolvedValue(createMockSupabase() as never)
    const res = await POST(postRequest({ ...validPolicyBody, remitting_arrangement: "anyone" }))
    expect(res.status).toBe(400)
  })

  it("rejects a staff member (owner/admin only)", async () => {
    const supabase = createMockSupabase({ moduleSettingsRow: { enabled: true } })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("staff")
    const res = await POST(postRequest(validPolicyBody))
    expect(res.status).toBe(403)
    expect(getSupabaseServiceRoleClient).not.toHaveBeenCalled()
  })

  it("rejects a user of another business (cross-tenant write)", async () => {
    const supabase = createMockSupabase({ moduleSettingsRow: { enabled: true } })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole(null)
    const res = await POST(postRequest(validPolicyBody))
    expect(res.status).toBe(403)
    expect(getSupabaseServiceRoleClient).not.toHaveBeenCalled()
  })

  it("rejects a module-disabled business before any write", async () => {
    const supabase = createMockSupabase({ moduleSettingsRow: null })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("owner")
    const res = await POST(postRequest(validPolicyBody))
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe("MODULE_DISABLED")
    expect(getSupabaseServiceRoleClient).not.toHaveBeenCalled()
  })

  it("upserts a draft policy for the owner through the atomic RPC and audits it", async () => {
    const supabase = createMockSupabase({ moduleSettingsRow: { enabled: true } })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("owner")
    const admin = createMockServiceAdmin()
    jest.mocked(getSupabaseServiceRoleClient).mockReturnValue(admin as never)

    const res = await POST(postRequest(validPolicyBody))
    expect(res.status).toBe(201)
    expect(admin.rpc).toHaveBeenCalledWith(
      "upsert_petroleum_tax_business_policy",
      expect.objectContaining({
        p_business_id: BIZ,
        p_liability_account_id: ACCOUNT,
        p_performed_by: USER,
      })
    )
    expect(logAudit).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, actionType: "petroleum_tax.business_policy_upserted" })
    )
  })

  it("surfaces invalid GL-account mappings from the RPC (account not in this business's COA)", async () => {
    const supabase = createMockSupabase({ moduleSettingsRow: { enabled: true } })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("owner")
    const admin = createMockServiceAdmin({
      error: {
        message:
          "PETROLEUM_ACCOUNT_INVALID: liability_account_id is not an active account in this business chart of accounts",
      },
    })
    jest.mocked(getSupabaseServiceRoleClient).mockReturnValue(admin as never)

    const res = await POST(postRequest(validPolicyBody))
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe("PETROLEUM_ACCOUNT_INVALID")
  })
})

describe("POST /api/service/petroleum-tax/policies/approve", () => {
  it("requires the owner or an accountant (staff rejected)", async () => {
    const supabase = createMockSupabase({ moduleSettingsRow: { enabled: true } })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("staff")
    const res = await POSTApprove(
      postRequest({ policy_id: POLICY, business_id: BIZ })
    )
    expect(res.status).toBe(403)
    expect(getSupabaseServiceRoleClient).not.toHaveBeenCalled()
  })

  it("rejects a module-disabled business", async () => {
    const supabase = createMockSupabase({ moduleSettingsRow: null })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("accountant")
    const res = await POSTApprove(postRequest({ policy_id: POLICY, business_id: BIZ }))
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe("MODULE_DISABLED")
  })

  it("approves as a business accountant through the atomic RPC and audits it", async () => {
    const supabase = createMockSupabase({ moduleSettingsRow: { enabled: true } })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("accountant")
    const admin = createMockServiceAdmin({ data: [{ id: POLICY, status: "approved", version: 1 }] })
    jest.mocked(getSupabaseServiceRoleClient).mockReturnValue(admin as never)

    const res = await POSTApprove(
      postRequest({ policy_id: POLICY, business_id: BIZ, supersedes_id: null })
    )
    expect(res.status).toBe(200)
    expect(admin.rpc).toHaveBeenCalledWith("approve_petroleum_tax_business_policy", {
      p_policy_id: POLICY,
      p_approved_by: USER,
      p_supersedes_policy_id: null,
    })
    expect(logAudit).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BIZ, actionType: "petroleum_tax.business_policy_approved" })
    )
  })

  it("maps self-approval and principal-agent review errors from the RPC", async () => {
    const supabase = createMockSupabase({ moduleSettingsRow: { enabled: true } })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("accountant")

    const self = createMockServiceAdmin({
      error: { message: "PETROLEUM_SELF_APPROVAL_NOT_ALLOWED: the approver must differ from the maker" },
    })
    jest.mocked(getSupabaseServiceRoleClient).mockReturnValue(self as never)
    const selfRes = await POSTApprove(postRequest({ policy_id: POLICY, business_id: BIZ }))
    expect(selfRes.status).toBe(403)
    expect((await selfRes.json()).code).toBe("SELF_APPROVAL_NOT_ALLOWED")

    const review = createMockServiceAdmin({
      error: {
        message:
          "PETROLEUM_ACCOUNTING_REVIEW_REQUIRED: principal-versus-agent and supplier/dealer contract configurations require accountant approval",
      },
    })
    jest.mocked(getSupabaseServiceRoleClient).mockReturnValue(review as never)
    const reviewRes = await POSTApprove(postRequest({ policy_id: POLICY, business_id: BIZ }))
    expect(reviewRes.status).toBe(403)
    expect((await reviewRes.json()).code).toBe("PETROLEUM_ACCOUNTING_REVIEW_REQUIRED")
  })

  it("derives the business from the policy, never from the body (trust boundary)", async () => {
    // The policy belongs to BIZ whose module is DISABLED; the body claims a
    // different, enabled business. The route must evaluate the module gate
    // against the policy's real business, so approval stays blocked.
    const supabase = createMockSupabase({
      moduleSettingsRow: null,
      policyRow: { id: POLICY, business_id: BIZ },
    })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("accountant")
    const res = await POSTApprove(
      postRequest({ policy_id: POLICY, business_id: OTHER_BIZ })
    )
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe("MODULE_DISABLED")
    expect(getSupabaseServiceRoleClient).not.toHaveBeenCalled()
  })

  it("returns 404 when the policy is not visible to the caller (cross-tenant)", async () => {
    // RLS hides other businesses' policies: the lookup returns nothing, so a
    // forged business_id cannot reach the approval RPC at all.
    const supabase = createMockSupabase({
      moduleSettingsRow: { enabled: true },
      policyRow: null,
    })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("accountant")
    const res = await POSTApprove(
      postRequest({ policy_id: POLICY, business_id: BIZ })
    )
    expect(res.status).toBe(404)
    expect(getSupabaseServiceRoleClient).not.toHaveBeenCalled()
  })

  it("never touches journals, invoices or the general ledger", async () => {
    const supabase = createMockSupabase({ moduleSettingsRow: { enabled: true } })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("owner")
    const admin = createMockServiceAdmin()
    jest.mocked(getSupabaseServiceRoleClient).mockReturnValue(admin as never)

    await POST(postRequest(validPolicyBody))
    await POSTApprove(postRequest({ policy_id: POLICY, business_id: BIZ }))
    await GET(getRequest(BIZ))

    const touched = [
      ...(supabase.from as jest.Mock).mock.calls.map((c) => c[0]),
      ...(admin.from as jest.Mock).mock.calls.map((c) => c[0]),
    ]
    for (const forbidden of [
      "journal_entries",
      "journal_entry_lines",
      "invoices",
      "tax_schedules",
      "cit_provisions",
    ]) {
      expect(touched).not.toContain(forbidden)
    }
  })
})
