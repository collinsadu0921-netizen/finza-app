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
