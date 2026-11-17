import { NextRequest, NextResponse } from "next/server"
import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import {
  exceedsRequestSizeLimit,
  resolveIntegrationFromRequest,
} from "@/lib/service/petroleumTax/integrationAuth"
import { INGESTION_MAX_REQUEST_BYTES } from "@/lib/service/petroleumTax/ingestionValidation"
import {
  computeFinancialEventDigest,
  validateFinancialEventInput,
} from "@/lib/service/petroleumTax/financial/financialEvents"
import { financialErrorResponse } from "@/lib/service/petroleumTax/financial/financialApiHelpers"

export const dynamic = "force-dynamic"

const CHECKSUM_PATTERN = /^[0-9a-f]{64}$/

/**
 * UPPF / dealer financial source-document gateway.
 *
 * POST /api/service/petroleum-tax/ingest/v1/financial-events
 *
 * Reuses the Stage 04 per-integration bearer credential, canonical SHA-256
 * payload verification, tenant derivation and idempotency. The document is
 * validated and stored only; recognition happens exclusively through the
 * Stage 06 review/approval/posting workflow.
 */
export async function POST(request: NextRequest) {
  try {
    const admin = getSupabaseServiceRoleClient()
    if (!admin) {
      return NextResponse.json(
        { error: "Server misconfigured: SUPABASE_SERVICE_ROLE_KEY missing" },
        { status: 500 }
      )
    }
    if (exceedsRequestSizeLimit(request)) {
      return NextResponse.json(
        { error: `Request body must not exceed ${INGESTION_MAX_REQUEST_BYTES} bytes`, code: "PAYLOAD_TOO_LARGE" },
        { status: 413 }
      )
    }

    const auth = await resolveIntegrationFromRequest(request, admin)
    if (!auth.ok) {
      return NextResponse.json({ error: auth.message, code: auth.code }, { status: auth.status })
    }
    const integration = auth.integration

    const rawText = await request.text()
    if (rawText.length > INGESTION_MAX_REQUEST_BYTES) {
      return NextResponse.json(
        { error: `Request body must not exceed ${INGESTION_MAX_REQUEST_BYTES} bytes`, code: "PAYLOAD_TOO_LARGE" },
        { status: 413 }
      )
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      return NextResponse.json({ error: "Request body must be valid JSON", code: "MALFORMED_JSON" }, { status: 400 })
    }

    const validated = validateFinancialEventInput(parsed)
    if (!validated.ok) {
      return NextResponse.json(
        { error: "The financial document failed validation", code: "VALIDATION_FAILED", errors: validated.errors },
        { status: 422 }
      )
    }
    const input = validated.value
    const digest = computeFinancialEventDigest(input)
    const declaredChecksum =
      typeof (parsed as Record<string, unknown>)?.checksum === "string"
        ? ((parsed as Record<string, unknown>).checksum as string).trim().toLowerCase()
        : ""
    if (!CHECKSUM_PATTERN.test(declaredChecksum) || declaredChecksum !== digest) {
      return NextResponse.json(
        {
          error: "Declared checksum does not match the canonical payload digest computed by Finza",
          code: "CHECKSUM_MISMATCH",
        },
        { status: 422 }
      )
    }

    const { data, error } = await admin.rpc("ingest_petroleum_financial_event", {
      p_integration_id: integration.id,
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
      p_checksum: declaredChecksum,
      p_payload_digest: digest,
    })
    if (error) return financialErrorResponse(error)
    const event = Array.isArray(data) ? data[0] : data
    return NextResponse.json({ event, payload_digest: digest }, { status: 201 })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/ingest/v1/financial-events error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
