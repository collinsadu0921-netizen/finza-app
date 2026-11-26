/**
 * Customer Invoice ↔ Petroleum Tax adapter (Stage 14).
 *
 * Reuses the existing approved petroleum configuration and the same pure
 * calculation builder used by Supplier Bills. Customer invoices treat the
 * levies as INCLUDED in the OMC's commercial selling price: the breakdown is
 * disclosure only and never changes the invoice total, tax_lines, revenue, AR
 * or any statutory payable.
 *
 * Separate customer charging is deliberately not enabled. No approved policy
 * currently establishes it, and creating another statutory payable would risk
 * double counting with the petroleum batch posting.
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import {
  buildPetroleumLevyResult,
  isPetroleumLevyResolved,
  type PetroleumLevyResult,
} from "@/lib/bills/petroleumLevy"
import { loadCalculationConfiguration } from "@/lib/service/petroleumTax/calculation/resolveConfiguration"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import { isGhanaPetroleumVatExempt } from "@/lib/tax/petroleumVat"

export type InvoicePetroleumLineInput = {
  productId: string
  quantity: string | number
  transactionDate: string
  lineTotal?: string | number | null
}

export type InvoicePetroleumFailure = {
  ok: false
  status: number
  code:
    | "MODULE_DISABLED"
    | "PRODUCT_NOT_MAPPED"
    | "INVALID_QUANTITY"
    | "INVALID_DATE"
    | "TREATMENT_UNVERIFIED"
    | "CONFIG_UNAVAILABLE"
  error: string
}

export type InvoicePetroleumSuccess = {
  ok: true
  value: PetroleumLevyResult
}

export type InvoicePetroleumOutcome = InvoicePetroleumSuccess | InvoicePetroleumFailure

const DECIMAL = /^\d+(?:\.\d+)?$/
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

function fail(
  code: InvoicePetroleumFailure["code"],
  error: string,
  status = 422
): InvoicePetroleumFailure {
  return { ok: false, status, code, error }
}

export { isPetroleumLevyResolved }

export function toInvoicePetroleumItemColumns(
  result: PetroleumLevyResult
): Record<string, unknown> {
  return {
    petroleum_product_id: result.product_id,
    petroleum_product_code: result.product_code,
    petroleum_unit: result.unit,
    petroleum_quantity: result.quantity,
    petroleum_transaction_date: result.transaction_date,
    petroleum_charge_treatment: "included",
    petroleum_calculation_status: result.status,
    petroleum_vat_treatment: isGhanaPetroleumVatExempt(
      { code: result.product_code, name: result.product_name },
      result.transaction_date
    )
      ? "exempt"
      : "taxable",
    petroleum_levies: result.components,
    petroleum_calculated_total: result.calculated_total,
    petroleum_payable_levy_total: null,
    petroleum_config_fingerprint: result.config_fingerprint,
    petroleum_calculated_at: new Date().toISOString(),
    petroleum_calculation_version: 1,
  }
}

export function toDocumentPetroleumDisclosure(result: PetroleumLevyResult) {
  return {
    product_code: result.product_code,
    product_name: result.product_name,
    unit: result.unit,
    quantity: Number(result.quantity),
    treatment: "included" as const,
    levies: result.components.map((component) => ({
      component_code: component.component_code,
      component_name: component.component_name,
      fixed_amount: component.fixed_amount,
      rate_percent: component.rate_percent,
      basis_unit: component.basis_unit,
      calculated_amount: component.calculated_amount,
      status: component.status,
    })),
    calculated_total:
      result.calculated_total != null ? Number(result.calculated_total) : null,
  }
}

export async function calculateInvoicePetroleumLine(
  supabase: SupabaseClient,
  businessId: string,
  input: InvoicePetroleumLineInput
): Promise<InvoicePetroleumOutcome> {
  const productId = String(input.productId ?? "").trim()
  if (!productId) return fail("PRODUCT_NOT_MAPPED", "Petroleum product is required", 400)

  const transactionDate = String(input.transactionDate ?? "").trim()
  if (!ISO_DATE.test(transactionDate) || Number.isNaN(Date.parse(transactionDate))) {
    return fail("INVALID_DATE", "A valid transaction date is required", 400)
  }

  const rawQuantity =
    typeof input.quantity === "number" ? String(input.quantity) : String(input.quantity ?? "").trim()
  if (!DECIMAL.test(rawQuantity) || Number(rawQuantity) <= 0) {
    return fail("INVALID_QUANTITY", "Quantity must be greater than zero", 400)
  }
  const quantity = rawQuantity.includes(".")
    ? rawQuantity
    : `${rawQuantity}.000000`

  const enabled = await isPetroleumTaxModuleEnabled(supabase, businessId)
  if (!enabled) {
    return fail("MODULE_DISABLED", "Petroleum Tax module is not enabled for this business", 403)
  }

  const { data: mapping } = await supabase
    .from("petroleum_product_omc_mappings")
    .select("product_id, is_active")
    .eq("business_id", businessId)
    .eq("product_id", productId)
    .eq("is_active", true)
    .maybeSingle()
  if (!mapping) {
    return fail("PRODUCT_NOT_MAPPED", "Petroleum product is not mapped for this business", 422)
  }

  const { data: product, error: productError } = await supabase
    .from("petroleum_products")
    .select("id, code, name, unit, is_active")
    .eq("id", productId)
    .maybeSingle()
  if (productError || !product || product.is_active !== true) {
    return fail("PRODUCT_NOT_MAPPED", "Petroleum product is not active in the catalogue", 422)
  }

  let config
  try {
    config = await loadCalculationConfiguration(
      supabase,
      businessId,
      [product.id as string],
      transactionDate,
      null
    )
  } catch {
    return fail(
      "CONFIG_UNAVAILABLE",
      "Approved petroleum configuration could not be loaded; the invoice line was not verified",
      503
    )
  }

  const lineTotalRaw =
    input.lineTotal == null
      ? null
      : typeof input.lineTotal === "number"
        ? String(input.lineTotal)
        : String(input.lineTotal).trim()
  const lineTotal =
    lineTotalRaw && DECIMAL.test(lineTotalRaw) ? lineTotalRaw : null

  return {
    ok: true,
    value: buildPetroleumLevyResult({
      businessId,
      product: {
        id: product.id as string,
        code: product.code as string,
        name: product.name as string,
        unit: product.unit as string,
      },
      quantity,
      transactionDate,
      treatment: "included",
      lineTotal,
      supplierAmounts: [],
      sourceSystem: "customer_invoice",
      config,
    }),
  }
}
