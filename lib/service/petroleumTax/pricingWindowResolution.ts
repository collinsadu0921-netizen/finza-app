/**
 * Deterministic NPA pricing-window resolution (Stage 02 correction).
 *
 * Where a general (all_products) window and a product-specific window overlap,
 * the product-specific window is the applicable exception for its products —
 * it takes precedence over the general window. Superseded windows never apply.
 *
 * The database constraints make this resolution unambiguous:
 * - at most one CURRENT general window can cover any date (windows EXCLUDE);
 * - at most one CURRENT specific window can cover any (product, date)
 *   (applicability EXCLUDE).
 *
 * Windows are regulatory references only. Fuel selling prices are set
 * independently by the OMC — nothing here prices, calculates or deploys.
 */

import type { PetroleumReferencePricingWindow } from "./referenceDataLoader"

export type PetroleumPricingWindowResolution = {
  /** The single applicable window, or null when none covers the product/date. */
  applicable: PetroleumReferencePricingWindow | null
  /**
   * The current general window the applicable specific window overrides for
   * this product/date, when such a general window exists.
   */
  overriddenGeneralWindowId: string | null
}

function coversDate(window: PetroleumReferencePricingWindow, onDate: string): boolean {
  return window.start_date <= onDate && onDate <= window.end_date
}

export function resolveApplicablePetroleumPricingWindow(
  windows: PetroleumReferencePricingWindow[],
  productId: string,
  onDate: string
): PetroleumPricingWindowResolution {
  const current = windows.filter(
    (w) => w.superseded_by_window_id == null && coversDate(w, onDate)
  )

  const general = current.find((w) => w.applicability === "all_products") ?? null
  const specific = current.find(
    (w) => w.applicability === "specific_products" && w.product_ids.includes(productId)
  )

  if (specific) {
    return {
      applicable: specific,
      overriddenGeneralWindowId: general?.id ?? null,
    }
  }
  return { applicable: general, overriddenGeneralWindowId: null }
}
