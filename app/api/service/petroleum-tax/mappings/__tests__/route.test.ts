/**
 * Tenant-scoped OMC product mapping API (Stage 02).
 *
 * Covers:
 * - module-disabled businesses cannot access module reference data (403
 *   MODULE_DISABLED before any mapping query runs),
 * - tenant isolation: non-members and cross-business access denied,
 * - only the owner/admin of the business may manage its mappings,
 * - mappings must reference an active catalogue product,
 * - audit logging, duplicate handling, and no accounting side effects.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { GET, PUT } from "../route"

jest.mock("@/lib/supabaseServer", () => ({
  createSupabaseServerClient: jest.fn(),
}))

jest.mock("@/lib/userRoles", () => ({
  getUserRole: jest.fn(),
}))

jest.mock("@/lib/auditLog", () => ({
  logAudit: jest.fn().mockResolvedValue(undefined),
}))

import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getUserRole } from "@/lib/userRoles"
import { logAudit } from "@/lib/auditLog"

const USER = "user-1111-1111-1111-111111111111"
const BIZ = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const OTHER_BIZ = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
const PETROL_ID = "22222222-2222-4222-8222-222222222222"

type MockOptions = {
  authenticated?: boolean
  moduleSettingsRow?: { enabled: boolean } | null
  mappingsData?: Array<Record<string, unknown>>
  productRow?: Record<string, unknown> | null
  upsertResult?: { data: Record<string, unknown> | null; error: { code?: string; message: string } | null }
}

function createMockSupabase(opts: MockOptions = {}) {
  const {
    authenticated = true,
    moduleSettingsRow = null,
    mappingsData = [],
    productRow = null,
    upsertResult = null,
  } = opts

  const upsert = jest.fn().mockReturnValue({
    select: jest.fn().mockReturnValue({
      single: jest.fn().mockResolvedValue(upsertResult ?? { data: null, error: null }),
    }),
  })

  const from = jest.fn((table: string) => {
    if (table === "petroleum_tax_module_settings") {
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn().mockResolvedValue({ data: moduleSettingsRow, error: null }),
      }
    }
    if (table === "petroleum_product_omc_mappings") {
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        order: jest.fn().mockResolvedValue({ data: mappingsData, error: null }),
        upsert,
      }
    }
    if (table === "petroleum_products") {
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn().mockResolvedValue({ data: productRow, error: null }),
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
    upsert,
  }
}

function mockRole(role: string | null) {
  jest.mocked(getUserRole).mockResolvedValue(role as never)
}

function getRequest(businessId?: string) {
  const url = businessId
    ? `http://localhost/api/service/petroleum-tax/mappings?business_id=${businessId}`
    : "http://localhost/api/service/petroleum-tax/mappings"
  return { url } as never
}

function putRequest(body: unknown) {
  return {
    url: "http://localhost/api/service/petroleum-tax/mappings",
    json: async () => body,
  } as never
}

const validBody = {
  business_id: BIZ,
  product_id: PETROL_ID,
  omc_product_code: "PMS-001",
}

beforeEach(() => {
  jest.mocked(createSupabaseServerClient).mockReset()
  jest.mocked(getUserRole).mockReset()
  jest.mocked(logAudit).mockClear()
})

describe("GET /api/service/petroleum-tax/mappings", () => {
  it("returns 401 when unauthenticated", async () => {
    jest.mocked(createSupabaseServerClient).mockResolvedValue(
      createMockSupabase({ authenticated: false }) as never
    )
    const res = await GET(getRequest(BIZ))
    expect(res.status).toBe(401)
  })

  it("returns 400 when business_id is missing", async () => {
    jest.mocked(createSupabaseServerClient).mockResolvedValue(createMockSupabase() as never)
    const res = await GET(getRequest())
    expect(res.status).toBe(400)
  })

  it("denies cross-tenant reads (caller is not a member of the business)", async () => {
    const supabase = createMockSupabase({
      moduleSettingsRow: { enabled: true },
      mappingsData: [{ id: "m1", omc_product_code: "PMS-001" }],
    })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole(null)

    const res = await GET(getRequest(OTHER_BIZ))
    expect(res.status).toBe(403)
    expect(supabase.from).not.toHaveBeenCalledWith("petroleum_product_omc_mappings")
  })

  it("rejects a module-disabled business before querying mappings", async () => {
    const supabase = createMockSupabase({ moduleSettingsRow: null })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("owner")

    const res = await GET(getRequest(BIZ))
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe("MODULE_DISABLED")
    expect(supabase.from).not.toHaveBeenCalledWith("petroleum_product_omc_mappings")
  })

  it("lists this business's mappings for a member of an enabled business", async () => {
    const supabase = createMockSupabase({
      moduleSettingsRow: { enabled: true },
      mappingsData: [{ id: "m1", product_id: PETROL_ID, omc_product_code: "PMS-001", is_active: true }],
    })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("staff")

    const res = await GET(getRequest(BIZ))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.mappings).toHaveLength(1)
  })
})

describe("PUT /api/service/petroleum-tax/mappings", () => {
  it("returns 401 when unauthenticated", async () => {
    jest.mocked(createSupabaseServerClient).mockResolvedValue(
      createMockSupabase({ authenticated: false }) as never
    )
    const res = await PUT(putRequest(validBody))
    expect(res.status).toBe(401)
  })

  it("returns 400 for invalid mapping input", async () => {
    jest.mocked(createSupabaseServerClient).mockResolvedValue(createMockSupabase() as never)
    const res = await PUT(putRequest({ ...validBody, omc_product_code: "" }))
    expect(res.status).toBe(400)
  })

  it("rejects a staff member (only owner/admin manage mappings)", async () => {
    const supabase = createMockSupabase({ moduleSettingsRow: { enabled: true } })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("staff")

    const res = await PUT(putRequest(validBody))
    expect(res.status).toBe(403)
    expect(supabase.upsert).not.toHaveBeenCalled()
  })

  it("rejects a user of another business (cross-tenant write)", async () => {
    const supabase = createMockSupabase({ moduleSettingsRow: { enabled: true } })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole(null)

    const res = await PUT(putRequest({ ...validBody, business_id: OTHER_BIZ }))
    expect(res.status).toBe(403)
    expect(supabase.upsert).not.toHaveBeenCalled()
  })

  it("rejects a module-disabled business", async () => {
    const supabase = createMockSupabase({ moduleSettingsRow: null })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("owner")

    const res = await PUT(putRequest(validBody))
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe("MODULE_DISABLED")
    expect(supabase.from).not.toHaveBeenCalledWith("petroleum_products")
    expect(supabase.upsert).not.toHaveBeenCalled()
  })

  it("returns 404 when the product is not in the catalogue", async () => {
    const supabase = createMockSupabase({ moduleSettingsRow: { enabled: true }, productRow: null })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("owner")

    const res = await PUT(putRequest(validBody))
    expect(res.status).toBe(404)
    expect(supabase.upsert).not.toHaveBeenCalled()
  })

  it("returns 400 when the catalogue product is inactive", async () => {
    const supabase = createMockSupabase({
      moduleSettingsRow: { enabled: true },
      productRow: { id: PETROL_ID, code: "PETROL", is_active: false },
    })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("owner")

    const res = await PUT(putRequest(validBody))
    expect(res.status).toBe(400)
    expect(supabase.upsert).not.toHaveBeenCalled()
  })

  it("upserts the mapping for the owner of an enabled business and audits it", async () => {
    const supabase = createMockSupabase({
      moduleSettingsRow: { enabled: true },
      productRow: { id: PETROL_ID, code: "PETROL", is_active: true },
      upsertResult: {
        data: { id: "m1", business_id: BIZ, product_id: PETROL_ID, omc_product_code: "PMS-001", is_active: true },
        error: null,
      },
    })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("owner")

    const res = await PUT(putRequest(validBody))
    expect(res.status).toBe(200)
    expect(supabase.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ business_id: BIZ, product_id: PETROL_ID, omc_product_code: "PMS-001" }),
      { onConflict: "business_id,product_id" }
    )
    expect(logAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BIZ,
        actionType: "petroleum_tax.omc_product_mapping_upserted",
      })
    )
  })

  it("maps a duplicate OMC code within the business to 409", async () => {
    const supabase = createMockSupabase({
      moduleSettingsRow: { enabled: true },
      productRow: { id: PETROL_ID, code: "PETROL", is_active: true },
      upsertResult: { data: null, error: { code: "23505", message: "duplicate key" } },
    })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("owner")

    const res = await PUT(putRequest(validBody))
    expect(res.status).toBe(409)
    expect(logAudit).not.toHaveBeenCalled()
  })

  it("never touches journals, invoices or tax schedules", async () => {
    const supabase = createMockSupabase({
      moduleSettingsRow: { enabled: true },
      productRow: { id: PETROL_ID, code: "PETROL", is_active: true },
      upsertResult: { data: { id: "m1" }, error: null },
    })
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    mockRole("owner")

    await PUT(putRequest(validBody))
    await GET(getRequest(BIZ))

    const touched = (supabase.from as jest.Mock).mock.calls.map((c) => c[0])
    for (const forbidden of ["journal_entries", "journal_entry_lines", "invoices", "tax_schedules"]) {
      expect(touched).not.toContain(forbidden)
    }
  })
})
