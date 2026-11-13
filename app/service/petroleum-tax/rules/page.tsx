import { notFound } from "next/navigation"
import PracticeClientBooksFrame from "@/components/practice/PracticeClientBooksFrame"
import TierGate from "@/components/service/TierGate"
import PetroleumTaxRulesScreen from "@/components/service/petroleumTax/PetroleumTaxRulesScreen"
import { loadPracticeClientBooksPage } from "@/lib/practice/loadPracticeClientBooksPage"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { resolvePetroleumTaxPageAccess } from "@/lib/service/petroleumTax/petroleumTaxPageAccess"
import { loadPetroleumTaxRulesSnapshot } from "@/lib/service/petroleumTax/taxRulesLoader"

export const metadata = {
  title: "Petroleum tax rules — Finza",
}

type Props = {
  searchParams: Promise<{ business_id?: string }>
}

/**
 * Petroleum Tax Rules area (Stage 03).
 *
 * Read-only view of APPROVED official statutory rules, liability & remittance
 * configurations, and this business's accounting policies. Availability is
 * decided server-side like the module landing page: a business without the
 * module enabled gets a 404. Nothing here calculates or posts taxes.
 */
export default async function ServicePetroleumTaxRulesPage({ searchParams }: Props) {
  const { context, businessId } = await loadPracticeClientBooksPage(searchParams)

  const supabase = await createSupabaseServerClient()
  const access = await resolvePetroleumTaxPageAccess({ supabase, context, businessId })
  if (access.kind === "unavailable") {
    notFound()
  }

  const snapshot = await loadPetroleumTaxRulesSnapshot(
    supabase,
    context.kind === "service" ? businessId : null
  )
  const screen = <PetroleumTaxRulesScreen snapshot={snapshot} />

  return (
    <PracticeClientBooksFrame context={context}>
      {context.kind === "practice" ? screen : <TierGate minTier="business">{screen}</TierGate>}
    </PracticeClientBooksFrame>
  )
}
