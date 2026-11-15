import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getUserRole } from "@/lib/userRoles"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import { loadBatchForCalculation } from "@/lib/service/petroleumTax/calculation/loadBatchForCalculation"
import { loadCalculationConfiguration } from "@/lib/service/petroleumTax/calculation/resolveConfiguration"
import { calculateBatchComponents } from "@/lib/service/petroleumTax/calculation/calculateBatch"

/**
 * On-demand petroleum tax calculation and non-posting journal preview
 * (Stage 05).
 *
 * Read-only: computes deterministically from approved configuration for one
 * accepted batch of the caller's own business. The business scope is derived
 * from the authenticated session membership — never from client state. No
 * journal is saved or posted; no tax liability record is created. Disabled
 * modules are rejected server-side.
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
    if (!businessId || !batchId) {
      return NextResponse.json({ error: "Missing business_id or batch_id" }, { status: 400 })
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

    const batch = await loadBatchForCalculation(supabase, businessId, batchId)
    if (!batch) {
      return NextResponse.json({ error: "Batch not found for this business", code: "NOT_FOUND" }, { status: 404 })
    }

    const productIds = Array.from(new Set(batch.lines.map((line) => line.product_id)))
    const config = await loadCalculationConfiguration(
      supabase,
      businessId,
      productIds,
      batch.business_date,
      batch.npa_pricing_window_id
    )

    const calculation = calculateBatchComponents(batch, config)
    return NextResponse.json({ calculation })
  } catch (err: any) {
    console.error("GET /api/service/petroleum-tax/calculations error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
