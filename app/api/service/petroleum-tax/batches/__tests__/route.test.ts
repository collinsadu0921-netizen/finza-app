/**
 * Tenant-scoped received-batch listing (Stage 04).
 * Auth, module gate, cross-tenant denial, and no accounting side effects.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { GET } from "../route"

jest.mock("@/lib/supabaseServer", () => ({
  createSupabaseServerClient: jest.fn(),
}))

jest.mock("@/lib/userRoles", () => ({
  getUserRole: jest.fn(),
}))

import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getUserRole } from "@/lib/userRoles"

const USER = "user-1111-1111-1111-111111111111"
const BIZ = "bbbbbbb0-0000-4000-8000-0000000000b1"
const OTHER_BIZ = "bbbbbbb0-0000-4000-8000-0000000000b2"

function createMockSupabase(opts: { authenticated?: boolean; moduleEnabled?: boolean; batches?: Array<Record<string, unknown>> } = {}) {
  const { authenticated = true, moduleEnabled = true, batches = [] } = opts
  const from = jest.fn((table: string) => {
    if (table === "petroleum_tax_module_settings") {
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn().mockResolvedValue({ data: moduleEnabled ? { enabled: true } : null, error: null }),
      }
    }
    if (table === "petroleum_sales_batches") {
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        order: jest.fn().mockReturnThis(),
        limit: jest.fn().mockResolvedValue({ data: batches, error: null }),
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

function request(businessId?: string) {
  return {
    url: businessId
      ? `http://localhost/api/service/petroleum-tax/batches?business_id=${businessId}`
      : "http://localhost/api/service/petroleum-tax/batches",
  } as never
}

beforeEach(() => {
  jest.mocked(createSupabaseServerClient).mockReset()
  jest.mocked(getUserRole).mockReset()
})

describe("GET /api/service/petroleum-tax/batches", () => {
  it("returns 401 when unauthenticated", async () => {
    jest.mocked(createSupabaseServerClient).mockResolvedValue(
      createMockSupabase({ authenticated: false }) as never
    )
    expect((await GET(request(BIZ))).status).toBe(401)
  })

  it("returns 400 when business_id is missing", async () => {
    jest.mocked(createSupabaseServerClient).mockResolvedValue(createMockSupabase() as never)
    expect((await GET(request())).status).toBe(400)
  })

  it("denies cross-tenant access (caller is not a member)", async () => {
    const supabase = createMockSupabase()
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    jest.mocked(getUserRole).mockResolvedValue(null as never)
    const res = await GET(request(OTHER_BIZ))
    expect(res.status).toBe(403)
    expect(supabase.from).not.toHaveBeenCalledWith("petroleum_sales_batches")
  })

  it("rejects a module-disabled business", async () => {
    jest.mocked(createSupabaseServerClient).mockResolvedValue(
      createMockSupabase({ moduleEnabled: false }) as never
    )
    jest.mocked(getUserRole).mockResolvedValue("owner" as never)
    const res = await GET(request(BIZ))
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe("MODULE_DISABLED")
  })

  it("lists batches for a member of an enabled business", async () => {
    jest.mocked(createSupabaseServerClient).mockResolvedValue(
      createMockSupabase({
        batches: [
          {
            id: "b1",
            source_system: "omc_system",
            external_batch_id: "OMC-001",
            external_version: 1,
            business_date: "2026-01-15",
            status: "accepted",
            record_count: 1,
            declared_net: "100.00",
          },
        ],
      }) as never
    )
    jest.mocked(getUserRole).mockResolvedValue("accountant" as never)
    const res = await GET(request(BIZ))
    expect(res.status).toBe(200)
    expect((await res.json()).batches).toHaveLength(1)
  })
})
