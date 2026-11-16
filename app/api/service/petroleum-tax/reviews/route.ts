import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getUserRole } from "@/lib/userRoles"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"

/**
 * Petroleum batch review history / pending queue (Stage 06). Read-only and
 * tenant-scoped: the business comes from the caller's membership; RLS also
 * restricts every row. No client-supplied identity is trusted.
 */
export async function GET(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const url = new URL(request.url)
    const businessId = url.searchParams.get("business_id")?.trim() ?? ""
    const batchId = url.searchParams.get("batch_id")?.trim() ?? ""
    if (!businessId) {
      return NextResponse.json({ error: "Missing business_id" }, { status: 400 })
    }

    const role = await getUserRole(supabase, user.id, businessId)
    if (!role) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 })
    }
    if (!(await isPetroleumTaxModuleEnabled(supabase, businessId))) {
      return NextResponse.json(
        { error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" },
        { status: 403 }
      )
    }

    let query = supabase
      .from("petroleum_batch_reviews")
      .select(
        "id, business_id, batch_id, review_kind, reverses_review_id, accounting_treatment, source_journal_reference, purchase_evidence_reference, reversal_reason, snapshot_hash, status, prepared_by, prepared_at, decided_by, decided_at, rejection_reason, journal_entry_id, posted_by, posted_at, invalidated_at"
      )
      .eq("business_id", businessId)
      .order("created_at", { ascending: false })
      .limit(200)
    if (batchId) query = query.eq("batch_id", batchId)
    const { data: reviews, error } = await query
    if (error) throw error

    // Batches still awaiting a posted original review (pending queue).
    const { data: batches } = await supabase
      .from("petroleum_sales_batches")
      .select("id, external_batch_id, external_version, business_date, source_system, status, record_count, declared_net")
      .eq("business_id", businessId)
      .order("received_at", { ascending: false })
      .limit(100)

    const postedBatchIds = new Set(
      (reviews ?? [])
        .filter((review: Record<string, unknown>) => review.status === "posted" && review.review_kind === "original")
        .map((review: Record<string, unknown>) => review.batch_id as string)
    )
    const pendingBatches = (batches ?? []).filter(
      (batch: Record<string, unknown>) =>
        batch.status === "accepted" && !postedBatchIds.has(batch.id as string)
    )

    return NextResponse.json({ reviews: reviews ?? [], pending_batches: pendingBatches })
  } catch (err: any) {
    console.error("GET /api/service/petroleum-tax/reviews error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
