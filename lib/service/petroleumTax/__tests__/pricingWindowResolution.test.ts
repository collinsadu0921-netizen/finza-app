/**
 * Deterministic pricing-window resolution (Stage 02 correction).
 *
 * Where a general and a product-specific window overlap, the specific window
 * is the applicable exception for its products — precedence is deterministic.
 * Superseded windows never apply. Nothing here prices or calculates.
 */

import { describe, it, expect } from "@jest/globals"
import { resolveApplicablePetroleumPricingWindow } from "../pricingWindowResolution"
import type { PetroleumReferencePricingWindow } from "../referenceDataLoader"

const GENERAL: PetroleumReferencePricingWindow = {
  id: "w-general",
  window_code: "2026-01-A",
  start_date: "2026-01-01",
  end_date: "2026-01-15",
  publication_reference: null,
  notes: null,
  source_id: "s1",
  applicability: "all_products",
  superseded_by_window_id: null,
  superseded_at: null,
  product_ids: [],
}

const LPG_EXCEPTION: PetroleumReferencePricingWindow = {
  id: "w-lpg",
  window_code: "2026-01-LPG-EX",
  start_date: "2026-01-08",
  end_date: "2026-01-15",
  publication_reference: null,
  notes: null,
  source_id: "s1",
  applicability: "specific_products",
  superseded_by_window_id: null,
  superseded_at: null,
  product_ids: ["lpg-id"],
}

const SUPERSEDED_LPG: PetroleumReferencePricingWindow = {
  ...LPG_EXCEPTION,
  id: "w-lpg-old",
  superseded_by_window_id: "w-lpg-new",
  superseded_at: "2026-01-07T00:00:00Z",
}

describe("resolveApplicablePetroleumPricingWindow", () => {
  it("prefers the product-specific window over the general window it overlaps", () => {
    const result = resolveApplicablePetroleumPricingWindow(
      [GENERAL, LPG_EXCEPTION],
      "lpg-id",
      "2026-01-10"
    )
    expect(result.applicable?.id).toBe("w-lpg")
    expect(result.overriddenGeneralWindowId).toBe("w-general")
  })

  it("applies the general window for products without a specific exception", () => {
    const result = resolveApplicablePetroleumPricingWindow(
      [GENERAL, LPG_EXCEPTION],
      "diesel-id",
      "2026-01-10"
    )
    expect(result.applicable?.id).toBe("w-general")
    expect(result.overriddenGeneralWindowId).toBeNull()
  })

  it("applies the general window on dates outside the specific exception", () => {
    const result = resolveApplicablePetroleumPricingWindow(
      [GENERAL, LPG_EXCEPTION],
      "lpg-id",
      "2026-01-05"
    )
    expect(result.applicable?.id).toBe("w-general")
    expect(result.overriddenGeneralWindowId).toBeNull()
  })

  it("never applies superseded windows (history retained but inactive)", () => {
    const result = resolveApplicablePetroleumPricingWindow(
      [GENERAL, SUPERSEDED_LPG],
      "lpg-id",
      "2026-01-10"
    )
    expect(result.applicable?.id).toBe("w-general")
  })

  it("returns null when no current window covers the product/date", () => {
    const result = resolveApplicablePetroleumPricingWindow(
      [GENERAL, LPG_EXCEPTION],
      "lpg-id",
      "2026-02-01"
    )
    expect(result.applicable).toBeNull()
    expect(result.overriddenGeneralWindowId).toBeNull()
  })
})
