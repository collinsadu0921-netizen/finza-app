/**
 * Petroleum Tax module availability configuration API.
 *
 * Covers:
 * - authentication (401 unauthenticated),
 * - module-disabled businesses (GET reports enabled:false, nothing more),
 * - authorized enabled businesses (GET succeeds for members),
 * - cross-tenant configuration reads denied,
 * - activation is platform-administrator (founder) only: tenant owners/admins
 *   get 403 and the service-role write path is never reached,
 * - platform administrator activation via the service-role client,
 * - non-Service (retail) businesses rejected, missing businesses 404,
 * - audit logging of provisioning changes.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { GET, PUT } from "../route"

jest.mock("@/lib/supabaseServer", () => ({
  createSupabaseServerClient: jest.fn(),
}))

jest.mock("@/lib/supabaseServiceRole", () => ({
  getSupabaseServiceRoleClient: jest.fn(),
}))

jest.mock("@/lib/founder/isFinzaFounder", () => ({
  isFinzaFounderAccess: jest.fn(),
}))

jest.mock("@/lib/userRoles", () => ({
  getUserRole: jest.fn(),
}))

jest.mock("@/lib/auditLog", () => ({
  logAudit: jest.fn().mockResolvedValue(undefined),
}))

import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import { isFinzaFounderAccess } from "@/lib/founder/isFinzaFounder"
import { getUserRole } from "@/lib/userRoles"
import { logAudit } from "@/lib/auditLog"

const USER = "user-1111-1111-1111-111111111111"
const BIZ = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const OTHER_BIZ = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"

type MockSupabaseOptions = {
  authenticated?: boolean
  businessRow?: Record<string, unknown> | null
  settingsRow?: { enabled: boolean } | null
  upsertResult?: { data: Record<string, unknown> | null; error: { message: string } | null }
}

function createMockSupabase(opts: MockSupabaseOptions = {}) {
  const { authenticated = true, businessRow = null, settingsRow = null, upsertResult = null } = opts

  const upsert = jest.fn().mockReturnValue({
    select: jest.fn().mockReturnValue({
      single: jest.fn().mockResolvedValue(
        upsertResult ?? { data: null, error: null }
      ),
    }),
  })

  const from = jest.fn((table: string) => {
    if (table === "businesses") {
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        is: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn().mockResolvedValue({ data: businessRow, error: null }),
      }
    }
    if (table === "petroleum_tax_module_settings") {
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn().mockResolvedValue({ data: settingsRow, error: null }),
        upsert,
      }
    }
    return {}
  })

  const supabase = {
    auth: {
      getUser: jest.fn().mockResolvedValue({
        data: { user: authenticated ? { id: USER } : null },
        error: null,
      }),
    },
    from,
    upsert,
  }
  return supabase
}

/** Service-role mock client used by the founder write path. */
function createMockAdminClient(opts: {
  businessRow?: Record<string, unknown> | null
  upsertResult?: { data: Record<string, unknown> | null; error: { message: string } | null }
}) {
  const upsert = jest.fn().mockReturnValue({
    select: jest.fn().mockReturnValue({
      single: jest.fn().mockResolvedValue(
        opts.upsertResult ?? { data: null, error: null }
      ),
    }),
  })
  const from = jest.fn((table: string) => {
    if (table === "businesses") {
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        is: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn().mockResolvedValue({ data: opts.businessRow, error: null }),
      }
    }
    if (table === "petroleum_tax_module_settings") {
      return { upsert }
    }
    return {}
  })
  return { from, upsert }
}

function mockGetUserRole(role: string | null) {
  jest.mocked(getUserRole).mockResolvedValue(role as never)
}

function getRequest(url = "http://localhost/api/service/petroleum-tax/config") {
  return { url } as never
}

function putRequest(body: unknown) {
  return {
    url: "http://localhost/api/service/petroleum-tax/config",
    json: async () => body,
  } as never
}

const SERVICE_BIZ_ROW = { id: BIZ, industry: "service" }
const RETAIL_BIZ_ROW = { id: BIZ, industry: "retail" }

beforeEach(() => {
  jest.mocked(createSupabaseServerClient).mockReset()
  jest.mocked(getSupabaseServiceRoleClient).mockReset()
  jest.mocked(isFinzaFounderAccess).mockReset()
  jest.mocked(getUserRole).mockReset()
  jest.mocked(logAudit).mockClear()
})

