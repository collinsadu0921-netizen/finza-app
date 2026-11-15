import { NextRequest, NextResponse } from "next/server"
import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import {
  exceedsRequestSizeLimit,
  resolveIntegrationFromRequest,
} from "@/lib/service/petroleumTax/integrationAuth"
import {
  validateIngestionPayload,
  INGESTION_MAX_REQUEST_BYTES,
} from "@/lib/service/petroleumTax/ingestionValidation"
import { ingestionErrorResponse } from "@/lib/service/petroleumTax/ingestionApiHelpers"
import { computeBatchPayloadDigest } from "@/lib/service/petroleumTax/canonicalDigest"

export const dynamic = "force-dynamic"

/**
 * OMC ingestion gateway — contract v1.
 *
 * POST /api/service/petroleum-tax/ingest/v1/sales-batches
 *   Server-to-server bearer authentication (per-integration secret; only its
 *   SHA-256 hash is stored). The authorized business is derived exclusively
 *   from the credential. The entire batch is validated and stored inside one
 *   PostgreSQL transaction: nothing is partially accepted, and no tax is
 *   calculated, no liability recognised and no journal posted.
 *
 * GET /api/service/petroleum-tax/ingest/v1/sales-batches?external_batch_id=&version=
 *   Processing status for the integration's own business only.
 */

function errorBody(code: string, message: string, errors?: Array<{ code: string; message: string }>) {
  return { error: message, code, ...(errors ? { errors } : {}) }
}

async function recordRejection(
  admin: NonNullable<ReturnType<typeof getSupabaseServiceRoleClient>>,
  params: {
    integration: { id: string; business_id: string; source_system: string }
    externalBatchId: string | null
    externalVersion: number | null
    businessDate: string | null
    checksum: string | null
    errors: Array<{ code: string; message: string }>
  }
) {
  try {
    await admin.from("petroleum_sales_batch_rejections").insert({
      business_id: params.integration.business_id,
      integration_id: params.integration.id,
      source_system: params.integration.source_system,
      external_batch_id: params.externalBatchId ?? "unknown",
      external_version: params.externalVersion ?? 0,
      business_date: params.businessDate,
      payload_checksum: params.checksum,
      errors: params.errors,
    })
  } catch (err) {
    // Rejection audit is best-effort; the financial transaction already
    // rolled back and the response carries the errors regardless.
    console.error("petroleum ingestion rejection audit failed:", err)
  }
}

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
        errorBody("PAYLOAD_TOO_LARGE", `Request body must not exceed ${INGESTION_MAX_REQUEST_BYTES} bytes`),
        { status: 413 }
      )
    }

    const auth = await resolveIntegrationFromRequest(request, admin)
    if (!auth.ok) {
      return NextResponse.json(errorBody(auth.code, auth.message), { status: auth.status })
    }
    const integration = auth.integration

    const rawText = await request.text()
    if (rawText.length > INGESTION_MAX_REQUEST_BYTES) {
      return NextResponse.json(
        errorBody("PAYLOAD_TOO_LARGE", `Request body must not exceed ${INGESTION_MAX_REQUEST_BYTES} bytes`),
        { status: 413 }
      )
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      return NextResponse.json(
        errorBody("MALFORMED_JSON", "Request body must be valid JSON"),
        { status: 400 }
      )
    }

    const validated = validateIngestionPayload(parsed)
    if (!validated.ok) {
      const raw = (parsed ?? {}) as Record<string, unknown>
      await recordRejection(admin, {
        integration,
        externalBatchId:
          typeof raw.external_batch_id === "string" ? raw.external_batch_id.slice(0, 128) : null,
        externalVersion:
          typeof raw.external_version === "number" ? Math.trunc(raw.external_version) : null,
        businessDate: typeof raw.business_date === "string" ? raw.business_date.slice(0, 10) : null,
        checksum: typeof raw.checksum === "string" ? raw.checksum.toLowerCase().slice(0, 64) : null,
        errors: validated.errors,
      })
      return NextResponse.json(
        errorBody("VALIDATION_FAILED", "The batch failed validation", validated.errors),
        { status: 422 }
      )
    }

    const input = validated.value

    // Integrity: the sender-declared checksum must equal the digest Finza
    // computes independently from the canonical payload. Duplicate detection
    // and conflict detection compare this computed digest — never a
    // sender-supplied value.
    const payloadDigest = computeBatchPayloadDigest(input)
    if (input.checksum !== payloadDigest) {
      await recordRejection(admin, {
        integration,
        externalBatchId: input.external_batch_id,
        externalVersion: input.external_version,
        businessDate: input.business_date,
        checksum: input.checksum,
        errors: [
          {
            code: "CHECKSUM_MISMATCH",
            message:
              "Declared checksum does not match the canonical payload digest computed by Finza",
          },
        ],
      })
      return NextResponse.json(
        errorBody("CHECKSUM_MISMATCH", "Declared checksum does not match the canonical payload digest", [
          {
            code: "CHECKSUM_MISMATCH",
            message:
              "Declared checksum does not match the canonical payload digest computed by Finza",
          },
        ]),
        { status: 422 }
      )
    }

    const { data, error } = await admin.rpc("ingest_petroleum_sales_batch", {
      p_integration_id: integration.id,
      p_external_batch_id: input.external_batch_id,
      p_external_version: input.external_version,
      p_batch_kind: input.batch_kind,
      p_business_date: input.business_date,
      p_timezone: input.timezone,
      p_currency_code: input.currency_code,
      p_outlet_ref: input.outlet_ref,
      p_npa_pricing_window_id: input.npa_pricing_window_id,
      p_source_reference: input.source_reference,
      p_record_count: input.record_count,
      p_checksum: input.checksum,
      p_payload_digest: payloadDigest,
      p_declared_gross: input.declared.gross,
      p_declared_discounts: input.declared.discounts,
      p_declared_refunds: input.declared.refunds,
      p_declared_net: input.declared.net,
      p_declared_cash: input.declared.cash,
      p_declared_bank: input.declared.bank,
      p_declared_card: input.declared.card,
      p_declared_momo: input.declared.momo,
      p_lines: input.lines,
      p_correction_of_batch_id: input.correction_of_batch_id,
    })

    if (error) {
      const mapped = ingestionErrorResponse(error)
      // 422/409 outcomes are recorded for troubleshooting; the submitted
      // financial lines were never stored (the RPC transaction rolled back).
      if (mapped.status === 422 || mapped.status === 409) {
        const prefix = (error.message ?? "").split(":")[0]
        await recordRejection(admin, {
          integration,
          externalBatchId: input.external_batch_id,
          externalVersion: input.external_version,
          businessDate: input.business_date,
          checksum: input.checksum,
          errors: [{ code: prefix, message: error.message }],
        })
      }
      return mapped
    }

    const batch = Array.isArray(data) ? data[0] : data
    if (!batch) {
      return NextResponse.json({ error: "Internal error" }, { status: 500 })
    }

    const isDuplicate = batch.is_duplicate === true
    return NextResponse.json(
      {
        batch: {
          batch_id: batch.batch_id,
          business_id: batch.business_id,
          source_system: batch.source_system,
          external_batch_id: batch.external_batch_id,
          external_version: batch.external_version,
          status: batch.status,
          record_count: batch.record_count,
          declared_net: String(batch.declared_net),
          received_at: batch.received_at,
        },
        duplicate: isDuplicate,
      },
      { status: isDuplicate ? 200 : 201 }
    )
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/ingest/v1/sales-batches error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}

