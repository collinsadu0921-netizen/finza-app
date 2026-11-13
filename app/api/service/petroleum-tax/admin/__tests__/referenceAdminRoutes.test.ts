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

  return { from, upsert, insert, linkInsert, del, update }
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

describe("POST /api/service/petroleum-tax/admin/pricing-windows", () => {
  const validWindow = {
    window_code: "2026-01-A",
    start_date: "2026-01-01",
    end_date: "2026-01-15",
    source_id: SOURCE_ID,
  }
  const PETROL_ID = "aaaaaaa0-0000-4000-8000-000000000001"
  const LPG_ID = "aaaaaaa0-0000-4000-8000-000000000002"
  const OLD_LPG_WINDOW_ID = "bbbbbbb0-0000-4000-8000-000000000001"
  const GENERAL_WINDOW_ID = "bbbbbbb0-0000-4000-8000-000000000002"
  const DIESEL_WINDOW_ID = "bbbbbbb0-0000-4000-8000-000000000003"
  const OLD_LPG_WINDOW = {
    id: OLD_LPG_WINDOW_ID,
    window_code: "2026-01-LPG",
    applicability: "specific_products",
    superseded_by_window_id: null,
    start_date: "2026-01-01",
    end_date: "2026-01-15",
  }

  function mockFounder(admin: ReturnType<typeof createMockAdminClient>) {
    jest.mocked(getFounderAkwasiAuthContext).mockResolvedValue(founderContext(admin) as never)
  }

  it("returns 400 when end_date precedes start_date", async () => {
    mockFounder(createMockAdminClient())
    const res = await POSTWindow(postRequest({ ...validWindow, end_date: "2025-12-31" }))
    expect(res.status).toBe(400)
  })

  it("returns 400 when the source is not recorded", async () => {
    mockFounder(createMockAdminClient({ sourceRow: null }))
    const res = await POSTWindow(postRequest(validWindow))
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe("INVALID_REFERENCE")
  })

  it("returns 400 when a product_id is not in the catalogue", async () => {
    mockFounder(createMockAdminClient({ foundProducts: [] }))
    const res = await POSTWindow(
      postRequest({
        ...validWindow,
        applicability: "specific_products",
        product_ids: [PETROL_ID],
      })
    )
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe("INVALID_REFERENCE")
  })

  it("returns 400 when scope and applicability disagree", async () => {
    mockFounder(createMockAdminClient())
    const noProducts = await POSTWindow(
      postRequest({ ...validWindow, applicability: "specific_products" })
    )
    expect(noProducts.status).toBe(400)

    const generalWithProducts = await POSTWindow(
      postRequest({ ...validWindow, product_ids: [PETROL_ID] })
    )
    expect(generalWithProducts.status).toBe(400)
  })

  it("returns 409 when a general window overlaps an existing current general window", async () => {
    mockFounder(
      createMockAdminClient({
        existingWindows: [
          {
            id: GENERAL_WINDOW_ID,
            applicability: "all_products",
            superseded_by_window_id: null,
            start_date: "2026-01-01",
            end_date: "2026-01-15",
          },
        ],
      })
    )
    // Starts on the 15th: inclusive boundary contact with the 1st-15th window.
    const res = await POSTWindow(
      postRequest({ ...validWindow, window_code: "2026-01-B", start_date: "2026-01-15", end_date: "2026-01-31" })
    )
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe("CONFLICTING_WINDOW")
  })

  it("records windows for different products over the same dates (201)", async () => {
    const admin = createMockAdminClient({
      foundProducts: [{ id: PETROL_ID }],
      existingWindows: [
        {
          id: DIESEL_WINDOW_ID,
          applicability: "specific_products",
          superseded_by_window_id: null,
          start_date: "2026-01-01",
          end_date: "2026-01-15",
        },
      ],
      links: [{ window_id: DIESEL_WINDOW_ID, product_id: "diesel-id" }],
      writeResult: { data: { id: "w-petrol", window_code: "2026-01-PETROL" }, error: null },
    })
    mockFounder(admin)

    const res = await POSTWindow(
      postRequest({
        ...validWindow,
        window_code: "2026-01-PETROL",
        applicability: "specific_products",
        product_ids: [PETROL_ID],
      })
    )
    expect(res.status).toBe(201)
    expect(admin.insert).toHaveBeenCalled()
  })

  it("records a product-specific exception overlapping the general window (201)", async () => {
    const admin = createMockAdminClient({
      foundProducts: [{ id: LPG_ID }],
      existingWindows: [
        {
          id: GENERAL_WINDOW_ID,
          applicability: "all_products",
          superseded_by_window_id: null,
          start_date: "2026-01-01",
          end_date: "2026-01-15",
        },
      ],
      writeResult: { data: { id: "w-lpg-ex", window_code: "2026-01-LPG-EX" }, error: null },
    })
    mockFounder(admin)

    const res = await POSTWindow(
      postRequest({
        ...validWindow,
        window_code: "2026-01-LPG-EX",
        start_date: "2026-01-08",
        end_date: "2026-01-15",
        applicability: "specific_products",
        product_ids: [LPG_ID],
      })
    )
    expect(res.status).toBe(201)
  })

  it("returns 409 for conflicting windows claiming the same product", async () => {
    mockFounder(
      createMockAdminClient({
        foundProducts: [{ id: LPG_ID }],
        existingWindows: [OLD_LPG_WINDOW],
        links: [{ window_id: OLD_LPG_WINDOW.id, product_id: LPG_ID }],
      })
    )

    const res = await POSTWindow(
      postRequest({
        ...validWindow,
        window_code: "2026-01-LPG-REV",
        applicability: "specific_products",
        product_ids: [LPG_ID],
      })
    )
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe("CONFLICTING_WINDOW")
  })

  it("supersedes a current window: old is marked, replacement inserted (201)", async () => {
    const admin = createMockAdminClient({
      foundProducts: [{ id: LPG_ID }],
      existingWindows: [OLD_LPG_WINDOW],
      links: [{ window_id: OLD_LPG_WINDOW.id, product_id: LPG_ID }],
      updateResult: { data: { id: OLD_LPG_WINDOW.id }, error: null },
      writeResult: { data: { id: "w-lpg-new", window_code: "2026-01-LPG-REV" }, error: null },
    })
    mockFounder(admin)

    const res = await POSTWindow(
      postRequest({
        ...validWindow,
        window_code: "2026-01-LPG-REV",
        applicability: "specific_products",
        product_ids: [LPG_ID],
        supersedes_window_id: OLD_LPG_WINDOW.id,
      })
    )
    expect(res.status).toBe(201)
    // The old window is marked superseded with the replacement's id, and the
    // replacement is inserted with that pre-generated id.
    expect(admin.update).toHaveBeenCalledWith(
      expect.objectContaining({ superseded_by_window_id: expect.any(String) })
    )
    const updatePayload = (admin.update as jest.Mock).mock.calls[0][0] as {
      superseded_by_window_id: string
    }
    expect(admin.insert).toHaveBeenCalledWith(
      expect.objectContaining({ id: updatePayload.superseded_by_window_id })
    )
    expect(admin.linkInsert).toHaveBeenCalled()
  })

  it("rejects supersession with a different applicability scope (400)", async () => {
    mockFounder(
      createMockAdminClient({
        foundProducts: [{ id: LPG_ID }],
        existingWindows: [
          {
            id: GENERAL_WINDOW_ID,
            applicability: "all_products",
            superseded_by_window_id: null,
            start_date: "2026-01-01",
            end_date: "2026-01-15",
          },
        ],
      })
    )
    const res = await POSTWindow(
      postRequest({
        ...validWindow,
        applicability: "specific_products",
        product_ids: [LPG_ID],
        supersedes_window_id: GENERAL_WINDOW_ID,
      })
    )
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe("INVALID_SUPERSESSION_SCOPE")
  })

  it("rejects supersession covering different products (400)", async () => {
    mockFounder(
      createMockAdminClient({
        foundProducts: [{ id: PETROL_ID }],
        existingWindows: [OLD_LPG_WINDOW],
        links: [{ window_id: OLD_LPG_WINDOW.id, product_id: LPG_ID }],
      })
    )
    const res = await POSTWindow(
      postRequest({
        ...validWindow,
        applicability: "specific_products",
        product_ids: [PETROL_ID],
        supersedes_window_id: OLD_LPG_WINDOW.id,
      })
    )
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe("INVALID_SUPERSESSION_SCOPE")
  })

  it("rejects superseding a window that is already superseded (409)", async () => {
    mockFounder(
      createMockAdminClient({
        foundProducts: [{ id: LPG_ID }],
        existingWindows: [
          { ...OLD_LPG_WINDOW, superseded_by_window_id: "bbbbbbb0-0000-4000-8000-000000000004" },
        ],
        links: [{ window_id: OLD_LPG_WINDOW.id, product_id: LPG_ID }],
      })
    )
    const res = await POSTWindow(
      postRequest({
        ...validWindow,
        applicability: "specific_products",
        product_ids: [LPG_ID],
        supersedes_window_id: OLD_LPG_WINDOW.id,
      })
    )
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe("ALREADY_SUPERSEDED")
  })

  it("returns 400 when supersedes_window_id does not exist", async () => {
    mockFounder(createMockAdminClient({ existingWindows: [] }))
    const res = await POSTWindow(
      postRequest({ ...validWindow, supersedes_window_id: "99999999-9999-4999-8999-999999999999" })
    )
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe("INVALID_REFERENCE")
  })

  it("reverts the supersession when the replacement insert fails", async () => {
    const admin = createMockAdminClient({
      foundProducts: [{ id: LPG_ID }],
      existingWindows: [OLD_LPG_WINDOW],
      links: [{ window_id: OLD_LPG_WINDOW.id, product_id: LPG_ID }],
      updateResult: { data: { id: OLD_LPG_WINDOW.id }, error: null },
      writeResult: { data: null, error: { code: "23505", message: "duplicate key" } },
    })
    mockFounder(admin)

    const res = await POSTWindow(
      postRequest({
        ...validWindow,
        applicability: "specific_products",
        product_ids: [LPG_ID],
        supersedes_window_id: OLD_LPG_WINDOW.id,
      })
    )
    expect(res.status).toBe(409)
    const updateCalls = (admin.update as jest.Mock).mock.calls.map((c) => c[0])
    expect(updateCalls).toContainEqual({
      superseded_by_window_id: null,
      superseded_at: null,
    })
  })

  it("maps a database exclusion violation to 409", async () => {
    const admin = createMockAdminClient({
      writeResult: { data: null, error: { code: "23P01", message: "exclusion" } },
    })
    mockFounder(admin)
    const res = await POSTWindow(postRequest(validWindow))
    expect(res.status).toBe(409)
  })

  it("rolls back the window when product applicability links fail", async () => {
    const admin = createMockAdminClient({
      foundProducts: [{ id: PETROL_ID }],
      writeResult: { data: { id: "w1", window_code: "2026-01-A" }, error: null },
    })
    admin.linkInsert.mockResolvedValue({ error: { message: "link failure" } })
    mockFounder(admin)

    const res = await POSTWindow(
      postRequest({ ...validWindow, applicability: "specific_products", product_ids: [PETROL_ID] })
    )
    expect(res.status).toBe(500)
    expect(admin.del).toHaveBeenCalled()
  })
})

describe("no accounting side effects", () => {
  it("never touches journals, invoices or tax liabilities from any catalogue route", async () => {
    const admin = createMockAdminClient({
      foundProducts: [{ id: PETROL_ID }],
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
