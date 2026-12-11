import { notFound } from "next/navigation"
import Link from "next/link"
import PracticeClientBooksFrame from "@/components/practice/PracticeClientBooksFrame"
import TierGate from "@/components/service/TierGate"
import PageHeader from "@/components/ui/PageHeader"
import PetroleumFuelMovementsScreen from "@/components/service/petroleumTax/PetroleumFuelMovementsScreen"
import { loadPracticeClientBooksPage } from "@/lib/practice/loadPracticeClientBooksPage"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { resolvePetroleumTaxPageAccess } from "@/lib/service/petroleumTax/petroleumTaxPageAccess"

export const metadata = { title: "Fuel movements — Finza" }

type Props = {
  searchParams: Promise<{ business_id?: string }>
}

/**
 * Stage 02: external OMC fuel movement evidence, receipt matching and
 * correction/reversal history. Read-only with respect to financial records.
 */
export default async function ServicePetroleumFuelMovementsPage({ searchParams }: Props) {
  const { context, businessId } = await loadPracticeClientBooksPage(searchParams)
  const supabase = await createSupabaseServerClient()
  const access = await resolvePetroleumTaxPageAccess({ supabase, context, businessId })
  if (access.kind === "unavailable") {
    notFound()
  }

  const scopedBusinessId = context.kind === "service" ? businessId : null

  let movements: Array<Record<string, unknown>> = []
  let rejections: Array<Record<string, unknown>> = []
  let billNumberById: Record<string, string> = {}
  let positions: Record<
    string,
    {
      billed_quantity: string
      received_quantity: string
      remaining_quantity: string
      active_receipt_count: number
    }
  > = {}

  if (scopedBusinessId) {
    const [{ data: movementRows }, { data: rejectionRows }, { data: positionRows }] =
      await Promise.all([
        supabase
          .from("petroleum_fuel_movements")
          .select(
            "id, source_system, external_movement_id, external_version, movement_type, omc_product_code, quantity, unit, business_date, status, match_status_reason, matched_inventory_receipt_id, matched_bill_id, matched_bill_item_id, supplier_bill_number, sales_batch_reference, received_at, petroleum_products(name)"
          )
          .eq("business_id", scopedBusinessId)
          .order("received_at", { ascending: false })
          .limit(500),
        supabase
          .from("petroleum_fuel_movement_rejections")
          .select(
            "id, source_system, external_movement_id, external_version, business_date, errors, received_at"
          )
          .eq("business_id", scopedBusinessId)
          .order("received_at", { ascending: false })
          .limit(50),
        supabase
          .from("petroleum_fuel_receipt_positions")
          .select(
            "inventory_receipt_id, billed_quantity, received_quantity, remaining_quantity, active_receipt_count"
          )
          .eq("business_id", scopedBusinessId),
      ])

    const productName = (row: Record<string, unknown>) => {
      const product = row.petroleum_products as { name?: string } | null
      return product?.name ?? null
    }

    movements = (movementRows ?? []).map((row) => ({
      ...row,
      product_name: productName(row as Record<string, unknown>),
    }))
    rejections = rejectionRows ?? []
    positions = Object.fromEntries(
      (positionRows ?? []).map((row) => [
        row.inventory_receipt_id as string,
        {
          billed_quantity: row.billed_quantity as string,
          received_quantity: row.received_quantity as string,
          remaining_quantity: row.remaining_quantity as string,
          active_receipt_count: row.active_receipt_count as number,
        },
      ])
    )

    const billIds = Array.from(
      new Set(
        movements
          .map((movement) => movement.matched_bill_id)
          .filter((value): value is string => typeof value === "string")
      )
    )
    if (billIds.length > 0) {
      const { data: bills } = await supabase
        .from("bills")
        .select("id, bill_number")
        .eq("business_id", scopedBusinessId)
        .in("id", billIds)
      billNumberById = Object.fromEntries(
        (bills ?? []).map((bill) => [bill.id as string, bill.bill_number as string])
      )
    }
  }

  return (
    <PracticeClientBooksFrame context={context}>
      <TierGate minTier="business">
        <div className="min-h-screen bg-gradient-to-br from-gray-50 via-white to-gray-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900">
          <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
            <PageHeader
              title="External fuel movements"
              subtitle="Received OMC receipts, sales, returns, adjustments, corrections and reversals, with cumulative receipt-to-Supplier-Bill matching evidence."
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
              Stage 02 stores operational movement evidence only. It does not calculate COGS,
              release inventory value, create invoices or post journals. Multiple approved receipts
              can cumulatively match one Supplier Bill line; product names, amounts or dates alone
              never create a match.
            </p>
            {scopedBusinessId ? (
              <PetroleumFuelMovementsScreen
                businessId={scopedBusinessId}
                movements={
                  movements as unknown as React.ComponentProps<
                    typeof PetroleumFuelMovementsScreen
                  >["movements"]
                }
                billNumberById={billNumberById}
                positions={positions}
                rejections={
                  rejections as unknown as React.ComponentProps<
                    typeof PetroleumFuelMovementsScreen
                  >["rejections"]
                }
              />
            ) : (
              <div className="rounded-xl border border-gray-200 bg-white p-6 text-sm text-gray-600 shadow dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300">
                Open this area from a Service business to review its external fuel movements.
              </div>
            )}
          </div>
        </div>
      </TierGate>
    </PracticeClientBooksFrame>
  )
}
