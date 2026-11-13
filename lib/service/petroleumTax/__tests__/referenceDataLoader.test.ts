/**
 * Petroleum reference-data loader (Stage 02).
 *
 * Covers: missing data resolves to clearly-empty lists (no invented data),
 * product applicability resolution, orphaned applicability rows are skipped,
 * superseded sources stay available (history retained), and query errors
 * surface instead of silently returning empty data.
 */

import { describe, it, expect, jest } from "@jest/globals"
import { loadPetroleumReferenceData } from "../referenceDataLoader"

const SOURCE = "11111111-1111-4111-8111-111111111111"
const PETROL = "22222222-2222-4222-8222-222222222222"
const LPG = "33333333-3333-4333-8333-333333333333"
const WINDOW = "44444444-4444-4444-8444-444444444444"

function createMockSupabase(tables: {
  products?: Array<Record<string, unknown>>
  components?: Array<Record<string, unknown>>
  windows?: Array<Record<string, unknown>>
  windowProducts?: Array<Record<string, unknown>>
  sources?: Array<Record<string, unknown>>
  errorOn?: string
}) {
  const from = jest.fn((table: string) => {
    const fail = table === tables.errorOn
    const dataFor = () => {
      switch (table) {
        case "petroleum_products":
          return tables.products ?? []
        case "petroleum_price_components":
          return tables.components ?? []
        case "petroleum_pricing_windows":
          return tables.windows ?? []
        case "petroleum_pricing_window_products":
          return tables.windowProducts ?? []
        case "petroleum_reference_sources":
          return tables.sources ?? []
        default:
          return []
      }
    }
    const result = {
      data: fail ? null : dataFor(),
      error: fail ? { message: `boom on ${table}` } : null,
    }
    // petroleum_pricing_window_products is awaited directly after select();
    // the other tables are chained through .order().
    if (table === "petroleum_pricing_window_products") {
      return { select: jest.fn().mockResolvedValue(result) }
    }
    return {
      select: jest.fn().mockReturnThis(),
      order: jest.fn().mockResolvedValue(result),
    }
  })
  return { from }
}

describe("loadPetroleumReferenceData", () => {
  it("returns clearly-empty lists when no reference data has been configured", async () => {
    const supabase = createMockSupabase({})
    const snapshot = await loadPetroleumReferenceData(supabase as never)
    expect(snapshot).toEqual({
      products: [],
      components: [],
      pricingWindows: [],
      sources: [],
    })
  })

  it("loads products, components, windows and sources with resolved product applicability", async () => {
    const supabase = createMockSupabase({
      products: [
        { id: PETROL, code: "PETROL", name: "Petrol", unit: "litres", is_active: true, source_id: SOURCE },
        { id: LPG, code: "LPG", name: "LPG", unit: "kilograms", is_active: true, source_id: SOURCE },
      ],
      components: [
        { id: "c1", code: "SPT", name: "Special Petroleum Tax", classification: "statutory_tax", source_id: SOURCE },
      ],
      windows: [
        {
          id: WINDOW,
          window_code: "2026-01-A",
          start_date: "2026-01-01",
          end_date: "2026-01-15",
          publication_reference: null,
          notes: null,
          source_id: SOURCE,
          applicability: "specific_products",
          superseded_by_window_id: null,
          superseded_at: null,
        },
      ],
      windowProducts: [
        { window_id: WINDOW, product_id: PETROL },
        { window_id: WINDOW, product_id: LPG },
      ],
      sources: [
        { id: SOURCE, issuing_authority: "NPA", document_title: "Pricing January 2026", version_label: "1" },
      ],
    })

    const snapshot = await loadPetroleumReferenceData(supabase as never)
    expect(snapshot.products).toHaveLength(2)
    expect(snapshot.components).toHaveLength(1)
    expect(snapshot.pricingWindows).toHaveLength(1)
    expect(snapshot.pricingWindows[0].product_ids).toEqual([LPG, PETROL].sort())
    expect(snapshot.sources).toHaveLength(1)
  })

  it("skips applicability rows that no longer resolve to a catalogue product", async () => {
    const supabase = createMockSupabase({
      products: [{ id: PETROL, code: "PETROL", name: "Petrol", unit: "litres", is_active: true, source_id: SOURCE }],
      windows: [{ id: WINDOW, window_code: "2026-01-A", start_date: "2026-01-01", end_date: "2026-01-15", source_id: SOURCE }],
      windowProducts: [
        { window_id: WINDOW, product_id: PETROL },
        { window_id: WINDOW, product_id: "99999999-9999-4999-8999-999999999999" },
      ],
    })
    const snapshot = await loadPetroleumReferenceData(supabase as never)
    expect(snapshot.pricingWindows[0].product_ids).toEqual([PETROL])
  })

  it("keeps superseded sources available after a later version is added", async () => {
    const original = { id: SOURCE, issuing_authority: "NPA", document_title: "Original", version_label: "1", supersedes_source_id: null }
    const revised = { id: "55555555-5555-4555-8555-555555555555", issuing_authority: "NPA", document_title: "Revised", version_label: "2", supersedes_source_id: SOURCE }
    const supabase = createMockSupabase({ sources: [revised, original] })
    const snapshot = await loadPetroleumReferenceData(supabase as never)
    expect(snapshot.sources).toHaveLength(2)
    expect(snapshot.sources.map((s) => s.version_label)).toContain("1")
    expect(snapshot.sources.find((s) => s.version_label === "2")?.supersedes_source_id).toBe(SOURCE)
  })

  it("throws on query errors instead of silently returning empty data", async () => {
    const supabase = createMockSupabase({ errorOn: "petroleum_products" })
    await expect(loadPetroleumReferenceData(supabase as never)).rejects.toThrow(
      /failed to load petroleum reference data/i
    )
  })
})
