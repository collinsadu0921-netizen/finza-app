import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getUserRole } from "@/lib/userRoles"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"

/**
 * Tenant-scoped list of received OMC sales batches (Stage 04).
 *
 * Session-authenticated; the business is resolved from the caller's
 * membership (never trusted from the payload) and the module must be enabled.
 * RLS additionally restricts every read to the caller's business. Batches are
 * staged data only — nothing here calculates or posts anything.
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

    const businessId = new URL(request.url).searchParams.get("business_id")?.trim() ?? ""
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

    const { data: batches, error } = await supabase
      .from("petroleum_sales_batches")
      .select(
        "id, source_system, external_batch_id, external_version, business_date, timezone, currency_code, outlet_ref, status, record_count, declared_gross, declared_discounts, declared_refunds, declared_net, declared_cash, declared_bank, declared_card, declared_momo, source_reference, correction_of_batch_id, received_at"
      )
      .eq("business_id", businessId)
      .order("received_at", { ascending: false })
      .limit(200)
    if (error) throw error

    return NextResponse.json({ batches: batches ?? [] })
  } catch (err: any) {
    console.error("GET /api/service/petroleum-tax/batches error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
