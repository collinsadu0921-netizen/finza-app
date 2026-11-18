/**
 * Error mapping for Stage 08 compliance APIs.
 */

import { NextResponse } from "next/server"

export type ComplianceError = { code?: string; message: string } | null

export function complianceErrorResponse(error: ComplianceError): NextResponse {
  if (!error) return NextResponse.json({ error: "Internal error" }, { status: 500 })
  const prefix = (error.message ?? "").split(":")[0]

  switch (prefix) {
    case "PETROLEUM_ACTOR_FORBIDDEN":
      return NextResponse.json({ error: error.message, code: "FORBIDDEN" }, { status: 403 })
    case "PETROLEUM_SELF_APPROVAL_NOT_ALLOWED":
      return NextResponse.json({ error: error.message, code: "SELF_APPROVAL_NOT_ALLOWED" }, { status: 403 })
    case "PETROLEUM_MODULE_DISABLED":
      return NextResponse.json({ error: error.message, code: "MODULE_DISABLED" }, { status: 403 })
    case "PETROLEUM_VAT_CLASSIFICATION_INVALID":
    case "PETROLEUM_VAT_SUPPLY_INVALID":
    case "PETROLEUM_VAT_ALLOCATION_INVALID":
    case "PETROLEUM_VAT_TURNOVER_INVALID":
    case "PETROLEUM_VAT_APPORTIONMENT_INVALID":
    case "PETROLEUM_VAT_WORKPAPER_INVALID":
    case "PETROLEUM_GSL_CONFIG_INVALID":
    case "PETROLEUM_GSL_PAYMENT_INVALID":
    case "PETROLEUM_GSL_WORKPAPER_INVALID":
    case "PETROLEUM_CIT_INVALID":
      return NextResponse.json({ error: error.message, code: prefix }, { status: 422 })
    case "PETROLEUM_VAT_APPORTIONMENT_REQUIRED":
    case "PETROLEUM_GSL_CONFIG_REQUIRED":
      return NextResponse.json({ error: error.message, code: prefix }, { status: 422 })
    case "PETROLEUM_VAT_CLASSIFICATION_IMMUTABLE":
    case "PETROLEUM_VAT_APPORTIONMENT_IMMUTABLE":
    case "PETROLEUM_GSL_CONFIG_IMMUTABLE":
    case "PETROLEUM_VAT_CLASSIFICATION_STATUS_INVALID":
    case "PETROLEUM_VAT_APPORTIONMENT_STATUS_INVALID":
    case "PETROLEUM_GSL_CONFIG_STATUS_INVALID":
    case "PETROLEUM_VAT_WORKPAPER_STATUS_INVALID":
    case "PETROLEUM_GSL_WORKPAPER_STATUS_INVALID":
      return NextResponse.json({ error: error.message, code: prefix }, { status: 409 })
    case "PETROLEUM_VAT_WORKPAPER_STALE":
    case "PETROLEUM_GSL_WORKPAPER_STALE":
    case "PETROLEUM_STATUTORY_WORKPAPER_STALE":
      return NextResponse.json({ error: error.message, code: "STALE" }, { status: 409 })
    case "PETROLEUM_STATUTORY_WORKPAPER_IMMUTABLE":
    case "PETROLEUM_STATUTORY_LINE_IMMUTABLE":
    case "PETROLEUM_STATUTORY_FILING_IMMUTABLE":
    case "PETROLEUM_STATUTORY_PAYMENT_IMMUTABLE":
    case "PETROLEUM_STATUTORY_FILING_STATUS_INVALID":
    case "PETROLEUM_STATUTORY_WORKPAPER_STATUS_INVALID":
    case "PETROLEUM_STATUTORY_CONFIG_IMMUTABLE":
    case "PETROLEUM_STATUTORY_CONFIG_STATUS_INVALID":
      return NextResponse.json({ error: error.message, code: prefix }, { status: 409 })
    case "PETROLEUM_STATUTORY_CONFIG_INVALID":
    case "PETROLEUM_STATUTORY_CONFIG_REQUIRED":
    case "PETROLEUM_STATUTORY_WORKPAPER_INVALID":
    case "PETROLEUM_STATUTORY_FILING_INVALID":
    case "PETROLEUM_STATUTORY_FILING_AMOUNT_MISMATCH":
    case "PETROLEUM_STATUTORY_PAYMENT_INVALID":
      return NextResponse.json({ error: error.message, code: prefix }, { status: 422 })
    case "PETROLEUM_STATUTORY_CONFIG_NOT_FOUND":
    case "PETROLEUM_STATUTORY_WORKPAPER_NOT_FOUND":
    case "PETROLEUM_STATUTORY_FILING_NOT_FOUND":
      return NextResponse.json({ error: error.message, code: "NOT_FOUND" }, { status: 404 })
    case "PETROLEUM_GSL_PAYMENT_DUPLICATE":
      return NextResponse.json({ error: error.message, code: "DUPLICATE" }, { status: 409 })
    case "PETROLEUM_VAT_WORKPAPER_NOT_FOUND":
    case "PETROLEUM_GSL_WORKPAPER_NOT_FOUND":
    case "PETROLEUM_GSL_CONFIG_NOT_FOUND":
      return NextResponse.json({ error: error.message, code: "NOT_FOUND" }, { status: 404 })
    case "PETROLEUM_ACTOR_REQUIRED":
      return NextResponse.json({ error: error.message, code: "ACTOR_REQUIRED" }, { status: 400 })
    default:
      if (error.code === "23505") {
        return NextResponse.json({ error: "Duplicate compliance record", code: "DUPLICATE" }, { status: 409 })
      }
      return NextResponse.json({ error: "Internal error" }, { status: 500 })
  }
}
