/**
 * Petroleum reference-data platform-admin maintenance APIs (Stage 02).
 *
 * Covers:
 * - only Finza platform administrators (founder gate) may write the catalogue;
 *   tenant owners/admins are rejected and the write path is never reached,
 * - validation errors (units, classifications, dates, URLs, codes) → 400,
 * - duplicate identifiers → 409, overlapping pricing windows → 409,
 * - invalid source/product references → 400,
 * - successful maintenance via the service-role client,
 * - no operation ever touches journals, invoices or tax liabilities.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { POST as POSTSource } from "../sources/route"
import { POST as POSTProduct } from "../products/route"
import { POST as POSTComponent } from "../components/route"
import { POST as POSTWindow } from "../pricing-windows/route"

jest.mock("@/lib/founder/founderAkwasiRouteGuards", () => ({
  getFounderAkwasiAuthContext: jest.fn(),
}))

import { getFounderAkwasiAuthContext } from "@/lib/founder/founderAkwasiRouteGuards"

const USER = "user-1111-1111-1111-111111111111"
const SOURCE_ID = "11111111-1111-4111-8111-111111111111"
const PETROL_ID = "22222222-2222-4222-8222-222222222222"
const BIZ = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"

const forbiddenResponse = () =>
  ({ status: 403, json: async () => ({ error: "Forbidden" }) }) as never

type AdminConfig = {
  /** Row returned for the source existence check (pricing-windows route). */
  sourceRow?: Record<string, unknown> | null
  /** Rows returned when verifying product_ids (pricing-windows route). */
  foundProducts?: Array<Record<string, unknown>>
  /** Existing windows for the scope-aware conflict pre-check. */
  existingWindows?: Array<{
    id: string
    window_code?: string
    applicability: string
    superseded_by_window_id: string | null
    start_date: string
    end_date: string
  }>
  /** Existing product applicability rows. */
  links?: Array<{ window_id: string; product_id: string }>
  /** Result of the supersession update. */
  updateResult?: { data: Record<string, unknown> | null; error: { code?: string; message: string } | null }
  /** Result of the main insert/upsert. */
  writeResult?: { data: Record<string, unknown> | null; error: { code?: string; message: string } | null }
  /** Result of create_petroleum_pricing_window RPC (pricing-windows route). */
  rpcResult?: { data: unknown; error: { code?: string; message: string } | null }
}

function createMockAdminClient(config: AdminConfig = {}) {
  const writeSingle = jest.fn().mockResolvedValue(
    config.writeResult ?? { data: { id: "row-1" }, error: null }
  )
  const writeSelect = jest.fn().mockReturnValue({ single: writeSingle })
  const upsert = jest.fn().mockReturnValue({ select: writeSelect })
  const insert = jest.fn().mockReturnValue({ select: writeSelect })
  const updateSingle = jest.fn().mockResolvedValue(
    config.updateResult ?? { data: null, error: null }
  )
  const isNode = { select: jest.fn().mockReturnValue({ single: updateSingle }) }
  const eqNode = { is: jest.fn().mockReturnValue(isNode) }
  const updateChain = { eq: jest.fn().mockReturnValue(eqNode) }
  const update = jest.fn().mockReturnValue(updateChain)
  const del = jest.fn().mockReturnValue({ eq: jest.fn().mockResolvedValue({ error: null }) })
  const linkInsert = jest.fn().mockResolvedValue({ error: null })
  const rpc = jest.fn().mockResolvedValue(
    config.rpcResult ?? { data: [{ id: "row-rpc" }], error: null }
  )

  const from = jest.fn((table: string) => {
    if (table === "petroleum_reference_sources") {
      return {
        select: jest.fn().mockReturnValue({
          eq: jest.fn().mockReturnValue({
            maybeSingle: jest
              .fn()
              .mockResolvedValue({ data: config.sourceRow === undefined ? { id: SOURCE_ID } : config.sourceRow, error: null }),
          }),
        }),
        insert,
      }
    }
    if (table === "petroleum_products") {
      return {
        select: jest.fn().mockReturnValue({
          in: jest.fn().mockResolvedValue({ data: config.foundProducts ?? [], error: null }),
        }),
        upsert,
      }
    }
    if (table === "petroleum_price_components") {
      return { upsert }
    }
    if (table === "petroleum_pricing_windows") {
      return {
        select: jest.fn().mockResolvedValue({
          data: config.existingWindows ?? [],
          error: null,
        }),
        insert,
        update,
        delete: del,
      }
    }
    if (table === "petroleum_pricing_window_products") {
      return {
        select: jest.fn().mockResolvedValue({ data: config.links ?? [], error: null }),
        insert: linkInsert,
      }
    }
    return {}
  })

  return { from, upsert, insert, linkInsert, del, update, rpc }
}

