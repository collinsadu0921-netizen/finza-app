"use client"

import { useState } from "react"
import { useRouter } from "next/navigation"

/**
 * Petroleum review action panel (Stage 06). All actions are explicit and
 * server-authorized; actor identity is never sent from the browser.
 */
const TREATMENTS = [
  { value: "full_sale", label: "Full-sale accounting (sale not recorded)" },
  { value: "adjustment", label: "Adjustment only (sale already recorded)" },
  { value: "no_entry_required", label: "No entry required" },
  { value: "supplier_borne", label: "Supplier-borne (BIDEC / supplier)" },
] as const

type ReviewRow = Record<string, unknown>

export default function PetroleumReviewPanel({
  businessId,
  batchId,
  batchStatus,
  reviews,
}: {
  businessId?: string
  batchId: string
  batchStatus: string
  reviews: ReviewRow[]
}) {
  const router = useRouter()
  const [treatment, setTreatment] = useState<string>("full_sale")
  const [sourceRef, setSourceRef] = useState("")
  const [purchaseEvidence, setPurchaseEvidence] = useState("")
  const [reason, setReason] = useState("")
  const [reversalReason, setReversalReason] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  async function call(action: string, extra: Record<string, unknown> = {}) {
    if (!businessId) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await fetch("/api/service/petroleum-tax/reviews/actions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, business_id: businessId, ...extra }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(body.error ?? "Request failed")
        return
      }
      setNotice(
        action === "post"
          ? body.posting?.journal_entry_id
            ? `Posted — journal ${String(body.posting.journal_entry_id).slice(0, 8)}…`
            : "Recorded as reviewed with no ledger entry required."
          : "Review saved."
      )
      router.refresh()
    } finally {
      setBusy(false)
    }
  }

  const pending = reviews.filter((review) => review.status === "pending_review")
  const latest = reviews[0]
  const latestApproved = reviews.find((review) => review.status === "approved")
  const latestPosted = reviews.find(
    (review) => review.status === "posted" && review.review_kind === "original"
  )

  return (
    <section className="rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
      <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Review actions</h2>
      <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
        Selecting a treatment prepares a review; a different authorized user must approve it; then
        an authorized user posts it. Rejection requires a reason.
      </p>

      {error && (
        <div className="mt-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
          {error}
        </div>
      )}
      {notice && (
        <div className="mt-3 rounded border border-green-200 bg-green-50 px-3 py-2 text-xs text-green-700 dark:border-green-900 dark:bg-green-950/40 dark:text-green-200">
          {notice}
        </div>
      )}

      {batchStatus === "superseded" ? (
        <p className="mt-3 text-sm text-amber-700 dark:text-amber-300">
          This batch has been superseded by a correction and cannot be posted. Review the
          replacement batch instead.
        </p>
      ) : (
        <div className="mt-4 space-y-3">
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="text-xs text-gray-600 dark:text-gray-300">
              Accounting treatment
              <select
                className="mt-1 w-full rounded border border-gray-300 bg-white px-2 py-1.5 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100"
                value={treatment}
                onChange={(event) => setTreatment(event.target.value)}
              >
                {TREATMENTS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs text-gray-600 dark:text-gray-300">
              Original journal / accounting reference
              <input
                className="mt-1 w-full rounded border border-gray-300 bg-white px-2 py-1.5 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100"
                value={sourceRef}
                onChange={(event) => setSourceRef(event.target.value)}
                placeholder="Required for adjustments / already-recorded sales"
              />
            </label>
            <label className="text-xs text-gray-600 dark:text-gray-300">
              Purchase evidence reference (supplier-borne)
              <input
                className="mt-1 w-full rounded border border-gray-300 bg-white px-2 py-1.5 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100"
                value={purchaseEvidence}
                onChange={(event) => setPurchaseEvidence(event.target.value)}
                placeholder="Required before any supplier-cost recognition"
              />
            </label>
            <label className="text-xs text-gray-600 dark:text-gray-300">
              Rejection / reversal reason
              <input
                className="mt-1 w-full rounded border border-gray-300 bg-white px-2 py-1.5 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100"
                value={reason}
                onChange={(event) => {
                  setReason(event.target.value)
                  setReversalReason(event.target.value)
                }}
                placeholder="Required for rejections and reversals"
              />
            </label>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy}
              className="rounded-lg bg-slate-800 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50"
              onClick={() =>
                call("prepare", {
                  batch_id: batchId,
                  accounting_treatment: treatment,
                  source_journal_reference: sourceRef || null,
                  purchase_evidence_reference: purchaseEvidence || null,
                })
              }
            >
              Prepare review
            </button>
            {pending.length > 0 && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  className="rounded-lg bg-green-700 px-4 py-2 text-sm font-medium text-white hover:bg-green-600 disabled:opacity-50"
                  onClick={() => call("approve", { review_id: pending[0].id })}
                >
                  Approve {String(pending[0].accounting_treatment).replace(/_/g, " ")}
                </button>
                <button
                  type="button"
                  disabled={busy || reason.trim().length < 3}
                  className="rounded-lg border border-red-300 px-4 py-2 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-800 dark:text-red-300 dark:hover:bg-red-950/40"
                  onClick={() => call("reject", { review_id: pending[0].id, reason })}
                >
                  Reject
                </button>
              </>
            )}
            {latestApproved && (
              <button
                type="button"
                disabled={busy}
                className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-600 disabled:opacity-50"
                onClick={() => call("post", { review_id: latestApproved.id })}
              >
                Post to ledger
              </button>
            )}
            {latestPosted && (
              <button
                type="button"
                disabled={busy || reversalReason.trim().length < 5}
                className="rounded-lg border border-amber-300 px-4 py-2 text-sm font-medium text-amber-800 hover:bg-amber-50 disabled:opacity-50 dark:border-amber-800 dark:text-amber-200 dark:hover:bg-amber-950/40"
                onClick={() =>
                  call("prepare", {
                    batch_id: batchId,
                    review_kind: "reversal",
                    reverses_review_id: latestPosted.id,
                    reversal_reason: reversalReason,
                    accounting_treatment: latestPosted.accounting_treatment,
                  })
                }
              >
                Prepare reversal
              </button>
            )}
          </div>
        </div>
      )}

      <div className="mt-5">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
          Review history ({reviews.length})
        </h3>
        {reviews.length === 0 ? (
          <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">No reviews recorded yet.</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {reviews.map((review) => (
              <li
                key={review.id as string}
                className="rounded border border-gray-200 p-2 text-xs dark:border-gray-700"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-gray-800 dark:text-gray-100">
                    {String(review.review_kind)} ·{" "}
                    {String(review.accounting_treatment).replace(/_/g, " ")}
                    {review.reverses_review_id ? " (reversal)" : ""}
                  </span>
                  <span className="rounded-full bg-gray-100 px-2 py-0.5 font-medium text-gray-600 dark:bg-gray-700 dark:text-gray-300">
                    {String(review.status)}
                  </span>
                </div>
                <p className="mt-1 text-gray-500 dark:text-gray-400">
                  prepared {new Date(String(review.prepared_at)).toLocaleString()}
                  {review.source_journal_reference
                    ? ` · ref: ${String(review.source_journal_reference)}`
                    : ""}
                  {review.purchase_evidence_reference
                    ? ` · evidence: ${String(review.purchase_evidence_reference)}`
                    : ""}
                  {review.rejection_reason ? ` · rejected: ${String(review.rejection_reason)}` : ""}
                  {review.reversal_reason ? ` · reversal: ${String(review.reversal_reason)}` : ""}
                  {review.journal_entry_id
                    ? ` · journal ${String(review.journal_entry_id).slice(0, 8)}…`
                    : ""}
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}
