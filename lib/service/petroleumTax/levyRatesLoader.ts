/**
 * Server-side loader for the Levy Rates view.
 *
 * Runs under the ordinary (RLS-scoped) server client, so signed-in users see
 * APPROVED levy rates and SUPERSEDED history for their own business plus the
 * platform baseline. Drafts and pending reviews are loaded through the
 * business-authorized API instead.
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import {
  PETROLEUM_LEVY_CODES,
  buildLevyRatesCatalogue,
  type LevyRatesCatalogue,
} from "./levyRatesView"

export async function loadPetroleumLevyRatesCatalogue(
  supabase: SupabaseClient,
  businessId: string
): Promise<LevyRatesCatalogue> {
  const scope = `business_id.is.null,business_id.eq.${businessId}`
  const [productsRes, componentsRes, sourcesRes, rulesRes, applicabilityRes] = await Promise.all([
    supabase
      .from("petroleum_products")
      .select("id, code, name, unit, is_active")
      .eq("is_active", true)
      .order("code"),
    supabase
      .from("petroleum_price_components")
      .select("id, code, name, classification")
      .in("code", [...PETROLEUM_LEVY_CODES])
      .order("code"),
    supabase
      .from("petroleum_reference_sources")
      .select("id, issuing_authority, document_title, version_label")
      .order("created_at", { ascending: false }),
    supabase
      .from("petroleum_tax_rules")
      .select(
        `id, business_id, component_id, product_id, source_id, version, calculation_basis,
         basis_unit, rate_percent, fixed_amount, currency_code,
         effective_start_date, effective_end_date, legal_confirmation_required,
         accounting_review_required, status, created_by, submitted_by, approved_by,
         created_at, submitted_at, approved_at, superseded_by_rule_id`
      )
      .or(scope)
      .order("effective_start_date", { ascending: false }),
    supabase
      .from("petroleum_product_levy_applicability")
      .select(
        `id, business_id, product_id, component_id, source_id, version,
         effective_start_date, effective_end_date, applicability, legal_position,
         status, notes, created_by, submitted_by, approved_by,
         created_at, submitted_at, approved_at, superseded_by_applicability_id`
      )
      .or(scope)
      .order("effective_start_date", { ascending: false }),
  ])

  const failure =
    productsRes.error ??
    componentsRes.error ??
    sourcesRes.error ??
    rulesRes.error ??
    applicabilityRes.error
  if (failure) throw failure

  return buildLevyRatesCatalogue({
    products: (productsRes.data ?? []) as any[],
    components: (componentsRes.data ?? []) as any[],
    sources: (sourcesRes.data ?? []) as any[],
    rules: (rulesRes.data ?? []) as any[],
    applicability: (applicabilityRes.data ?? []) as any[],
  })
}
