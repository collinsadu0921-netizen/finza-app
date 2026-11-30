import { notFound } from "next/navigation"
import Link from "next/link"
import PracticeClientBooksFrame from "@/components/practice/PracticeClientBooksFrame"
import TierGate from "@/components/service/TierGate"
import PageHeader from "@/components/ui/PageHeader"
import PetroleumLevyRatesManager from "@/components/service/petroleumTax/PetroleumLevyRatesManager"
import { loadPracticeClientBooksPage } from "@/lib/practice/loadPracticeClientBooksPage"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { resolvePetroleumTaxPageAccess } from "@/lib/service/petroleumTax/petroleumTaxPageAccess"
import { loadPetroleumLevyRatesCatalogue } from "@/lib/service/petroleumTax/levyRatesLoader"
import { getUserRole } from "@/lib/userRoles"

export const metadata = {
  title: "Petroleum levy rates — Finza",
}

type Props = {
  searchParams: Promise<{ business_id?: string }>
}

/**
 * Levy Rates area of the Petroleum Tax module.
 *
 * Every module user sees approved rates/history for their business plus the
 * platform baseline. The business owner, administrators and accountants can
 * propose/submit rates; the owner or an accountant can approve/reject, always
 * subject to maker/checker separation.
 */
export default async function ServicePetroleumTaxLevyRatesPage({ searchParams }: Props) {
  const { context, businessId } = await loadPracticeClientBooksPage(searchParams)

  const supabase = await createSupabaseServerClient()
  const access = await resolvePetroleumTaxPageAccess({ supabase, context, businessId })
  if (access.kind === "unavailable") {
    notFound()
  }
  const scopedBusinessId = access.businessId

  const [catalogue, userResult] = await Promise.all([
    loadPetroleumLevyRatesCatalogue(supabase, scopedBusinessId),
    supabase.auth.getUser(),
  ])
  const userId = userResult.data.user?.id ?? null
  const role = userId ? await getUserRole(supabase, userId, scopedBusinessId) : null
  const canManage = ["owner", "admin", "accountant"].includes(role ?? "")
  const canApprove = ["owner", "accountant"].includes(role ?? "")

  const screen = (
    <div className="min-h-screen bg-gradient-to-br from-gray-50 via-white to-gray-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900">
      <div className="mx-auto max-w-5xl px-4 py-8 sm:px-6 lg:px-8">
        <PageHeader
          title="Petroleum levy rates"
          subtitle="Your business's statutory levy rates by product, with effective dates, approval status and history."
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
          Rates are maintained for this business only. The business owner, administrators and
          accountants can propose changes; the owner or an accountant must approve them, and no one
          can approve their own proposal. Approved rates apply to this business's Supplier Bills and
          Customer Invoices by transaction date; previous versions remain for historical documents.
        </p>

        <PetroleumLevyRatesManager
          businessId={scopedBusinessId}
          canManage={canManage}
          canApprove={canApprove}
          initialCatalogue={catalogue}
        />
      </div>
    </div>
  )

  return (
    <PracticeClientBooksFrame context={context}>
      {context.kind === "practice" ? screen : <TierGate minTier="business">{screen}</TierGate>}
    </PracticeClientBooksFrame>
  )
}
