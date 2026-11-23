/**
 * Review preparation (Stage 06).
 *
 * The tenant policy defines PERMITTED accounting methods and GL mappings; the
 * reviewer confirms the ACTUAL recognition status and evidence for each batch.
 * This module builds the approved-input snapshot deterministically from the
 * calculation/preview under the reviewer's chosen treatment, so posting can
 * re-derive and compare the exact same hash.
 */

import type {
  BatchCalculation,
  CalculationBatchView,
  JournalPreview,
} from "./types"
import type { CalculationConfiguration } from "./resolveConfiguration"
import { calculateBatchComponents } from "./calculateBatch"
import type { BatchArrangementOverride } from "./journalPreview"
import {
  computeReviewSnapshotHash,
  reverseSnapshotLines,
  snapshotComponentsFromCalculation,
  snapshotLinesFromPreview,
  type ReviewSnapshot,
  type ReviewSnapshotLine,
} from "./reviewSnapshot"

export type ReviewTreatment = "full_sale" | "adjustment" | "no_entry_required" | "supplier_borne"

export type PreparedReview = {
  snapshot: ReviewSnapshot
  hash: string
  calculation: BatchCalculation | null
  preview: JournalPreview | null
}

export type ReviewPreparationResult =
  | { ok: true; prepared: PreparedReview }
  | { ok: false; errors: string[] }

function arrangementForTreatment(
  treatment: ReviewTreatment,
  sourceJournalReference: string | null
): BatchArrangementOverride {
  switch (treatment) {
    case "full_sale":
      return { sourceSaleRecorded: false }
    case "adjustment":
      return { sourceSaleRecorded: true, sourceJournalReference }
    case "no_entry_required":
    case "supplier_borne":
      // Already recorded or no OMC obligation: never re-recognize revenue.
      return { sourceSaleRecorded: true, sourceJournalReference }
  }
}

/** Builds the snapshot for an ORIGINAL review under the chosen treatment. */
export function prepareOriginalReview(params: {
  batch: CalculationBatchView
  batchPayloadDigest: string
  config: CalculationConfiguration
  treatment: ReviewTreatment
  sourceJournalReference: string | null
  purchaseEvidenceReference: string | null
}): ReviewPreparationResult {
  const {
    batch,
    batchPayloadDigest,
    config,
    treatment,
    sourceJournalReference,
    purchaseEvidenceReference,
  } = params
  const errors: string[] = []

  if (treatment === "adjustment" && !sourceJournalReference) {
    errors.push("Adjustment treatment requires the original journal/accounting reference.")
  }
  if (treatment === "supplier_borne" && !purchaseEvidenceReference) {
    errors.push(
      "Supplier-borne treatment requires purchase evidence before any supplier-cost recognition."
    )
  }

  const calculation = calculateBatchComponents(
    batch,
    config,
    arrangementForTreatment(treatment, sourceJournalReference)
  )
  const preview = calculation.journal_preview
  const hasOmc = calculation.omc_remittable_total != null

  // A missing or unverified levy must never produce an approvable snapshot,
  // even if the remaining components could form a balanced preview.
  if (calculation.status !== "ready" && calculation.status !== "discrepancy") {
    const details = calculation.lines.flatMap((line) => {
      const lineDetails = line.issues ?? []
      const componentDetails = line.components
        .filter((component) => component.status !== "ready" && component.status !== "discrepancy")
        .map(
          (component) =>
            `${component.component_code} (${line.line.product_code} on ${batch.business_date}): ${component.issues.join(" ")}`
        )
      return [...lineDetails, ...componentDetails]
    })
    errors.push(
      `Petroleum tax calculation is incomplete (${calculation.status}); approval and posting are blocked.${
        details.length > 0 ? " " + details.join(" ") : ""
      }`
    )
  }

  if (treatment === "supplier_borne" && hasOmc) {
    errors.push(
      "Supplier-borne treatment conflicts with OMC-remittable components in this batch; select full-sale or adjustment treatment."
    )
  }
  if (
    (treatment === "no_entry_required" || treatment === "supplier_borne") &&
    hasOmc &&
    !sourceJournalReference
  ) {
    errors.push(
      `${treatment} treatment for a batch with OMC-remittable components requires an accounting reference showing where the tax was already accounted.`
    )
  }

  let lines: ReviewSnapshotLine[] = []
  if (treatment === "full_sale" || treatment === "adjustment") {
    if (preview.status !== "ready" && preview.status !== "adjustment") {
      errors.push(
        preview.missing.length > 0
          ? `The accounting preview is incomplete: ${preview.missing.join(" ")}`
          : "The accounting preview is not available for this batch."
      )
    }
    if (!preview.balanced) {
      errors.push("The accounting preview is not balanced; posting is blocked.")
    }
    lines = snapshotLinesFromPreview(preview.lines)
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }

  const snapshot: ReviewSnapshot = {
    business_id: batch.business_id,
    batch_id: batch.id,
    batch_payload_digest: batchPayloadDigest,
    business_date: batch.business_date,
    posting_date: batch.business_date,
    currency_code: batch.currency_code,
    review_kind: "original",
    reverses_review_id: null,
    accounting_treatment: treatment,
    source_journal_reference: sourceJournalReference,
    purchase_evidence_reference: purchaseEvidenceReference,
    has_omc_remittable: hasOmc,
    preview_kind: preview.preview_kind,
    preview_status: preview.status,
    lines,
    components: snapshotComponentsFromCalculation(calculation),
  }

  return {
    ok: true,
    prepared: {
      snapshot,
      hash: computeReviewSnapshotHash(snapshot),
      calculation,
      preview,
    },
  }
}

/** Builds the negation snapshot for a REVERSAL review of a posted original. */
export function prepareReversalReview(params: {
  originalSnapshot: ReviewSnapshot
  businessId: string
  batchId: string
  batchPayloadDigest: string
  businessDate: string
  currencyCode: string
  originalReviewId: string
  reversalDate: string
  reversalReason: string
}): PreparedReview {
  const snapshot: ReviewSnapshot = {
    business_id: params.businessId,
    batch_id: params.batchId,
    batch_payload_digest: params.batchPayloadDigest,
    business_date: params.businessDate,
    posting_date: params.reversalDate,
    currency_code: params.currencyCode,
    review_kind: "reversal",
    reverses_review_id: params.originalReviewId,
    accounting_treatment: params.originalSnapshot.accounting_treatment,
    source_journal_reference: params.originalSnapshot.source_journal_reference,
    purchase_evidence_reference: params.originalSnapshot.purchase_evidence_reference,
    has_omc_remittable: params.originalSnapshot.has_omc_remittable,
    preview_kind: "reversal",
    preview_status: "ready",
    lines: reverseSnapshotLines(params.originalSnapshot.lines),
    components: params.originalSnapshot.components,
  }
  return {
    snapshot,
    hash: computeReviewSnapshotHash(snapshot),
    // Reversals are pure negations of an approved snapshot; the calculation is
    // not recomputed (rates may legitimately differ today).
    calculation: null,
    preview: null,
  }
}
