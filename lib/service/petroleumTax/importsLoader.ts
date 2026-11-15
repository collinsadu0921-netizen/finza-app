/**
 * Server-side loader for the Petroleum Tax Data Imports view (Stage 04).
 *
 * Read-only, RLS-scoped: members see only their own business's received
 * batches, lines and rejected submissions. No calculations, no postings.
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import { addDecimalStrings } from "./decimal"

export type ImportBatchProductSummary = {
  product_code: string
  product_name: string
  unit: string
  quantity: string
  net_sales: string
}

export type ImportBatchView = {
  id: string
  source_system: string
  external_batch_id: string
  external_version: number
  business_date: string
  status: string
  record_count: number
  declared_net: string
  outlet_ref: string | null
  source_reference: string | null
  received_at: string
  correction_of_batch_id: string | null
  products: ImportBatchProductSummary[]
}

export type ImportRejectionView = {
  id: string
  source_system: string
  external_batch_id: string
  external_version: number
  business_date: string | null
  received_at: string
  errors: Array<{ code: string; message: string }>
}

export type PetroleumImportsSnapshot = {
  batches: ImportBatchView[]
  rejections: ImportRejectionView[]
}

type Row = Record<string, unknown>

function embedded(value: unknown): Row | null {
  if (Array.isArray(value)) return (value[0] as Row) ?? null
  return (value as Row) ?? null
}

export async function loadPetroleumImportsSnapshot(
  supabase: SupabaseClient,
  businessId: string | null
): Promise<PetroleumImportsSnapshot> {
  if (!businessId) {
    return { batches: [], rejections: [] }
  }

  const [batchesRes, rejectionsRes] = await Promise.all([
    supabase
      .from("petroleum_sales_batches")
      .select(
        "id, source_system, external_batch_id, external_version, business_date, status, record_count, declared_net, outlet_ref, source_reference, received_at, correction_of_batch_id"
      )
      .eq("business_id", businessId)
      .order("received_at", { ascending: false })
      .limit(100),
    supabase
      .from("petroleum_sales_batch_rejections")
      .select("id, source_system, external_batch_id, external_version, business_date, received_at, errors")
      .eq("business_id", businessId)
      .order("received_at", { ascending: false })
      .limit(20),
  ])

  const failure = batchesRes.error ?? rejectionsRes.error
  if (failure) {
    throw new Error(`Failed to load petroleum data imports: ${failure.message}`)
  }

  const batchRows = (batchesRes.data ?? []) as Row[]
  const batchIds = batchRows.map((b) => b.id as string)

  let productSummaries = new Map<string, ImportBatchProductSummary[]>()
  if (batchIds.length > 0) {
    const { data: lines, error: linesError } = await supabase
      .from("petroleum_sales_batch_lines")
      .select(
        "batch_id, product_id, unit, quantity, net_sales, petroleum_products(code, name, unit)"
      )
      .in("batch_id", batchIds)
    if (linesError) {
      throw new Error(`Failed to load petroleum batch lines: ${linesError.message}`)
    }

    const accumulator = new Map<string, Map<string, { summary: ImportBatchProductSummary; quantities: string[]; nets: string[] }>>()
    for (const line of (lines ?? []) as Row[]) {
      const product = embedded(line.petroleum_products)
      const key = `${line.product_id}|${line.unit}`
      const perBatch = accumulator.get(line.batch_id as string) ?? new Map()
      const existing = perBatch.get(key)
      const entry = existing ?? {
        summary: {
          product_code: (product?.code as string) ?? "—",
          product_name: (product?.name as string) ?? "—",
          unit: (line.unit as string) ?? "—",
          quantity: "0",
          net_sales: "0",
        },
        quantities: [],
        nets: [],
      }
      entry.quantities.push(String(line.quantity ?? "0"))
      entry.nets.push(String(line.net_sales ?? "0"))
      perBatch.set(key, entry)
      accumulator.set(line.batch_id as string, perBatch)
    }
    productSummaries = new Map(
      Array.from(accumulator.entries()).map(([batchId, perBatch]) => [
        batchId,
        Array.from(perBatch.values())
          .map((entry) => ({
            ...entry.summary,
            // Exact decimal-string sums (no floating point).
            quantity: addDecimalStrings(entry.quantities, 6),
            net_sales: addDecimalStrings(entry.nets, 2),
          }))
          .sort((a, b) => a.product_code.localeCompare(b.product_code)),
      ])
    )
  }

  return {
    batches: batchRows.map((b) => ({
      id: b.id as string,
      source_system: b.source_system as string,
      external_batch_id: b.external_batch_id as string,
      external_version: b.external_version as number,
      business_date: b.business_date as string,
      status: b.status as string,
      record_count: b.record_count as number,
      declared_net: String(b.declared_net),
      outlet_ref: (b.outlet_ref as string | null) ?? null,
      source_reference: (b.source_reference as string | null) ?? null,
      received_at: b.received_at as string,
      correction_of_batch_id: (b.correction_of_batch_id as string | null) ?? null,
      products: productSummaries.get(b.id as string) ?? [],
    })),
    rejections: ((rejectionsRes.data ?? []) as Row[]).map((r) => ({
      id: r.id as string,
      source_system: r.source_system as string,
      external_batch_id: r.external_batch_id as string,
      external_version: r.external_version as number,
      business_date: (r.business_date as string | null) ?? null,
      received_at: r.received_at as string,
      errors: Array.isArray(r.errors) ? (r.errors as Array<{ code: string; message: string }>) : [],
    })),
  }
}
