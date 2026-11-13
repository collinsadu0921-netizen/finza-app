import { NextRequest, NextResponse } from "next/server"
import { getFounderAkwasiAuthContext } from "@/lib/founder/founderAkwasiRouteGuards"
import { validatePetroleumComponentInput } from "@/lib/service/petroleumTax/referenceDataValidation"
import { petroleumAdminWriteErrorResponse } from "@/lib/service/petroleumTax/referenceDataApiHelpers"

/**
 * Platform-administrator maintenance: create or update a petroleum price
 * component definition (upsert by code). Definitions only — no rates,
 * formulas, liability owners, remitters or GL mappings.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await getFounderAkwasiAuthContext()
    if (!auth.ok) return auth.response
    const { user, admin } = auth

    const body = await request.json().catch(() => null)
    const validated = validatePetroleumComponentInput(body)
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 })
    }

    const { data: row, error } = await admin
      .from("petroleum_price_components")
      .upsert(
        { ...validated.value, created_by: user.id },
        { onConflict: "code" }
      )
      .select("id, code, name, classification, description, source_id")
      .single()

    const mapped = petroleumAdminWriteErrorResponse(error)
    if (mapped) {
      console.error("POST /api/service/petroleum-tax/admin/components error:", error)
      return mapped
    }

    return NextResponse.json({ component: row }, { status: 200 })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/admin/components error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
