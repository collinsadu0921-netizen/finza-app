/**
 * Server-side loader for the Petroleum reference-data snapshot (Stage 02).
 *
 * Read-only. Loads the shared official catalogue plus every tenant OMC
 * product mapping for one business. Superseded sources are included so
 * historical references remain available after later versions are added.
 *
 * Nothing here calculates taxes, creates journals, invoices or liabilities.
 */

import type { SupabaseClient } from "@supabase/supabase-js"

export type PetroleumReferenceProduct = {
  id: string
  code: string
  name: string
  npa_product_classification: string | null
  unit: "litres" | "kilograms"
  is_active: boolean
  effective_date: string | null
  source_id: string
}

export type PetroleumReferenceComponent = {
  id: string
  code: string
  name: string
  classification: string
  description: string | null
  source_id: string
}

export type PetroleumReferencePricingWindow = {
  id: string
  window_code: string
  start_date: string
  end_date: string
  publication_reference: string | null
  notes: string | null
  source_id: string
  /** 'all_products' (general) or 'specific_products' (product-specific exception). */
  applicability: "all_products" | "specific_products"
  /** Set when this window has been superseded by a corrected record (history retained). */
  superseded_by_window_id: string | null
  superseded_at: string | null
  product_ids: string[]
}

export type PetroleumReferenceSource = {
  id: string
  issuing_authority: string
  document_title: string
  document_reference_number: string | null
  source_url: string | null
  publication_date: string | null
  effective_date: string | null
  file_checksum: string | null
  version_label: string
  supersedes_source_id: string | null
}

export type PetroleumReferenceDataSnapshot = {
  products: PetroleumReferenceProduct[]
  components: PetroleumReferenceComponent[]
  pricingWindows: PetroleumReferencePricingWindow[]
  sources: PetroleumReferenceSource[]
}

export async function loadPetroleumReferenceData(
  supabase: SupabaseClient
): Promise<PetroleumReferenceDataSnapshot> {
  const [productsRes, componentsRes, windowsRes, windowProductsRes, sourcesRes] =
    await Promise.all([
      supabase
        .from("petroleum_products")
        .select(
          "id, code, name, npa_product_classification, unit, is_active, effective_date, source_id"
        )
        .order("code"),
      supabase
        .from("petroleum_price_components")
        .select("id, code, name, classification, description, source_id")
        .order("code"),
      supabase
        .from("petroleum_pricing_windows")
        .select(
          "id, window_code, start_date, end_date, publication_reference, notes, source_id, applicability, superseded_by_window_id, superseded_at"
        )
        .order("start_date", { ascending: false }),
      supabase
        .from("petroleum_pricing_window_products")
        .select("window_id, product_id"),
      supabase
        .from("petroleum_reference_sources")
        .select(
          "id, issuing_authority, document_title, document_reference_number, source_url, publication_date, effective_date, file_checksum, version_label, supersedes_source_id"
        )
        .order("created_at", { ascending: false }),
    ])

  const failure =
    productsRes.error ??
    componentsRes.error ??
    windowsRes.error ??
    windowProductsRes.error ??
    sourcesRes.error
  if (failure) {
    throw new Error(`Failed to load petroleum reference data: ${failure.message}`)
  }

  const productsById = new Map(
    (productsRes.data ?? []).map((p: { id: string }) => [p.id, p])
  )

  const productsByWindow = new Map<string, string[]>()
  for (const row of (windowProductsRes.data ?? []) as Array<{
    window_id: string
    product_id: string
  }>) {
    // Only include applicability rows that still resolve to a catalogue product.
    if (!productsById.has(row.product_id)) continue
    const list = productsByWindow.get(row.window_id) ?? []
    if (!list.includes(row.product_id)) list.push(row.product_id)
    productsByWindow.set(row.window_id, list)
  }

  return {
    products: (productsRes.data ?? []) as PetroleumReferenceProduct[],
    components: (componentsRes.data ?? []) as PetroleumReferenceComponent[],
    pricingWindows: ((windowsRes.data ?? []) as Array<
      Omit<PetroleumReferencePricingWindow, "product_ids">
    >).map((w) => ({
      ...w,
      product_ids: (productsByWindow.get(w.id) ?? []).sort(),
    })),
    sources: (sourcesRes.data ?? []) as PetroleumReferenceSource[],
  }
}
