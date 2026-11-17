import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import { getUserRole } from "@/lib/userRoles"
import { logAudit } from "@/lib/auditLog"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import { getProfitAndLossReport } from "@/lib/accounting/reports/getProfitAndLossReport"
import { complianceErrorResponse } from "@/lib/service/petroleumTax/compliance/complianceApiHelpers"

export const dynamic = "force-dynamic"

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}
function num(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}
function quarterPeriod(year: number, quarter: number): { start: string; end: string } {
  const startMonth = (quarter - 1) * 3 + 1
  const endMonth = startMonth + 2
  const lastDay = new Date(Date.UTC(year, endMonth, 0)).getUTCDate()
  return {
    start: `${year}-${String(startMonth).padStart(2, "0")}-01`,
    end: `${year}-${String(endMonth).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`,
  }
}

/**
 * Stage 08 GSL actions. The accounting-profit basis is loaded from Finza's
 * canonical P&L report; the DB workpaper stores the source metadata and is
 * reviewed/approved with maker-checker. Nothing is posted or filed.
 */
export async function POST(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

    const admin = getSupabaseServiceRoleClient()
    if (!admin) {
      return NextResponse.json({ error: "Server misconfigured: SUPABASE_SERVICE_ROLE_KEY missing" }, { status: 500 })
    }

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body.action !== "string") {
      return NextResponse.json({ error: "Missing action" }, { status: 400 })
    }
    const action = body.action
    const businessId = text(body.business_id)
    if (!businessId) return NextResponse.json({ error: "Missing business_id" }, { status: 400 })

    const role = await getUserRole(supabase, user.id, businessId)
    if (role !== "owner" && role !== "accountant") {
      return NextResponse.json({ error: "Forbidden: GSL compliance requires the business owner or an accountant" }, { status: 403 })
    }
    if (!(await isPetroleumTaxModuleEnabled(supabase, businessId))) {
      return NextResponse.json({ error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" }, { status: 403 })
    }

    let result: unknown = null
    let auditAction = ""
    let entityType = ""
    let entityId: string | null = null
    let newValues: Record<string, unknown> = {}

    if (action === "upsert_config") {
      const { data, error } = await admin.rpc("upsert_petroleum_gsl_config", {
        p_config_id: text(body.config_id) || null,
        p_business_id: businessId,
        p_levy_code: text(body.levy_code),
        p_label: text(body.label),
        p_basis: text(body.basis),
        p_rate_percent: num(body.rate_percent),
        p_category: text(body.category),
        p_frequency: text(body.frequency),
        p_rounding_scale: Math.trunc(num(body.rounding_scale) ?? 2),
        p_official_source_reference: text(body.official_source_reference),
        p_cit_deductible: body.cit_deductible === true,
        p_effective_start_date: text(body.effective_start_date),
        p_effective_end_date: text(body.effective_end_date),
        p_actor: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.gsl_config_upserted"
      entityType = "petroleum_gsl_config"
      entityId = (result as any)?.config_id ?? null
    } else if (action === "approve_config") {
      const configId = text(body.config_id)
      if (!UUID_PATTERN.test(configId)) return NextResponse.json({ error: "Missing config_id" }, { status: 400 })
      const { data, error } = await admin.rpc("approve_petroleum_gsl_config", {
        p_config_id: configId,
        p_approved_by: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.gsl_config_approved"
      entityType = "petroleum_gsl_config"
      entityId = configId
    } else if (action === "record_payment") {
      const { data, error } = await admin.rpc("record_petroleum_gsl_payment", {
        p_business_id: businessId,
        p_fiscal_year: Math.trunc(num(body.fiscal_year) ?? 0),
        p_quarter: Math.trunc(num(body.quarter) ?? 0),
        p_payment_date: text(body.payment_date),
        p_entry_type: text(body.entry_type),
        p_amount: num(body.amount),
        p_reference: text(body.reference),
        p_evidence_reference: text(body.evidence_reference),
        p_notes: text(body.notes) || null,
        p_actor: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.gsl_payment_recorded"
      entityType = "petroleum_gsl_payment"
      entityId = (result as any)?.payment_id ?? null
    } else if (action === "build_workpaper") {
      const fiscalYear = Math.trunc(num(body.fiscal_year) ?? 0)
      const quarter = Math.trunc(num(body.quarter) ?? 0)
      if (fiscalYear < 2000 || fiscalYear > 2100 || quarter < 0 || quarter > 4) {
        return NextResponse.json({ error: "A valid fiscal year and quarter (0 = annual) are required" }, { status: 400 })
      }
      const period = quarter === 0
        ? { start: `${fiscalYear}-01-01`, end: `${fiscalYear}-12-31` }
        : quarterPeriod(fiscalYear, quarter)
      const pnl = await getProfitAndLossReport(supabase, {
        businessId,
        start_date: period.start,
        end_date: period.end,
      })
      if (pnl.error || !pnl.data) {
        return NextResponse.json({ error: `Verified P&L could not be loaded: ${pnl.error || "unavailable"}` }, { status: 422 })
      }

      const { data: gslConfigRows } = await supabase
        .from("petroleum_gsl_configs")
        .select("*")
        .eq("business_id", businessId)
        .eq("status", "approved")
      const kind = quarter === 0 ? "annual" : "quarterly"
      const effectiveConfig = ((gslConfigRows ?? []) as Array<Record<string, any>>)
        .filter(
          (config) =>
            config.effective_start_date <= period.start &&
            config.effective_end_date >= period.end &&
            (config.frequency === kind || config.frequency === "both")
        )
        .sort((a, b) => Number(b.version) - Number(a.version))[0]
      if (!effectiveConfig) {
        return NextResponse.json(
          { error: "No approved GSL configuration covers this period and frequency" },
          { status: 422 }
        )
      }

      const incomeTotal = pnl.data.sections
        .filter((section) => section.key === "income" || section.key === "other_income")
        .reduce((total, section) => total + section.subtotal, 0)
      let basisAmount = pnl.data.totals.profit_before_tax
      let basisSource = "getProfitAndLossReport:profit_before_tax"
      let citSource: Record<string, unknown> | null = null
      if (effectiveConfig.basis === "turnover") {
        basisAmount = incomeTotal
        basisSource = "getProfitAndLossReport:turnover"
      } else if (effectiveConfig.basis === "chargeable_income") {
        const { data: citRows } = await admin
          .from("cit_provisions")
          .select("id, period_label, provision_type, quarter, fiscal_year, period_start, period_end, chargeable_income, status")
          .eq("business_id", businessId)
        const rows = ((citRows ?? []) as Array<Record<string, any>>).filter(
          (row) =>
            Number(row.fiscal_year) === fiscalYear ||
            (row.period_start != null &&
              row.period_start >= `${fiscalYear}-01-01` &&
              row.period_start <= `${fiscalYear}-12-31`)
        )
        const relevant =
          quarter > 0
            ? rows.filter((row) => Number(row.quarter) === quarter)
            : rows.filter((row) => row.provision_type === "annual" || row.provision_type === "final")
        const selected = relevant.length > 0 ? relevant : quarter === 0 ? rows : []
        if (selected.length === 0) {
          return NextResponse.json(
            { error: "The approved GSL basis is chargeable income, but no existing CIT provision supplies it for this period." },
            { status: 422 }
          )
        }
        basisAmount = selected.reduce((total, row) => total + Number(row.chargeable_income ?? 0), 0)
        basisSource = "cit_provisions:chargeable_income"
        citSource = { provisions: selected }
      }

      const profitSource = {
        source_reference: `${basisSource}:${period.start}:${period.end}`,
        source: basisSource,
        basis: effectiveConfig.basis,
        basis_amount: basisAmount,
        period_start: period.start,
        period_end: period.end,
        profit_before_tax: pnl.data.totals.profit_before_tax,
        net_profit: pnl.data.totals.net_profit,
        gross_profit: pnl.data.totals.gross_profit,
        turnover: incomeTotal,
        telemetry: pnl.data.telemetry,
        cit: citSource,
      }
      const adjustments = Array.isArray(body.adjustments) ? body.adjustments : []
      const { data, error } = await admin.rpc("build_petroleum_gsl_workpaper", {
        p_business_id: businessId,
        p_fiscal_year: fiscalYear,
        p_quarter: quarter,
        p_accounting_profit: basisAmount,
        p_profit_source: profitSource,
        p_adjustments: adjustments,
        p_prepared_by: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.gsl_workpaper_built"
      entityType = "petroleum_gsl_workpaper"
      entityId = (result as any)?.workpaper_id ?? null
      newValues = { fiscal_year: fiscalYear, quarter, basis: effectiveConfig.basis, basis_amount: basisAmount }
    } else if (action === "approve_workpaper") {
      const workpaperId = text(body.workpaper_id)
      if (!UUID_PATTERN.test(workpaperId)) return NextResponse.json({ error: "Missing workpaper_id" }, { status: 400 })
      const { data, error } = await admin.rpc("approve_petroleum_gsl_workpaper", {
        p_workpaper_id: workpaperId,
        p_approved_by: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.gsl_workpaper_approved"
      entityType = "petroleum_gsl_workpaper"
      entityId = workpaperId
    } else {
      return NextResponse.json({ error: "Unsupported action" }, { status: 400 })
    }

    if (auditAction) {
      await logAudit({
        businessId,
        userId: user.id,
        actionType: auditAction,
        entityType,
        entityId,
        newValues,
        description: auditAction.replace(/\./g, " "),
        request,
      })
    }

    return NextResponse.json({ result }, { status: 201 })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/compliance/gsl error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
