/**
 * Supplier Bill petroleum evidence revalidation.
 *
 * A draft bill may be opened without resubmitting its lines. This helper
 * recalculates the levy disclosure with the currently approved configuration
 * and compares the result with the saved breakdown, supplier-reported amounts
 * and configuration fingerprint.
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import {
  calculateSupplierBillPetroleumLine,
  isPetroleumLevyResolved,
  type PetroleumLevyResult,
} from "@/lib/bills/petroleumLevy"
import { resolveBillLinePetroleumInventory } from "@/lib/bills/petroleumInventory"

export type PetroleumBillRevalidationResult =
  | { ok: true; hasPetroleumLines: boolean }
  | { ok: false; status: number; code: string; error: string }

type Row = Record<string, any>
type Component = Record<string, any>

const STALE_ERROR =
  "The approved petroleum levies changed or the saved breakdown no longer matches. Reopen the bill, resubmit the lines to recalculate, then open it."

function fail(
  status: number,
  code: string,
  error: string
): PetroleumBillRevalidationResult {
  return { ok: false, status, code, error }
}

function amountKey(value: unknown): string | null {
  if (value == null || value === "") return null
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return String(value)
  return parsed.toFixed(6)
}

function componentMap(components: Component[]): Map<string, Component> {
  const map = new Map<string, Component>()
  for (const component of components) {
    const code = String(component.component_code ?? "").trim().toUpperCase()
    if (code) map.set(code, component)
  }
  return map
}

function componentsMatch(
  stored: Component[],
  calculated: Component[]
): boolean {
  if (stored.length !== calculated.length) return false
  const storedByCode = componentMap(stored)
  const calculatedByCode = componentMap(calculated)
  if (storedByCode.size !== calculatedByCode.size) return false

  for (const [code, expected] of calculatedByCode) {
    const actual = storedByCode.get(code)
    if (!actual) return false
    if (
      amountKey(actual.calculated_amount) !== amountKey(expected.calculated_amount) ||
      amountKey(actual.supplier_reported_amount) !==
        amountKey(expected.supplier_reported_amount) ||
      amountKey(actual.difference) !== amountKey(expected.difference) ||
      String(actual.status ?? "") !== String(expected.status ?? "") ||
      String(actual.rule_id ?? "") !== String(expected.rule_id ?? "") ||
      Number(actual.rule_version ?? 0) !== Number(expected.rule_version ?? 0) ||
      String(actual.applicability_id ?? "") !== String(expected.applicability_id ?? "")
    ) {
      return false
    }
  }

  return true
}

function supplierAmountsFromStored(components: Component[]) {
  return components
    .filter((component) => component.supplier_reported_amount != null)
    .map((component) => ({
      component_code: String(component.component_code ?? ""),
      amount: String(component.supplier_reported_amount),
    }))
}

export async function revalidatePetroleumBillEvidence(
  supabase: SupabaseClient,
  businessId: string,
  billId: string,
  fallbackIssueDate: string | null | undefined
): Promise<PetroleumBillRevalidationResult> {
  const { data: bill, error: billError } = await supabase
    .from("bills")
    .select("id, business_id, issue_date, status")
    .eq("id", billId)
    .eq("business_id", businessId)
    .maybeSingle()

  if (billError) {
    return fail(
      503,
      "BILL_LOOKUP_FAILED",
      "The bill could not be verified for petroleum evidence."
    )
  }
  if (!bill) {
    return fail(404, "BILL_NOT_FOUND", "Bill not found for this business.")
  }

  const { data: items, error: itemsError } = await supabase
    .from("bill_items")
    .select(
      "id, qty, unit_price, discount_amount, line_subtotal, petroleum_product_id, petroleum_product_code, petroleum_quantity, petroleum_unit, petroleum_transaction_date, petroleum_levy_treatment, petroleum_vat_treatment, petroleum_inventory, petroleum_recoverable_levy_total, petroleum_calculation_status, petroleum_calculated_total, petroleum_supplier_total, petroleum_difference_total, petroleum_payable_levy_total, petroleum_supplier_amounts_complete, petroleum_config_fingerprint, petroleum_levies"
    )
    .eq("bill_id", billId)
    .not("petroleum_product_id", "is", null)

  if (itemsError) {
    return fail(
      503,
      "PETROLEUM_EVIDENCE_LOOKUP_FAILED",
      "Stored petroleum evidence could not be loaded for this bill."
    )
  }

  const rows = (Array.isArray(items) ? items : []) as Row[]
  if (rows.length === 0) {
    return { ok: true, hasPetroleumLines: false }
  }

  for (const row of rows) {
    if (!Array.isArray(row.petroleum_levies)) {
      return fail(
        422,
        "PETROLEUM_LEVY_UNRESOLVED",
        "A petroleum bill line has no saved levy breakdown. Recalculate the bill lines before opening it."
      )
    }

    const transactionDate = String(
      row.petroleum_transaction_date ?? bill.issue_date ?? fallbackIssueDate ?? ""
    ).slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(transactionDate)) {
      return fail(422, "PETROLEUM_CALCULATION_STALE", STALE_ERROR)
    }

    const qty = Number(row.qty ?? 0)
    const storedQuantity =
      row.petroleum_quantity == null ? qty : Number(row.petroleum_quantity)
    if (
      !Number.isFinite(storedQuantity) ||
      storedQuantity <= 0 ||
      Math.abs(storedQuantity - qty) > 0.000001
    ) {
      return fail(422, "PETROLEUM_CALCULATION_STALE", STALE_ERROR)
    }

    const lineTotal =
      row.line_subtotal == null
        ? Math.round(
            (qty * Number(row.unit_price ?? 0) -
              Number(row.discount_amount ?? 0)) *
              100
          ) / 100
        : Number(row.line_subtotal)
    const treatment =
      row.petroleum_levy_treatment === "separate" ? "separate" : "included"
    const supplierAmounts =
      treatment === "separate"
        ? supplierAmountsFromStored(row.petroleum_levies as Component[])
        : []

    const calculated = await calculateSupplierBillPetroleumLine(supabase, businessId, {
      productId: String(row.petroleum_product_id),
      quantity: storedQuantity,
      transactionDate,
      treatment,
      supplierAmounts,
      lineTotal,
    })

    if (!calculated.ok) {
      return fail(
        calculated.status,
        calculated.code,
        `${calculated.error} Recalculate the bill lines with the current approved configuration.`
      )
    }

    const value: PetroleumLevyResult = calculated.value
    if (!isPetroleumLevyResolved(value.status)) {
      return fail(
        422,
        "PETROLEUM_LEVY_UNRESOLVED",
        "The current approved configuration does not resolve this petroleum bill line. Recalculate the bill lines and keep the bill in draft until the configuration is resolved."
      )
    }

    if (
      row.petroleum_vat_treatment != null &&
      String(row.petroleum_vat_treatment) !== String(calculated.vat.treatment)
    ) {
      return fail(
        422,
        "PETROLEUM_CALCULATION_STALE",
        "The approved petroleum VAT treatment changed. " + STALE_ERROR
      )
    }

    const inventory = await resolveBillLinePetroleumInventory(supabase, {
      businessId,
      productId: String(row.petroleum_product_id),
      transactionDate,
      levyComponents: Array.isArray(row.petroleum_levies)
        ? (row.petroleum_levies as Array<{
            component_code: string
            calculated_amount: string | null
          }>)
        : [],
      requestedInventory: row.petroleum_inventory === true,
    })
    if (!inventory.ok) {
      return fail(422, inventory.code, inventory.error)
    }
    if (
      Boolean(row.petroleum_inventory) !== inventory.value.inventory ||
      Number(row.petroleum_recoverable_levy_total ?? 0) !==
        inventory.value.recoverable_levy_total
    ) {
      return fail(
        422,
        "PETROLEUM_INVENTORY_POLICY_STALE",
        "The approved petroleum inventory policy changed. " + STALE_ERROR
      )
    }

    if (
      row.petroleum_product_code != null &&
      String(row.petroleum_product_code) !== String(value.product_code)
    ) {
      return fail(422, "PETROLEUM_CALCULATION_STALE", STALE_ERROR)
    }

    if (
      amountKey(row.petroleum_calculated_total) !==
        amountKey(value.calculated_total) ||
      amountKey(row.petroleum_supplier_total) !==
        amountKey(value.supplier_reported_total) ||
      amountKey(row.petroleum_difference_total) !==
        amountKey(value.difference_total) ||
      amountKey(row.petroleum_payable_levy_total) !==
        amountKey(value.payable_levy_total) ||
      String(row.petroleum_config_fingerprint ?? "") !==
        String(value.config_fingerprint ?? "")
    ) {
      return fail(422, "PETROLEUM_CALCULATION_STALE", STALE_ERROR)
    }

    if (
      !componentsMatch(
        row.petroleum_levies as Component[],
        value.components as Component[]
      )
    ) {
      return fail(422, "PETROLEUM_CALCULATION_STALE", STALE_ERROR)
    }
  }

  return { ok: true, hasPetroleumLines: true }
}
