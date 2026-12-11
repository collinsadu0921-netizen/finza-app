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
    const { id } = await params

    const authority = await resolveServiceManualJournalAuthority({
      supabase,
      userId: user?.id,
      businessId,
      required: "write",
    })
    if (!authority.ok) return authority.response

    const admin = createSupabaseAdminClient()
    const { data, error } = await admin.rpc("approve_and_post_petroleum_cogs", {
      p_posting_id: id,
      p_actor_user_id: user?.id,
    })

    if (error) {
      const mapped = mapCogsRpcError(error)
      return NextResponse.json({ error: mapped.message, code: mapped.code }, { status: mapped.status })
    }

    return NextResponse.json({ posting: Array.isArray(data) ? data[0] : data })
  } catch (error) {
    console.error("POST /api/service/petroleum-tax/cogs/[id]/approve error:", error)
    return NextResponse.json(
      { error: "Unable to approve and post petroleum COGS.", code: "PETROLEUM_COGS_POST_FAILED" },
      { status: 500 }
    )
  }
}