function founderContext(admin: ReturnType<typeof createMockAdminClient>) {
  return {
    ok: true as const,
    user: { id: USER },
    admin,
  }
}

function postRequest(body: unknown) {
  return {
    url: "http://localhost/api/service/petroleum-tax/admin",
    json: async () => body,
  } as never
}

beforeEach(() => {
  jest.mocked(getFounderAkwasiAuthContext).mockReset()
})

describe("platform-admin gate (all four catalogue routes)", () => {
  const routes = [
    ["sources", POSTSource],
    ["products", POSTProduct],
    ["components", POSTComponent],
    ["pricing-windows", POSTWindow],
  ] as const

  it.each(routes)("rejects an unauthenticated caller on %s", async (_name, route) => {
    jest.mocked(getFounderAkwasiAuthContext).mockResolvedValue({
      ok: false,
      response: ({ status: 401, json: async () => ({ error: "Unauthorized" }) }) as never,
    })
    const res = await route(postRequest({}))
    expect(res.status).toBe(401)
  })

  it.each(routes)("rejects a tenant owner/admin (non-founder) on %s without reaching the write path", async (_name, route) => {
    jest.mocked(getFounderAkwasiAuthContext).mockResolvedValue({
      ok: false,
      response: forbiddenResponse(),
    })
    const res = await route(postRequest({ some: "body" }))
    expect(res.status).toBe(403)
  })
})

describe("POST /api/service/petroleum-tax/admin/sources", () => {
  it("returns 400 for an invalid source (bad url / checksum / dates)", async () => {
    const admin = createMockAdminClient()
    jest.mocked(getFounderAkwasiAuthContext).mockResolvedValue(founderContext(admin) as never)

    const res = await POSTSource(
      postRequest({ issuing_authority: "NPA", document_title: "T", source_url: "ftp://x" })
    )
    expect(res.status).toBe(400)
  })

  it("records a valid immutable source (201) with created_by", async () => {
    const admin = createMockAdminClient({
      writeResult: { data: { id: SOURCE_ID, version_label: "1" }, error: null },
    })
    jest.mocked(getFounderAkwasiAuthContext).mockResolvedValue(founderContext(admin) as never)

    const res = await POSTSource(
      postRequest({
        issuing_authority: "National Petroleum Authority",
        document_title: "NPA Pricing — January 2026",
        source_url: "https://example.org/npa/2026-01",
        publication_date: "2026-01-01",
      })
    )
    expect(res.status).toBe(201)
    expect(admin.insert).toHaveBeenCalledWith(
      expect.objectContaining({ issuing_authority: "National Petroleum Authority", created_by: USER })
    )
  })

  it("maps an invalid supersedes reference (FK violation) to 400", async () => {
    const admin = createMockAdminClient({
      writeResult: { data: null, error: { code: "23503", message: "fk violation" } },
    })
    jest.mocked(getFounderAkwasiAuthContext).mockResolvedValue(founderContext(admin) as never)

    const res = await POSTSource(
      postRequest({
        issuing_authority: "NPA",
        document_title: "Revised",
        supersedes_source_id: "99999999-9999-4999-8999-999999999999",
      })
    )
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe("INVALID_REFERENCE")
  })
})

describe("POST /api/service/petroleum-tax/admin/products", () => {
  const validPetrol = {
    code: "PETROL",
    name: "Petrol (Gasoline)",
    unit: "litres",
    source_id: SOURCE_ID,
  }

  it("returns 400 for unsupported units (litres and kilograms only, never converted)", async () => {
    const admin = createMockAdminClient()
    jest.mocked(getFounderAkwasiAuthContext).mockResolvedValue(founderContext(admin) as never)

    for (const unit of ["gallons", "kg", "l", "litres-per-kg"]) {
      const res = await POSTProduct(postRequest({ ...validPetrol, unit }))
      expect(res.status).toBe(400)
    }
    expect(admin.upsert).not.toHaveBeenCalled()
  })

  it("creates/updates a product by code via the service role (200)", async () => {
    const admin = createMockAdminClient({
      writeResult: { data: { id: PETROL_ID, code: "PETROL", unit: "litres" }, error: null },
    })
    jest.mocked(getFounderAkwasiAuthContext).mockResolvedValue(founderContext(admin) as never)

    const res = await POSTProduct(postRequest(validPetrol))
    expect(res.status).toBe(200)
    expect(admin.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ code: "PETROL", unit: "litres" }),
      { onConflict: "code" }
    )
  })

  it("maps a duplicate catalogue code (unique violation) to 409", async () => {
    const admin = createMockAdminClient({
      writeResult: { data: null, error: { code: "23505", message: "duplicate key" } },
    })
    jest.mocked(getFounderAkwasiAuthContext).mockResolvedValue(founderContext(admin) as never)

    const res = await POSTProduct(postRequest(validPetrol))
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe("DUPLICATE")
  })
})

