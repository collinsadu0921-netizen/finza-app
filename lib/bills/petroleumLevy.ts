/**
 * Supplier Bill ↔ Petroleum Tax adapter (Stage 13).
 *
 * A purchase line is translated into the same in-memory batch shape used by
 * the existing Petroleum Tax engine, and the approved configuration is loaded
 * through the existing resolver. Nothing here re-implements a rate, a levy or
 * a rounding rule.
 *
 * The calculated breakdown is evidence for reconciliation. It is never added
 * to the supplier bill total and never creates a statutory payable: the bill
 * remains the supplier's invoice and the existing post_bill_to_ledger workflow
 * is untouched.
 */

import { createHash } from "node:crypto"
import type { SupabaseClient } from "@supabase/supabase-js"
import {
  addDecimalStrings,
  normalizeDecimal,
  subtractDecimalStrings,
} from "@/lib/service/petroleumTax/decimal"
import { calculateBatchComponents } from "@/lib/service/petroleumTax/calculation/calculateBatch"
import {
  loadCalculationConfiguration,
  selectApplicableApplicability,
} from "@/lib/service/petroleumTax/calculation/resolveConfiguration"
import type {
  CalculationBatchView,
  CalculationStatus,
  LevyApplicabilityStatus,
} from "@/lib/service/petroleumTax/calculation/types"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import {
  resolvePetroleumVatClassification,
  type PetroleumVatClassification,
} from "@/lib/tax/petroleumVatClassification"

export type PetroleumLevyTreatment = "included" | "separate"

export type SupplierReportedLevyAmount = {
  component_code: string
  amount: string | number
}

export type PetroleumBillLineInput = {
  productId: string
  quantity: string | number
  transactionDate: string
  treatment: PetroleumLevyTreatment
  supplierAmounts?: SupplierReportedLevyAmount[] | null
  /** Supplier's all-in line amount, used only for a separate-charge sanity check. */
  lineTotal?: string | number | null
}

export type PetroleumLevyComponentRecord = {
  component_code: string
  component_name: string
  classification: string
  applicability_status: LevyApplicabilityStatus | null
  applicability_id: string | null
  rule_id: string | null
  rule_version: number | null
  calculation_basis: string | null
  basis_unit: string | null
  fixed_amount: string | null
  rate_percent: string | null
  quantity: string
  unit: string
  calculated_amount: string | null
  supplier_reported_amount: string | null
  difference: string | null
  status: CalculationStatus
  issues: string[]
  source_reference: string | null
}

export type PetroleumLevyResultStatus = CalculationStatus | "reconciliation_required"

export type PetroleumLevyResult = {
  product_id: string
  product_code: string
  product_name: string
  unit: string
  quantity: string
  transaction_date: string
  treatment: PetroleumLevyTreatment
  status: PetroleumLevyResultStatus
  components: PetroleumLevyComponentRecord[]
  calculated_total: string | null
  supplier_reported_total: string | null
  difference_total: string | null
  /** Amount added once to the payable for a separately charged line. */
  payable_levy_total: string | null
  /** Every applicable levy has a supplier-reported amount (separate lines). */
  supplier_amounts_complete: boolean
  issues: string[]
  config_fingerprint: string
}

export type PetroleumLevyFailure = {
  ok: false
  status: number
  code:
    | "MODULE_DISABLED"
    | "PRODUCT_NOT_MAPPED"
    | "INVALID_QUANTITY"
    | "INVALID_DATE"
    | "INVALID_TREATMENT"
    | "INVALID_SUPPLIER_AMOUNT"
    | "CONFIG_UNAVAILABLE"
    | "VAT_CLASSIFICATION_UNRESOLVED"
    | "VAT_CLASSIFICATION_CONFLICT"
    | "VAT_CLASSIFICATION_UNAVAILABLE"
  error: string
}

export type PetroleumLevySuccess = {
  ok: true
  value: PetroleumLevyResult
  vat: PetroleumVatClassification
}

export type PetroleumLevyOutcome = PetroleumLevySuccess | PetroleumLevyFailure

