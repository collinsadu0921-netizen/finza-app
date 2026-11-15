/**
 * Loads one accepted sales batch with its lines for calculation (Stage 05).
 * Callers must scope by business; RLS additionally restricts reads.
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import type { BatchLineView, CalculationBatchView } from "./types"

type Row = Record<string, unknown>

function one(value: unknown): Row | null {
  if (Array.isArray(value)) return (value[0] as Row) ?? null
  return (value as Row) ?? null
}

export async function loadBatchForCalculation(
  supabase: SupabaseClient,
  businessId: string,
  batchId: string
): Promise<CalculationBatchView | null> {
  const { data: batch, error: batchError } = await supabase
    .from("petroleum_sales_batches")
    .select(
      "id, business_id, business_date, source_system, external_batch_id, external_version, currency_code, status, correction_of_batch_id, superseded_by_batch_id, npa_pricing_window_id"
    )
    .eq("id", batchId)
    .eq("business_id", businessId)
    .maybeSingle()

  if (batchError) throw batchError
  if (!batch) return null
  const row = batch as Row

  const { data: lines, error: linesError } = await supabase
    .from("petroleum_sales_batch_lines")
    .select(
      `id, line_no, product_id, unit, quantity, gross_sales, discounts, refunds, net_sales,
       transaction_classification, component_amounts,
       petroleum_products(code, name)`
    )
    .eq("batch_id", batchId)
    .order("line_no")
  if (linesError) throw linesError

  const lineViews: BatchLineView[] = ((lines ?? []) as Row[]).map((line) => {
    const product = one(line.petroleum_products)
    return {
      id: line.id as string,
      line_no: line.line_no as number,
      product_id: line.product_id as string,
      product_code: (product?.code as string) ?? "—",
      product_name: (product?.name as string) ?? "—",
      unit: line.unit as string,
      quantity: String(line.quantity),
      gross_sales: String(line.gross_sales),
      discounts: String(line.discounts),
      refunds: String(line.refunds),
      net_sales: String(line.net_sales),
      transaction_classification: line.transaction_classification as string,
      component_amounts: Array.isArray(line.component_amounts)
        ? (line.component_amounts as Array<{ component_code: string; amount: string }>)
        : null,
    }
  })

  return {
    id: row.id as string,
    business_id: row.business_id as string,
    business_date: row.business_date as string,
    source_system: row.source_system as string,
    external_batch_id: row.external_batch_id as string,
    external_version: row.external_version as number,
    currency_code: row.currency_code as string,
    status: row.status as string,
    correction_of_batch_id: (row.correction_of_batch_id as string | null) ?? null,
    superseded_by_batch_id: (row.superseded_by_batch_id as string | null) ?? null,
    npa_pricing_window_id: (row.npa_pricing_window_id as string | null) ?? null,
    lines: lineViews,
  }
}
