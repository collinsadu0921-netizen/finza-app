import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import { getUserRole } from "@/lib/userRoles"
import { logAudit } from "@/lib/auditLog"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import { complianceErrorResponse } from "@/lib/service/petroleumTax/compliance/complianceApiHelpers"
import { buildStatutoryWorkpaper } from "@/lib/service/petroleumTax/statutory/workpaper"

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

async function linkedCompliance(
  admin: ReturnType<typeof getSupabaseServiceRoleClient>,
  businessId: string,
  periodStart: string,
  periodEnd: string
) {
  if (!admin) return null
  const { data: vatWorkpaper } = await admin
    .from("petroleum_vat_workpapers")
    .select(
      "id, status, recoverable_input_tax, non_deductible_input_tax, taxable_output_confirmed, missing_info"
    )
    .eq("business_id", businessId)
    .eq("period_start_date", periodStart)
    .eq("period_end_date", periodEnd)
    .order("version", { ascending: false })
    .limit(1)
    .maybeSingle()

  let vatReconciliation: any = null
  if (vatWorkpaper) {
    const { data } = await admin.rpc("get_petroleum_vat_return_reconciliation", {
      p_business_id: businessId,
      p_period_start_date: periodStart,
      p_period_end_date: periodEnd,
      p_vat_return_id: null,
    })
    vatReconciliation = data
  }

  const fiscalYear = Number(periodEnd.slice(0, 4))
  const { data: gslWorkpaper } = await admin
    .from("petroleum_gsl_workpapers")
    .select(
      "id, workpaper_kind, status, calculated_provision, outstanding, missing_info, fiscal_year, quarter"
    )
    .eq("business_id", businessId)
    .eq("fiscal_year", fiscalYear)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle()

  return {
    vat: {
      workpaper_id: vatWorkpaper?.id ?? null,
      status: vatWorkpaper?.status ?? null,
      recoverable_input_tax: vatWorkpaper?.recoverable_input_tax ?? null,
      non_deductible_input_tax: vatWorkpaper?.non_deductible_input_tax ?? null,
      taxable_output_confirmed: Boolean(vatWorkpaper?.taxable_output_confirmed),
      reconciled: vatReconciliation?.reconciled ?? null,
      blocking_reasons: vatReconciliation?.blocking_reasons ?? vatWorkpaper?.missing_info ?? [],
    },
    gsl: {
      workpaper_id: gslWorkpaper?.id ?? null,
      workpaper_kind: gslWorkpaper?.workpaper_kind ?? null,
      status: gslWorkpaper?.status ?? null,
      calculated_provision: gslWorkpaper?.calculated_provision ?? null,
      outstanding: gslWorkpaper?.outstanding ?? null,
      missing_info: gslWorkpaper?.missing_info ?? [],
    },
    cit_url: `/service/accounting/cit?business_id=${encodeURIComponent(businessId)}`,
  }
}

