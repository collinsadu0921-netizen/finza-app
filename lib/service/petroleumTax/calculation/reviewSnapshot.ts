/**
 * Approved-review snapshot + canonical hash (Stage 06).
 *
 * The snapshot captures the exact financial inputs a reviewer approved for a
 * specific batch: the reviewer-chosen accounting treatment, evidence
 * references, calculated components (with rule versions), and the proposed
 * journal lines. Its SHA-256 hash is stored on the review; posting recomputes
 * the snapshot and rejects any drift, so a changed calculation, mapping or
 * batch invalidates the approval.
 */

import { createHash } from "crypto"
import type { BatchCalculation, JournalPreviewLine } from "./types"

export type ReviewSnapshotLine = {
  account_id: string
  debit: string
  credit: string
  description: string
  component_code: string | null
}

export type ReviewComponentSnapshot = {
  component_code: string
  rule_id: string
  rule_version: number
  amount: string
}

export type ReviewSnapshot = {
  business_id: string
  batch_id: string
  batch_payload_digest: string
  business_date: string
  posting_date: string
  currency_code: string
  review_kind: "original" | "reversal"
  reverses_review_id: string | null
  accounting_treatment: "full_sale" | "adjustment" | "no_entry_required" | "supplier_borne"
  source_journal_reference: string | null
  purchase_evidence_reference: string | null
  has_omc_remittable: boolean
  preview_kind: string
  preview_status: string
  lines: ReviewSnapshotLine[]
  components: ReviewComponentSnapshot[]
}

function normalizeAmount(value: string | null | undefined): string {
  if (value == null) return "0.00"
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return "0.00"
  return parsed.toFixed(2)
}

/** Splits preview lines into debit/credit entries with exact decimal strings. */
export function snapshotLinesFromPreview(lines: JournalPreviewLine[]): ReviewSnapshotLine[] {
  return lines
    .map((line) => ({
      account_id: line.account_id,
      debit: line.side === "debit" ? normalizeAmount(line.amount) : "0.00",
      credit: line.side === "credit" ? normalizeAmount(line.amount) : "0.00",
      description: line.description,
      component_code: line.component_code,
    }))
    .sort((a, b) =>
      `${a.account_id}|${a.debit}|${a.credit}|${a.description}`.localeCompare(
        `${b.account_id}|${b.debit}|${b.credit}|${b.description}`
      )
    )
}

/** Reverses a posted snapshot's lines (swap debit/credit) for a reversal review. */
export function reverseSnapshotLines(lines: ReviewSnapshotLine[]): ReviewSnapshotLine[] {
  return lines.map((line) => ({
    ...line,
    debit: line.credit,
    credit: line.debit,
    description: `Reversal: ${line.description}`,
  }))
}

export function snapshotComponentsFromCalculation(
  calculation: BatchCalculation
): ReviewComponentSnapshot[] {
  const components: ReviewComponentSnapshot[] = []
  for (const line of calculation.lines) {
    for (const component of line.components) {
      if (component.calculated_amount != null && component.rule != null) {
        components.push({
          component_code: component.component_code,
          rule_id: component.rule.id,
          rule_version: component.rule.version,
          amount: normalizeAmount(component.calculated_amount),
        })
      }
    }
  }
  return components.sort((a, b) =>
    `${a.component_code}|${a.rule_id}|${a.amount}`.localeCompare(
      `${b.component_code}|${b.rule_id}|${b.amount}`
    )
  )
}

export function computeReviewSnapshotHash(snapshot: ReviewSnapshot): string {
  // Fields are emitted in a fixed, documented order (JSON.stringify preserves
  // insertion order); amounts are normalized to 2 dp and lines are sorted.
  return createHash("sha256")
    .update(
      JSON.stringify({
        business_id: snapshot.business_id,
        batch_id: snapshot.batch_id,
        batch_payload_digest: snapshot.batch_payload_digest,
        business_date: snapshot.business_date,
        posting_date: snapshot.posting_date,
        currency_code: snapshot.currency_code,
        review_kind: snapshot.review_kind,
        reverses_review_id: snapshot.reverses_review_id,
        accounting_treatment: snapshot.accounting_treatment,
        source_journal_reference: snapshot.source_journal_reference,
        purchase_evidence_reference: snapshot.purchase_evidence_reference,
        has_omc_remittable: snapshot.has_omc_remittable,
        preview_kind: snapshot.preview_kind,
        preview_status: snapshot.preview_status,
        lines: snapshot.lines.map((line) => ({
          account_id: line.account_id,
          debit: line.debit,
          credit: line.credit,
          description: line.description,
          component_code: line.component_code,
        })),
        components: snapshot.components.map((component) => ({
          component_code: component.component_code,
          rule_id: component.rule_id,
          rule_version: component.rule_version,
          amount: component.amount,
        })),
      }),
      "utf8"
    )
    .digest("hex")
}