describe("GET /api/service/petroleum-tax/config", () => {
  it("returns 401 when unauthenticated", async () => {
    const supabase = createMockSupabase({ authenticated: false })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)

    const response = await GET(getRequest())
    expect(response.status).toBe(401)
  })

  it("returns 400 when business_id is missing", async () => {
    const supabase = createMockSupabase()
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)

    const response = await GET(getRequest())
    expect(response.status).toBe(400)
  })

  it("returns 200 with enabled:false for a member of a module-disabled business (disabled by default)", async () => {
    const supabase = createMockSupabase({
      businessRow: SERVICE_BIZ_ROW,
      settingsRow: null,
    })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockGetUserRole("staff")

    const response = await GET(getRequest(`http://localhost/api/service/petroleum-tax/config?business_id=${BIZ}`))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ enabled: false })
  })

  it("returns 200 with enabled:false when a settings row exists but was never activated", async () => {
    const supabase = createMockSupabase({
      businessRow: SERVICE_BIZ_ROW,
      settingsRow: { enabled: false },
    })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockGetUserRole("owner")

    const response = await GET(getRequest(`http://localhost/api/service/petroleum-tax/config?business_id=${BIZ}`))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ enabled: false })
  })

  it("returns 200 with enabled:true for an authorized, enabled Service business", async () => {
    const supabase = createMockSupabase({
      businessRow: SERVICE_BIZ_ROW,
      settingsRow: { enabled: true },
    })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockGetUserRole("owner")

    const response = await GET(getRequest(`http://localhost/api/service/petroleum-tax/config?business_id=${BIZ}`))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ enabled: true })
  })

  it("denies cross-tenant configuration reads (user is not a member of the business)", async () => {
    const supabase = createMockSupabase({
      businessRow: { id: OTHER_BIZ, industry: "service" },
      settingsRow: { enabled: true },
    })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockGetUserRole(null)

    const response = await GET(getRequest(`http://localhost/api/service/petroleum-tax/config?business_id=${OTHER_BIZ}`))
    expect(response.status).toBe(403)
    // The other tenant's module state must not be leaked.
    expect(supabase.from).not.toHaveBeenCalledWith("petroleum_tax_module_settings")
  })

  it("returns 404 when the business does not exist or is archived", async () => {
    const supabase = createMockSupabase({ businessRow: null })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)

    const response = await GET(getRequest(`http://localhost/api/service/petroleum-tax/config?business_id=${BIZ}`))
    expect(response.status).toBe(404)
  })
})

