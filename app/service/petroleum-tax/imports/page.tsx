import { notFound } from "next/navigation"
import PracticeClientBooksFrame from "@/components/practice/PracticeClientBooksFrame"
import TierGate from "@/components/service/TierGate"
import PetroleumTaxImportsScreen from "@/components/service/petroleumTax/PetroleumTaxImportsScreen"
import { loadPracticeClientBooksPage } from "@/lib/practice/loadPracticeClientBooksPage"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { resolvePetroleumTaxPageAccess } from "@/lib/service/petroleumTax/petroleumTaxPageAccess"
import { loadPetroleumImportsSnapshot } from "@/lib/service/petroleumTax/importsLoader"

export const metadata = {
  title: "Petroleum data imports — Finza",
}

type Props = {
  searchParams: Promise<{ business_id?: string }>
}

/**
 * Petroleum Tax Data Imports area (Stage 04).
 *
 * Read-only view of received OMC sales batches and rejected submissions.
 * Availability is decided server-side like the module landing page; batches
 * are staged data only — nothing is calculated or posted here.
 */
export default async function ServicePetroleumTaxImportsPage({ searchParams }: Props) {
  const { context, businessId } = await loadPracticeClientBooksPage(searchParams)

  const supabase = await createSupabaseServerClient()
  const access = await resolvePetroleumTaxPageAccess({ supabase, context, businessId })
  if (access.kind === "unavailable") {
    notFound()
  }

  const snapshot = await loadPetroleumImportsSnapshot(
    supabase,
    context.kind === "service" ? businessId : null
  )
  const screen = <PetroleumTaxImportsScreen snapshot={snapshot} />

  return (
    <PracticeClientBooksFrame context={context}>
      {context.kind === "practice" ? screen : <TierGate minTier="business">{screen}</TierGate>}
    </PracticeClientBooksFrame>
  )
}
