import { notFound } from "next/navigation"
import PracticeClientBooksFrame from "@/components/practice/PracticeClientBooksFrame"
import TierGate from "@/components/service/TierGate"
import PetroleumTaxSetupScreen from "@/components/service/petroleumTax/PetroleumTaxSetupScreen"
import { loadPracticeClientBooksPage } from "@/lib/practice/loadPracticeClientBooksPage"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { resolvePetroleumTaxPageAccess } from "@/lib/service/petroleumTax/petroleumTaxPageAccess"

export const metadata = {
  title: "Petroleum Tax — Finza",
}

type Props = {
  searchParams: Promise<{ business_id?: string }>
}

/**
 * Petroleum Tax module landing page (Stage 01 foundation).
 *
 * Availability is decided server-side: a business without the module enabled
 * gets a 404 here, so direct URL access is rejected even if a client were to
 * bypass the sidebar. Enabling the module does not authorize any
 * petroleum-tax posting — calculations and postings arrive in later stages.
 */
export default async function ServicePetroleumTaxPage({ searchParams }: Props) {
  const { context, businessId } = await loadPracticeClientBooksPage(searchParams)

  const supabase = await createSupabaseServerClient()
  const access = await resolvePetroleumTaxPageAccess({ supabase, context, businessId })
  if (access.kind === "unavailable") {
    notFound()
  }

  const screen = <PetroleumTaxSetupScreen />

  return (
    <PracticeClientBooksFrame context={context}>
      {context.kind === "practice" ? screen : <TierGate minTier="business">{screen}</TierGate>}
    </PracticeClientBooksFrame>
  )
}
