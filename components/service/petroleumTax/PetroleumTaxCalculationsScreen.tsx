import Link from "next/link"
import PageHeader from "@/components/ui/PageHeader"
import type { BatchCalculation, CalculationStatus } from "@/lib/service/petroleumTax/calculation/types"

/**
 * Petroleum Tax Calculations screen (Stage 05) — read-only previews.
 *
 * Calculated amounts are shown only when approved, effective configuration
 * exists. Missing configuration, unresolved legal positions and source
 * discrepancies are surfaced explicitly; the journal preview is never saved
 * or posted and is never fabricated to force a balance.
 */

const STATUS_LABELS: Record<CalculationStatus, string> = {
  ready: "Ready for preview",
  configuration_missing: "Configuration missing",
  legal_confirmation_required: "Legal confirmation required",
  discrepancy: "Calculation discrepancy",
  invalid_source: "Invalid source data",
}

const STATUS_STYLES: Record<CalculationStatus, string> = {
  ready: "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200",
  configuration_missing: "bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200",
  legal_confirmation_required: "bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200",
  discrepancy: "bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200",
  invalid_source: "bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200",
}

type BatchOption = {
  id: string
  external_batch_id: string
  external_version: number
  business_date: string
  source_system: string
  status: string
  record_count: number
  declared_net: string
}