const DECIMAL = /^\d+(?:\.\d+)?$/
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

function fail(
  code: PetroleumLevyFailure["code"],
  error: string,
  status = 422
): PetroleumLevyFailure {
  return { ok: false, status, code, error }
}

export function isPetroleumLevyResolved(status: string | null | undefined): boolean {
  return status === "ready" || status === "discrepancy"
}

function normalizeQuantity(value: string | number): string | null {
  const raw = typeof value === "number" ? String(value) : String(value ?? "").trim()
  if (!DECIMAL.test(raw)) return null
  const normalized = normalizeDecimal(raw, 6)
  if (Number(normalized) <= 0) return null
  return normalized
}

function normaliseSupplierAmounts(
  values: SupplierReportedLevyAmount[] | null | undefined
):
  | { ok: true; value: Array<{ component_code: string; amount: string }> }
  | { ok: false } {
  if (!values || values.length === 0) return { ok: true, value: [] }
  const seen = new Set<string>()
  const out: Array<{ component_code: string; amount: string }> = []
  for (const entry of values) {
    const code = String(entry?.component_code ?? "").trim().toUpperCase()
    const raw =
      typeof entry?.amount === "number"
        ? String(entry.amount)
        : String(entry?.amount ?? "").trim()
    if (!code || !DECIMAL.test(raw)) return { ok: false }
    if (seen.has(code)) return { ok: false }
    seen.add(code)
    out.push({ component_code: code, amount: normalizeDecimal(raw, 2) })
  }
  return { ok: true, value: out }
}

/**
 * Pure mapping from a product + approved configuration to the persisted
 * bill-line breakdown. Exported for tests and reuse.
 */
