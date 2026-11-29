import { notFound } from "next/navigation"
import Link from "next/link"
import PracticeClientBooksFrame from "@/components/practice/PracticeClientBooksFrame"
import TierGate from "@/components/service/TierGate"
import PageHeader from "@/components/ui/PageHeader"
import PetroleumLevyRatesManager from "@/components/service/petroleumTax/PetroleumLevyRatesManager"
import { loadPracticeClientBooksPage } from "@/lib/practice/loadPracticeClientBooksPage"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { resolvePetroleumTaxPageAccess } from "@/lib/service/petroleumTax/petroleumTaxPageAccess"
import { isPetroleumTaxApprover } from "@/lib/service/petroleumTax/petroleumTaxAdmins"
import { loadPetroleumLevyRatesCatalogue } from "@/lib/service/petroleumTax/levyRatesLoader"

export const metadata = {
  title: "Petroleum levy rates — Finza",
}

type Props = {
  searchParams: Promise<{ business_id?: string }>
}

/**
 * Levy Rates area of the Petroleum Tax module.
 *
 * Every signed-in user with module access sees approved rates and superseded
 * history (RLS-scoped). Only authorized platform administrators can propose,
 * submit, approve or reject changes through the existing maker/checker RPCs.
 */
export default async function ServicePetroleumTaxLevyRatesPage({ searchParams }: Props) {
  const { context, businessId } = await loadPracticeClientBooksPage(searchParams)

  const supabase = await createSupabaseServerClient()
  const access = await resolvePetroleumTaxPageAccess({ supabase, context, businessId })
  if (access.kind === "unavailable") {
    notFound()
  }

  const [catalogue, userResult] = await Promise.all([
    loadPetroleumLevyRatesCatalogue(supabase),
    supabase.auth.getUser(),
  ])
  const canManage = userResult.data.user
    ? isPetroleumTaxApprover(userResult.data.user)
    : false

  const screen = (
    <div className="min-h-screen bg-gradient-to-br from-gray-50 via-white to-gray-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900">
      <div className="mx-auto max-w-5xl px-4 py-8 sm:px-6 lg:px-8">
        <PageHeader
          title="Petroleum levy rates"
          subtitle="Configured statutory levies by product, with effective dates, approval status and history."
          actions={
            <Link
              href="/service/petroleum-tax/rules"
              className="inline-flex items-center rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-800"
            >
              Back to tax rules
            </Link>
          }
        />

        <p className="mb-6 text-sm text-gray-500 dark:text-gray-400">
          Rates are maintained with maker/checker separation. Approved rates become available to
          calculations for the relevant transaction dates; previous approved rates are preserved for
          historical documents. Pending or unverified rates are clearly marked and are not used.
        </p>

        <PetroleumLevyRatesManager canManage={canManage} initialCatalogue={catalogue} />
      </div>
    </div>
  )

  return (
    <PracticeClientBooksFrame context={context}>
      {context.kind === "practice" ? screen : <TierGate minTier="business">{screen}</TierGate>}
    </PracticeClientBooksFrame>
  )
}