function StatusBadge({ status }: { status: CalculationStatus }) {
  return (
    <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${STATUS_STYLES[status]}`}>
      {STATUS_LABELS[status]}
    </span>
  )
}

function EmptyState({ message }: { message: string }) {
  return (
    <p className="rounded-lg border border-dashed border-gray-300 bg-gray-50 px-4 py-3 text-sm text-gray-500 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-400">
      {message}
    </p>
  )
}

function formatDecimal(value: string | null): string {
  return value ?? "—"
}

function ruleDescription(component: BatchCalculation["lines"][number]["components"][number]): string {
  const rule = component.rule
  if (!rule) return "No approved rule"
  if (rule.calculation_basis === "per_unit_fixed") {
    return `${rule.fixed_amount ?? "?"} per ${rule.basis_unit ?? "unit"} · v${rule.version}`
  }
  return `${rule.rate_percent ?? "?"}% of ${rule.percentage_base ?? "?"} · v${rule.version}`
}

export default function PetroleumTaxCalculationsScreen({
  batches,
  calculation,
}: {
  batches: BatchOption[]
  calculation: BatchCalculation | null
}) {
  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-50 via-white to-gray-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900">
      <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:px-8">
        <PageHeader
          title="Tax calculations"
          subtitle="Configuration-driven petroleum tax previews from accepted OMC batches. Nothing is posted."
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
          Amounts are calculated only from approved, effective-dated rules, liability
          configurations and this business's approved accounting policies. Missing configuration
          or unresolved legal positions block the affected component; no default rate, basis,
          remitter or price is ever assumed.
        </p>

        <section className="mb-6 rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
            Select a batch ({batches.length})
          </h2>
          {batches.length === 0 ? (
            <div className="mt-4">
              <EmptyState message="No accepted sales batches are available for calculation yet." />
            </div>
          ) : (
            <div className="mt-4 flex flex-wrap gap-2">
              {batches.slice(0, 30).map((batch) => {
                const selected = calculation?.batch.id === batch.id
                return (
                  <Link
                    key={batch.id}
                    href={`/service/petroleum-tax/calculations?batch_id=${batch.id}`}
                    className={`rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                      selected
                        ? "border-blue-500 bg-blue-50 text-blue-800 dark:bg-blue-950 dark:text-blue-200"
                        : "border-gray-300 text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-800"
                    }`}
                  >
                    {batch.source_system} · {batch.business_date} · {batch.external_batch_id} (v
                    {batch.external_version})
                  </Link>
                )
              })}
            </div>
          )}
        </section>

        {!calculation ? (
          <section className="rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
            <EmptyState message="Select an accepted batch above to view its tax calculation and accounting preview." />
          </section>
        ) : (
          <>
            <section className="mb-6 rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
                  {calculation.batch.source_system} · {calculation.batch.business_date} ·{" "}
                  {calculation.batch.external_batch_id} (v{calculation.batch.external_version})
                </h2>
                <div className="flex items-center gap-2">
                  {calculation.batch.status === "superseded" && (
                    <span className="rounded-full bg-gray-200 px-2.5 py-0.5 text-xs font-medium text-gray-600 dark:bg-gray-700 dark:text-gray-300">
                      Superseded source
                    </span>
                  )}
                  <StatusBadge status={calculation.status} />
                </div>
              </div>
              {calculation.issues.length > 0 && (
                <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-gray-600 dark:text-gray-400">
                  {calculation.issues.map((issue, index) => (
                    <li key={index}>{issue}</li>
                  ))}
                </ul>
              )}
              {calculation.omc_remittable_total != null && (
                <p className="mt-2 text-sm text-gray-700 dark:text-gray-200">
                  OMC-remittable petroleum tax total:{" "}
                  <span className="font-semibold">{calculation.omc_remittable_total} {calculation.batch.currency_code}</span>
                </p>
              )}
            </section>

            {calculation.lines.map((line) => (
              <section
                key={line.line.id}
                className="mb-6 rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
                    Line {line.line.line_no} · {line.line.product_name} ({line.line.product_code}) ·{" "}
                    {line.line.quantity} {line.line.unit} · {line.line.transaction_classification}
                  </h3>
                  <StatusBadge status={line.status} />
                </div>
                {line.components.length === 0 ? (
                  <div className="mt-3">
                    <EmptyState message="No approved component rules apply to this product on the business date." />
                  </div>
                ) : (
                  <div className="mt-3 overflow-x-auto">
                    <table className="min-w-full text-left text-sm">
                      <thead>
                        <tr className="border-b border-gray-200 text-xs uppercase tracking-wide text-gray-500 dark:border-gray-700 dark:text-gray-400">
                          <th className="py-2 pr-4">Component</th>
                          <th className="py-2 pr-4">Rule / basis</th>
                          <th className="py-2 pr-4">Calculated</th>
                          <th className="py-2 pr-4">Reported</th>
                          <th className="py-2 pr-4">Difference</th>
                          <th className="py-2 pr-4">Liability</th>
                          <th className="py-2">Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {line.components.map((component) => (
                          <tr
                            key={`${line.line.id}-${component.component_code}`}
                            className="border-b border-gray-100 align-top last:border-0 dark:border-gray-700"
                          >
                            <td className="py-2 pr-4">
                              <div className="font-medium text-gray-900 dark:text-gray-100">
                                {component.component_name}
                              </div>
                              <div className="text-xs text-gray-500 dark:text-gray-400">
                                {component.component_code} · {component.classification}
                              </div>
                              {component.rule?.source && (
                                <div className="text-xs text-gray-500 dark:text-gray-400">
                                  {component.rule.source.issuing_authority} —{" "}
                                  {component.rule.source.document_title} (v
                                  {component.rule.source.version_label})
                                </div>
                              )}
                            </td>
                            <td className="py-2 pr-4 text-xs text-gray-600 dark:text-gray-400">
                              {ruleDescription(component)}
                              {component.basis_amount != null && (
                                <div>Basis: {component.basis_amount}</div>
                              )}
                              {component.rule?.override_kind && (
                                <div className="text-blue-700 dark:text-blue-300">
                                  {component.rule.override_kind === "suspension"
                                    ? "Suspended"
                                    : "Temporary override"}
                                </div>
                              )}
                            </td>
                            <td className="py-2 pr-4 font-medium text-gray-900 dark:text-gray-100">
                              {formatDecimal(component.calculated_amount)}
                            </td>
                            <td className="py-2 pr-4 text-gray-600 dark:text-gray-400">
                              {formatDecimal(component.reported_amount)}
                            </td>
                            <td
                              className={`py-2 pr-4 ${
                                component.difference && component.difference !== "0.00"
                                  ? "font-medium text-amber-700 dark:text-amber-300"
                                  : "text-gray-600 dark:text-gray-400"
                              }`}
                            >
                              {formatDecimal(component.difference)}
                            </td>
                            <td className="py-2 pr-4 text-xs text-gray-600 dark:text-gray-400">
                              {component.liability ? (
                                <>
                                  <div>
                                    Liable: {component.liability.liable_party} · Remitting:{" "}
                                    {component.liability.remitting_party ?? "—"}
                                  </div>
                                  <div>Payee: {component.liability.payee_authority}</div>
                                  <div>Tax point: {component.liability.tax_point}</div>
                                </>
                              ) : (
                                "—"
                              )}
                            </td>
                            <td className="py-2">
                              <StatusBadge status={component.status} />
                              {component.issues.length > 0 && (
                                <ul className="mt-1 list-disc pl-4 text-xs text-gray-500 dark:text-gray-400">
                                  {component.issues.map((issue, index) => (
                                    <li key={index}>{issue}</li>
                                  ))}
                                </ul>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            ))}

            <section className="rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
                  Accounting preview (not posted, not postable)
                </h2>
                <div className="flex items-center gap-2">
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                      calculation.journal_preview.status === "ready"
                        ? "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200"
                        : calculation.journal_preview.status === "adjustment"
                          ? "bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200"
                          : calculation.journal_preview.status === "no_entry_required"
                            ? "bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300"
                            : "bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200"
                    }`}
                  >
                    {calculation.journal_preview.status === "ready"
                      ? "Complete sale preview"
                      : calculation.journal_preview.status === "adjustment"
                        ? "Adjustment-only preview"
                        : calculation.journal_preview.status === "no_entry_required"
                          ? "No entry required"
                          : "Incomplete — details required"}
                  </span>
                  {calculation.journal_preview.status !== "no_entry_required" && (
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                        calculation.journal_preview.balanced
                          ? "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200"
                          : "bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200"
                      }`}
                    >
                      {calculation.journal_preview.balanced ? "Balanced" : "Not balanced"}
                    </span>
                  )}
                </div>
              </div>

              <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                Approved accounting basis:{" "}
                {calculation.journal_preview.basis.source_sale_recorded == null
                  ? "no approved policy determines the basis"
                  : calculation.journal_preview.basis.source_sale_recorded
                    ? `source sale already recorded (${calculation.journal_preview.basis.source_journal_reference ?? "reference missing"})`
                    : "source sale not yet recorded"}
                {calculation.journal_preview.basis.sales_amount_basis
                  ? ` · ${calculation.journal_preview.basis.sales_amount_basis.replace("_", "-")} sales basis`
                  : ""}
                {calculation.journal_preview.basis.revenue_treatment
                  ? ` · ${calculation.journal_preview.basis.revenue_treatment.replace("_", " ")}`
                  : ""}
              </p>

              {calculation.journal_preview.notes.length > 0 && (
                <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-gray-600 dark:text-gray-400">
                  {calculation.journal_preview.notes.map((note, index) => (
                    <li key={index}>{note}</li>
                  ))}
                </ul>
              )}

              {calculation.journal_preview.lines.length > 0 && (
                <div className="mt-3 overflow-x-auto">
                  <table className="min-w-full text-left text-sm">
                    <thead>
                      <tr className="border-b border-gray-200 text-xs uppercase tracking-wide text-gray-500 dark:border-gray-700 dark:text-gray-400">
                        <th className="py-2 pr-4">Side</th>
                        <th className="py-2 pr-4">Account</th>
                        <th className="py-2 pr-4">Amount</th>
                        <th className="py-2">Description</th>
                      </tr>
                    </thead>
                    <tbody>
                      {calculation.journal_preview.lines.map((line, index) => (
                        <tr
                          key={index}
                          className="border-b border-gray-100 last:border-0 dark:border-gray-700"
                        >
                          <td className="py-2 pr-4 font-medium capitalize text-gray-900 dark:text-gray-100">
                            {line.side}
                          </td>
                          <td className="py-2 pr-4 text-gray-700 dark:text-gray-300">
                            {line.account_code ?? "—"} {line.account_name ?? ""}
                          </td>
                          <td className="py-2 pr-4 text-gray-900 dark:text-gray-100">{line.amount}</td>
                          <td className="py-2 text-xs text-gray-600 dark:text-gray-400">
                            {line.description}
                          </td>
                        </tr>
                      ))}
                      <tr className="text-xs font-medium text-gray-700 dark:text-gray-300">
                        <td className="py-2 pr-4" />
                        <td className="py-2 pr-4">Totals</td>
                        <td className="py-2 pr-4">
                          DR {calculation.journal_preview.debit_total} / CR{" "}
                          {calculation.journal_preview.credit_total}
                        </td>
                        <td className="py-2" />
                      </tr>
                    </tbody>
                  </table>
                </div>
              )}

              {calculation.journal_preview.missing.length > 0 && (
                <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 dark:border-amber-900 dark:bg-amber-950/40">
                  <p className="text-xs font-semibold text-amber-900 dark:text-amber-100">
                    Missing requirements (no amounts fabricated)
                  </p>
                  <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-amber-800 dark:text-amber-200">
                    {calculation.journal_preview.missing.map((entry, index) => (
                      <li key={index}>{entry}</li>
                    ))}
                  </ul>
                </div>
              )}

              {calculation.journal_preview.treatments.length > 0 && (
                <div className="mt-3">
                  <p className="text-xs font-semibold text-gray-700 dark:text-gray-300">
                    Non-OMC component treatments
                  </p>
                  <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-gray-600 dark:text-gray-400">
                    {calculation.journal_preview.treatments.map((entry, index) => (
                      <li key={index}>
                        {entry.component_code}: {entry.description}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  )
}
