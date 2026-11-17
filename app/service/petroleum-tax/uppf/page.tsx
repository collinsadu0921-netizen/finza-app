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

export const metadata = { title: "UPPF accounting — Finza" }

type Props = {
  searchParams: Promise<{ business_id?: string }>
}

/**
 * UPPF financial accounting (Stage 07).
 *
 * Contributions, claims, adjustments and settlements. Reads are tenant-scoped;
 * all recognition and settlement actions go through the authorized API and the
 * Stage 06 review/approval/posting workflow.
 */
export default async function ServicePetroleumUppfPage({ searchParams }: Props) {
  const { context, businessId } = await loadPracticeClientBooksPage(searchParams)
  const supabase = await createSupabaseServerClient()
  const access = await resolvePetroleumTaxPageAccess({ supabase, context, businessId })
  if (access.kind === "unavailable") {
    notFound()
  }

  const scopedBusinessId = context.kind === "service" ? businessId : null
  const dataset = scopedBusinessId
    ? await loadFinancialDataset(supabase, scopedBusinessId, "uppf")
    : { configs: [], events: [], reviews: [], accounts: [] }

  return (
    <PracticeClientBooksFrame context={context}>
      <TierGate minTier="business">
        <div className="min-h-screen bg-gradient-to-br from-gray-50 via-white to-gray-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900">
          <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:px-8">
            <PageHeader
              title="UPPF accounting"
              subtitle="Record UPPF contributions, claims, corrections and settlements under approved tenant accounting policies."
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
              Nothing is recognised because a claim was submitted. Each document needs an approved
              configuration, supporting evidence, an independent approval and an atomic ledger
              posting. Original documents and posted journals are preserved.
            </p>
            {scopedBusinessId ? (
              <PetroleumFinancialScreen
                category="uppf"
                businessId={scopedBusinessId}
                configs={dataset.configs}
                events={dataset.events}
                reviews={dataset.reviews}
                accounts={dataset.accounts}
              />
            ) : (
              <div className="rounded-xl border border-gray-200 bg-white p-6 text-sm text-gray-600 shadow dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300">
                Open this area from a Service business to review its UPPF accounting.
              </div>
            )}
          </div>
        </div>
      </TierGate>
    </PracticeClientBooksFrame>
  )
}