export async function GET(request: NextRequest) {
  try {
    const admin = getSupabaseServiceRoleClient()
    if (!admin) {
      return NextResponse.json(
        { error: "Server misconfigured: SUPABASE_SERVICE_ROLE_KEY missing" },
        { status: 500 }
      )
    }

    const auth = await resolveIntegrationFromRequest(request, admin)
    if (!auth.ok) {
      return NextResponse.json(errorBody(auth.code, auth.message), { status: auth.status })
    }
    const integration = auth.integration

    const url = new URL(request.url)
    const externalBatchId = url.searchParams.get("external_batch_id")?.trim() ?? ""
    const versionRaw = url.searchParams.get("version")
    const version = versionRaw != null ? Number(versionRaw) : NaN
    if (!externalBatchId || !Number.isInteger(version) || version < 1) {
      return NextResponse.json(
        errorBody("INVALID_QUERY", "external_batch_id and an integer version are required"),
        { status: 400 }
      )
    }

    const { data: batch, error: batchError } = await admin
      .from("petroleum_sales_batches")
      .select(
        "id, business_id, source_system, external_batch_id, external_version, status, business_date, record_count, declared_net, received_at, correction_of_batch_id, superseded_by_batch_id"
      )
      .eq("business_id", integration.business_id)
      .eq("source_system", integration.source_system)
      .eq("external_batch_id", externalBatchId)
      .eq("external_version", version)
      .maybeSingle()
    if (batchError) throw batchError

    const { data: rejection } = await admin
      .from("petroleum_sales_batch_rejections")
      .select("errors, received_at")
      .eq("business_id", integration.business_id)
      .eq("source_system", integration.source_system)
      .eq("external_batch_id", externalBatchId)
      .eq("external_version", version)
      .order("received_at", { ascending: false })
      .limit(1)
      .maybeSingle()

    return NextResponse.json({ batch: batch ?? null, rejection: rejection ?? null })
  } catch (err: any) {
    console.error("GET /api/service/petroleum-tax/ingest/v1/sales-batches error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
