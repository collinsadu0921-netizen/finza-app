import Link from "next/link"
import PageHeader from "@/components/ui/PageHeader"
import type { PetroleumTaxRulesSnapshot, PetroleumRuleView } from "@/lib/service/petroleumTax/taxRulesLoader"

/**
 * Petroleum Tax Rules screen (Stage 03) — read-only.
 *
 * Shows APPROVED official statutory rules (approved + superseded history is
 * readable), liability & remittance configurations, and this business's
 * accounting policies. Missing configuration is clearly distinguished. No
 * estimated liabilities, invented rates or nonfunctional actions.
 */

const CLASSIFICATION_LABELS: Record<string, string> = {
  statutory_tax: "Statutory tax",
  statutory_levy: "Statutory levy",
  regulatory_margin: "Regulatory / distribution margin",
  commercial_margin: "Commercial margin",
  claim_recovery: "Claim / recovery",
}

const PARTY_LABELS: Record<string, string> = {
  omc: "OMC",
  bidec: "BIDEC",
  marketer: "Marketer",
  dealer: "Dealer",
  importer: "Importer",
  other: "Other",
}

const TAX_POINT_LABELS: Record<string, string> = {
  importation: "Importation",
  ex_factory: "Ex-factory / refinery gate",
  first_sale: "First sale",
  bulk_sale: "Bulk sale / depot",
  retail_sale: "Retail sale / pump",
  other: "Other",
}

function StatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    approved: "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200",
    superseded: "bg-gray-200 text-gray-600 dark:bg-gray-700 dark:text-gray-300",
    draft: "bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200",
  }
  const labels: Record<string, string> = {
    approved: "Approved",
    superseded: "Superseded",
    draft: "Draft",
  }
  return (
    <span
      className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${styles[status] ?? styles.draft}`}
    >
      {labels[status] ?? status}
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

function formatRuleValue(rule: PetroleumRuleView): string {
  if (rule.calculation_basis === "per_unit_fixed") {
    return `${rule.currency_code} ${rule.fixed_amount ?? "—"} per ${rule.basis_unit ?? "unit"}`
  }
  return `${rule.rate_percent ?? "—"}%`
}

export default function PetroleumTaxRulesScreen({ snapshot }: { snapshot: PetroleumTaxRulesSnapshot }) {
  const { rules, liabilityConfigs, policies, accountsById, catalogueComponents } = snapshot
  const approvedRules = rules.filter((r) => r.status === "approved")
  const componentsWithoutRules =
    catalogueComponents.length > 0 && approvedRules.length === 0 ? catalogueComponents : []

  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-50 via-white to-gray-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900">
      <div className="mx-auto max-w-5xl px-4 py-8 sm:px-6 lg:px-8">
        <PageHeader
          title="Petroleum tax rules"
          subtitle="Official statutory rules, legal liability and remittance configuration, and this business's accounting policies."
          actions={
            <div className="flex flex-wrap gap-2">
              <Link
                href="/service/petroleum-tax/levy-rates"
                className="inline-flex items-center rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
              >
                Levy rates
              </Link>
              <Link
                href="/service/petroleum-tax"
                className="inline-flex items-center rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-800"
              >
                Back to Petroleum Tax
              </Link>
            </div>
          }
        />

        <p className="mb-6 text-sm text-gray-500 dark:text-gray-400">
          Read-only. Statutory rules and liability configurations are maintained and approved by
          Finza platform administrators with maker/checker separation; this business approves its
          own accounting policies. Business-specific levy rates are managed on the{" "}
          <Link href="/service/petroleum-tax/levy-rates" className="underline">
            Levy Rates
          </Link>{" "}
          screen. No tax liabilities are calculated or posted here.
        </p>

        {/* Approved tax rules */}
        <section className="mb-6 rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
            Statutory rules ({approvedRules.length} approved)
          </h2>
          {rules.length === 0 ? (
            <div className="mt-4 space-y-3">
              <EmptyState message="No petroleum tax rules have been approved yet. Statutory rules are configured and approved by Finza platform administrators from verified official sources." />
              {componentsWithoutRules.length > 0 && (
                <p className="text-xs text-amber-700 dark:text-amber-300">
                  Missing configuration: {componentsWithoutRules.length} catalogue components have
                  no approved rule.
                </p>
              )}
            </div>
          ) : (
            <div className="mt-4 overflow-x-auto">
              <table className="min-w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-gray-200 text-xs uppercase tracking-wide text-gray-500 dark:border-gray-700 dark:text-gray-400">
                    <th className="py-2 pr-4">Component</th>
                    <th className="py-2 pr-4">Product</th>
                    <th className="py-2 pr-4">Rate / basis</th>
                    <th className="py-2 pr-4">Effective</th>
                    <th className="py-2 pr-4">Source</th>
                    <th className="py-2">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {rules.map((rule) => (
                    <tr
                      key={rule.id}
                      className="border-b border-gray-100 last:border-0 dark:border-gray-700"
                    >
                      <td className="py-2 pr-4">
                        <div className="font-medium text-gray-900 dark:text-gray-100">
                          {rule.component?.name ?? rule.id}
                        </div>
                        <div className="text-xs text-gray-500 dark:text-gray-400">
                          {CLASSIFICATION_LABELS[rule.component?.classification ?? ""] ??
                            rule.component?.classification}{" "}
                          · v{rule.version}
                        </div>
                      </td>
                      <td className="py-2 pr-4 text-gray-600 dark:text-gray-400">
                        {rule.product ? `${rule.product.name} (${rule.product.unit})` : "—"}
                      </td>
                      <td className="py-2 pr-4 font-medium text-gray-900 dark:text-gray-100">
                        {formatRuleValue(rule)}
                      </td>
                      <td className="py-2 pr-4 text-gray-600 dark:text-gray-400">
                        {rule.effective_start_date} → {rule.effective_end_date}
                      </td>
                      <td className="py-2 pr-4 text-xs text-gray-500 dark:text-gray-400">
                        {rule.source
                          ? `${rule.source.issuing_authority} — ${rule.source.document_title}`
                          : "—"}
                        {rule.pricing_window_code ? ` · Window ${rule.pricing_window_code}` : ""}
                      </td>
                      <td className="py-2">
                        <div className="flex items-center gap-2">
                          <StatusBadge status={rule.status} />
                          {rule.override_kind && (
                            <span className="rounded-full bg-blue-50 px-2.5 py-0.5 text-xs font-medium text-blue-700 dark:bg-blue-950 dark:text-blue-300">
                              {rule.override_kind === "suspension" ? "Suspension" : "Temporary override"}
                            </span>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Liability & remittance */}
        <section className="mb-6 rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
            Legal liability & remittance
          </h2>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            Who is legally liable, who collects and who remits, per component and product. Positions
            not yet legally confirmed cannot be approved for production use.
          </p>
          {liabilityConfigs.length === 0 ? (
            <div className="mt-4">
              <EmptyState message="No liability and remittance configurations have been approved yet." />
            </div>
          ) : (
            <ul className="mt-4 space-y-3">
              {liabilityConfigs.map((config) => (
                <li
                  key={config.id}
                  className="rounded-lg border border-gray-200 p-4 dark:border-gray-700"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium text-gray-900 dark:text-white">
                      {config.component?.name ?? config.id} — {config.product?.name ?? "—"}
                    </span>
                    <div className="flex items-center gap-2">
                      {config.legal_position === "legal_confirmation_required" && (
                        <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-900 dark:text-amber-200">
                          Legal confirmation required
                        </span>
                      )}
                      <StatusBadge status={config.status} />
                    </div>
                  </div>
                  <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
                    Liable: {PARTY_LABELS[config.liable_party] ?? config.liable_party}
                    {config.collecting_party
                      ? ` · Collecting: ${PARTY_LABELS[config.collecting_party] ?? config.collecting_party}`
                      : ""}
                    {config.remitting_party
                      ? ` · Remitting: ${PARTY_LABELS[config.remitting_party] ?? config.remitting_party}`
                      : ""}
                  </p>
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    Payee: {config.payee_authority} · Tax point:{" "}
                    {TAX_POINT_LABELS[config.tax_point] ?? config.tax_point} ·{" "}
                    {config.effective_start_date} → {config.effective_end_date} · v{config.version}
                    {config.source ? ` · ${config.source.issuing_authority} — ${config.source.document_title}` : ""}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Business accounting policies */}
        <section className="rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
            Your accounting policies
          </h2>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            This business's petroleum accounting treatment, mapped to its own chart of accounts.
            Policies require approval by the business owner or an accountant (a different person
            from the maker). No accounts are created automatically.
          </p>
          {policies.length === 0 ? (
            <div className="mt-4">
              <EmptyState message="No petroleum accounting policies configured for this business yet. Owners or admins can draft policies that an accountant then approves." />
            </div>
          ) : (
            <ul className="mt-4 space-y-3">
              {policies.map((policy) => {
                const liabilityAccount = policy.liability_account_id
                  ? accountsById.get(policy.liability_account_id)
                  : null
                const clearingAccount = policy.clearing_account_id
                  ? accountsById.get(policy.clearing_account_id)
                  : null
                return (
                  <li
                    key={policy.id}
                    className="rounded-lg border border-gray-200 p-4 dark:border-gray-700"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-medium text-gray-900 dark:text-white">
                        {policy.component?.name ?? policy.id} — {policy.product?.name ?? "—"} · v
                        {policy.version}
                      </span>
                      <StatusBadge status={policy.status} />
                    </div>
                    <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
                      {policy.remitting_arrangement
                        ? `Remittance: ${policy.remitting_arrangement === "omc_remits" ? "OMC remits" : "BIDEC remits"}`
                        : "Remittance: not set"}
                      {liabilityAccount ? ` · Liability account: ${liabilityAccount.code} ${liabilityAccount.name}` : ""}
                      {clearingAccount ? ` · Clearing account: ${clearingAccount.code} ${clearingAccount.name}` : ""}
                    </p>
                    <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                      {policy.effective_start_date} → {policy.effective_end_date}
                      {policy.supplier_cost_treatment ? ` · Supplier cost: ${policy.supplier_cost_treatment}` : ""}
                      {policy.recoverable_classification ? ` · Recoverability: ${policy.recoverable_classification}` : ""}
                      {policy.revenue_cost_treatment ? ` · Treatment: ${policy.revenue_cost_treatment}` : ""}
                    </p>
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  )
}
