import { notFound } from "next/navigation"
import Link from "next/link"
import PracticeClientBooksFrame from "@/components/practice/PracticeClientBooksFrame"
import TierGate from "@/components/service/TierGate"
import PageHeader from "@/components/ui/PageHeader"
import PetroleumCogsScreen from "@/components/service/petroleumTax/PetroleumCogsScreen"
import { loadPracticeClientBooksPage } from "@/lib/practice/loadPracticeClientBooksPage"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { createSupabaseAdminClient } from "@/lib/supabaseAdmin"
import { resolvePetroleumTaxPageAccess } from "@/lib/service/petroleumTax/petroleumTaxPageAccess"
import { resolveServiceManualJournalAuthority } from "@/lib/service/accounting/manualJournalAuth"

export const metadata = { title: "Petroleum COGS — Finza" }

type Props = {
  searchParams: Promise<{ business_id?: string }>
}

export default async function ServicePetroleumCogsPage({ searchParams }: Props) {
  const { context, businessId } = await loadPracticeClientBooksPage(searchParams)
  const supabase = await createSupabaseServerClient()
  const access = await resolvePetroleumTaxPageAccess({ supabase, context, businessId })
  if (access.kind === "unavailable") {
    notFound()
  }

  const scopedBusinessId = context.kind === "service" ? businessId : null

  let preview: Array<Record<string, unknown>> = []
  let summary: Record<string, unknown> | null = null
  let policy: Record<string, unknown> | null = null
  let canWrite = false

  if (scopedBusinessId) {
    const { data: { user } } = await supabase.auth.getUser()
    const authority = await resolveServiceManualJournalAuthority({
      supabase,
      userId: user?.id,
      businessId: scopedBusinessId,
      required: "read",
    })
    canWrite = authority.ok ? authority.canWrite : false

    const admin = createSupabaseAdminClient()
    const [{ data: previewRows }, { data: summaryRows }, { data: policyRows }] = await Promise.all([
      admin.rpc("petroleum_cogs_preview", { p_business_id: scopedBusinessId }),
      admin.rpc("petroleum_cogs_summary", { p_business_id: scopedBusinessId }),
      admin
        .from("petroleum_costing_policies")
        .select(
          "id,method,version,status,effective_start_date,effective_end_date,approved_by,approved_at,notes"
        )
        .eq("business_id", scopedBusinessId)
        .eq("status", "approved")
        .maybeSingle(),
    ])
    preview = previewRows ?? []
    summary = Array.isArray(summaryRows) ? summaryRows[0] ?? null : summaryRows ?? null
    policy = policyRows ?? null
  }

  return (
    <PracticeClientBooksFrame context={context}>
      <TierGate minTier="business">
        <div className="min-h-screen bg-gradient-to-br from-gray-50 via-white to-gray-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900">
          <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
            <PageHeader
              title="Petroleum COGS"
              subtitle="Review calculated cost of confirmed fuel sales and post the inventory release after authorised approval."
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
              COGS is calculated from posted Supplier Bill acquisition costs and confirmed received
              fuel. Proceed sales are operational evidence. Nothing posts until an authorised user
              approves the draft. Supplier Bill journals, revenue, VAT and levies are not changed.
            </p>
            {scopedBusinessId ? (
              <PetroleumCogsScreen
                businessId={scopedBusinessId}
                canWrite={canWrite}
                preview={
                  preview as unknown as React.ComponentProps<typeof PetroleumCogsScreen>["preview"]
                }
                summary={
                  summary as unknown as React.ComponentProps<typeof PetroleumCogsScreen>["summary"]
                }
                policy={
                  policy as unknown as React.ComponentProps<typeof PetroleumCogsScreen>["policy"]
                }
              />
            ) : (
              <div className="rounded-xl border border-gray-200 bg-white p-6 text-sm text-gray-600 shadow dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300">
                Open this area from a Service business to review petroleum COGS.
              </div>
            )}
          </div>
        </div>
      </TierGate>
    </PracticeClientBooksFrame>
  )
}
