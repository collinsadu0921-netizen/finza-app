import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import { getUserRole } from "@/lib/userRoles"
import { logAudit } from "@/lib/auditLog"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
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
function bool(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback
}

/**
 * Stage 08 VAT compliance actions: effective-dated petroleum product
 * classification, explicit input-tax attribution, approved apportionment
 * configuration, turnover bases and versioned workpapers. No journal or VAT
 * return is posted or filed.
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
      return NextResponse.json({ error: "Forbidden: VAT compliance requires the business owner or an accountant" }, { status: 403 })
    }
    if (!(await isPetroleumTaxModuleEnabled(supabase, businessId))) {
      return NextResponse.json({ error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" }, { status: 403 })
    }

    let result: unknown = null
    let auditAction = ""
    let entityType = ""
    let entityId: string | null = null
    let newValues: Record<string, unknown> = {}

    if (action === "upsert_product_classification") {
      const productId = text(body.product_id)
      const treatment = text(body.vat_treatment)
      if (!UUID_PATTERN.test(productId) || !treatment) {
        return NextResponse.json({ error: "product_id and vat_treatment are required" }, { status: 400 })
      }
      const { data, error } = await admin.rpc("upsert_petroleum_vat_product_classification", {
        p_classification_id: text(body.classification_id) || null,
        p_business_id: businessId,
        p_product_id: productId,
        p_vat_treatment: treatment,
        p_legal_reference: text(body.legal_reference),
        p_effective_start_date: text(body.effective_start_date),
        p_effective_end_date: text(body.effective_end_date),
        p_actor: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.vat_classification_upserted"
      entityType = "petroleum_vat_product_classification"
      entityId = (result as any)?.classification_id ?? null
      newValues = { product_id: productId, vat_treatment: treatment }
    } else if (action === "approve_product_classification") {
      const classificationId = text(body.classification_id)
      if (!UUID_PATTERN.test(classificationId)) return NextResponse.json({ error: "Missing classification_id" }, { status: 400 })
      const { data, error } = await admin.rpc("approve_petroleum_vat_product_classification", {
        p_classification_id: classificationId,
        p_approved_by: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.vat_classification_approved"
      entityType = "petroleum_vat_product_classification"
      entityId = classificationId
    } else if (action === "upsert_supply_override") {
      const batchId = text(body.batch_id)
      if (!UUID_PATTERN.test(batchId)) return NextResponse.json({ error: "Missing batch_id" }, { status: 400 })
      const { data, error } = await admin.rpc("upsert_petroleum_vat_supply_override", {
        p_business_id: businessId,
        p_batch_id: batchId,
        p_already_recognized: bool(body.already_recognized),
        p_recognized_reference: text(body.recognized_reference) || null,
        p_evidence_reference: text(body.evidence_reference) || null,
        p_note: text(body.note) || null,
        p_actor: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.vat_supply_override_saved"
      entityType = "petroleum_vat_supply_override"
      entityId = (result as any)?.override_id ?? null
      newValues = { batch_id: batchId, already_recognized: bool(body.already_recognized) }
    } else if (action === "upsert_input_allocation") {
      const start = text(body.period_start_date)
      const end = text(body.period_end_date)
      if (!DATE_PATTERN.test(start) || !DATE_PATTERN.test(end)) {
        return NextResponse.json({ error: "Valid period dates are required" }, { status: 400 })
      }
      const { data, error } = await admin.rpc("upsert_petroleum_vat_input_allocation", {
        p_business_id: businessId,
        p_period_start_date: start,
        p_period_end_date: end,
        p_source_type: text(body.source_type) || "other",
        p_source_id: text(body.source_id) || null,
        p_source_reference: text(body.source_reference),
        p_counterparty: text(body.counterparty) || null,
        p_vat_amount: num(body.vat_amount) ?? 0,
        p_nhil_amount: num(body.nhil_amount) ?? 0,
        p_getfund_amount: num(body.getfund_amount) ?? 0,
        p_covid_amount: num(body.covid_amount) ?? 0,
        p_attribution: text(body.attribution),
        p_evidence_reference: text(body.evidence_reference),
        p_notes: text(body.notes) || null,
        p_actor: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.vat_input_allocation_saved"
      entityType = "petroleum_vat_input_allocation"
      entityId = (result as any)?.allocation_id ?? null
      newValues = { source_reference: text(body.source_reference), attribution: text(body.attribution) }
    } else if (action === "upsert_turnover_base") {
      const { data, error } = await admin.rpc("upsert_petroleum_vat_turnover_base", {
        p_business_id: businessId,
        p_period_start_date: text(body.period_start_date),
        p_period_end_date: text(body.period_end_date),
        p_taxable_turnover: num(body.taxable_turnover) ?? 0,
        p_exempt_turnover: num(body.exempt_turnover) ?? 0,
        p_currency_code: text(body.currency_code) || "GHS",
        p_source_reference: text(body.source_reference),
        p_evidence_reference: text(body.evidence_reference),
        p_actor: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.vat_turnover_saved"
      entityType = "petroleum_vat_turnover_base"
      entityId = (result as any)?.turnover_id ?? null
    } else if (action === "upsert_apportionment_config") {
      const { data, error } = await admin.rpc("upsert_petroleum_vat_apportionment_config", {
        p_config_id: text(body.config_id) || null,
        p_business_id: businessId,
        p_rounding_scale: Math.trunc(num(body.rounding_scale) ?? 2),
        p_full_recovery_threshold_percent: num(body.full_recovery_threshold_percent),
        p_no_recovery_threshold_percent: num(body.no_recovery_threshold_percent),
        p_common_input_de_minimis: num(body.common_input_de_minimis) ?? 0,
        p_official_source_reference: text(body.official_source_reference),
        p_effective_start_date: text(body.effective_start_date),
        p_effective_end_date: text(body.effective_end_date),
        p_actor: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.vat_apportionment_upserted"
      entityType = "petroleum_vat_apportionment_config"
      entityId = (result as any)?.config_id ?? null
    } else if (action === "approve_apportionment_config") {
      const configId = text(body.config_id)
      if (!UUID_PATTERN.test(configId)) return NextResponse.json({ error: "Missing config_id" }, { status: 400 })
      const { data, error } = await admin.rpc("approve_petroleum_vat_apportionment_config", {
        p_config_id: configId,
        p_approved_by: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.vat_apportionment_approved"
      entityType = "petroleum_vat_apportionment_config"
      entityId = configId
    } else if (action === "build_workpaper") {
      const start = text(body.period_start_date)
      const end = text(body.period_end_date)
      if (!DATE_PATTERN.test(start) || !DATE_PATTERN.test(end)) {
        return NextResponse.json({ error: "Valid period dates are required" }, { status: 400 })
      }
      const { data, error } = await admin.rpc("build_petroleum_vat_workpaper", {
        p_business_id: businessId,
        p_period_start_date: start,
        p_period_end_date: end,
        p_prepared_by: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.vat_workpaper_built"
      entityType = "petroleum_vat_workpaper"
      entityId = (result as any)?.workpaper_id ?? null
      newValues = { period_start_date: start, period_end_date: end }
    } else if (action === "confirm_output_tax") {
      const workpaperId = text(body.workpaper_id)
      if (!UUID_PATTERN.test(workpaperId)) return NextResponse.json({ error: "Missing workpaper_id" }, { status: 400 })
      const { data, error } = await admin.rpc("confirm_petroleum_vat_output_tax", {
        p_workpaper_id: workpaperId,
        p_recognized_reference: text(body.recognized_reference),
        p_evidence_reference: text(body.evidence_reference),
        p_confirmed_by: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.vat_output_tax_confirmed"
      entityType = "petroleum_vat_workpaper"
      entityId = workpaperId
      newValues = {
        recognized_reference: text(body.recognized_reference),
        evidence_reference: text(body.evidence_reference),
      }
    } else if (action === "approve_workpaper") {
      const workpaperId = text(body.workpaper_id)
      if (!UUID_PATTERN.test(workpaperId)) return NextResponse.json({ error: "Missing workpaper_id" }, { status: 400 })
      const { data, error } = await admin.rpc("approve_petroleum_vat_workpaper", {
        p_workpaper_id: workpaperId,
        p_approved_by: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.vat_workpaper_approved"
      entityType = "petroleum_vat_workpaper"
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
    console.error("POST /api/service/petroleum-tax/compliance/vat error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}

/**
 * Read-only workpaper-to-VAT-return reconciliation. Differences are computed
 * from the approved workpaper and the existing vat_returns.input_adjustment
 * mechanism; nothing is posted or filed.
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
    const vatReturnId = (searchParams.get("vat_return_id") ?? "").trim() || null
    const start = (searchParams.get("period_start_date") ?? "").trim()
    const end = (searchParams.get("period_end_date") ?? "").trim()
    if (!businessId || !DATE_PATTERN.test(start) || !DATE_PATTERN.test(end)) {
      return NextResponse.json({ error: "business_id and period dates are required" }, { status: 400 })
    }

    const role = await getUserRole(supabase, user.id, businessId)
    if (role !== "owner" && role !== "accountant") {
      return NextResponse.json({ error: "Forbidden: VAT compliance requires the business owner or an accountant" }, { status: 403 })
    }
    if (!(await isPetroleumTaxModuleEnabled(supabase, businessId))) {
      return NextResponse.json({ error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" }, { status: 403 })
    }

    const { data, error } = await admin.rpc("get_petroleum_vat_return_reconciliation", {
      p_business_id: businessId,
      p_period_start_date: start,
      p_period_end_date: end,
      p_vat_return_id: vatReturnId,
    })
    if (error) return complianceErrorResponse(error)
    return NextResponse.json({ reconciliation: data })
  } catch (err: any) {
    console.error("GET /api/service/petroleum-tax/compliance/vat error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