export function buildPetroleumLevyResult(params: {
  businessId: string
  product: { id: string; code: string; name: string; unit: string }
  quantity: string
  transactionDate: string
  treatment: PetroleumLevyTreatment
  lineTotal?: string | null
  supplierAmounts?: Array<{ component_code: string; amount: string }>
  sourceSystem?: string
  config: Awaited<ReturnType<typeof loadCalculationConfiguration>>
}): PetroleumLevyResult {
  const { businessId, product, quantity, transactionDate, treatment, config } = params
  const supplierAmounts = params.supplierAmounts ?? []
  const sourceSystem = params.sourceSystem ?? "supplier_bill"
  const lineTotal =
    params.lineTotal && DECIMAL.test(params.lineTotal)
      ? normalizeDecimal(params.lineTotal, 2)
      : "0.00"

  const batch: CalculationBatchView = {
    id: `${sourceSystem}-${product.id}-${transactionDate}`,
    business_id: businessId,
    business_date: transactionDate,
    source_system: sourceSystem,
    external_batch_id: `${sourceSystem}-${product.id}-${transactionDate}`,
    external_version: 1,
    currency_code: "GHS",
    status: "accepted",
    correction_of_batch_id: null,
    superseded_by_batch_id: null,
    npa_pricing_window_id: null,
    lines: [
      {
        id: "supplier-bill-line",
        line_no: 1,
        product_id: product.id,
        product_code: product.code,
        product_name: product.name,
        unit: product.unit,
        quantity,
        gross_sales: lineTotal,
        discounts: "0.00",
        refunds: "0.00",
        net_sales: lineTotal,
        transaction_classification: "purchase",
        component_amounts: supplierAmounts.length > 0 ? supplierAmounts : null,
      },
    ],
  }

  const calculation = calculateBatchComponents(batch, config)
  const line = calculation.lines[0]

  const applicable = selectApplicableApplicability(
    config.applicabilityByProduct.get(product.id) ?? [],
    product.id,
    transactionDate
  )
  const applicabilityByComponent = new Map(applicable.map((row) => [row.component_id, row]))
  const componentIdByCode = new Map(
    config.components.map((component) => [component.code.toUpperCase(), component.id])
  )

  const components: PetroleumLevyComponentRecord[] = line.components.map((component) => {
    const componentId = componentIdByCode.get(component.component_code.toUpperCase()) ?? null
    const applicability = componentId ? applicabilityByComponent.get(componentId) ?? null : null
    return {
      component_code: component.component_code,
      component_name: component.component_name,
      classification: component.classification,
      applicability_status: applicability?.applicability ?? null,
      applicability_id: applicability?.id ?? null,
      rule_id: component.rule?.id ?? null,
      rule_version: component.rule?.version ?? null,
      calculation_basis: component.rule?.calculation_basis ?? null,
      basis_unit: component.rule?.basis_unit ?? null,
      fixed_amount: component.rule?.fixed_amount ?? null,
      rate_percent: component.rule?.rate_percent ?? null,
      quantity: component.quantity,
      unit: component.unit,
      calculated_amount: component.calculated_amount,
      supplier_reported_amount: component.reported_amount,
      difference: component.difference,
      status: component.status,
      issues: component.issues,
      source_reference: component.rule?.source?.document_title ?? null,
    }
  })

  const issues = [...(line.issues ?? []), ...components.flatMap((component) => component.issues)]
  const calculatedAmounts = components
    .map((component) => component.calculated_amount)
    .filter((amount): amount is string => amount != null)
  const calculatedTotal =
    calculatedAmounts.length > 0
      ? addDecimalStrings(calculatedAmounts, 2)
      : line.status === "ready"
        ? "0.00"
        : null

  const reportedAmounts = components
    .map((component) => component.supplier_reported_amount)
    .filter((amount): amount is string => amount != null)
  const reportedTotal =
    reportedAmounts.length > 0 ? addDecimalStrings(reportedAmounts, 2) : null

  const differenceTotal =
    calculatedTotal != null && reportedTotal != null
      ? subtractDecimalStrings(calculatedTotal, reportedTotal, 2)
      : null

  let status: PetroleumLevyResultStatus = line.status
  const requiresSupplierAmounts = treatment === "separate"
  const reconciliationComponents = components.filter(
    (component) => component.calculated_amount != null
  )
  const supplierAmountsComplete = requiresSupplierAmounts
    ? reconciliationComponents.every(
        (component) => component.supplier_reported_amount != null
      )
    : true

  if (
    (status === "ready" || status === "discrepancy") &&
    requiresSupplierAmounts &&
    !supplierAmountsComplete
  ) {
    status = "reconciliation_required"
    issues.push(
      "Separately charged levies require the supplier-reported amount for every levy before the bill can be finalized."
    )
  }

  if (
    treatment === "separate" &&
    calculatedTotal != null &&
    calculatedTotal !== "0.00" &&
    lineTotal !== "0.00" &&
    Number(calculatedTotal) > Number(lineTotal)
  ) {
    issues.push(
      `The supplier line total (${lineTotal}) is lower than the separately charged levies (${calculatedTotal}); enter the supplier's all-in line amount.`
    )
    if (status === "ready") status = "discrepancy"
  }

  // A separately charged line adds the supplier's confirmed levy total once.
  // Without supplier confirmation the expected amount is shown but the line
  // remains unresolved and cannot be finalized.
  const payableLevyTotal = requiresSupplierAmounts
    ? supplierAmountsComplete
      ? reportedTotal
      : calculatedTotal
    : null

  const resolved = isPetroleumLevyResolved(status)
  const exposedCalculatedTotal = resolved ? calculatedTotal : null
  const exposedDifferenceTotal = resolved ? differenceTotal : null

  const fingerprintPayload = components.map((component) => ({
    code: component.component_code,
    applicability: component.applicability_id,
    status: component.status,
    rule: component.rule_id,
    version: component.rule_version,
    fixed: component.fixed_amount,
    percent: component.rate_percent,
    calculated: component.calculated_amount,
  }))
  const config_fingerprint = createHash("sha256")
    .update(JSON.stringify(fingerprintPayload))
    .digest("hex")

  return {
    product_id: product.id,
    product_code: product.code,
    product_name: product.name,
    unit: product.unit,
    quantity,
    transaction_date: transactionDate,
    treatment,
    status,
    components,
    calculated_total: exposedCalculatedTotal,
    supplier_reported_total: reportedTotal,
    difference_total: exposedDifferenceTotal,
    payable_levy_total: status === "reconciliation_required" ? payableLevyTotal : resolved ? payableLevyTotal : null,
    supplier_amounts_complete: supplierAmountsComplete,
    issues,
    config_fingerprint,
  }
}

