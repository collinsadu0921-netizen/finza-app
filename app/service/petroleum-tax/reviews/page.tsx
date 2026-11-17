import { notFound } from "next/navigation"
import Link from "next/link"
import PracticeClientBooksFrame from "@/components/practice/PracticeClientBooksFrame"
import TierGate from "@/components/service/TierGate"
import PageHeader from "@/components/ui/PageHeader"
import PetroleumReviewPanel from "@/components/service/petroleumTax/PetroleumReviewPanel"
import { loadPracticeClientBooksPage } from "@/lib/practice/loadPracticeClientBooksPage"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { resolvePetroleumTaxPageAccess } from "@/lib/service/petroleumTax/petroleumTaxPageAccess"
import { loadBatchForCalculation } from "@/lib/service/petroleumTax/calculation/loadBatchForCalculation"
import { loadCalculationConfiguration } from "@/lib/service/petroleumTax/calculation/resolveConfiguration"
import { calculateBatchComponents } from "@/lib/service/petroleumTax/calculation/calculateBatch"

export const metadata = { title: "Petroleum review & post — Finza" }

type Props = {
  searchParams: Promise<{ business_id?: string; batch_id?: string }>
}

/**
 * Petroleum Review & Post area (Stage 06).
 *
 * Read-only server rendering of the batch, its calculation and accounting
 * preview; all approval/posting actions are explicit client requests handled
 * by the authorized API (nothing happens automatically on open).
 */
