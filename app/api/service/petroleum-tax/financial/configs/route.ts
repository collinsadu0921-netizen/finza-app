import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import { getUserRole } from "@/lib/userRoles"
import { logAudit } from "@/lib/auditLog"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import { financialErrorResponse } from "@/lib/service/petroleumTax/financial/financialApiHelpers"

export const dynamic = "force-dynamic"

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

/**
 * Stage 07 financial configuration lifecycle. Accounts are selected from the
 * business's existing chart of accounts; the database verifies ownership,
 * active/postable status, maker/checker separation and effective-date overlap.
 */
export async function POST(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const admin = getSupabaseServiceRoleClient()
    if (!admin) {
      return NextResponse.json(
        { error: "Server misconfigured: SUPABASE_SERVICE_ROLE_KEY missing" },
        { status: 500 }
      )
    }

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
    if (!body) {
      return NextResponse.json({ error: "Missing body" }, { status: 400 })
    }
    const action = str(body.action) || "upsert"
    const businessId = str(body.business_id)
    if (!businessId) {
      return NextResponse.json({ error: "Missing business_id" }, { status: 400 })
    }

    const role = await getUserRole(supabase, user.id, businessId)
    if (role !== "owner" && role !== "accountant") {
      return NextResponse.json(
        { error: "Forbidden: financial configuration requires the business owner or an accountant" },
        { status: 403 }
      )
    }
    if (!(await isPetroleumTaxModuleEnabled(supabase, businessId))) {
      return NextResponse.json(
        { error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" },
        { status: 403 }
      )
    }

    if (action === "approve") {
      const configId = str(body.config_id)
      if (!UUID_PATTERN.test(configId)) {
        return NextResponse.json({ error: "Missing or invalid config_id" }, { status: 400 })
      }
      const { data, error } = await admin.rpc("approve_petroleum_financial_config", {
        p_config_id: configId,
        p_approved_by: user.id,
      })
      if (error) return financialErrorResponse(error)
      const approved = Array.isArray(data) ? data[0] : data
      await logAudit({
        businessId,
        userId: user.id,
        actionType: "petroleum_tax.financial_config_approved",
        entityType: "petroleum_financial_config",
        entityId: configId,
        newValues: { status: approved?.status ?? "approved" },
        description: "Approved petroleum financial configuration",
        request,
      })
      return NextResponse.json({ config: approved })
    }

    if (action !== "upsert") {
      return NextResponse.json({ error: "Unsupported action" }, { status: 400 })
    }

    const eventType = str(body.event_type)
    const arrangement = str(body.dealer_arrangement)
    const direction = str(body.settlement_direction)
    const settlementType = str(body.settlement_type)
    const principalAgent = str(body.principal_agent) || null
    const revenuePresentation = str(body.revenue_presentation) || null
    const debitAccountId = str(body.debit_account_id)
    const creditAccountId = str(body.credit_account_id)
    const effectiveStart = str(body.effective_start_date)
    const effectiveEnd = str(body.effective_end_date)
    const configId = str(body.config_id) || null

    if (!eventType || !UUID_PATTERN.test(debitAccountId) || !UUID_PATTERN.test(creditAccountId)) {
      return NextResponse.json(
        { error: "Event type, debit account and credit account are required" },
        { status: 400 }
      )
    }
    if (!DATE_PATTERN.test(effectiveStart) || !DATE_PATTERN.test(effectiveEnd)) {
      return NextResponse.json({ error: "Valid effective start/end dates are required" }, { status: 400 })
    }

    const { data, error } = await admin.rpc("upsert_petroleum_financial_config", {
      p_config_id: configId,
      p_business_id: businessId,
      p_event_type: eventType,
      p_dealer_arrangement: arrangement,
      p_settlement_direction: direction,
      p_settlement_type: settlementType,
      p_principal_agent: principalAgent,
      p_revenue_presentation: revenuePresentation,
      p_debit_account_id: debitAccountId,
      p_credit_account_id: creditAccountId,
      p_requires_contract_reference: body.requires_contract_reference !== false,
      p_requires_evidence_reference: body.requires_evidence_reference !== false,
      p_allow_over_settlement: body.allow_over_settlement === true,
      p_effective_start_date: effectiveStart,
      p_effective_end_date: effectiveEnd,
      p_actor: user.id,
    })
    if (error) return financialErrorResponse(error)
    const config = Array.isArray(data) ? data[0] : data
    await logAudit({
      businessId,
      userId: user.id,
      actionType: "petroleum_tax.financial_config_upserted",
      entityType: "petroleum_financial_config",
      entityId: config?.config_id ?? null,
      newValues: {
        event_type: eventType,
        dealer_arrangement: arrangement,
        settlement_direction: direction,
        settlement_type: settlementType,
        debit_account_id: debitAccountId,
        credit_account_id: creditAccountId,
        version: config?.version ?? null,
      },
      description: "Created/updated draft petroleum financial configuration",
      request,
    })
    return NextResponse.json({ config }, { status: 201 })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/financial/configs error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
