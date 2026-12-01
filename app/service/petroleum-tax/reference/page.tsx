import { notFound } from "next/navigation"
import PracticeClientBooksFrame from "@/components/practice/PracticeClientBooksFrame"
import TierGate from "@/components/service/TierGate"
import PetroleumReferenceDataScreen from "@/components/service/petroleumTax/PetroleumReferenceDataScreen"
import { loadPracticeClientBooksPage } from "@/lib/practice/loadPracticeClientBooksPage"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { resolvePetroleumTaxPageAccess } from "@/lib/service/petroleumTax/petroleumTaxPageAccess"
import { loadPetroleumReferenceData } from "@/lib/service/petroleumTax/referenceDataLoader"
import { getUserRole } from "@/lib/userRoles"

export const metadata = {
  title: "Petroleum reference data — Finza",
}

type Props = {
  searchParams: Promise<{ business_id?: string }>
}

/**
 * Petroleum reference data area (Stage 02).
 *
 * Read-only view of the shared official catalogue. Availability is decided
 * server-side exactly like the module landing page: a business without the
 * module enabled gets a 404 here, so direct URL access is rejected.
 */
export default async function ServicePetroleumTaxReferencePage({ searchParams }: Props) {
  const { context, businessId } = await loadPracticeClientBooksPage(searchParams)

  const supabase = await createSupabaseServerClient()
  const access = await resolvePetroleumTaxPageAccess({ supabase, context, businessId })
  if (access.kind === "unavailable") {
    notFound()
  }

  const snapshot = await loadPetroleumReferenceData(supabase)
  const {
    data: { user },
  } = await supabase.auth.getUser()
  const role = user ? await getUserRole(supabase, user.id, access.businessId) : null
  const canManageMappings = role === "owner" || role === "admin"
  const screen = (
    <PetroleumReferenceDataScreen
      snapshot={snapshot}
      businessId={access.businessId}
      canManageMappings={canManageMappings}
    />
  )

  return (
    <PracticeClientBooksFrame context={context}>
      {context.kind === "practice" ? screen : <TierGate minTier="business">{screen}</TierGate>}
    </PracticeClientBooksFrame>
  )
}
