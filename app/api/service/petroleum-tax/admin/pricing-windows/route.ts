import { NextRequest, NextResponse } from "next/server"
import { getFounderAkwasiAuthContext } from "@/lib/founder/founderAkwasiRouteGuards"
import { validatePetroleumPricingWindowInput } from "@/lib/service/petroleumTax/referenceDataValidation"
import { petroleumPricingWindowRpcErrorResponse } from "@/lib/service/petroleumTax/referenceDataApiHelpers"

/**
 * Platform-administrator maintenance: record an official NPA pricing window.
 *
 * The whole operation — optional supersession of a current window, insertion
 * of the replacement, and its product applicability rows — executes inside
 * ONE PostgreSQL transaction (create_petroleum_pricing_window RPC). It either
 * fully succeeds or fully rolls back: there is no committed intermediate
 * state and no compensating application-level update. Concurrent supersession
 * attempts on the same window serialize via a row lock; exactly one can win.
 *
 * Overlap model (enforced by the database constraints inside the RPC):
 * - windows for different products may overlap freely;
 * - a product-specific window may overlap the general window — it is the
 *   applicable exception for its products (specific takes precedence);
 * - two current windows claiming the same product (or two general windows)
 *   for overlapping dates are rejected.
 *
 * Windows are regulatory references only. Fuel selling prices are determined
 * independently by the OMC — no prices, rates or price deployment here.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await getFounderAkwasiAuthContext()
    if (!auth.ok) return auth.response
    const { user, admin } = auth

    const body = await request.json().catch(() => null)
    const validated = validatePetroleumPricingWindowInput(body)
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 })
    }
    const input = validated.value

    // One atomic database transaction. Executable by the service role only;
    // the founder gate above is the human authorization boundary.
    const { data, error } = await admin.rpc("create_petroleum_pricing_window", {
      p_window_code: input.window_code,
      p_start_date: input.start_date,
      p_end_date: input.end_date,
      p_publication_reference: input.publication_reference,
      p_notes: input.notes,
      p_source_id: input.source_id,
      p_applicability: input.applicability,
      p_product_ids: input.product_ids,
      p_supersedes_window_id: input.supersedes_window_id,
      p_performed_by: user.id,
    })

    if (error) {
      console.error("POST /api/service/petroleum-tax/admin/pricing-windows error:", error)
      return petroleumPricingWindowRpcErrorResponse(error) ?? NextResponse.json({ error: "Internal error" }, { status: 500 })
    }

    const window = Array.isArray(data) ? data[0] : data
    if (!window) {
      console.error("POST /api/service/petroleum-tax/admin/pricing-windows: RPC returned no row")
      return NextResponse.json({ error: "Internal error" }, { status: 500 })
    }

    return NextResponse.json({ window }, { status: 201 })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/admin/pricing-windows error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
