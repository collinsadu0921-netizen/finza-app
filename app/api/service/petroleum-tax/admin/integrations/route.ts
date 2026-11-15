import { randomBytes } from "crypto"
import { NextRequest, NextResponse } from "next/server"
import { getPetroleumTaxRuleAdminContext } from "@/lib/service/petroleumTax/ruleAdminAuth"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import {
  INGESTION_SECRET_PREFIX,
  hashIntegrationSecret,
} from "@/lib/service/petroleumTax/integrationAuth"

/**
 * Platform-administrator management of OMC ingestion credentials (Stage 04).
 *
 * POST — issue a credential for one business + source system. The raw bearer
 *        secret is returned ONCE; only its SHA-256 hash is stored. The module
 *        must be enabled for the business. No tenant user can call this.
 * PUT  — revoke a credential (recorded, never deleted). In-flight requests
 *        that resolved before revocation may still complete; subsequent ones
 *        fail authentication.
 *
 * No general integration-management platform: one minimal credential
 * lifecycle, consistent with the existing platform-administrator APIs.
 */

const SOURCE_SYSTEM_PATTERN = /^[a-z0-9][a-z0-9_-]{1,39}$/

export async function POST(request: NextRequest) {
  try {
    const auth = await getPetroleumTaxRuleAdminContext()
    if (!auth.ok) return auth.response
    const { user, admin } = auth

    const body = await request.json().catch(() => null)
    if (typeof body !== "object" || body === null) {
      return NextResponse.json({ error: "Request body must be a JSON object" }, { status: 400 })
    }
    const raw = body as Record<string, unknown>

    const businessId = typeof raw.business_id === "string" ? raw.business_id.trim() : ""
    if (!businessId) {
      return NextResponse.json({ error: "Missing business_id" }, { status: 400 })
    }
    const sourceSystem =
      typeof raw.source_system === "string" ? raw.source_system.trim().toLowerCase() : ""
    if (!SOURCE_SYSTEM_PATTERN.test(sourceSystem)) {
      return NextResponse.json(
        { error: "source_system must be 2-40 lowercase letters, digits, hyphen or underscore" },
        { status: 400 }
      )
    }
    const label =
      typeof raw.label === "string" && raw.label.trim() !== ""
        ? raw.label.trim().slice(0, 120)
        : `${sourceSystem} integration`
    if (label.length < 1) {
      return NextResponse.json({ error: "label is required" }, { status: 400 })
    }

    const { data: business } = await admin
      .from("businesses")
      .select("id, archived_at")
      .eq("id", businessId)
      .is("archived_at", null)
      .maybeSingle()
    if (!business) {
      return NextResponse.json({ error: "Business not found" }, { status: 404 })
    }
    const industry = String((business as { industry?: string }).industry ?? "").toLowerCase()
    if (industry !== "service" && industry !== "professional") {
      return NextResponse.json(
        { error: "Petroleum Tax ingestion is only available for Service workspaces", code: "NOT_SERVICE_BUSINESS" },
        { status: 403 }
      )
    }
    if (!(await isPetroleumTaxModuleEnabled(admin, businessId))) {
      return NextResponse.json(
        { error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" },
        { status: 403 }
      )
    }

    // Reuse of a previous raw secret is impossible: only hashes are stored.
    const secret = `${INGESTION_SECRET_PREFIX}${randomBytes(32).toString("base64url")}`
    const secretHash = hashIntegrationSecret(secret)
    const keyHint = secret.slice(0, 12)

    const { data: integration, error } = await admin
      .from("petroleum_omc_integrations")
      .insert({
        business_id: businessId,
        source_system: sourceSystem,
        label,
        secret_hash: secretHash,
        key_hint: keyHint,
        created_by: user.id,
      })
      .select("id, business_id, source_system, label, key_hint, created_at")
      .single()

    if (error || !integration) {
      console.error("POST /api/service/petroleum-tax/admin/integrations error:", error)
      if ((error as { code?: string } | null)?.code === "23505") {
        return NextResponse.json(
          {
            error: "An active credential already exists for this business and source system; revoke it first",
            code: "INTEGRATION_EXISTS",
          },
          { status: 409 }
        )
      }
      return NextResponse.json({ error: "Internal error" }, { status: 500 })
    }

    // The raw secret is returned exactly once and never persisted.
    return NextResponse.json({ integration, secret }, { status: 201 })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/admin/integrations error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}

export async function PUT(request: NextRequest) {
  try {
    const auth = await getPetroleumTaxRuleAdminContext()
    if (!auth.ok) return auth.response
    const { user, admin } = auth

    const body = await request.json().catch(() => null)
    const integrationId =
      typeof (body as Record<string, unknown> | null)?.integration_id === "string"
        ? ((body as Record<string, unknown>).integration_id as string).trim()
        : ""
    if (!integrationId) {
      return NextResponse.json({ error: "Missing integration_id" }, { status: 400 })
    }

    const { data: revoked, error } = await admin
      .from("petroleum_omc_integrations")
      .update({ revoked_at: new Date().toISOString(), revoked_by: user.id })
      .eq("id", integrationId)
      .is("revoked_at", null)
      .select("id, business_id, source_system, revoked_at")
      .single()

    if (error || !revoked) {
      return NextResponse.json(
        { error: "Integration not found or already revoked", code: "NOT_FOUND" },
        { status: 404 }
      )
    }

    return NextResponse.json({ integration: revoked })
  } catch (err: any) {
    console.error("PUT /api/service/petroleum-tax/admin/integrations error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
