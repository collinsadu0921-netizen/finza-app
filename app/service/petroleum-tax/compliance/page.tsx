import { notFound } from "next/navigation"
import Link from "next/link"
import PracticeClientBooksFrame from "@/components/practice/PracticeClientBooksFrame"
import TierGate from "@/components/service/TierGate"
import PageHeader from "@/components/ui/PageHeader"
import PetroleumTaxComplianceScreen from "@/components/service/petroleumTax/PetroleumTaxComplianceScreen"
import { loadPracticeClientBooksPage } from "@/lib/practice/loadPracticeClientBooksPage"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { resolvePetroleumTaxPageAccess } from "@/lib/service/petroleumTax/petroleumTaxPageAccess"
import { loadComplianceDataset } from "@/lib/service/petroleumTax/compliance/loader"

export const metadata = { title: "Tax compliance — Finza" }

type Props = {
  searchParams: Promise<{ business_id?: string }>
}

/**
 * Petroleum Tax Compliance (Stage 08): VAT classification and mixed-input
 * apportionment, GSL workpapers, and a read-only link to the existing CIT.
 */
export default async function ServicePetroleumCompliancePage({ searchParams }: Props) {
  const { context, businessId } = await loadPracticeClientBooksPage(searchParams)
  const supabase = await createSupabaseServerClient()
  const access = await resolvePetroleumTaxPageAccess({ supabase, context, businessId })
  if (access.kind === "unavailable") {
    notFound()
  }

  const scopedBusinessId = context.kind === "service" ? businessId : null
  const dataset = scopedBusinessId
    ? await loadComplianceDataset(supabase, scopedBusinessId)
    : {
        productClassifications: [],
        supplyOverrides: [],
        inputAllocations: [],
        turnoverBases: [],
        apportionmentConfigs: [],
        vatWorkpapers: [],
        gslConfigs: [],
        gslPayments: [],
        gslWorkpapers: [],
        products: [],
        batches: [],
      }

  return (
    <PracticeClientBooksFrame context={context}>
      <TierGate minTier="business">
        <div className="min-h-screen bg-gradient-to-br from-gray-50 via-white to-gray-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900">
          <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
            <PageHeader
              title="Tax compliance"
              subtitle="VAT classification and mixed-input apportionment, GSL workpapers and the existing CIT position for your petroleum business."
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
              Existing VAT/NHIL/GETFund and CIT infrastructure remains the source of truth. Stage 08
              adds petroleum-specific classification, explicit input-tax attribution and GSL
              workpapers only. Nothing is posted or filed automatically.
            </p>
            {scopedBusinessId ? (
              <PetroleumTaxComplianceScreen businessId={scopedBusinessId} dataset={dataset} />
            ) : (
              <div className="rounded-xl border border-gray-200 bg-white p-6 text-sm text-gray-600 shadow dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300">
                Open this area from a Service business to review its tax compliance workpapers.
              </div>
            )}
          </div>
        </div>
      </TierGate>
    </PracticeClientBooksFrame>
  )
}
