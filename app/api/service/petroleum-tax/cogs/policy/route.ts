import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { createSupabaseAdminClient } from "@/lib/supabaseAdmin"
import { resolveServiceManualJournalAuthority } from "@/lib/service/accounting/manualJournalAuth"
import { mapCogsRpcError } from "@/lib/service/petroleumTax/cogs/cogsApiHelpers"

export const dynamic = "force-dynamic"

export async function POST(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient()
    const { data: { user } } = await supabase.auth.getUser()
    const body = await request.json().catch(() => null)
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid JSON body.", code: "INVALID_JSON" }, { status: 400 })
    }

    const businessId = typeof body.business_id === "string" ? body.business_id.trim() : ""
    const authority = await resolveServiceManualJournalAuthority({
      supabase,
      userId: user?.id,
      businessId,
      required: "write",
    })
    if (!authority.ok) return authority.response

    const effectiveStartDate =
      typeof body.effective_start_date === "string" ? body.effective_start_date.trim() : ""
    if (effectiveStartDate && !/^\d{4}-\d{2}-\d{2}$/.test(effectiveStartDate)) {
      return NextResponse.json(
        { error: "effective_start_date must be YYYY-MM-DD.", code: "INVALID_EFFECTIVE_DATE" },
        { status: 400 }
      )
    }
    const notes = typeof body.notes === "string" ? body.notes.trim().slice(0, 500) : null

    const admin = createSupabaseAdminClient()
    const { data, error } = await admin.rpc("set_petroleum_costing_policy", {
      p_business_id: authority.businessId,
      p_actor_user_id: user?.id,
      p_effective_start_date: effectiveStartDate || new Date().toISOString().slice(0, 10),
      p_notes: notes,
    })

    if (error) {
      const mapped = mapCogsRpcError(error)
      return NextResponse.json({ error: mapped.message, code: mapped.code }, { status: mapped.status })
    }

    return NextResponse.json({ policy: Array.isArray(data) ? data[0] : data }, { status: 201 })
  } catch (error) {
    console.error("POST /api/service/petroleum-tax/cogs/policy error:", error)
    return NextResponse.json(
      { error: "Unable to save the petroleum costing policy.", code: "PETROLEUM_COGS_POLICY_FAILED" },
      { status: 500 }
    )
  }
}