describe("POST /api/service/petroleum-tax/admin/components", () => {
  const validSpt = {
    code: "SPT",
    name: "Special Petroleum Tax",
    classification: "statutory_tax",
    source_id: SOURCE_ID,
  }

  it("returns 400 for classifications outside the controlled list", async () => {
    const admin = createMockAdminClient()
    jest.mocked(getFounderAkwasiAuthContext).mockResolvedValue(founderContext(admin) as never)

    for (const classification of ["margin", "tax", "gsl", "cit"]) {
      const res = await POSTComponent(postRequest({ ...validSpt, classification }))
      expect(res.status).toBe(400)
    }
    expect(admin.upsert).not.toHaveBeenCalled()
  })

  it("creates a component definition (200) and rejects duplicates (409)", async () => {
    const admin = createMockAdminClient({
      writeResult: { data: { id: "c1", code: "SPT" }, error: null },
    })
    jest.mocked(getFounderAkwasiAuthContext).mockResolvedValue(founderContext(admin) as never)
    const ok = await POSTComponent(postRequest(validSpt))
    expect(ok.status).toBe(200)

    const duplicate = createMockAdminClient({
      writeResult: { data: null, error: { code: "23505", message: "duplicate key" } },
    })
    jest.mocked(getFounderAkwasiAuthContext).mockResolvedValue(founderContext(duplicate) as never)
    const conflict = await POSTComponent(postRequest(validSpt))
    expect(conflict.status).toBe(409)
  })
})

