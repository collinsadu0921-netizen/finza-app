/**
 * Supplier Bill ↔ petroleum financial inventory policy resolver (Stage 01).
 *
 * The operational stock and litres remain in the external OMC system. This
 * module only decides, from the tenant-approved effective-dated policy, whether
 * a petroleum purchase line is capitalised to Petroleum Inventory (1460) or
 * expensed, and which levy components are recoverable rather than inventory
 * cost.
 *
 * The client never supplies the accounting classification. The line flag only
 * expresses the user's intent ("fuel purchased for resale"); the approved
 * policy remains authoritative and can force expense or inventory.
 */

import type { SupabaseClient } from "@supabase/supabase-js"

export type PetroleumInventoryLevyComponent = {
  component_code: string
  calculated_amount: string | null
}

export type PetroleumInventoryPolicyEvidence = {
  policy_id: string
  policy_version: number
  component_id: string
  component_code: string
  supplier_cost_treatment: string | null
  recoverable_classification: string | null
  effective_start_date: string
  effective_end_date: string
}

export type PetroleumInventoryDecision = {
  inventory: boolean
  recoverable_levy_total: number
  non_recoverable_levy_total: number
  supplier_cost_treatment: string | null
  recoverable_classification: string | null
  policy_snapshot: PetroleumInventoryPolicyEvidence[]
  conflict: string | null
}

export type PetroleumInventoryDecisionResult =
  | { ok: true; value: PetroleumInventoryDecision }
  | { ok: false; code: string; error: string }

function amount(value: string | null | undefined): number {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : 0
}

/**
 * Resolves one petroleum Supplier Bill line.
 *
 * Policy rules:
 * - `supplier_cost_treatment = expense` forces expense.
 * - `inventory_cost` or `capitalise` forces petroleum inventory.
 * - Conflicts between expense and inventory policies block the line.
 * - `not_applicable` / no policy falls back to the user's resale flag.
 * - Levy components classified `recoverable` are moved to the levy receivable;
 *   `non_recoverable`, `partially_recoverable`, `not_applicable` and missing
 *   policies remain in inventory cost for Stage 01.
 */
export async function resolveBillLinePetroleumInventory(
  supabase: SupabaseClient,
  params: {
    businessId: string
    productId: string
    transactionDate: string
    levyComponents: PetroleumInventoryLevyComponent[]
    requestedInventory: boolean
  }
): Promise<PetroleumInventoryDecisionResult> {
  const componentCodes = Array.from(
    new Set(
      params.levyComponents
        .map((component) => String(component.component_code ?? "").trim())
        .filter(Boolean)
    )
  )

  let componentIdByCode = new Map<string, string>()
  if (componentCodes.length > 0) {
    const { data: components, error: componentError } = await supabase
      .from("petroleum_price_components")
      .select("id, code")
      .in("code", componentCodes)

    if (componentError) {
      return {
        ok: false,
        code: "PETROLEUM_INVENTORY_POLICY_UNAVAILABLE",
        error:
          "Petroleum levy component catalogue could not be loaded; the inventory treatment was not verified.",
      }
    }

    componentIdByCode = new Map(
      (Array.isArray(components) ? components : []).map((row: any) => [
        String(row.code),
        String(row.id),
      ])
    )
  }

  const { data: policies, error: policyError } = await supabase
    .from("petroleum_tax_business_policies")
    .select(
      "id, version, component_id, supplier_cost_treatment, recoverable_classification, effective_start_date, effective_end_date, status"
    )
    .eq("business_id", params.businessId)
    .eq("product_id", params.productId)
    .eq("status", "approved")
    .lte("effective_start_date", params.transactionDate)
    .gte("effective_end_date", params.transactionDate)
    .order("version", { ascending: false })

  if (policyError) {
    return {
      ok: false,
      code: "PETROLEUM_INVENTORY_POLICY_UNAVAILABLE",
      error:
        "Approved petroleum accounting policies could not be loaded; the inventory treatment was not verified.",
    }
  }

  const policyRows = (Array.isArray(policies) ? policies : []) as Array<
    Record<string, unknown>
  >

  // One approved policy per component/product/date. If more than one version is
  // somehow present, the highest version wins; conflicting treatments are
  // reported rather than guessed.
  const policyByComponentId = new Map<string, Record<string, unknown>>()
  for (const row of policyRows) {
    const componentId = String(row.component_id ?? "")
    if (!componentId) continue
    const existing = policyByComponentId.get(componentId)
    if (!existing || Number(row.version) > Number(existing.version)) {
      policyByComponentId.set(componentId, row)
    }
  }

  const treatments = new Set<string>()
  for (const row of policyByComponentId.values()) {
    const treatment = String(row.supplier_cost_treatment ?? "").trim()
    if (treatment) treatments.add(treatment)
  }

  const hasExpense = treatments.has("expense")
  const hasInventory = treatments.has("inventory_cost") || treatments.has("capitalise")

  if (hasExpense && hasInventory) {
    return {
      ok: false,
      code: "PETROLEUM_INVENTORY_POLICY_CONFLICT",
      error:
        "The approved petroleum policies disagree on supplier cost treatment (expense vs inventory). Align the policies before saving this bill.",
    }
  }

  let inventory = params.requestedInventory
  if (hasExpense) inventory = false
  else if (hasInventory) inventory = true

  let recoverableLevyTotal = 0
  let allLevyTotal = 0
  const policySnapshot: PetroleumInventoryPolicyEvidence[] = []

  for (const component of params.levyComponents) {
    const code = String(component.component_code ?? "").trim()
    const componentAmount = amount(component.calculated_amount)
    allLevyTotal += componentAmount
    if (!code) continue

    const componentId = componentIdByCode.get(code)
    const policy = componentId ? policyByComponentId.get(componentId) : undefined
    if (!policy) continue

    const recoverable = String(policy.recoverable_classification ?? "").trim()
    if (recoverable === "recoverable") {
      recoverableLevyTotal += componentAmount
    }

    policySnapshot.push({
      policy_id: String(policy.id),
      policy_version: Number(policy.version),
      component_id: String(policy.component_id),
      component_code: code,
      supplier_cost_treatment:
        policy.supplier_cost_treatment == null
          ? null
          : String(policy.supplier_cost_treatment),
      recoverable_classification:
        policy.recoverable_classification == null
          ? null
          : String(policy.recoverable_classification),
      effective_start_date: String(policy.effective_start_date ?? "").slice(0, 10),
      effective_end_date: String(policy.effective_end_date ?? "").slice(0, 10),
    })
  }

  recoverableLevyTotal = Math.round(recoverableLevyTotal * 100) / 100
  allLevyTotal = Math.round(allLevyTotal * 100) / 100
  const nonRecoverableLevyTotal =
    Math.round((allLevyTotal - recoverableLevyTotal) * 100) / 100

  const uniqueTreatments = Array.from(treatments)
  const supplierCostTreatment =
    uniqueTreatments.length === 1 ? uniqueTreatments[0] : null
  const uniqueRecoverable = Array.from(
    new Set(
      policySnapshot
        .map((policy) => policy.recoverable_classification ?? "")
        .filter(Boolean)
    )
  )
  const recoverableClassification =
    uniqueRecoverable.length === 1 ? uniqueRecoverable[0] : null

  return {
    ok: true,
    value: {
      inventory,
      recoverable_levy_total: recoverableLevyTotal,
      non_recoverable_levy_total: Math.max(0, nonRecoverableLevyTotal),
      supplier_cost_treatment: supplierCostTreatment,
      recoverable_classification: recoverableClassification,
      policy_snapshot: policySnapshot,
      conflict: null,
    },
  }
}
