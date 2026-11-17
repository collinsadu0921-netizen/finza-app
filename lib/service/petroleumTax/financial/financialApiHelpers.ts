/**
 * Error mapping for Stage 07 financial accounting APIs.
 */

import { NextResponse } from "next/server"

export type FinancialError = { code?: string; message: string } | null

export function financialErrorResponse(error: FinancialError): NextResponse {
  if (!error) {
    return NextResponse.json({ error: "Internal error" }, { status: 500 })
  }
  const prefix = (error.message ?? "").split(":")[0]

  switch (prefix) {
    case "PETROLEUM_REVIEW_NOT_FOUND":
    case "PETROLEUM_FINANCIAL_EVENT_NOT_FOUND":
    case "PETROLEUM_FINANCIAL_CONFIG_NOT_FOUND":
      return NextResponse.json({ error: error.message, code: "NOT_FOUND" }, { status: 404 })
    case "PETROLEUM_ACTOR_FORBIDDEN":
      return NextResponse.json({ error: error.message, code: "FORBIDDEN" }, { status: 403 })
    case "PETROLEUM_SELF_APPROVAL_NOT_ALLOWED":
      return NextResponse.json({ error: error.message, code: "SELF_APPROVAL_NOT_ALLOWED" }, { status: 403 })
    case "PETROLEUM_MODULE_DISABLED":
      return NextResponse.json({ error: error.message, code: "MODULE_DISABLED" }, { status: 403 })
    case "PETROLEUM_FINANCIAL_POLICY_REQUIRED":
      return NextResponse.json({ error: error.message, code: "POLICY_REQUIRED" }, { status: 422 })
    case "PETROLEUM_FINANCIAL_EVIDENCE_REQUIRED":
      return NextResponse.json({ error: error.message, code: "EVIDENCE_REQUIRED" }, { status: 422 })
    case "PETROLEUM_FINANCIAL_CONFIG_INVALID":
    case "PETROLEUM_FINANCIAL_CONFIG_STATUS_INVALID":
    case "PETROLEUM_FINANCIAL_CONFIG_IMMUTABLE":
    case "PETROLEUM_FINANCIAL_EVENT_INVALID":
    case "PETROLEUM_REVIEW_INVALID":
    case "PETROLEUM_ACCOUNT_INVALID":
    case "PETROLEUM_UNBALANCED":
      return NextResponse.json({ error: error.message, code: prefix }, { status: 422 })
    case "PETROLEUM_FINANCIAL_POLICY_STALE":
    case "PETROLEUM_APPROVAL_STALE":
      return NextResponse.json({ error: error.message, code: "APPROVAL_STALE" }, { status: 409 })
    case "PETROLEUM_FINANCIAL_ALREADY_REVIEWED":
    case "PETROLEUM_FINANCIAL_ALREADY_POSTED":
    case "PETROLEUM_FINANCIAL_ALREADY_REVERSED":
      return NextResponse.json({ error: error.message, code: prefix }, { status: 409 })
    case "PETROLEUM_FINANCIAL_PARENT_NOT_POSTED":
    case "PETROLEUM_SETTLEMENT_STALE":
    case "PETROLEUM_SETTLEMENT_EXCEEDS_OUTSTANDING":
      return NextResponse.json({ error: error.message, code: prefix }, { status: 409 })
    case "PETROLEUM_FINANCIAL_CONFLICT":
      return NextResponse.json({ error: error.message, code: "CONFLICT" }, { status: 409 })
    case "PETROLEUM_PERIOD_LOCKED":
    case "PETROLEUM_PERIOD_NOT_FOUND":
    case "PETROLEUM_REVIEW_NOT_APPROVED":
    case "PETROLEUM_REVIEW_STATUS_INVALID":
      return NextResponse.json({ error: error.message, code: prefix }, { status: 409 })
    case "PETROLEUM_REVIEW_IMMUTABLE":
      return NextResponse.json({ error: error.message, code: "IMMUTABLE" }, { status: 409 })
    case "PETROLEUM_INTEGRATION_INVALID":
      return NextResponse.json(
        { error: "Invalid or revoked integration credentials", code: "UNAUTHORIZED" },
        { status: 401 }
      )
    default:
      if (error.code === "23505") {
        return NextResponse.json({ error: "Duplicate financial record", code: "DUPLICATE" }, { status: 409 })
      }
      return NextResponse.json({ error: "Internal error" }, { status: 500 })
  }
}