/**
 * Persistence shape for bill_items. All values here are server-derived; no
 * client-supplied rate, status or amount is copied through.
 */
export function toPetroleumBillItemColumns(
  result: PetroleumLevyResult,
  vat: PetroleumVatClassification,
  options: {
    pricingBasisVersion?: 1 | 2
    statusOverride?: PetroleumLevyResultStatus
  } = {}
): Record<string, unknown> {
  return {
    petroleum_product_id: result.product_id,
    petroleum_product_code: result.product_code,
    petroleum_unit: result.unit,
    petroleum_quantity: result.quantity,
    petroleum_transaction_date: result.transaction_date,
    petroleum_levy_treatment: result.treatment,
    petroleum_calculation_status: options.statusOverride ?? result.status,
    petroleum_vat_treatment: vat.treatment,
    petroleum_vat_classification_id: vat.id,
    petroleum_vat_classification_version: vat.version,
    petroleum_vat_legal_reference: vat.legalReference,
    petroleum_vat_effective_start: vat.effectiveStart,
    petroleum_vat_effective_end: vat.effectiveEnd,
    petroleum_levies: result.components,
    petroleum_calculated_total: result.calculated_total,
    petroleum_supplier_total: result.supplier_reported_total,
    petroleum_difference_total: result.difference_total,
    petroleum_payable_levy_total: result.payable_levy_total,
    petroleum_supplier_amounts_complete: result.supplier_amounts_complete,
    petroleum_pricing_basis_version: options.pricingBasisVersion ?? 2,
    petroleum_calculated_at: new Date().toISOString(),
    petroleum_config_fingerprint: result.config_fingerprint,
  }
}

/**
 * Loads the tenant mapping and approved configuration, then returns the levy
 * breakdown for one Supplier Bill line. Never trusts a client-supplied rate,
 * status, rule id or calculated amount.
 */
export async function calculateSupplierBillPetroleumLine(
  supabase: SupabaseClient,
  businessId: string,
  input: PetroleumBillLineInput
): Promise<PetroleumLevyOutcome> {
  const productId = String(input.productId ?? "").trim()
  if (!productId) return fail("PRODUCT_NOT_MAPPED", "Petroleum product is required", 400)

  const transactionDate = String(input.transactionDate ?? "").trim()
  if (!ISO_DATE.test(transactionDate) || Number.isNaN(Date.parse(transactionDate))) {
    return fail("INVALID_DATE", "A valid transaction date is required", 400)
  }

  if (input.treatment !== "included" && input.treatment !== "separate") {
    return fail("INVALID_TREATMENT", "Levy treatment must be included or separate", 400)
  }

  const quantity = normalizeQuantity(input.quantity)
  if (!quantity) return fail("INVALID_QUANTITY", "Quantity must be greater than zero", 400)

  const supplierAmounts = normaliseSupplierAmounts(input.supplierAmounts)
  if (!supplierAmounts.ok) {
    return fail(
      "INVALID_SUPPLIER_AMOUNT",
      "Supplier-reported levy amounts must be non-negative numbers, once per levy",
      400
    )
  }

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
      "Approved petroleum configuration could not be loaded; the bill line was not verified",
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
    lineTotalRaw && DECIMAL.test(lineTotalRaw) ? normalizeDecimal(lineTotalRaw, 2) : null

  const vat = await resolvePetroleumVatClassification(
    supabase,
    businessId,
    product.id as string,
    transactionDate
  )
  if (!vat.ok) return fail(vat.code, vat.error, 422)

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
      treatment: input.treatment,
      lineTotal,
      supplierAmounts: supplierAmounts.value,
      config,
    }),
    vat: vat.value,
  }
}
