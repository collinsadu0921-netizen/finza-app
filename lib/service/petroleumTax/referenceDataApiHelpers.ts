/**
 * Shared helpers for the petroleum reference-data platform-admin APIs.
 *
 * All catalogue writes go through the existing founder gate
 * (getFounderAkwasiAuthContext) + service-role client, mirroring the Stage 01
 * module-activation authorization. Catalogue rows record created_by; business-
 * scoped operations keep using logAudit.
 */

import { NextResponse } from "next/server"

export type PostgrestLikeError = { code?: string; message: string } | null

/** Maps Postgres constraint violations to API responses; null when no error. */
export function petroleumAdminWriteErrorResponse(error: PostgrestLikeError): NextResponse | null {
  if (!error) return null
  if (error.code === "23505") {
    return NextResponse.json(
      { error: "Duplicate identifier within its intended scope", code: "DUPLICATE" },
      { status: 409 }
    )
  }
  if (error.code === "23P01") {
    return NextResponse.json(
      { error: "Conflicting overlapping pricing window", code: "CONFLICTING_WINDOW" },
      { status: 409 }
    )
  }
  if (error.code === "23503") {
    return NextResponse.json(
      {
        error: "Reference not found (check source_id / supersedes_source_id / product_ids)",
        code: "INVALID_REFERENCE",
      },
      { status: 400 }
    )
  }
  return NextResponse.json({ error: "Internal error" }, { status: 500 })
}

/**
 * Maps errors raised by the atomic create_petroleum_pricing_window RPC.
 * The function communicates outcomes via PETROLEUM_* message prefixes
 * (PostgREST surfaces the exception message); constraint violations surface
 * as standard Postgres error codes.
 */
export function petroleumPricingWindowRpcErrorResponse(
  error: PostgrestLikeError
): NextResponse | null {
  if (!error) return null
  const prefix = (error.message ?? "").split(":")[0]

  switch (prefix) {
    case "PETROLEUM_WINDOW_NOT_FOUND":
    case "PETROLEUM_SOURCE_NOT_FOUND":
    case "PETROLEUM_PRODUCT_INVALID":
      return NextResponse.json(
        { error: error.message, code: "INVALID_REFERENCE" },
        { status: 400 }
      )
    case "PETROLEUM_WINDOW_ALREADY_SUPERSEDED":
      return NextResponse.json(
        { error: "The window being superseded has already been superseded", code: "ALREADY_SUPERSEDED" },
        { status: 409 }
      )
    case "PETROLEUM_SUPERSESSION_SCOPE_INVALID":
      return NextResponse.json(
        { error: error.message, code: "INVALID_SUPERSESSION_SCOPE" },
        { status: 400 }
      )
    case "PETROLEUM_WINDOW_PERFORMED_BY_REQUIRED":
    case "PETROLEUM_WINDOW_DATES_INVALID":
    case "PETROLEUM_WINDOW_CODE_INVALID":
    case "PETROLEUM_WINDOW_TEXT_INVALID":
    case "PETROLEUM_WINDOW_SCOPE_INVALID":
    case "PETROLEUM_WINDOW_PRODUCTS_INVALID":
      return NextResponse.json({ error: error.message }, { status: 400 })
    default:
      break
  }

  if (error.code === "23505") {
    return NextResponse.json(
      { error: "Duplicate window_code within its intended scope", code: "DUPLICATE" },
      { status: 409 }
    )
  }
  if (error.code === "23P01") {
    return NextResponse.json(
      { error: "Pricing window conflicts with a current window for the same product(s)", code: "CONFLICTING_WINDOW" },
      { status: 409 }
    )
  }
  return NextResponse.json({ error: "Internal error" }, { status: 500 })
}

/**
 * Maps errors raised by the Stage 03 petroleum tax rule / liability /
 * business-policy lifecycle RPCs. PETROLEUM_* message prefixes carry the
 * outcome; constraint violations surface as standard Postgres codes.
 */
export function petroleumTaxRuleRpcErrorResponse(
  error: PostgrestLikeError
): NextResponse | null {
  if (!error) return null
  const prefix = (error.message ?? "").split(":")[0]

  switch (prefix) {
    case "PETROLEUM_RULE_NOT_FOUND":
    case "PETROLEUM_CONFIG_NOT_FOUND":
    case "PETROLEUM_POLICY_NOT_FOUND":
      return NextResponse.json({ error: error.message, code: "NOT_FOUND" }, { status: 404 })
    case "PETROLEUM_REFERENCE_INVALID":
      return NextResponse.json({ error: error.message, code: "INVALID_REFERENCE" }, { status: 400 })
    case "PETROLEUM_RULE_IMMUTABLE":
    case "PETROLEUM_RULE_SCOPE_IMMUTABLE":
    case "PETROLEUM_RULE_STATUS_INVALID":
      return NextResponse.json({ error: error.message, code: "STATUS_INVALID" }, { status: 409 })
    case "PETROLEUM_SELF_APPROVAL_NOT_ALLOWED":
      return NextResponse.json({ error: error.message, code: "SELF_APPROVAL_NOT_ALLOWED" }, { status: 403 })
    case "PETROLEUM_LEGAL_CONFIRMATION_REQUIRED":
    case "PETROLEUM_ACCOUNTING_REVIEW_REQUIRED":
      return NextResponse.json({ error: error.message, code: prefix }, { status: 403 })
    case "PETROLEUM_ACTOR_FORBIDDEN":
      return NextResponse.json({ error: error.message, code: "FORBIDDEN" }, { status: 403 })
    case "PETROLEUM_ACTOR_REQUIRED":
    case "PETROLEUM_RULE_DATES_INVALID":
    case "PETROLEUM_RULE_BASIS_INVALID":
    case "PETROLEUM_OVERRIDE_INVALID":
    case "PETROLEUM_PARTY_INVALID":
    case "PETROLEUM_ACCOUNT_INVALID":
    case "PETROLEUM_BUSINESS_NOT_FOUND":
      return NextResponse.json({ error: error.message, code: prefix }, { status: 400 })
    default:
      break
  }

  if (error.code === "23505") {
    return NextResponse.json(
      { error: "Duplicate identifier within its intended scope", code: "DUPLICATE" },
      { status: 409 }
    )
  }
  if (error.code === "23P01") {
    return NextResponse.json(
      {
        error: "Conflicting applicable approved rules overlap the same scope",
        code: "CONFLICTING_RULE",
      },
      { status: 409 }
    )
  }
  return NextResponse.json({ error: "Internal error" }, { status: 500 })
}
