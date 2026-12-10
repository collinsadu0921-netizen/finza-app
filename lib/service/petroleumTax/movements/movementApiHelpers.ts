/**
 * Error mapping and rejection-audit helpers for the Stage 02 fuel-movement
 * ingestion gateway.
 */

import { NextResponse } from "next/server"
import type { SupabaseClient } from "@supabase/supabase-js"

export type MovementIngestionError = { code?: string; message: string } | null

const VALIDATION_PREFIXES = new Set([
  "PETROLEUM_MOVEMENT_INVALID",
  "PETROLEUM_MOVEMENT_PRODUCT_INVALID",
  "PETROLEUM_MOVEMENT_PARENT_NOT_FOUND",
  "PETROLEUM_MOVEMENT_CORRECTION_NOT_FOUND",
  "PETROLEUM_MOVEMENT_ALREADY_REVERSED",
  "PETROLEUM_MOVEMENT_ALREADY_SUPERSEDED",
])

export function movementErrorResponse(error: MovementIngestionError): NextResponse {
  if (!error) {
    return NextResponse.json({ error: "Internal error" }, { status: 500 })
  }
  const prefix = (error.message ?? "").split(":")[0]

  switch (prefix) {
    case "PETROLEUM_INTEGRATION_INVALID":
      return NextResponse.json(
        { error: "Invalid or revoked integration credentials", code: "UNAUTHORIZED" },
        { status: 401 }
      )
    case "PETROLEUM_MODULE_DISABLED":
      return NextResponse.json(
        {
          error: "Petroleum Tax module is not enabled for this business",
          code: "MODULE_DISABLED",
        },
        { status: 403 }
      )
    case "PETROLEUM_MOVEMENT_CONFLICT":
      return NextResponse.json(
        {
          error:
            "The same movement identity was already submitted with different content; submit a correction or reversal",
          code: "MOVEMENT_CONFLICT",
        },
        { status: 409 }
      )
    default:
      break
  }

  if (VALIDATION_PREFIXES.has(prefix)) {
    return NextResponse.json(
      {
        error: error.message,
        code: "MOVEMENT_REJECTED",
        errors: [{ code: prefix, message: error.message }],
      },
      { status: 422 }
    )
  }

  return NextResponse.json({ error: "Internal error" }, { status: 500 })
}

export async function recordMovementRejection(
  admin: SupabaseClient,
  params: {
    integration: { id: string; business_id: string; source_system: string }
    externalMovementId: string | null
    externalVersion: number | null
    businessDate: string | null
    checksum: string | null
    errors: Array<{ code: string; message: string }>
  }
): Promise<void> {
  try {
    await admin.from("petroleum_fuel_movement_rejections").insert({
      business_id: params.integration.business_id,
      integration_id: params.integration.id,
      source_system: params.integration.source_system,
      external_movement_id: params.externalMovementId,
      external_version: params.externalVersion,
      business_date: params.businessDate,
      payload_checksum: params.checksum,
      errors: params.errors,
    })
  } catch (err) {
    console.error("petroleum fuel movement rejection audit failed:", err)
  }
}
