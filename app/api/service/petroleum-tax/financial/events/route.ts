import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import { getUserRole } from "@/lib/userRoles"
import { logAudit } from "@/lib/auditLog"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import {
  computeFinancialEventDigest,
  financialChecksumFromDigest,
  validateFinancialEventInput,
} from "@/lib/service/petroleumTax/financial/financialEvents"
import { financialErrorResponse } from "@/lib/service/petroleumTax/financial/financialApiHelpers"

export const dynamic = "force-dynamic"

/**
 * Records a tenant-entered UPPF/dealer source document. The document is
 * validated and stored only; nothing is recognised or posted until it passes
 * the Stage 06 review, approval and posting workflow.
 *
 * POST body: the financial event contract fields (see validateFinancialEventInput).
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
    const businessId = typeof body.business_id === "string" ? body.business_id.trim() : ""
    if (!businessId) {
      return NextResponse.json({ error: "Missing business_id" }, { status: 400 })
    }

    const role = await getUserRole(supabase, user.id, businessId)
    if (role !== "owner" && role !== "accountant") {
      return NextResponse.json(
        { error: "Forbidden: recording financial documents requires the business owner or an accountant" },
        { status: 403 }
      )
    }
    if (!(await isPetroleumTaxModuleEnabled(supabase, businessId))) {
      return NextResponse.json(
        { error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" },
        { status: 403 }
      )
    }

    const validated = validateFinancialEventInput(body)
    if (!validated.ok) {
      return NextResponse.json(
        { error: "The financial document failed validation", code: "VALIDATION_FAILED", errors: validated.errors },
        { status: 422 }
      )
    }
    const input = validated.value
    const digest = computeFinancialEventDigest(input)

    const { data, error } = await admin.rpc("record_petroleum_financial_event", {
      p_business_id: businessId,
      p_actor: user.id,
      p_external_event_id: input.external_event_id,
      p_external_version: input.external_version,
      p_event_type: input.event_type,
      p_dealer_arrangement: input.dealer_arrangement,
      p_settlement_direction: input.settlement_direction,
      p_counterparty: input.counterparty,
      p_business_date: input.business_date,
      p_currency_code: input.currency_code,
      p_product_id: input.product_id,
      p_quantity: input.quantity,
      p_unit: input.unit,
      p_declared_amount: input.amount,
      p_contract_reference: input.contract_reference,
      p_evidence_reference: input.evidence_reference,
      p_adjustment_reference: input.adjustment_reference,
      p_parent_event_id: input.parent_event_id,
      p_correction_of_event_id: input.correction_of_event_id,
      p_settlement_type: input.settlement_type || null,
      p_checksum: financialChecksumFromDigest(digest),
      p_payload_digest: digest,
    })
    if (error) return financialErrorResponse(error)
    const event = Array.isArray(data) ? data[0] : data

    await logAudit({
      businessId,
      userId: user.id,
      actionType: "petroleum_tax.financial_event_recorded",
      entityType: "petroleum_financial_event",
      entityId: event?.event_id ?? null,
      newValues: {
        event_type: input.event_type,
        external_event_id: input.external_event_id,
        amount: input.amount,
        payload_digest: digest,
      },
      description: "Recorded petroleum financial source document",
      request,
    })

    return NextResponse.json({ event, payload_digest: digest }, { status: 201 })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/financial/events error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