describe("PUT /api/service/petroleum-tax/config — platform administrator only", () => {
  it("returns 401 when unauthenticated", async () => {
    const supabase = createMockSupabase({ authenticated: false })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)

    const response = await PUT(putRequest({ enabled: true, business_id: BIZ }))
    expect(response.status).toBe(401)
  })

  it("rejects a tenant owner (non-founder) with 403 and never reaches the write path", async () => {
    const supabase = createMockSupabase({ businessRow: SERVICE_BIZ_ROW })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    jest.mocked(isFinzaFounderAccess).mockReturnValue(false)
    mockGetUserRole("owner")

    const response = await PUT(putRequest({ enabled: true, business_id: BIZ }))
    expect(response.status).toBe(403)
    const body = await response.json()
    expect(body.code).toBe("PLATFORM_ADMIN_REQUIRED")
    expect(getSupabaseServiceRoleClient).not.toHaveBeenCalled()
    expect(getUserRole).not.toHaveBeenCalled() // tenant role is irrelevant and never consulted
  })

  it("rejects a tenant admin (non-founder) with 403", async () => {
    const supabase = createMockSupabase({ businessRow: SERVICE_BIZ_ROW })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    jest.mocked(isFinzaFounderAccess).mockReturnValue(false)
    mockGetUserRole("admin")

    const response = await PUT(putRequest({ enabled: true, business_id: BIZ }))
    expect(response.status).toBe(403)
    expect(getSupabaseServiceRoleClient).not.toHaveBeenCalled()
  })

  it("rejects a non-founder attempting to act on another business (cross-tenant)", async () => {
    const supabase = createMockSupabase({ businessRow: { id: OTHER_BIZ, industry: "service" } })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    jest.mocked(isFinzaFounderAccess).mockReturnValue(false)

    const response = await PUT(putRequest({ enabled: true, business_id: OTHER_BIZ }))
    expect(response.status).toBe(403)
    expect(getSupabaseServiceRoleClient).not.toHaveBeenCalled()
  })

  it("activates the module for a platform administrator via the service-role client and audits it", async () => {
    const supabase = createMockSupabase({})
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    jest.mocked(isFinzaFounderAccess).mockReturnValue(true)
    const admin = createMockAdminClient({
      businessRow: SERVICE_BIZ_ROW,
      upsertResult: {
        data: { business_id: BIZ, enabled: true, updated_at: "2026-11-13T00:00:00Z" },
        error: null,
      },
    })
    jest.mocked(getSupabaseServiceRoleClient).mockReturnValue(admin as never)

    const response = await PUT(putRequest({ enabled: true, business_id: BIZ }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ enabled: true })

    expect(admin.upsert).toHaveBeenCalledWith(
      { business_id: BIZ, enabled: true, configured_by: USER },
      { onConflict: "business_id" }
    )
    expect(logAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        actionType: "petroleum_tax.module_availability_updated",
        newValues: { enabled: true },
      })
    )
  })

  it("allows a platform administrator to deactivate the module", async () => {
    const supabase = createMockSupabase({})
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    jest.mocked(isFinzaFounderAccess).mockReturnValue(true)
    const admin = createMockAdminClient({
      businessRow: SERVICE_BIZ_ROW,
      upsertResult: {
        data: { business_id: BIZ, enabled: false, updated_at: "2026-11-13T00:00:00Z" },
        error: null,
      },
    })
    jest.mocked(getSupabaseServiceRoleClient).mockReturnValue(admin as never)

    const response = await PUT(putRequest({ enabled: false, business_id: BIZ }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ enabled: false })
    expect(logAudit).toHaveBeenCalled()
  })

  it("rejects a non-Service (retail) business without writing", async () => {
    const supabase = createMockSupabase({})
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    jest.mocked(isFinzaFounderAccess).mockReturnValue(true)
    const admin = createMockAdminClient({ businessRow: RETAIL_BIZ_ROW })
    jest.mocked(getSupabaseServiceRoleClient).mockReturnValue(admin as never)

    const response = await PUT(putRequest({ enabled: true, business_id: BIZ }))
    expect(response.status).toBe(403)
    const body = await response.json()
    expect(body.code).toBe("NOT_SERVICE_BUSINESS")
    expect(admin.upsert).not.toHaveBeenCalled()
  })

  it("returns 404 when the business does not exist or is archived", async () => {
    const supabase = createMockSupabase({})
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    jest.mocked(isFinzaFounderAccess).mockReturnValue(true)
    const admin = createMockAdminClient({ businessRow: null })
    jest.mocked(getSupabaseServiceRoleClient).mockReturnValue(admin as never)

    const response = await PUT(putRequest({ enabled: true, business_id: BIZ }))
    expect(response.status).toBe(404)
    expect(admin.upsert).not.toHaveBeenCalled()
  })

  it("returns 400 when enabled is not a boolean", async () => {
    const supabase = createMockSupabase({})
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    jest.mocked(isFinzaFounderAccess).mockReturnValue(true)
    const admin = createMockAdminClient({ businessRow: SERVICE_BIZ_ROW })
    jest.mocked(getSupabaseServiceRoleClient).mockReturnValue(admin as never)

    const response = await PUT(putRequest({ enabled: "yes", business_id: BIZ }))
    expect(response.status).toBe(400)
    expect(admin.upsert).not.toHaveBeenCalled()
  })

  it("returns 400 when business_id is missing", async () => {
    const supabase = createMockSupabase({})
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    jest.mocked(isFinzaFounderAccess).mockReturnValue(true)
    const admin = createMockAdminClient({ businessRow: SERVICE_BIZ_ROW })
    jest.mocked(getSupabaseServiceRoleClient).mockReturnValue(admin as never)

    const response = await PUT(putRequest({ enabled: true }))
    expect(response.status).toBe(400)
    expect(admin.upsert).not.toHaveBeenCalled()
  })

  it("returns 500 when the service role is not configured", async () => {
    const supabase = createMockSupabase({})
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    jest.mocked(isFinzaFounderAccess).mockReturnValue(true)
    jest.mocked(getSupabaseServiceRoleClient).mockReturnValue(null)

    const response = await PUT(putRequest({ enabled: true, business_id: BIZ }))
    expect(response.status).toBe(500)
  })

  it("returns 500 and does not audit when the service-role upsert fails", async () => {
    const supabase = createMockSupabase({})
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    jest.mocked(isFinzaFounderAccess).mockReturnValue(true)
    const admin = createMockAdminClient({
      businessRow: SERVICE_BIZ_ROW,
      upsertResult: { data: null, error: { message: "connection failure" } },
    })
    jest.mocked(getSupabaseServiceRoleClient).mockReturnValue(admin as never)

    const response = await PUT(putRequest({ enabled: true, business_id: BIZ }))
    expect(response.status).toBe(500)
    expect(logAudit).not.toHaveBeenCalled()
  })
})