/**
 * Stage 09 read side: build a non-persisted reconciliation preview and return
 * the linked Stage 08 VAT/GSL/CIT status. Nothing is written.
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
    const businessId = text(searchParams.get("business_id"))
    const periodStart = text(searchParams.get("period_start_date"))
    const periodEnd = text(searchParams.get("period_end_date"))
    if (!businessId || !DATE_PATTERN.test(periodStart) || !DATE_PATTERN.test(periodEnd) || periodEnd < periodStart) {
      return NextResponse.json({ error: "business_id and a valid period are required" }, { status: 400 })
    }

    const role = await getUserRole(supabase, user.id, businessId)
    if (role !== "owner" && role !== "accountant") {
      return NextResponse.json(
        { error: "Forbidden: statutory returns require the business owner or an accountant" },
        { status: 403 }
      )
    }
    if (!(await isPetroleumTaxModuleEnabled(supabase, businessId))) {
      return NextResponse.json({ error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" }, { status: 403 })
    }

    const workpaper = await buildStatutoryWorkpaper(admin, businessId, periodStart, periodEnd)
    return NextResponse.json({
      workpaper,
      linked_compliance: await linkedCompliance(admin, businessId, periodStart, periodEnd),
    })
  } catch (err: any) {
    console.error("GET /api/service/petroleum-tax/returns error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}

/**
 * Stage 09 write side. Only workpaper persistence, review decisions and
 * evidence records are written. No journal, filing submission or payment is
 * created automatically.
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
      return NextResponse.json(
        { error: "Forbidden: statutory returns require the business owner or an accountant" },
        { status: 403 }
      )
    }
    if (!(await isPetroleumTaxModuleEnabled(supabase, businessId))) {
      return NextResponse.json({ error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" }, { status: 403 })
    }

    let result: unknown = null
    let auditAction = ""
    let entityType = ""
    let entityId: string | null = null
    let newValues: Record<string, unknown> = {}

    if (action === "build_workpaper") {
      const periodStart = text(body.period_start_date)
      const periodEnd = text(body.period_end_date)
      if (!DATE_PATTERN.test(periodStart) || !DATE_PATTERN.test(periodEnd) || periodEnd < periodStart) {
        return NextResponse.json({ error: "A valid period is required" }, { status: 400 })
      }
      const preview = await buildStatutoryWorkpaper(admin, businessId, periodStart, periodEnd)
      const { data, error } = await admin.rpc("save_petroleum_statutory_workpaper", {
        p_business_id: businessId,
        p_period_start_date: periodStart,
        p_period_end_date: periodEnd,
        p_source_fingerprint: preview.source_fingerprint,
        p_calculated_total: preview.calculated_total,
        p_recognized_total: preview.recognized_total,
        p_omc_remittable_total: preview.omc_remittable_total,
        p_source_net_total: preview.source_net_total,
        p_posted_net_total: preview.posted_net_total,
        p_reconciliation: preview.reconciliation,
        p_missing_info: preview.missing_info,
        p_snapshot: preview.snapshot,
        p_lines: preview.lines,
        p_prepared_by: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.statutory_workpaper_built"
      entityType = "petroleum_statutory_workpaper"
      entityId = (result as any)?.workpaper_id ?? null
      newValues = {
        period_start_date: periodStart,
        period_end_date: periodEnd,
        missing_count: preview.missing_info.length,
        omc_remittable_total: preview.omc_remittable_total,
      }
    } else if (action === "submit_workpaper") {
      const workpaperId = text(body.workpaper_id)
      if (!UUID_PATTERN.test(workpaperId)) return NextResponse.json({ error: "Missing workpaper_id" }, { status: 400 })
      const { data, error } = await admin.rpc("submit_petroleum_statutory_workpaper", {
        p_workpaper_id: workpaperId,
        p_actor: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.statutory_workpaper_submitted"
      entityType = "petroleum_statutory_workpaper"
      entityId = workpaperId
    } else if (action === "approve_workpaper") {
      const workpaperId = text(body.workpaper_id)
      if (!UUID_PATTERN.test(workpaperId)) return NextResponse.json({ error: "Missing workpaper_id" }, { status: 400 })
      const { data: stored, error: loadError } = await admin
        .from("petroleum_statutory_workpapers")
        .select("id, business_id, period_start_date, period_end_date, source_fingerprint, status")
        .eq("id", workpaperId)
        .eq("business_id", businessId)
        .maybeSingle()
      if (loadError || !stored) {
        return NextResponse.json({ error: "Workpaper not found" }, { status: 404 })
      }
      const preview = await buildStatutoryWorkpaper(
        admin,
        businessId,
        stored.period_start_date,
        stored.period_end_date
      )
      if (preview.source_fingerprint !== stored.source_fingerprint) {
        return NextResponse.json(
          {
            error:
              "PETROLEUM_STATUTORY_WORKPAPER_STALE: source data changed after the workpaper was prepared; rebuild it",
            code: "STALE",
          },
          { status: 409 }
        )
      }
      const { data, error } = await admin.rpc("approve_petroleum_statutory_workpaper", {
        p_workpaper_id: workpaperId,
        p_approved_by: user.id,
        p_expected_fingerprint: preview.source_fingerprint,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.statutory_workpaper_approved"
      entityType = "petroleum_statutory_workpaper"
      entityId = workpaperId
    } else if (action === "upsert_config") {
      const componentId = text(body.component_id)
      if (!UUID_PATTERN.test(componentId)) {
        return NextResponse.json({ error: "Missing component_id" }, { status: 400 })
      }
      const { data, error } = await admin.rpc("upsert_petroleum_statutory_obligation_config", {
        p_config_id: text(body.config_id) || null,
        p_business_id: businessId,
        p_component_id: componentId,
        p_reporting_frequency: text(body.reporting_frequency),
        p_return_type: text(body.return_type) || "internal_reconciliation",
        p_filing_authority: text(body.filing_authority),
        p_responsible_entity: text(body.responsible_entity),
        p_requires_filing: typeof body.requires_filing === "boolean" ? body.requires_filing : null,
        p_due_month_offset: num(body.due_month_offset),
        p_due_day_of_month: num(body.due_day_of_month),
        p_required_document_codes: Array.isArray(body.required_document_codes)
          ? body.required_document_codes.map(String)
          : [],
        p_official_source_reference: text(body.official_source_reference),
        p_effective_start_date: text(body.effective_start_date),
        p_effective_end_date: text(body.effective_end_date),
        p_actor: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.statutory_config_upserted"
      entityType = "petroleum_statutory_obligation_config"
      entityId = (result as any)?.config_id ?? null
      newValues = { component_id: componentId, reporting_frequency: text(body.reporting_frequency) }
    } else if (action === "approve_config") {
      const configId = text(body.config_id)
      if (!UUID_PATTERN.test(configId)) return NextResponse.json({ error: "Missing config_id" }, { status: 400 })
      const { data, error } = await admin.rpc("approve_petroleum_statutory_obligation_config", {
        p_config_id: configId,
        p_approved_by: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.statutory_config_approved"
      entityType = "petroleum_statutory_obligation_config"
      entityId = configId
    } else if (action === "record_filing") {
      const workpaperId = text(body.workpaper_id)
      const componentId = text(body.component_id)
      if (!UUID_PATTERN.test(workpaperId) || !UUID_PATTERN.test(componentId)) {
        return NextResponse.json({ error: "workpaper_id and component_id are required" }, { status: 400 })
      }
      const { data: stored, error: storedError } = await admin
        .from("petroleum_statutory_workpapers")
        .select("id, business_id, period_start_date, period_end_date, source_fingerprint, status")
        .eq("id", workpaperId)
        .eq("business_id", businessId)
        .maybeSingle()
      if (storedError || !stored) {
        return NextResponse.json({ error: "Statutory workpaper not found" }, { status: 404 })
      }
      if (stored.status !== "approved") {
        return NextResponse.json(
          {
            error:
              "PETROLEUM_STATUTORY_WORKPAPER_STATUS_INVALID: filing requires an approved workpaper",
            code: "PETROLEUM_STATUTORY_WORKPAPER_STATUS_INVALID",
          },
          { status: 409 }
        )
      }
      const current = await buildStatutoryWorkpaper(
        admin,
        businessId,
        stored.period_start_date,
        stored.period_end_date
      )
      if (current.source_fingerprint !== stored.source_fingerprint) {
        return NextResponse.json(
          {
            error:
              "PETROLEUM_STATUTORY_WORKPAPER_STALE: the workpaper source changed after approval; rebuild and re-approve it before filing",
            code: "STALE",
          },
          { status: 409 }
        )
      }
      const { data, error } = await admin.rpc("record_petroleum_statutory_filing", {
        p_workpaper_id: workpaperId,
        p_component_id: componentId,
        p_filed_amount: num(body.filed_amount),
        p_filing_date: text(body.filing_date),
        p_acknowledgement_reference: text(body.acknowledgement_reference),
        p_filing_authority: text(body.filing_authority),
        p_evidence_reference: text(body.evidence_reference),
        p_notes: text(body.notes) || null,
        p_expected_fingerprint: current.source_fingerprint,
        p_actor: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.statutory_filing_recorded"
      entityType = "petroleum_statutory_filing"
      entityId = (result as any)?.filing_id ?? null
      newValues = { workpaper_id: workpaperId, component_id: componentId, filed_amount: num(body.filed_amount) }
    } else if (action === "amend_filing") {
      const filingId = text(body.filing_id)
      if (!UUID_PATTERN.test(filingId)) return NextResponse.json({ error: "Missing filing_id" }, { status: 400 })
      const { data: filing, error: filingError } = await admin
        .from("petroleum_statutory_filings")
        .select("id, business_id, workpaper_id")
        .eq("id", filingId)
        .eq("business_id", businessId)
        .maybeSingle()
      if (filingError || !filing) {
        return NextResponse.json({ error: "Statutory filing not found" }, { status: 404 })
      }
      const { data: stored, error: storedError } = await admin
        .from("petroleum_statutory_workpapers")
        .select("id, period_start_date, period_end_date, source_fingerprint, status")
        .eq("id", filing.workpaper_id)
        .maybeSingle()
      if (storedError || !stored) {
        return NextResponse.json({ error: "Statutory workpaper not found" }, { status: 404 })
      }
      if (stored.status !== "approved") {
        return NextResponse.json(
          {
            error:
              "PETROLEUM_STATUTORY_WORKPAPER_STATUS_INVALID: the linked workpaper is not approved",
            code: "PETROLEUM_STATUTORY_WORKPAPER_STATUS_INVALID",
          },
          { status: 409 }
        )
      }
      const current = await buildStatutoryWorkpaper(
        admin,
        businessId,
        stored.period_start_date,
        stored.period_end_date
      )
      if (current.source_fingerprint !== stored.source_fingerprint) {
        return NextResponse.json(
          {
            error:
              "PETROLEUM_STATUTORY_WORKPAPER_STALE: the workpaper source changed after approval; rebuild and re-approve it before amending the filing",
            code: "STALE",
          },
          { status: 409 }
        )
      }
      const { data, error } = await admin.rpc("amend_petroleum_statutory_filing", {
        p_filing_id: filingId,
        p_filed_amount: num(body.filed_amount),
        p_filing_date: text(body.filing_date),
        p_acknowledgement_reference: text(body.acknowledgement_reference),
        p_filing_authority: text(body.filing_authority),
        p_evidence_reference: text(body.evidence_reference),
        p_notes: text(body.notes) || null,
        p_expected_fingerprint: current.source_fingerprint,
        p_actor: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.statutory_filing_amended"
      entityType = "petroleum_statutory_filing"
      entityId = filingId
    } else if (action === "mark_amendment_required") {
      const filingId = text(body.filing_id)
      if (!UUID_PATTERN.test(filingId)) return NextResponse.json({ error: "Missing filing_id" }, { status: 400 })
      const { data, error } = await admin.rpc("mark_petroleum_statutory_amendment_required", {
        p_filing_id: filingId,
        p_evidence_reference: text(body.evidence_reference),
        p_notes: text(body.notes) || null,
        p_actor: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.statutory_amendment_required"
      entityType = "petroleum_statutory_filing"
      entityId = filingId
    } else if (action === "record_payment") {
      const workpaperId = text(body.workpaper_id)
      const componentId = text(body.component_id)
      if (!UUID_PATTERN.test(workpaperId) || !UUID_PATTERN.test(componentId)) {
        return NextResponse.json({ error: "workpaper_id and component_id are required" }, { status: 400 })
      }
      const { data, error } = await admin.rpc("record_petroleum_statutory_payment", {
        p_workpaper_id: workpaperId,
        p_filing_id: text(body.filing_id) || null,
        p_component_id: componentId,
        p_entry_type: text(body.entry_type),
        p_amount: num(body.amount),
        p_payment_date: text(body.payment_date),
        p_reference: text(body.reference),
        p_evidence_reference: text(body.evidence_reference),
        p_journal_entry_id: text(body.journal_entry_id) || null,
        p_actor: user.id,
      })
      if (error) return complianceErrorResponse(error)
      result = Array.isArray(data) ? data[0] : data
      auditAction = "petroleum_tax.statutory_payment_recorded"
      entityType = "petroleum_statutory_payment"
      entityId = (result as any)?.payment_id ?? null
      newValues = {
        workpaper_id: workpaperId,
        component_id: componentId,
        entry_type: text(body.entry_type),
        amount: num(body.amount),
        journal_entry_id: text(body.journal_entry_id) || null,
      }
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
    console.error("POST /api/service/petroleum-tax/returns error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
