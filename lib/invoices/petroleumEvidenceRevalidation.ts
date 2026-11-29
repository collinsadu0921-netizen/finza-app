/**
 * Stage 14 Fix 05 — revalidate stored petroleum evidence at issuance.
 *
 * This helper is used by the status-only update path and the dedicated send
 * route. At issuance it recomputes the petroleum levies with the currently
 * approved, effective-dated configuration and compares the result with the
 * saved levy breakdown, amounts and configuration fingerprint.
 *
 * Ordinary invoices have no petroleum rows and return immediately without any
 * petroleum configuration lookup.
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import { hasDueSpt, isSptComponentCode } from "@/lib/tax/petroleumVat"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import {
  calculateInvoicePetroleumLine,
  isPetroleumLevyResolved,
  type InvoicePetroleumVatClassification,
} from "@/lib/invoices/petroleumLevy"
import {
  resolveInvoiceSptPolicy,
  type InvoiceSptRemittingArrangement,
} from "@/lib/invoices/petroleumSptPolicy"

export type PetroleumEvidenceRevalidationResult =
  | {
      ok: true
      hasPetroleumLines: boolean
      sptDue: boolean
      sptTreatments: InvoiceSptRemittingArrangement[]
    }
  | { ok: false; status: number; code: string; error: string }

type Row = Record<string, any>
type Component = Record<string, any>

const STALE_ERROR =
  "The approved petroleum levies changed after this draft was saved. Recalculate the invoice lines to refresh the levy breakdown, then issue the invoice."

function fail(
  status: number,
  code: string,
  error: string
): PetroleumEvidenceRevalidationResult {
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
      String(actual.status ?? "") !== String(expected.status ?? "") ||
      String(actual.rule_id ?? "") !== String(expected.rule_id ?? "") ||
      Number(actual.rule_version ?? 0) !== Number(expected.rule_version ?? 0) ||
      String(actual.applicability_id ?? "") !== String(expected.applicability_id ?? "") ||
      amountKey(actual.fixed_amount) !== amountKey(expected.fixed_amount) ||
      amountKey(actual.rate_percent) !== amountKey(expected.rate_percent)
    ) {
      return false
    }
  }

  return true
}

function vatEvidenceMatches(
  row: Row,
  vat: InvoicePetroleumVatClassification
): boolean {
  const storedStart = String(row.petroleum_vat_effective_start ?? "").slice(0, 10)
  const storedEnd = String(row.petroleum_vat_effective_end ?? "").slice(0, 10)
  return (
    String(row.petroleum_vat_classification_id ?? "") === vat.id &&
    Number(row.petroleum_vat_classification_version) === vat.version &&
    String(row.petroleum_vat_treatment ?? "") === vat.treatment &&
    String(row.petroleum_vat_legal_reference ?? "") === vat.legalReference &&
    storedStart === vat.effectiveStart &&
    storedEnd === vat.effectiveEnd
  )
}

export async function revalidatePetroleumInvoiceEvidence(
  supabase: SupabaseClient,
  businessId: string,
  invoiceId: string,
  fallbackIssueDate: string | null | undefined
): Promise<PetroleumEvidenceRevalidationResult> {
  const { data: invoice, error: invoiceError } = await supabase
    .from("invoices")
    .select("id, business_id, issue_date, status")
    .eq("id", invoiceId)
    .eq("business_id", businessId)
    .maybeSingle()

  if (invoiceError) {
    return fail(
      503,
      "INVOICE_LOOKUP_FAILED",
      "The invoice could not be verified for petroleum evidence."
    )
  }
  if (!invoice) {
    return fail(404, "INVOICE_NOT_FOUND", "Invoice not found for this business.")
  }

  const { data: items, error: itemsError } = await supabase
    .from("invoice_items")
    .select(
      "id, qty, unit_price, discount_amount, line_subtotal, product_service_id, material_id, petroleum_product_id, petroleum_product_code, petroleum_quantity, petroleum_unit, petroleum_transaction_date, petroleum_charge_treatment, petroleum_calculation_status, petroleum_vat_classification_id, petroleum_vat_classification_version, petroleum_vat_treatment, petroleum_vat_legal_reference, petroleum_vat_effective_start, petroleum_vat_effective_end, petroleum_calculated_total, petroleum_config_fingerprint, petroleum_levies"
    )
    .eq("invoice_id", invoiceId)
    .not("petroleum_product_id", "is", null)

  if (itemsError) {
    return fail(
      503,
      "PETROLEUM_EVIDENCE_LOOKUP_FAILED",
      "Stored petroleum evidence could not be loaded for this invoice."
    )
  }

  const rows = (Array.isArray(items) ? items : []) as Row[]
  if (rows.length === 0) {
    return {
      ok: true,
      hasPetroleumLines: false,
      sptDue: false,
      sptTreatments: [],
    }
  }

  const enabled = await isPetroleumTaxModuleEnabled(supabase, businessId)
  if (!enabled) {
    return fail(
      403,
      "MODULE_DISABLED",
      "The Petroleum Tax module is not enabled for this business."
    )
  }

  let sptDue = false
  const sptTreatments: InvoiceSptRemittingArrangement[] = []

  for (const row of rows) {
    if (row.product_service_id != null || row.material_id != null) {
      return fail(
        422,
        "PETROLEUM_IDENTITY_CONFLICT",
        "A petroleum line cannot also carry an ordinary product, service or material identity."
      )
    }

    if (row.petroleum_charge_treatment !== "included") {
      return fail(
        422,
        "PETROLEUM_LEVY_UNRESOLVED",
        "A petroleum line has an unsupported charge treatment. Recalculate the invoice before issuing it."
      )
    }

    if (!Array.isArray(row.petroleum_levies)) {
      return fail(
        422,
        "PETROLEUM_LEVY_UNRESOLVED",
        "A petroleum line has no persisted levy snapshot. Recalculate the invoice before issuing it."
      )
    }

    const transactionDate = String(
      row.petroleum_transaction_date ?? invoice.issue_date ?? fallbackIssueDate ?? ""
    ).slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(transactionDate)) {
      return fail(
        422,
        "PETROLEUM_CALCULATION_STALE",
        "A petroleum line has no valid transaction date. Recalculate the invoice before issuing it."
      )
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

    const lineSubtotal =
      row.line_subtotal == null
        ? Math.round(
            (qty * Number(row.unit_price ?? 0) -
              Number(row.discount_amount ?? 0)) *
              100
          ) / 100
        : Number(row.line_subtotal)

    const calculated = await calculateInvoicePetroleumLine(supabase, businessId, {
      productId: String(row.petroleum_product_id),
      quantity: storedQuantity,
      transactionDate,
      lineTotal: lineSubtotal,
    })

    if (!calculated.ok) {
      return fail(
        calculated.status,
        calculated.code,
        `${calculated.error} Recalculate the invoice lines with the current approved configuration.`
      )
    }

    const value = calculated.value
    if (!isPetroleumLevyResolved(value.status)) {
      return fail(
        422,
        "PETROLEUM_LEVY_UNRESOLVED",
        `The current approved configuration does not resolve this petroleum line (${value.status}). Recalculate the invoice lines and keep the invoice in draft until the configuration is resolved.`
      )
    }

    if (
      row.petroleum_product_code != null &&
      String(row.petroleum_product_code) !== String(value.product_code)
    ) {
      return fail(422, "PETROLEUM_CALCULATION_STALE", STALE_ERROR)
    }

    if (!vatEvidenceMatches(row, calculated.vat)) {
      return fail(
        422,
        "PETROLEUM_VAT_EVIDENCE_STALE",
        "The stored petroleum VAT classification is stale. Recalculate the invoice before issuing it."
      )
    }

    if (
      amountKey(row.petroleum_calculated_total) !==
        amountKey(value.calculated_total) ||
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

    if (hasDueSpt(value.components)) {
      sptDue = true
      const dueCodes = new Set(
        value.components
          .filter((component) => {
            if (!isSptComponentCode(component.component_code)) return false
            const amount = Number(component.calculated_amount)
            return (
              component.calculated_amount != null &&
              Number.isFinite(amount) &&
              amount > 0
            )
          })
          .map((component) => String(component.component_code).toUpperCase())
      )
      for (const dueCode of dueCodes) {
        const policy = await resolveInvoiceSptPolicy(
          supabase,
          businessId,
          String(row.petroleum_product_id),
          transactionDate,
          dueCode
        )
        if (!policy.ok) {
          return fail(policy.status, policy.code, policy.error)
        }
        sptTreatments.push(policy.policy.remittingArrangement)
      }
    }
  }

  return {
    ok: true,
    hasPetroleumLines: true,
    sptDue,
    sptTreatments,
  }
}
