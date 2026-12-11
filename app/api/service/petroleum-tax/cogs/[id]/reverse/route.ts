import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { createSupabaseAdminClient } from "@/lib/supabaseAdmin"
import { resolveServiceManualJournalAuthority } from "@/lib/service/accounting/manualJournalAuth"
import { mapCogsRpcError } from "@/lib/service/petroleumTax/cogs/cogsApiHelpers"

export const dynamic = "force-dynamic"

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const supabase = await createSupabaseServerClient()
    const { data: { user } } = await supabase.auth.getUser()
    const body = await request.json().catch(() => null)
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid JSON body.", code: "INVALID_JSON" }, { status: 400 })
    }
    const businessId = typeof body.business_id === "string" ? body.business_id.trim() : ""
    const reversalDate =
      typeof body.reversal_date === "string" ? body.reversal_date.trim() : ""
    const reason = typeof body.reason === "string" ? body.reason.trim() : ""
    if (!/^\d{4}-\d{2}-\d{2}$/.test(reversalDate)) {
      return NextResponse.json(
        { error: "reversal_date must be YYYY-MM-DD.", code: "REVERSAL_DATE_INVALID" },
        { status: 400 }
      )
    }
    if (reason.length < 10 || reason.length > 500) {
      return NextResponse.json(
        { error: "Reversal reason must be between 10 and 500 characters.", code: "REVERSAL_REASON_INVALID" },
        { status: 400 }
      )
    }

    const { id } = await params
    const authority = await resolveServiceManualJournalAuthority({
      supabase,
      userId: user?.id,
      businessId,
      required: "write",
    })
    if (!authority.ok) return authority.response

    const admin = createSupabaseAdminClient()
    const { data, error } = await admin.rpc("reverse_petroleum_cogs_posting", {
      p_posting_id: id,
      p_actor_user_id: user?.id,
      p_reversal_date: reversalDate,
      p_reason: reason,
    })

    if (error) {
      const mapped = mapCogsRpcError(error)
      return NextResponse.json({ error: mapped.message, code: mapped.code }, { status: mapped.status })
    }

    return NextResponse.json({ posting: Array.isArray(data) ? data[0] : data })
  } catch (error) {
    console.error("POST /api/service/petroleum-tax/cogs/[id]/reverse error:", error)
    return NextResponse.json(
      { error: "Unable to reverse petroleum COGS.", code: "PETROLEUM_COGS_REVERSAL_FAILED" },
      { status: 500 }
    )
  }
}
