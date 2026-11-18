import { notFound } from "next/navigation"
import Link from "next/link"
import PracticeClientBooksFrame from "@/components/practice/PracticeClientBooksFrame"
import TierGate from "@/components/service/TierGate"
import PageHeader from "@/components/ui/PageHeader"
import PetroleumTaxReturnsScreen from "@/components/service/petroleumTax/PetroleumTaxReturnsScreen"
import { loadPracticeClientBooksPage } from "@/lib/practice/loadPracticeClientBooksPage"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { resolvePetroleumTaxPageAccess } from "@/lib/service/petroleumTax/petroleumTaxPageAccess"
import { loadStatutoryDataset } from "@/lib/service/petroleumTax/statutory/loader"

export const metadata = { title: "Tax returns & reconciliation — Finza" }

type Props = {
  searchParams: Promise<{ business_id?: string }>
}

/**
 * Stage 09: statutory workpapers, source-to-ledger reconciliation and
 * filing/payment evidence for approved petroleum obligations.
 */
export default async function ServicePetroleumReturnsPage({ searchParams }: Props) {
  const { context, businessId } = await loadPracticeClientBooksPage(searchParams)
  const supabase = await createSupabaseServerClient()
  const access = await resolvePetroleumTaxPageAccess({ supabase, context, businessId })
  if (access.kind === "unavailable") {
    notFound()
  }

  const scopedBusinessId = context.kind === "service" ? businessId : null
  const dataset = scopedBusinessId
    ? await loadStatutoryDataset(supabase, scopedBusinessId)
    : { components: [], configs: [], workpapers: [], payments: [] }

  return (
    <PracticeClientBooksFrame context={context}>
      <TierGate minTier="business">
        <div className="min-h-screen bg-gradient-to-br from-gray-50 via-white to-gray-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900">
          <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
            <PageHeader
              title="Tax returns & reconciliation"
              subtitle="Reconcile imported OMC data, approved calculations, posted journals, statutory obligations and filing/payment evidence."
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
              Stage 09 records evidence and reconciliation only. It never submits a GRA/NPA return,
              pays a tax or posts a journal. Missing configuration or unreconciled differences block
              readiness instead of being accepted silently.
            </p>
            {scopedBusinessId ? (
              <PetroleumTaxReturnsScreen businessId={scopedBusinessId} dataset={dataset} />
            ) : (
              <div className="rounded-xl border border-gray-200 bg-white p-6 text-sm text-gray-600 shadow dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300">
                Open this area from a Service business to review its statutory returns.
              </div>
            )}
          </div>
        </div>
      </TierGate>
    </PracticeClientBooksFrame>
  )
}
