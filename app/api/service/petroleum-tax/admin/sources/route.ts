import { NextRequest, NextResponse } from "next/server"
import { getFounderAkwasiAuthContext } from "@/lib/founder/founderAkwasiRouteGuards"
import { validatePetroleumSourceInput } from "@/lib/service/petroleumTax/referenceDataValidation"
import { petroleumAdminWriteErrorResponse } from "@/lib/service/petroleumTax/referenceDataApiHelpers"

/**
 * Platform-administrator maintenance: record an official petroleum reference
 * source (provenance only — never implies legal approval of a tax rule).
 * Sources are immutable: later versions are new rows linked via
 * supersedes_source_id, so history is retained.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await getFounderAkwasiAuthContext()
    if (!auth.ok) return auth.response
    const { user, admin } = auth

    const body = await request.json().catch(() => null)
    const validated = validatePetroleumSourceInput(body)
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 })
    }

    const { data: row, error } = await admin
      .from("petroleum_reference_sources")
      .insert({ ...validated.value, created_by: user.id })
      .select(
        "id, issuing_authority, document_title, document_reference_number, version_label, supersedes_source_id"
      )
      .single()

    const mapped = petroleumAdminWriteErrorResponse(error)
    if (mapped) {
      console.error("POST /api/service/petroleum-tax/admin/sources error:", error)
      return mapped
    }

    return NextResponse.json({ source: row }, { status: 201 })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/admin/sources error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