describe("POST /api/service/petroleum-tax/admin/pricing-windows (atomic RPC)", () => {
  const validWindow = {
    window_code: "2026-01-A",
    start_date: "2026-01-01",
    end_date: "2026-01-15",
    source_id: SOURCE_ID,
  }
  const PETROL_ID = "aaaaaaa0-0000-4000-8000-000000000001"
  const LPG_ID = "aaaaaaa0-0000-4000-8000-000000000002"
  const OLD_LPG_WINDOW_ID = "bbbbbbb0-0000-4000-8000-000000000001"
  const NEW_WINDOW = {
    id: "ccccccc0-0000-4000-8000-000000000001",
    window_code: "2026-01-LPG-REV",
    start_date: "2026-01-02",
    end_date: "2026-01-15",
    publication_reference: null,
    notes: null,
    applicability: "specific_products",
    superseded_by_window_id: null,
    superseded_at: null,
    superseded_old_window_id: null,
    source_id: SOURCE_ID,
    product_ids: [LPG_ID],
  }

  function mockFounder(admin: ReturnType<typeof createMockAdminClient>) {
    jest.mocked(getFounderAkwasiAuthContext).mockResolvedValue(founderContext(admin) as never)
  }

  function rpcAdmin(result: { data?: unknown; error?: { code?: string; message: string } | null }) {
    return createMockAdminClient({
      rpcResult: { data: result.data ?? [NEW_WINDOW], error: result.error ?? null },
    })
  }

  it("still validates input at the API boundary (dates, scope, applicability pairing)", async () => {
    mockFounder(rpcAdmin({}))
    expect(
      (await POSTWindow(postRequest({ ...validWindow, end_date: "2025-12-31" }))).status
    ).toBe(400)
    expect(
      (await POSTWindow(postRequest({ ...validWindow, applicability: "specific_products" }))).status
    ).toBe(400)
    expect(
      (await POSTWindow(postRequest({ ...validWindow, product_ids: [PETROL_ID] }))).status
    ).toBe(400)
    expect(
      (await POSTWindow(postRequest({ ...validWindow, supersedes_window_id: "junk" }))).status
    ).toBe(400)
  })

  it("creates a window through the atomic RPC in one database call (201)", async () => {
    const admin = rpcAdmin({})
    mockFounder(admin)

    const res = await POSTWindow(
      postRequest({
        ...validWindow,
        applicability: "specific_products",
        product_ids: [LPG_ID],
      })
    )
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.window.window_code).toBe("2026-01-LPG-REV")

    expect(admin.rpc).toHaveBeenCalledWith(
      "create_petroleum_pricing_window",
      expect.objectContaining({
        p_window_code: "2026-01-A",
        p_applicability: "specific_products",
        p_product_ids: [LPG_ID],
        p_supersedes_window_id: null,
        p_performed_by: USER,
      })
    )
    // Atomicity: the route performs NO direct table writes — everything,
    // including supersession and applicability rows, happens inside the RPC's
    // single transaction. No compensating updates exist to call.
    expect(admin.from).not.toHaveBeenCalled()
  })

  it("supersedes a current window through the same atomic RPC (201)", async () => {
    const admin = rpcAdmin({
      data: [{ ...NEW_WINDOW, superseded_old_window_id: OLD_LPG_WINDOW_ID }],
    })
    mockFounder(admin)

    const res = await POSTWindow(
      postRequest({
        ...validWindow,
        window_code: "2026-01-LPG-REV",
        applicability: "specific_products",
        product_ids: [LPG_ID],
        supersedes_window_id: OLD_LPG_WINDOW_ID,
      })
    )
    expect(res.status).toBe(201)
    expect(admin.rpc).toHaveBeenCalledWith(
      "create_petroleum_pricing_window",
      expect.objectContaining({
        p_supersedes_window_id: OLD_LPG_WINDOW_ID,
        p_product_ids: [LPG_ID],
      })
    )
    expect(admin.from).not.toHaveBeenCalled()
  })

  it("maps PETROLEUM_WINDOW_ALREADY_SUPERSEDED (lost concurrent supersession) to 409", async () => {
    mockFounder(
      rpcAdmin({ error: { message: "PETROLEUM_WINDOW_ALREADY_SUPERSEDED: lost the race" } })
    )
    const res = await POSTWindow(postRequest(validWindow))
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe("ALREADY_SUPERSEDED")
  })

  it("maps supersession scope violations to 400", async () => {
    mockFounder(
      rpcAdmin({ error: { message: "PETROLEUM_SUPERSESSION_SCOPE_INVALID: scope mismatch" } })
    )
    const res = await POSTWindow(postRequest(validWindow))
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe("INVALID_SUPERSESSION_SCOPE")
  })

  it("maps missing source/window/product references to 400 INVALID_REFERENCE", async () => {
    for (const message of [
      "PETROLEUM_SOURCE_NOT_FOUND: no such source",
      "PETROLEUM_WINDOW_NOT_FOUND: no such window",
      "PETROLEUM_PRODUCT_INVALID: not in catalogue",
    ]) {
      mockFounder(rpcAdmin({ error: { message } }))
      const res = await POSTWindow(postRequest(validWindow))
      expect(res.status).toBe(400)
      expect((await res.json()).code).toBe("INVALID_REFERENCE")
    }
  })

  it("maps RPC validation failures to 400", async () => {
    for (const message of [
      "PETROLEUM_WINDOW_DATES_INVALID: bad dates",
      "PETROLEUM_WINDOW_SCOPE_INVALID: bad applicability",
      "PETROLEUM_WINDOW_PRODUCTS_INVALID: bad products",
      "PETROLEUM_WINDOW_CODE_INVALID: bad code",
    ]) {
      mockFounder(rpcAdmin({ error: { message } }))
      const res = await POSTWindow(postRequest(validWindow))
      expect(res.status).toBe(400)
    }
  })

  it("maps constraint violations raised inside the transaction (409 duplicate / conflicting)", async () => {
    mockFounder(rpcAdmin({ error: { code: "23505", message: "duplicate key" } }))
    expect((await POSTWindow(postRequest(validWindow))).status).toBe(409)

    mockFounder(rpcAdmin({ error: { code: "23P01", message: "exclusion violation" } }))
    const res = await POSTWindow(postRequest(validWindow))
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe("CONFLICTING_WINDOW")
  })

  it("returns 500 for unexpected RPC failures without writing anything directly", async () => {
    const admin = rpcAdmin({ error: { code: "XX000", message: "unexpected" } })
    mockFounder(admin)
    const res = await POSTWindow(postRequest(validWindow))
    expect(res.status).toBe(500)
    expect(admin.from).not.toHaveBeenCalled()
  })
})

describe("no accounting side effects", () => {
  it("never touches journals, invoices or tax liabilities from any catalogue route", async () => {
    const admin = createMockAdminClient({
      writeResult: { data: { id: "row-1" }, error: null },
    })
    jest.mocked(getFounderAkwasiAuthContext).mockResolvedValue(founderContext(admin) as never)

    await POSTSource(postRequest({ issuing_authority: "NPA", document_title: "T" }))
    await POSTProduct(postRequest({ code: "PETROL", name: "Petrol", unit: "litres", source_id: SOURCE_ID }))
    await POSTComponent(
      postRequest({ code: "SPT", name: "Special Petroleum Tax", classification: "statutory_tax", source_id: SOURCE_ID })
    )
    await POSTWindow(postRequest({ window_code: "2026-01-A", start_date: "2026-01-01", end_date: "2026-01-15", source_id: SOURCE_ID }))

    const touchedTables = (admin.from as jest.Mock).mock.calls.map((c) => c[0])
    for (const forbidden of ["journal_entries", "journal_entry_lines", "invoices", "tax_schedules"]) {
      expect(touchedTables).not.toContain(forbidden)
    }
  })
})
