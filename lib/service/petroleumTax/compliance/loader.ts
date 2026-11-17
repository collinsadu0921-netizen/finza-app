/**
 * Server-side loaders for the Stage 08 Tax Compliance area.
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import type {
  GslConfig,
  GslPayment,
  GslWorkpaper,
  VatApportionmentConfig,
  VatInputAllocation,
  VatProductClassification,
  VatSupplyOverride,
  VatTurnoverBase,
  VatWorkpaper,
} from "./types"

export type ComplianceProduct = { id: string; code: string; name: string; unit: string }
export type ComplianceBatch = {
  id: string
  external_batch_id: string
  business_date: string
  status: string
}

export type ComplianceDataset = {
  productClassifications: VatProductClassification[]
  supplyOverrides: VatSupplyOverride[]
  inputAllocations: VatInputAllocation[]
  turnoverBases: VatTurnoverBase[]
  apportionmentConfigs: VatApportionmentConfig[]
  vatWorkpapers: VatWorkpaper[]
  gslConfigs: GslConfig[]
  gslPayments: GslPayment[]
  gslWorkpapers: GslWorkpaper[]
  products: ComplianceProduct[]
  batches: ComplianceBatch[]
}

export async function loadComplianceDataset(
  supabase: SupabaseClient,
  businessId: string
): Promise<ComplianceDataset> {
  const [
    classifications,
    overrides,
    allocations,
    turnover,
    apportionment,
    vatWorkpapers,
    gslConfigs,
    gslPayments,
    gslWorkpapers,
    products,
    batches,
  ] = await Promise.all([
    supabase.from("petroleum_vat_product_classifications").select("*").eq("business_id", businessId).order("version", { ascending: false }),
    supabase.from("petroleum_vat_supply_overrides").select("*").eq("business_id", businessId),
    supabase.from("petroleum_vat_input_allocations").select("*").eq("business_id", businessId).order("created_at", { ascending: false }).limit(500),
    supabase.from("petroleum_vat_turnover_bases").select("*").eq("business_id", businessId).order("created_at", { ascending: false }).limit(200),
    supabase.from("petroleum_vat_apportionment_configs").select("*").eq("business_id", businessId).order("version", { ascending: false }),
    supabase.from("petroleum_vat_workpapers").select("*").eq("business_id", businessId).order("created_at", { ascending: false }).limit(200),
    supabase.from("petroleum_gsl_configs").select("*").eq("business_id", businessId).order("version", { ascending: false }),
    supabase.from("petroleum_gsl_payments").select("*").eq("business_id", businessId).order("payment_date", { ascending: false }).limit(500),
    supabase.from("petroleum_gsl_workpapers").select("*").eq("business_id", businessId).order("created_at", { ascending: false }).limit(200),
    supabase.from("petroleum_products").select("id, code, name, unit").eq("is_active", true).order("code"),
    supabase.from("petroleum_sales_batches").select("id, external_batch_id, business_date, status").eq("business_id", businessId).order("business_date", { ascending: false }).limit(200),
  ])

  return {
    productClassifications: (classifications.data ?? []) as VatProductClassification[],
    supplyOverrides: (overrides.data ?? []) as VatSupplyOverride[],
    inputAllocations: (allocations.data ?? []) as VatInputAllocation[],
    turnoverBases: (turnover.data ?? []) as VatTurnoverBase[],
    apportionmentConfigs: (apportionment.data ?? []) as VatApportionmentConfig[],
    vatWorkpapers: (vatWorkpapers.data ?? []) as VatWorkpaper[],
    gslConfigs: (gslConfigs.data ?? []) as GslConfig[],
    gslPayments: (gslPayments.data ?? []) as GslPayment[],
    gslWorkpapers: (gslWorkpapers.data ?? []) as GslWorkpaper[],
    products: (products.data ?? []) as ComplianceProduct[],
    batches: (batches.data ?? []) as ComplianceBatch[],
  }
}
