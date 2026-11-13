import { NextRequest, NextResponse } from "next/server"
import { getFounderAkwasiAuthContext } from "@/lib/founder/founderAkwasiRouteGuards"
import {
  validatePetroleumPricingWindowInput,
  petroleumPricingWindowOverlapsExisting,
} from "@/lib/service/petroleumTax/referenceDataValidation"
import { petroleumAdminWriteErrorResponse } from "@/lib/service/petroleumTax/referenceDataApiHelpers"

/**
 * Platform-administrator maintenance: record an official NPA pricing window.
 * Windows are insert-only: history is retained and a later window never
 * overwrites an earlier one. Overlapping windows are rejected (API pre-check
 * + database EXCLUDE constraint as the backstop). The 1st-15th / 16th-month-
 * end periods are supported but not hardcoded — any official date range is
 * valid, including exceptional windows, as long as it does not overlap.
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

    // The source must already be recorded (provenance first).
    const { data: source } = await admin
      .from("petroleum_reference_sources")
      .select("id")
      .eq("id", input.source_id)
      .maybeSingle()
    if (!source) {
      return NextResponse.json(
        { error: "source_id does not reference a recorded official source", code: "INVALID_REFERENCE" },
        { status: 400 }
      )
    }

    // Product applicability must resolve to catalogue products.
    if (input.product_ids.length > 0) {
      const { data: foundProducts, error: productsError } = await admin
        .from("petroleum_products")
        .select("id")
        .in("id", input.product_ids)
      if (productsError) {
        console.error("POST /api/service/petroleum-tax/admin/pricing-windows error:", productsError)
        return NextResponse.json({ error: "Internal error" }, { status: 500 })
      }
      if ((foundProducts ?? []).length !== input.product_ids.length) {
        return NextResponse.json(
          { error: "One or more product_ids are not in the petroleum catalogue", code: "INVALID_REFERENCE" },
          { status: 400 }
        )
      }
    }

    // Overlap pre-check (the DB EXCLUDE constraint is the authoritative backstop).
    const { data: existingWindows, error: existingError } = await admin
      .from("petroleum_pricing_windows")
      .select("start_date, end_date")
    if (existingError) {
      console.error("POST /api/service/petroleum-tax/admin/pricing-windows error:", existingError)
      return NextResponse.json({ error: "Internal error" }, { status: 500 })
    }
    if (petroleumPricingWindowOverlapsExisting(input, existingWindows ?? [])) {
      return NextResponse.json(
        { error: "Pricing window overlaps an existing window", code: "CONFLICTING_WINDOW" },
        { status: 409 }
      )
    }

    const { data: window, error } = await admin
      .from("petroleum_pricing_windows")
      .insert({
        window_code: input.window_code,
        start_date: input.start_date,
        end_date: input.end_date,
        publication_reference: input.publication_reference,
        notes: input.notes,
        source_id: input.source_id,
        created_by: user.id,
      })
      .select("id, window_code, start_date, end_date, publication_reference, source_id")
      .single()

    const mapped = petroleumAdminWriteErrorResponse(error)
    if (mapped || !window) {
      console.error("POST /api/service/petroleum-tax/admin/pricing-windows error:", error)
      return mapped ?? NextResponse.json({ error: "Internal error" }, { status: 500 })
    }

    if (input.product_ids.length > 0) {
      const { error: linkError } = await admin
        .from("petroleum_pricing_window_products")
        .insert(input.product_ids.map((productId) => ({ window_id: window.id, product_id: productId })))
      if (linkError) {
        // Compensating delete keeps the catalogue consistent; the admin can retry.
        console.error("POST /api/service/petroleum-tax/admin/pricing-windows link error:", linkError)
        await admin.from("petroleum_pricing_windows").delete().eq("id", window.id)
        return NextResponse.json({ error: "Internal error" }, { status: 500 })
      }
    }

    return NextResponse.json(
      { window: { ...window, product_ids: input.product_ids } },
      { status: 201 }
    )
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/admin/pricing-windows error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
