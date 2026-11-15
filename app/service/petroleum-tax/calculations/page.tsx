import { notFound } from "next/navigation"
import PracticeClientBooksFrame from "@/components/practice/PracticeClientBooksFrame"
import TierGate from "@/components/service/TierGate"
import PetroleumTaxCalculationsScreen from "@/components/service/petroleumTax/PetroleumTaxCalculationsScreen"
import { loadPracticeClientBooksPage } from "@/lib/practice/loadPracticeClientBooksPage"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { resolvePetroleumTaxPageAccess } from "@/lib/service/petroleumTax/petroleumTaxPageAccess"
import { loadBatchForCalculation } from "@/lib/service/petroleumTax/calculation/loadBatchForCalculation"
import { loadCalculationConfiguration } from "@/lib/service/petroleumTax/calculation/resolveConfiguration"
import { calculateBatchComponents } from "@/lib/service/petroleumTax/calculation/calculateBatch"

export const metadata = {
  title: "Petroleum tax calculations — Finza",
}

type Props = {
  searchParams: Promise<{ business_id?: string; batch_id?: string }>
}

/**
 * Petroleum Tax Calculations area (Stage 05).
 *
 * Read-only, deterministic previews for one accepted batch: calculated tax
 * components from approved configuration and a non-posting journal preview.
 * Nothing is calculated or posted unless approved configuration exists.
 */
export default async function ServicePetroleumTaxCalculationsPage({ searchParams }: Props) {
  const { context, businessId } = await loadPracticeClientBooksPage(searchParams)
  const params = await searchParams

  const supabase = await createSupabaseServerClient()
  const access = await resolvePetroleumTaxPageAccess({ supabase, context, businessId })
  if (access.kind === "unavailable") {
    notFound()
  }

  const scopedBusinessId = context.kind === "service" ? businessId : null

  let batches: Array<{
    id: string
    external_batch_id: string
    external_version: number
    business_date: string
    source_system: string
    status: string
    record_count: number
    declared_net: string
  }> = []
  if (scopedBusinessId) {
    const { data } = await supabase
      .from("petroleum_sales_batches")
      .select(
        "id, external_batch_id, external_version, business_date, source_system, status, record_count, declared_net"
      )
      .eq("business_id", scopedBusinessId)
      .order("received_at", { ascending: false })
      .limit(100)
    batches = (data ?? []) as typeof batches
  }

  let calculation = null
  if (scopedBusinessId && params.batch_id) {
    const batch = await loadBatchForCalculation(supabase, scopedBusinessId, params.batch_id)
    if (batch) {
      const productIds = Array.from(new Set(batch.lines.map((line) => line.product_id)))
      const config = await loadCalculationConfiguration(
        supabase,
        scopedBusinessId,
        productIds,
        batch.business_date,
        batch.npa_pricing_window_id
      )
      calculation = calculateBatchComponents(batch, config)
    }
  }

  const screen = (
    <PetroleumTaxCalculationsScreen batches={batches} calculation={calculation} />
  )

  return (
    <PracticeClientBooksFrame context={context}>
      {context.kind === "practice" ? screen : <TierGate minTier="business">{screen}</TierGate>}
    </PracticeClientBooksFrame>
  )
}
