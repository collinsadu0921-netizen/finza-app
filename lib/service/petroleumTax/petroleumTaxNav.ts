/**
 * Petroleum Tax sidebar navigation (Stage 01 foundation).
 *
 * The nav item is only offered when the module is enabled for the active
 * Service business. Nav visibility is cosmetic and fail-closed: the page and
 * API re-check availability server-side.
 */

import { buildServiceRoute } from "@/lib/service/routes"
import type { ServiceSubscriptionTier } from "@/lib/serviceWorkspace/subscriptionTiers"

export const PETROLEUM_TAX_ROUTE_PATH = "/service/petroleum-tax"

export const PETROLEUM_TAX_MIN_TIER: ServiceSubscriptionTier = "business"

export type PetroleumTaxNavItem = {
  label: string
  route: string
  minTier: ServiceSubscriptionTier
}

export function petroleumTaxNavItem(businessId?: string | null): PetroleumTaxNavItem {
  return {
    label: "Petroleum Tax",
    route: buildServiceRoute(PETROLEUM_TAX_ROUTE_PATH, businessId ?? undefined),
    minTier: PETROLEUM_TAX_MIN_TIER,
  }
}
