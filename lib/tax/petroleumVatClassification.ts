/**
 * Shared resolver for the tenant-approved, effective-dated petroleum VAT
 * classification.
 *
 * Both customer invoices and Supplier Bills must use the same authoritative
 * source. The statutory treatment is never inferred from a product name or a
 * client-supplied value.
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import { isPetroleumVatTreatment, type PetroleumVatTreatment } from "@/lib/tax/petroleumVat"

export type PetroleumVatClassification = {
  id: string
  version: number
  treatment: PetroleumVatTreatment
  legalReference: string
  effectiveStart: string
  effectiveEnd: string
}

export type PetroleumVatClassificationFailureCode =
  | "VAT_CLASSIFICATION_UNRESOLVED"
  | "VAT_CLASSIFICATION_CONFLICT"
  | "VAT_CLASSIFICATION_UNAVAILABLE"

export type PetroleumVatClassificationOutcome =
  | { ok: true; value: PetroleumVatClassification }
  | { ok: false; code: PetroleumVatClassificationFailureCode; error: string }

export async function resolvePetroleumVatClassification(
  supabase: SupabaseClient,
  businessId: string,
  productId: string,
  transactionDate: string
): Promise<PetroleumVatClassificationOutcome> {
  const { data, error } = await supabase
    .from("petroleum_vat_product_classifications")
    .select(
      "id, product_id, vat_treatment, legal_reference, version, effective_start_date, effective_end_date, status"
    )
    .eq("business_id", businessId)
    .eq("product_id", productId)
    .eq("status", "approved")
    .lte("effective_start_date", transactionDate)
    .gte("effective_end_date", transactionDate)
    .order("version", { ascending: false })

  if (error) {
    return {
      ok: false,
      code: "VAT_CLASSIFICATION_UNAVAILABLE",
      error:
        "Approved petroleum VAT classifications could not be loaded; the document line was not verified.",
    }
  }

  const rows = Array.isArray(data) ? data : []
  if (rows.length === 0) {
    return {
      ok: false,
      code: "VAT_CLASSIFICATION_UNRESOLVED",
      error:
        `No approved petroleum VAT classification covers this product on ${transactionDate}. ` +
        "Configure and approve the classification before saving or issuing this document.",
    }
  }
  if (rows.length > 1) {
    return {
      ok: false,
      code: "VAT_CLASSIFICATION_CONFLICT",
      error:
        "More than one approved petroleum VAT classification covers this product and date. Resolve the configuration conflict before saving this document.",
    }
  }

  const row = rows[0] as Record<string, unknown>
  const treatment = row.vat_treatment
  if (!isPetroleumVatTreatment(treatment)) {
    return {
      ok: false,
      code: "VAT_CLASSIFICATION_UNRESOLVED",
      error:
        "The approved petroleum VAT classification has an unsupported treatment. Correct the classification before saving this document.",
    }
  }

  return {
    ok: true,
    value: {
      id: String(row.id),
      version: Number(row.version),
      treatment,
      legalReference: String(row.legal_reference ?? ""),
      effectiveStart: String(row.effective_start_date ?? "").slice(0, 10),
      effectiveEnd: String(row.effective_end_date ?? "").slice(0, 10),
    },
  }
}