export default async function ServicePetroleumReviewsPage({ searchParams }: Props) {
  const { context, businessId } = await loadPracticeClientBooksPage(searchParams)
  const params = await searchParams

  const supabase = await createSupabaseServerClient()
  const access = await resolvePetroleumTaxPageAccess({ supabase, context, businessId })
  if (access.kind === "unavailable") {
    notFound()
  }

  const scopedBusinessId = context.kind === "service" ? businessId : null

  let batches: Array<Record<string, unknown>> = []
  let reviews: Array<Record<string, unknown>> = []
  let selectedBatch: Awaited<ReturnType<typeof loadBatchForCalculation>> = null
  let calculation: ReturnType<typeof calculateBatchComponents> | null = null

  if (scopedBusinessId) {
    const { data: batchRows } = await supabase
      .from("petroleum_sales_batches")
      .select("id, external_batch_id, external_version, business_date, source_system, status, record_count, declared_net")
      .eq("business_id", scopedBusinessId)
      .order("received_at", { ascending: false })
      .limit(100)
    batches = (batchRows ?? []) as Array<Record<string, unknown>>

    const { data: reviewRows } = await supabase
      .from("petroleum_batch_reviews")
      .select(
        "id, batch_id, review_kind, reverses_review_id, accounting_treatment, source_journal_reference, purchase_evidence_reference, reversal_reason, status, prepared_by, prepared_at, decided_by, decided_at, rejection_reason, journal_entry_id, posted_at"
      )
      .eq("business_id", scopedBusinessId)
      .eq("subject_type", "sales_batch")
      .order("created_at", { ascending: false })
      .limit(200)
    reviews = (reviewRows ?? []) as Array<Record<string, unknown>>

    if (params.batch_id) {
      selectedBatch = await loadBatchForCalculation(supabase, scopedBusinessId, params.batch_id)
      if (selectedBatch) {
        const productIds = Array.from(new Set(selectedBatch.lines.map((line) => line.product_id)))
        const config = await loadCalculationConfiguration(
          supabase,
          scopedBusinessId,
          productIds,
          selectedBatch.business_date,
          selectedBatch.npa_pricing_window_id
        )
        // Informational default (full-sale preview); the reviewer's chosen
        // treatment is applied when they prepare the review.
        calculation = calculateBatchComponents(selectedBatch, config, {
          sourceSaleRecorded: false,
        })
      }
    }
  }

  const selectedReviews = selectedBatch
    ? reviews.filter((review) => review.batch_id === selectedBatch!.id)
    : []

  return (
    <PracticeClientBooksFrame context={context}>
      <TierGate minTier="business">
        <div className="min-h-screen bg-gradient-to-br from-gray-50 via-white to-gray-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900">
          <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:px-8">
            <PageHeader
              title="Review & post"
              subtitle="Review each imported batch, confirm its accounting treatment, approve it and post it to the ledger."
              actions={
                <Link
                  href="/service/petroleum-tax"
                  className="inline-flex items-center rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-800"
                >
                  Back to Petroleum Tax
                </Link>
              }
            />

            <p className="mb-6 text-sm text-gray-500 dark:text-gray-400">
              Nothing is approved or posted automatically. Approval requires an explicit action by
              an authorized accounting user, and posting re-validates the approved snapshot,
              accounting period and ledger mappings before writing anything.
            </p>

            <section className="mb-6 rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
              <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
                Batches ({batches.length})
              </h2>
              <div className="mt-3 flex flex-wrap gap-2">
                {batches.map((batch) => (
                  <Link
                    key={batch.id as string}
                    href={`/service/petroleum-tax/reviews?batch_id=${batch.id}`}
                    className={`rounded-lg border px-3 py-2 text-xs font-medium ${
                      selectedBatch?.id === batch.id
                        ? "border-blue-500 bg-blue-50 text-blue-800 dark:bg-blue-950 dark:text-blue-200"
                        : "border-gray-300 text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-800"
                    }`}
                  >
                    {batch.source_system as string} · {batch.business_date as string} ·{" "}
                    {batch.external_batch_id as string} (v{batch.external_version as number})
                    {batch.status === "superseded" ? " · superseded" : ""}
                  </Link>
                ))}
              </div>
            </section>

            {!selectedBatch ? (
              <section className="rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  Select a batch above to review its calculation, confirm the accounting treatment
                  and approve or post it.
                </p>
              </section>
            ) : (
              <>
                <section className="mb-6 rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
                      {selectedBatch.source_system} · {selectedBatch.business_date} ·{" "}
                      {selectedBatch.external_batch_id} (v{selectedBatch.external_version})
                    </h2>
                    <span className="rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium text-gray-600 dark:bg-gray-700 dark:text-gray-300">
                      {selectedBatch.status}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    {selectedBatch.currency_code} · {selectedBatch.lines.length} lines · payload
                    digest recorded. Calculation status: {calculation?.status ?? "unavailable"}.
                  </p>
                  {calculation && calculation.omc_remittable_total != null && (
                    <p className="mt-1 text-sm text-gray-700 dark:text-gray-200">
                      OMC-remittable petroleum tax total:{" "}
                      <span className="font-semibold">
                        {calculation.omc_remittable_total} {selectedBatch.currency_code}
                      </span>
                    </p>
                  )}
                  {calculation && calculation.lines.length > 0 && (
                    <div className="mt-3 overflow-x-auto">
                      <table className="min-w-full text-left text-xs">
                        <thead>
                          <tr className="border-b border-gray-200 uppercase tracking-wide text-gray-500 dark:border-gray-700 dark:text-gray-400">
                            <th className="py-1.5 pr-3">Product</th>
                            <th className="py-1.5 pr-3">Quantity</th>
                            <th className="py-1.5 pr-3">Component</th>
                            <th className="py-1.5 pr-3">Calculated</th>
                            <th className="py-1.5 pr-3">Reported</th>
                            <th className="py-1.5 pr-3">Liability</th>
                            <th className="py-1.5">Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {calculation.lines.flatMap((line) =>
                            line.components.map((component) => (
                              <tr key={`${line.line.id}-${component.component_code}`} className="border-b border-gray-100 last:border-0 dark:border-gray-700">
                                <td className="py-1.5 pr-3">{line.line.product_name}</td>
                                <td className="py-1.5 pr-3">{line.line.quantity} {line.line.unit}</td>
                                <td className="py-1.5 pr-3">{component.component_code}</td>
                                <td className="py-1.5 pr-3">{component.calculated_amount ?? "—"}</td>
                                <td className="py-1.5 pr-3">{component.reported_amount ?? "—"}</td>
                                <td className="py-1.5 pr-3">{component.liability?.remitting_party ?? "—"}</td>
                                <td className="py-1.5">{component.status}</td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>

                <PetroleumReviewPanel
                  businessId={scopedBusinessId ?? undefined}
                  batchId={selectedBatch.id}
                  batchStatus={selectedBatch.status}
                  reviews={selectedReviews as Array<Record<string, unknown>>}
                />
              </>
            )}
          </div>
        </div>
      </TierGate>
    </PracticeClientBooksFrame>
  )
}
