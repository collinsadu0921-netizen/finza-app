import Link from "next/link"
import PageHeader from "@/components/ui/PageHeader"

/**
 * Petroleum Tax module landing screen (Stage 01 foundation).
 *
 * Informational only: no calculations, no financial data and no actions.
 * The module is enabled for this business but not configured — configuration
 * screens, tax rules and reconciliation are delivered in later stages.
 */

const FUTURE_CONFIGURATION_AREAS = [
  {
    title: "Tax rules",
    description:
      "Petroleum tax rules and rates will be configured here in a later stage, reusing the existing tax infrastructure.",
  },
  {
    title: "Integration",
    description:
      "Alignment with the existing chart of accounts, general ledger, CIT and VAT infrastructure will be set up here in a later stage.",
  },
  {
    title: "Reconciliation",
    description:
      "Petroleum tax returns and ledger reconciliation will be reviewed here in a later stage.",
  },
] as const

export default function PetroleumTaxSetupScreen() {
  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-50 via-white to-gray-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900">
      <div className="mx-auto max-w-3xl px-4 py-8 sm:px-6 lg:px-8">
        <PageHeader
          title="Petroleum Tax"
          subtitle="Petroleum-related tax accounting and reconciliation for your business."
        />

        <section className="mb-6 rounded-xl border border-amber-200 bg-amber-50 p-6 dark:border-amber-900 dark:bg-amber-950/40">
          <span className="inline-flex items-center rounded-full bg-amber-100 px-3 py-1 text-xs font-semibold text-amber-800 dark:bg-amber-900 dark:text-amber-200">
            Setup required
          </span>
          <p className="mt-3 text-sm leading-relaxed text-amber-900 dark:text-amber-100">
            The Petroleum Tax module is enabled for this business. Configure reference data, tax
            rules, imports, calculations, review/posting and the UPPF/dealer financial areas below.
            Nothing is posted automatically, and no petroleum tax figures are calculated without
            approved configuration and source evidence.
          </p>
          <Link
            href="/service/petroleum-tax/reference"
            className="mt-4 inline-flex items-center rounded-lg bg-amber-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-amber-700"
          >
            View reference data
          </Link>
          <Link
            href="/service/petroleum-tax/rules"
            className="mt-4 ml-3 inline-flex items-center rounded-lg border border-amber-300 bg-white px-4 py-2 text-sm font-medium text-amber-800 transition-colors hover:bg-amber-50 dark:border-amber-800 dark:bg-transparent dark:text-amber-200 dark:hover:bg-amber-950/40"
          >
            View tax rules
          </Link>
          <Link
            href="/service/petroleum-tax/levy-rates"
            className="mt-4 ml-3 inline-flex items-center rounded-lg border border-amber-300 bg-white px-4 py-2 text-sm font-medium text-amber-800 transition-colors hover:bg-amber-50 dark:border-amber-800 dark:bg-transparent dark:text-amber-200 dark:hover:bg-amber-950/40"
          >
            Levy rates
          </Link>
          <Link
            href="/service/petroleum-tax/imports"
            className="mt-4 ml-3 inline-flex items-center rounded-lg border border-amber-300 bg-white px-4 py-2 text-sm font-medium text-amber-800 transition-colors hover:bg-amber-50 dark:border-amber-800 dark:bg-transparent dark:text-amber-200 dark:hover:bg-amber-950/40"
          >
            View data imports
          </Link>
          <Link
            href="/service/petroleum-tax/calculations"
            className="mt-4 ml-3 inline-flex items-center rounded-lg border border-amber-300 bg-white px-4 py-2 text-sm font-medium text-amber-800 transition-colors hover:bg-amber-50 dark:border-amber-800 dark:bg-transparent dark:text-amber-200 dark:hover:bg-amber-950/40"
          >
            View tax calculations
          </Link>
          <Link
            href="/service/petroleum-tax/reviews"
            className="mt-4 ml-3 inline-flex items-center rounded-lg border border-amber-300 bg-white px-4 py-2 text-sm font-medium text-amber-800 transition-colors hover:bg-amber-50 dark:border-amber-800 dark:bg-transparent dark:text-amber-200 dark:hover:bg-amber-950/40"
          >
            Review &amp; post
          </Link>
          <Link
            href="/service/petroleum-tax/uppf"
            className="mt-4 ml-3 inline-flex items-center rounded-lg border border-amber-300 bg-white px-4 py-2 text-sm font-medium text-amber-800 transition-colors hover:bg-amber-50 dark:border-amber-800 dark:bg-transparent dark:text-amber-200 dark:hover:bg-amber-950/40"
          >
            UPPF accounting
          </Link>
          <Link
            href="/service/petroleum-tax/dealer"
            className="mt-4 ml-3 inline-flex items-center rounded-lg border border-amber-300 bg-white px-4 py-2 text-sm font-medium text-amber-800 transition-colors hover:bg-amber-50 dark:border-amber-800 dark:bg-transparent dark:text-amber-200 dark:hover:bg-amber-950/40"
          >
            Dealer accounting
          </Link>
          <Link
            href="/service/petroleum-tax/compliance"
            className="mt-4 ml-3 inline-flex items-center rounded-lg border border-amber-300 bg-white px-4 py-2 text-sm font-medium text-amber-800 transition-colors hover:bg-amber-50 dark:border-amber-800 dark:bg-transparent dark:text-amber-200 dark:hover:bg-amber-950/40"
          >
            Tax compliance
          </Link>
          <Link
            href="/service/petroleum-tax/returns"
            className="mt-4 ml-3 inline-flex items-center rounded-lg border border-amber-300 bg-white px-4 py-2 text-sm font-medium text-amber-800 transition-colors hover:bg-amber-50 dark:border-amber-800 dark:bg-transparent dark:text-amber-200 dark:hover:bg-amber-950/40"
          >
            Tax returns &amp; reconciliation
          </Link>
          <Link
            href="/service/petroleum-tax/movements"
            className="mt-4 ml-3 inline-flex items-center rounded-lg border border-amber-300 bg-white px-4 py-2 text-sm font-medium text-amber-800 transition-colors hover:bg-amber-50 dark:border-amber-800 dark:bg-transparent dark:text-amber-200 dark:hover:bg-amber-950/40"
          >
            External fuel movements
          </Link>
          <Link
            href="/service/petroleum-tax/cogs"
            className="mt-4 ml-3 inline-flex items-center rounded-lg border border-amber-300 bg-white px-4 py-2 text-sm font-medium text-amber-800 transition-colors hover:bg-amber-50 dark:border-amber-800 dark:bg-transparent dark:text-amber-200 dark:hover:bg-amber-950/40"
          >
            Petroleum COGS
          </Link>
        </section>

        <section className="rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
            Planned configuration areas
          </h2>
          <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
            These areas will become available as the module is rolled out. Nothing here is
            active yet.
          </p>
          <ul className="mt-4 space-y-4">
            {FUTURE_CONFIGURATION_AREAS.map((area) => (
              <li
                key={area.title}
                className="rounded-lg border border-gray-200 p-4 dark:border-gray-700"
              >
                <div className="flex items-center justify-between gap-3">
                  <h3 className="text-sm font-medium text-gray-900 dark:text-white">
                    {area.title}
                  </h3>
                  <span className="inline-flex items-center rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium text-gray-500 dark:bg-gray-700 dark:text-gray-300">
                    Not available yet
                  </span>
                </div>
                <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
                  {area.description}
                </p>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  )
}
