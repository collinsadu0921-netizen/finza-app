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
    const saleMovementId =
      typeof body.sale_movement_id === "string" ? body.sale_movement_id.trim() : ""
    if (!saleMovementId) {
      return NextResponse.json({ error: "sale_movement_id is required.", code: "MISSING_SALE" }, { status: 400 })
    }

    const authority = await resolveServiceManualJournalAuthority({
      supabase,
      userId: user?.id,
      businessId,
      required: "write",
    })
    if (!authority.ok) return authority.response

    const admin = createSupabaseAdminClient()
    const { data, error } = await admin.rpc("create_petroleum_cogs_draft", {
      p_business_id: authority.businessId,
      p_sale_movement_id: saleMovementId,
      p_actor_user_id: user?.id,
    })

    if (error) {
      const mapped = mapCogsRpcError(error)
      return NextResponse.json({ error: mapped.message, code: mapped.code }, { status: mapped.status })
    }

    return NextResponse.json(
      { posting: Array.isArray(data) ? data[0] : data },
      { status: 201 }
    )
  } catch (error) {
    console.error("POST /api/service/petroleum-tax/cogs/drafts error:", error)
    return NextResponse.json(
      { error: "Unable to create the petroleum COGS draft.", code: "PETROLEUM_COGS_DRAFT_FAILED" },
      { status: 500 }
    )
  }
}
