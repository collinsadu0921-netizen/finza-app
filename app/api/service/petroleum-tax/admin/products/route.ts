import { NextRequest, NextResponse } from "next/server"
import { getFounderAkwasiAuthContext } from "@/lib/founder/founderAkwasiRouteGuards"
import { validatePetroleumProductInput } from "@/lib/service/petroleumTax/referenceDataValidation"
import { petroleumAdminWriteErrorResponse } from "@/lib/service/petroleumTax/referenceDataApiHelpers"

/**
 * Platform-administrator maintenance: create or update a petroleum product
 * catalogue entry (upsert by code). Litres and kilograms are distinct units
 * and are never converted. Tenant users cannot write this table.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await getFounderAkwasiAuthContext()
    if (!auth.ok) return auth.response
    const { user, admin } = auth

    const body = await request.json().catch(() => null)
    const validated = validatePetroleumProductInput(body)
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 })
    }

    const { data: row, error } = await admin
      .from("petroleum_products")
      .upsert(
        { ...validated.value, created_by: user.id },
        { onConflict: "code" }
      )
      .select(
        "id, code, name, npa_product_classification, unit, is_active, effective_date, source_id"
      )
      .single()

    const mapped = petroleumAdminWriteErrorResponse(error)
    if (mapped) {
      console.error("POST /api/service/petroleum-tax/admin/products error:", error)
      return mapped
    }

    return NextResponse.json({ product: row }, { status: 200 })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/admin/products error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
