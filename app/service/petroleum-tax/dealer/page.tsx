import { notFound } from "next/navigation"
import Link from "next/link"
import PracticeClientBooksFrame from "@/components/practice/PracticeClientBooksFrame"
import TierGate from "@/components/service/TierGate"
import PageHeader from "@/components/ui/PageHeader"
import PetroleumFinancialScreen from "@/components/service/petroleumTax/PetroleumFinancialScreen"
import { loadPracticeClientBooksPage } from "@/lib/practice/loadPracticeClientBooksPage"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { resolvePetroleumTaxPageAccess } from "@/lib/service/petroleumTax/petroleumTaxPageAccess"
import { loadFinancialDataset } from "@/lib/service/petroleumTax/financial/financialLoader"

export const metadata = { title: "Dealer accounting — Finza" }

type Props = {
  searchParams: Promise<{ business_id?: string }>
}

/**
 * Dealer financial accounting (Stage 07).
 *
 * Supports the tenant-approved arrangement only (company-owned, dealer-operated,
 * commission or independent), with explicit principal/agent and gross/net
 * presentation. No contract assumption is made in code.
 */
export default async function ServicePetroleumDealerPage({ searchParams }: Props) {
  const { context, businessId } = await loadPracticeClientBooksPage(searchParams)
  const supabase = await createSupabaseServerClient()
  const access = await resolvePetroleumTaxPageAccess({ supabase, context, businessId })
  if (access.kind === "unavailable") {
    notFound()
  }

  const scopedBusinessId = context.kind === "service" ? businessId : null
  const dataset = scopedBusinessId
    ? await loadFinancialDataset(supabase, scopedBusinessId, "dealer")
    : { configs: [], events: [], reviews: [], accounts: [] }

  return (
    <PracticeClientBooksFrame context={context}>
      <TierGate minTier="business">
        <div className="min-h-screen bg-gradient-to-br from-gray-50 via-white to-gray-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900">
          <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:px-8">
            <PageHeader
              title="Dealer accounting"
              subtitle="Record dealer recognition, commissions, contractual adjustments and settlements under the approved arrangement."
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
              Principal-versus-agent and gross-versus-net presentation come from the tenant-approved
              configuration for the contract in force. Dealer margins are not assumed to be an OMC
              expense and dealer settlements never rewrite the original recognition.
            </p>
            {scopedBusinessId ? (
              <PetroleumFinancialScreen
                category="dealer"
                businessId={scopedBusinessId}
                configs={dataset.configs}
                events={dataset.events}
                reviews={dataset.reviews}
                accounts={dataset.accounts}
              />
            ) : (
              <div className="rounded-xl border border-gray-200 bg-white p-6 text-sm text-gray-600 shadow dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300">
                Open this area from a Service business to review its dealer accounting.
              </div>
            )}
          </div>
        </div>
      </TierGate>
    </PracticeClientBooksFrame>
  )
}
