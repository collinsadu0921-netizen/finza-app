/**
 * Petroleum Tax module availability (Stage 01 foundation).
 *
 * Availability is tenant-scoped: a row in `petroleum_tax_module_settings` with
 * enabled = true means the module is available for that business. No row (the
 * default for every existing business) or enabled = false means disabled.
 *
 * Availability is NOT authorization to post: enabling the module grants access
 * to the module surface only. Petroleum tax calculations and postings arrive in
 * later stages and will reuse the existing accounting infrastructure.
 */

import type { SupabaseClient } from "@supabase/supabase-js"

export const PETROLEUM_TAX_MODULE_SETTINGS_TABLE = "petroleum_tax_module_settings"

/**
 * True only when the module has been explicitly enabled for this business.
 * Fails closed: any error or missing row resolves to disabled.
 */
export async function isPetroleumTaxModuleEnabled(
  supabase: SupabaseClient,
  businessId: string
): Promise<boolean> {
  const { data } = await supabase
    .from(PETROLEUM_TAX_MODULE_SETTINGS_TABLE)
    .select("enabled")
    .eq("business_id", businessId)
    .maybeSingle()
  return data?.enabled === true
}
