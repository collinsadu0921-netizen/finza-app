import Link from "next/link"
import PageHeader from "@/components/ui/PageHeader"
import type { PetroleumImportsSnapshot } from "@/lib/service/petroleumTax/importsLoader"

/**
 * Petroleum Tax Data Imports screen (Stage 04) — read-only.
 *
 * Shows received OMC sales batches (source system, business date, product and
 * quantity summary, declared totals, status, source reference) and recent
 * rejected submissions with their validation errors. Batches are staged only:
 * no tax is calculated, no liability recognised and no journal is posted.
 */

function EmptyState({ message }: { message: string }) {
  return (
    <p className="rounded-lg border border-dashed border-gray-300 bg-gray-50 px-4 py-3 text-sm text-gray-500 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-400">
      {message}
    </p>
  )
}

function StatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    accepted: "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200",
    superseded: "bg-gray-200 text-gray-600 dark:bg-gray-700 dark:text-gray-300",
  }
  return (
    <span
      className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${styles[status] ?? styles.superseded}`}
    >
      {status === "accepted" ? "Accepted" : "Superseded"}
    </span>
  )
}

export default function PetroleumTaxImportsScreen({
  snapshot,
}: {
  snapshot: PetroleumImportsSnapshot
}) {
  const { batches, rejections } = snapshot

  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-50 via-white to-gray-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900">
      <div className="mx-auto max-w-5xl px-4 py-8 sm:px-6 lg:px-8">
        <PageHeader
          title="Data imports"
          subtitle="Sales batches received from your OMC source system."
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
          Read-only staging view. Accepted batches are stored exactly as submitted by the source
          system and are never overwritten. Batches are not calculated or posted in this stage.
        </p>

        <section className="mb-6 rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
            Received batches ({batches.length})
          </h2>
          {batches.length === 0 ? (
            <div className="mt-4">
              <EmptyState message="No sales batches have been received yet. Batches are sent by your OMC source system to the secure ingestion API." />
            </div>
          ) : (
            <ul className="mt-4 space-y-3">
              {batches.map((batch) => (
                <li
                  key={batch.id}
                  className="rounded-lg border border-gray-200 p-4 dark:border-gray-700"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium text-gray-900 dark:text-white">
                      {batch.source_system} · {batch.business_date}
                      {batch.outlet_ref ? ` · ${batch.outlet_ref}` : ""}
                    </span>
                    <div className="flex items-center gap-2">
                      {batch.correction_of_batch_id && (
                        <span className="rounded-full bg-blue-50 px-2.5 py-0.5 text-xs font-medium text-blue-700 dark:bg-blue-950 dark:text-blue-300">
                          Correction
                        </span>
                      )}
                      <StatusBadge status={batch.status} />
                    </div>
                  </div>
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    Batch {batch.external_batch_id} (v{batch.external_version}) · {batch.record_count}{" "}
                    lines · Declared net {batch.declared_net}
                    {batch.source_reference ? ` · Ref: ${batch.source_reference}` : ""}
                  </p>
                  {batch.products.length > 0 && (
                    <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                      {batch.products
                        .map((product) => `${product.product_code} ${product.quantity} ${product.unit}`)
                        .join(" · ")}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
            Recent rejected submissions
          </h2>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            Rejected submissions store validation errors only — no financial lines are retained
            from a rejected batch.
          </p>
          {rejections.length === 0 ? (
            <div className="mt-4">
              <EmptyState message="No rejected submissions recorded." />
            </div>
          ) : (
            <ul className="mt-4 space-y-3">
              {rejections.map((rejection) => (
                <li
                  key={rejection.id}
                  className="rounded-lg border border-red-200 bg-red-50 p-4 dark:border-red-900 dark:bg-red-950/40"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium text-red-900 dark:text-red-100">
                      {rejection.source_system} · {rejection.external_batch_id} (v
                      {rejection.external_version})
                    </span>
                    <span className="text-xs text-red-700 dark:text-red-300">
                      {rejection.business_date ?? "—"}
                    </span>
                  </div>
                  <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-red-800 dark:text-red-200">
                    {rejection.errors.map((error, index) => (
                      <li key={`${rejection.id}-${index}`}>
                        <span className="font-mono">{error.code}</span>: {error.message}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  )
}
