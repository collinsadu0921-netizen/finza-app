import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import { getUserRole } from "@/lib/userRoles"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import { getProfitAndLossReport, pnlTotalsFromReport } from "@/lib/accounting/reports/getProfitAndLossReport"
import { complianceErrorResponse } from "@/lib/service/petroleumTax/compliance/complianceApiHelpers"

export const dynamic = "force-dynamic"

/**
 * Read-only CIT integration view for an OMC. Existing CIT provisions and
 * adjustments remain authoritative; this endpoint only adds petroleum posting
 * completeness and the approved GSL add-back suggestion. It never creates a
 * CIT provision or a second CIT calculation.
 */
export async function GET(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

    const admin = getSupabaseServiceRoleClient()
    if (!admin) {
      return NextResponse.json({ error: "Server misconfigured: SUPABASE_SERVICE_ROLE_KEY missing" }, { status: 500 })
    }

    const { searchParams } = new URL(request.url)
    const businessId = (searchParams.get("business_id") ?? "").trim()
    const fiscalYear = Number(searchParams.get("fiscal_year") ?? "")
    if (!businessId || !Number.isInteger(fiscalYear)) {
      return NextResponse.json({ error: "business_id and fiscal_year required" }, { status: 400 })
    }

    const role = await getUserRole(supabase, user.id, businessId)
    if (role !== "owner" && role !== "accountant") {
      return NextResponse.json({ error: "Forbidden: CIT integration requires the business owner or an accountant" }, { status: 403 })
    }
    if (!(await isPetroleumTaxModuleEnabled(supabase, businessId))) {
      return NextResponse.json({ error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" }, { status: 403 })
    }

    const { data, error } = await admin.rpc("get_petroleum_cit_integration", {
      p_business_id: businessId,
      p_fiscal_year: fiscalYear,
      p_actor: user.id,
    })
    if (error) return complianceErrorResponse(error)

    const pnl = await getProfitAndLossReport(supabase, {
      businessId,
      start_date: `${fiscalYear}-01-01`,
      end_date: `${fiscalYear}-12-31`,
    })
    const totals = pnl.data ? pnlTotalsFromReport(pnl.data) : null
    return NextResponse.json({
      cit: data,
      financials:
        pnl.data && totals
          ? {
              source: "getProfitAndLossReport",
              profit_before_tax: pnl.data.totals.profit_before_tax,
              net_profit: pnl.data.totals.net_profit,
              revenue: totals.revenue,
              expenses: totals.expenses,
              error: null,
            }
          : {
              source: "getProfitAndLossReport",
              profit_before_tax: null,
              net_profit: null,
              revenue: null,
              expenses: null,
              error: pnl.error || "P&L unavailable",
            },
      existing_cit_url: `/service/accounting/cit?business_id=${encodeURIComponent(businessId)}`,
    })
  } catch (err: any) {
    console.error("GET /api/service/petroleum-tax/compliance/cit error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
