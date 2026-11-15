/**
 * OMC source-system authentication (Stage 04).
 *
 * Bearer-secret server-to-server authentication for the ingestion gateway.
 * Only the SHA-256 hash of each secret is stored; the raw secret is shown
 * once at creation and never persisted. The authorized business ALWAYS comes
 * from the credential row resolved here — never from the submitted payload.
 * The external system never receives any Finza Supabase credential.
 */

import { createHash } from "crypto"
import type { NextRequest } from "next/server"
import type { SupabaseClient } from "@supabase/supabase-js"
import { INGESTION_MAX_REQUEST_BYTES } from "./ingestionValidation"

export const INGESTION_SECRET_PREFIX = "fptk_"

export type ResolvedIntegration = {
  id: string
  business_id: string
  source_system: string
}

export type IntegrationAuthResult =
  | { ok: true; integration: ResolvedIntegration }
  | { ok: false; status: 401 | 403 | 413; code: string; message: string }

/** Extracts the bearer secret from the Authorization header. */
export function extractBearerSecret(request: NextRequest): string | null {
  const header = request.headers.get("authorization")
  if (!header) return null
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match ? match[1] : null
}

/** Stable SHA-256 hex digest used as the lookup key (raw secret never stored). */
export function hashIntegrationSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex")
}

/** Rejects obviously oversized bodies before parsing (request-size protection). */
export function exceedsRequestSizeLimit(request: NextRequest): boolean {
  const lengthHeader = request.headers.get("content-length")
  if (!lengthHeader) return false
  const length = Number(lengthHeader)
  return Number.isFinite(length) && length > INGESTION_MAX_REQUEST_BYTES
}

/**
 * Resolves the integration bound to the presented bearer secret. Uses the
 * service-role client (integration credentials are not tenant-readable).
 * Missing, unknown and revoked credentials all return the same 401 so the
 * endpoint does not disclose which case occurred.
 */
export async function resolveIntegrationFromRequest(
  request: NextRequest,
  admin: SupabaseClient
): Promise<IntegrationAuthResult> {
  const secret = extractBearerSecret(request)
  if (!secret) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "Missing bearer credentials",
    }
  }

  const { data, error } = await admin
    .from("petroleum_omc_integrations")
    .select("id, business_id, source_system, revoked_at")
    .eq("secret_hash", hashIntegrationSecret(secret))
    .maybeSingle()

  if (error) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "Invalid credentials",
    }
  }
  if (!data || (data as { revoked_at: string | null }).revoked_at != null) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "Invalid credentials",
    }
  }

  return {
    ok: true,
    integration: {
      id: data.id as string,
      business_id: data.business_id as string,
      source_system: data.source_system as string,
    },
  }
}
