/**
 * Stage 14 Fix 03 — revalidate stored petroleum evidence at issuance.
 *
 * This helper is used by the status-only update path and the dedicated send
 * route. It never trusts client-provided classification evidence. It loads the
 * invoice's petroleum lines, confirms the module/mapping/product authorization,
 * re-resolves the currently approved effective-dated classification, and
 * compares every persisted evidence field to that authoritative row.
 *
 * Ordinary invoices have no petroleum rows and return immediately without any
 * petroleum configuration lookup.
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import { hasDueSpt } from "@/lib/tax/petroleumVat"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import {
  isPetroleumLevyResolved,
  resolveInvoicePetroleumVatClassification,
  type InvoicePetroleumVatClassification,
} from "@/lib/invoices/petroleumLevy"

export type PetroleumEvidenceRevalidationResult =
  | { ok: true; hasPetroleumLines: boolean; sptDue: boolean }
  | { ok: false; status: number; code: string; error: string }

type Row = Record<string, any>

function fail(
  status: number,
  code: string,
  error: string
): PetroleumEvidenceRevalidationResult {
  return { ok: false, status, code, error }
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
      "id, product_service_id, material_id, petroleum_product_id, petroleum_product_code, petroleum_transaction_date, petroleum_charge_treatment, petroleum_calculation_status, petroleum_vat_classification_id, petroleum_vat_classification_version, petroleum_vat_treatment, petroleum_vat_legal_reference, petroleum_vat_effective_start, petroleum_vat_effective_end, petroleum_levies"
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
    return { ok: true, hasPetroleumLines: false, sptDue: false }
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

    if (!isPetroleumLevyResolved(row.petroleum_calculation_status)) {
      return fail(
        422,
        "PETROLEUM_LEVY_UNRESOLVED",
        "A petroleum levy line is not verified. Keep the invoice in draft until the statutory configuration is resolved."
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
        "PETROLEUM_VAT_EVIDENCE_STALE",
        "A petroleum line has no valid transaction date for VAT classification."
      )
    }

    const { data: product, error: productError } = await supabase
      .from("petroleum_products")
      .select("id, code, is_active")
      .eq("id", row.petroleum_product_id)
      .maybeSingle()
    if (productError) {
      return fail(
        503,
        "PETROLEUM_PRODUCT_LOOKUP_FAILED",
        "The petroleum product could not be verified."
      )
    }
    if (!product || product.is_active !== true) {
      return fail(
        422,
        "PETROLEUM_PRODUCT_INACTIVE",
        "A petroleum product on this invoice is no longer active."
      )
    }
    if (
      row.petroleum_product_code != null &&
      String(row.petroleum_product_code) !== String(product.code)
    ) {
      return fail(
        422,
        "PETROLEUM_VAT_EVIDENCE_STALE",
        "The stored petroleum product evidence does not match the authoritative product."
      )
    }

    const { data: mapping, error: mappingError } = await supabase
      .from("petroleum_product_omc_mappings")
      .select("id, is_active")
      .eq("business_id", businessId)
      .eq("product_id", row.petroleum_product_id)
      .eq("is_active", true)
      .maybeSingle()
    if (mappingError) {
      return fail(
        503,
        "PETROLEUM_MAPPING_LOOKUP_FAILED",
        "The petroleum product mapping could not be verified."
      )
    }
    if (!mapping) {
      return fail(
        422,
        "PETROLEUM_PRODUCT_NOT_MAPPED",
        "A petroleum product on this invoice is not actively mapped for this business."
      )
    }

    const resolved = await resolveInvoicePetroleumVatClassification(
      supabase,
      businessId,
      String(row.petroleum_product_id),
      transactionDate
    )
    if (!resolved.ok) {
      return fail(422, resolved.code, resolved.error)
    }

    const vat: InvoicePetroleumVatClassification = resolved.value
    if (!row.petroleum_vat_classification_id) {
      return fail(
        422,
        "PETROLEUM_VAT_CLASSIFICATION_UNRESOLVED",
        "A petroleum line has no approved VAT classification. Recalculate the invoice before issuing it."
      )
    }

    const storedStart = String(row.petroleum_vat_effective_start ?? "").slice(0, 10)
    const storedEnd = String(row.petroleum_vat_effective_end ?? "").slice(0, 10)
    const evidenceMatches =
      String(row.petroleum_vat_classification_id) === vat.id &&
      Number(row.petroleum_vat_classification_version) === vat.version &&
      String(row.petroleum_vat_treatment ?? "") === vat.treatment &&
      String(row.petroleum_vat_legal_reference ?? "") === vat.legalReference &&
      storedStart === vat.effectiveStart &&
      storedEnd === vat.effectiveEnd

    if (!evidenceMatches) {
      return fail(
        422,
        "PETROLEUM_VAT_EVIDENCE_STALE",
        "The stored petroleum VAT classification is stale. Recalculate the invoice before issuing it."
      )
    }

    if (hasDueSpt(row.petroleum_levies)) {
      sptDue = true
    }
  }

  return { ok: true, hasPetroleumLines: true, sptDue }
}
