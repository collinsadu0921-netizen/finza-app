/**
 * Error mapping and helpers for the OMC ingestion gateway (Stage 04).
 */

import { NextResponse } from "next/server"

export type IngestionError = { code?: string; message: string } | null

const VALIDATION_PREFIXES = new Set([
  "PETROLEUM_BATCH_INVALID",
  "PETROLEUM_BATCH_KIND_UNSUPPORTED",
  "PETROLEUM_TIMEZONE_INVALID",
  "PETROLEUM_CURRENCY_UNSUPPORTED",
  "PETROLEUM_TOTALS_INVALID",
  "PETROLEUM_TOTALS_MISMATCH",
  "PETROLEUM_LINE_INVALID",
  "PETROLEUM_UNIT_MISMATCH",
  "PETROLEUM_PRODUCT_MAPPING_INVALID",
  "PETROLEUM_COMPONENT_INVALID",
  "PETROLEUM_WINDOW_INVALID",
  "PETROLEUM_CORRECTION_INVALID",
])

export function ingestionErrorResponse(error: IngestionError): NextResponse {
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
    case "PETROLEUM_BATCH_CONFLICT":
      return NextResponse.json(
        {
          error:
            "The same batch identity was already submitted with different content; corrections must reference the original batch",
          code: "BATCH_CONFLICT",
        },
        { status: 409 }
      )
    default:
      break
  }

  if (VALIDATION_PREFIXES.has(prefix)) {
    return NextResponse.json(
      { error: error.message, code: "VALIDATION_FAILED", errors: [{ code: prefix, message: error.message }] },
      { status: 422 }
    )
  }

  return NextResponse.json({ error: "Internal error" }, { status: 500 })
}
