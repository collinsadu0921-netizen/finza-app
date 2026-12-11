import { NextRequest, NextResponse } from "next/server"
import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import {
  exceedsRequestSizeLimit,
  resolveIntegrationFromRequest,
} from "@/lib/service/petroleumTax/integrationAuth"
import { INGESTION_MAX_REQUEST_BYTES } from "@/lib/service/petroleumTax/ingestionValidation"
import {
  computeFuelMovementDigest,
  validateFuelMovementInput,
} from "@/lib/service/petroleumTax/movements/fuelMovements"
import {
  movementErrorResponse,
  recordMovementRejection,
} from "@/lib/service/petroleumTax/movements/movementApiHelpers"

export const dynamic = "force-dynamic"

function errorBody(
  code: string,
  message: string,
  errors?: Array<{ code: string; message: string }>
) {
  return { error: message, code, ...(errors ? { errors } : {}) }
}

/**
 * External fuel movement gateway — contract v1.
 *
 * POST /api/service/petroleum-tax/ingest/v1/fuel-movements
 *   Bearer-secret server-to-server authentication. The authorized business is
 *   derived exclusively from the integration credential. The movement is
 *   validated and stored inside one PostgreSQL transaction. Receipts may match
 *   one Stage 01 petroleum inventory receipt. No journal, COGS, invoice or
 *   Supplier Bill is created or changed.
 *
 * GET /api/service/petroleum-tax/ingest/v1/fuel-movements?external_movement_id=&version=
 *   Processing status for the integration's own business only.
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
        errorBody(
          "PAYLOAD_TOO_LARGE",
          `Request body must not exceed ${INGESTION_MAX_REQUEST_BYTES} bytes`
        ),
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
        errorBody(
          "PAYLOAD_TOO_LARGE",
          `Request body must not exceed ${INGESTION_MAX_REQUEST_BYTES} bytes`
        ),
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

    const validated = validateFuelMovementInput(parsed)
    if (!validated.ok) {
      const raw = (parsed ?? {}) as Record<string, unknown>
      await recordMovementRejection(admin, {
        integration,
        externalMovementId:
          typeof raw.external_movement_id === "string"
            ? raw.external_movement_id.slice(0, 128)
            : null,
        externalVersion:
          typeof raw.external_version === "number" ? Math.trunc(raw.external_version) : null,
        businessDate:
          typeof raw.business_date === "string" ? raw.business_date.slice(0, 10) : null,
        checksum:
          typeof raw.checksum === "string" ? raw.checksum.toLowerCase().slice(0, 64) : null,
        errors: validated.errors,
      })
      return NextResponse.json(
        errorBody("VALIDATION_FAILED", "The movement failed validation", validated.errors),
        { status: 422 }
      )
    }

    const input = validated.value
    const payloadDigest = computeFuelMovementDigest(input)
    if (input.checksum !== payloadDigest) {
      await recordMovementRejection(admin, {
        integration,
        externalMovementId: input.external_movement_id,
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
        errorBody(
          "CHECKSUM_MISMATCH",
          "Declared checksum does not match the canonical payload digest",
          [
            {
              code: "CHECKSUM_MISMATCH",
              message:
                "Declared checksum does not match the canonical payload digest computed by Finza",
            },
          ]
        ),
        { status: 422 }
      )
    }

    const { data, error } = await admin.rpc("ingest_petroleum_fuel_movement", {
      p_integration_id: integration.id,
      p_external_movement_id: input.external_movement_id,
      p_external_version: input.external_version,
      p_movement_type: input.movement_type,
      p_omc_product_code: input.omc_product_code,
      p_product_id: input.product_id,
      p_quantity: input.quantity,
      p_unit: input.unit,
      p_business_date: input.business_date,
      p_source_reference: input.source_reference,
      p_supplier_bill_number: input.supplier_bill_number,
      p_supplier_line_reference: input.supplier_line_reference,
      p_sales_batch_reference: input.sales_batch_reference,
      p_parent_external_movement_id: input.parent_external_movement_id,
      p_parent_external_version: input.parent_external_version,
      p_correction_of_external_movement_id: input.correction_of_external_movement_id,
      p_correction_of_external_version: input.correction_of_external_version,
      p_reversal_reason: input.reversal_reason,
      p_notes: input.notes,
      p_checksum: input.checksum,
      p_payload_digest: payloadDigest,
    })

    if (error) {
      const mapped = movementErrorResponse(error)
      if (mapped.status === 422 || mapped.status === 409) {
        const prefix = (error.message ?? "").split(":")[0]
        await recordMovementRejection(admin, {
          integration,
          externalMovementId: input.external_movement_id,
          externalVersion: input.external_version,
          businessDate: input.business_date,
          checksum: input.checksum,
          errors: [{ code: prefix, message: error.message }],
        })
      }
      return mapped
    }

    const movement = Array.isArray(data) ? data[0] : data
    if (!movement) {
      return NextResponse.json({ error: "Internal error" }, { status: 500 })
    }

    const duplicate = movement.is_duplicate === true

    let matchPosition: {
      billed_quantity: string
      received_quantity: string
      remaining_quantity: string
      active_receipt_count: number
    } | null = null
    if (movement.matched_inventory_receipt_id) {
      const { data: position } = await admin
        .from("petroleum_fuel_receipt_positions")
        .select(
          "billed_quantity, received_quantity, remaining_quantity, active_receipt_count"
        )
        .eq("inventory_receipt_id", movement.matched_inventory_receipt_id)
        .maybeSingle()
      matchPosition = position ?? null
    }

    return NextResponse.json(
      {
        movement: {
          movement_id: movement.movement_id,
          status: movement.status,
          match_status_reason: movement.match_status_reason,
          matched_inventory_receipt_id: movement.matched_inventory_receipt_id,
          matched_bill_id: movement.matched_bill_id,
          matched_bill_item_id: movement.matched_bill_item_id,
          external_movement_id: input.external_movement_id,
          external_version: input.external_version,
          movement_type: input.movement_type,
          product_id: input.product_id,
          quantity: input.quantity,
          unit: input.unit,
          business_date: input.business_date,
        },
        match_position: matchPosition,
        duplicate,
        payload_digest: payloadDigest,
      },
      { status: duplicate ? 200 : 201 }
    )
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/ingest/v1/fuel-movements error:", err)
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

    const { searchParams } = new URL(request.url)
    const externalMovementId = (searchParams.get("external_movement_id") ?? "").trim()
    const versionText = (searchParams.get("version") ?? "1").trim()
    const version = /^\d+$/.test(versionText) ? Number(versionText) : NaN
    if (!externalMovementId || !Number.isInteger(version) || version < 1) {
      return NextResponse.json(
        { error: "external_movement_id and a valid version are required" },
        { status: 400 }
      )
    }

    const { data, error } = await admin
      .from("petroleum_fuel_movements")
      .select(
        "id, external_movement_id, external_version, movement_type, status, match_status_reason, matched_inventory_receipt_id, matched_bill_id, matched_bill_item_id, received_at"
      )
      .eq("business_id", integration.business_id)
      .eq("source_system", integration.source_system)
      .eq("external_movement_id", externalMovementId)
      .eq("external_version", version)
      .maybeSingle()

    if (error) {
      return NextResponse.json({ error: "Movement lookup failed" }, { status: 500 })
    }
    if (!data) {
      return NextResponse.json({ error: "Movement not found" }, { status: 404 })
    }

    let matchPosition: {
      billed_quantity: string
      received_quantity: string
      remaining_quantity: string
      active_receipt_count: number
    } | null = null
    if (data.matched_inventory_receipt_id) {
      const { data: position } = await admin
        .from("petroleum_fuel_receipt_positions")
        .select(
          "billed_quantity, received_quantity, remaining_quantity, active_receipt_count"
        )
        .eq("inventory_receipt_id", data.matched_inventory_receipt_id)
        .maybeSingle()
      matchPosition = position ?? null
    }

    return NextResponse.json({ movement: data, match_position: matchPosition })
  } catch (err: any) {
    console.error("GET /api/service/petroleum-tax/ingest/v1/fuel-movements error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
