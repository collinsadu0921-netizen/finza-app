import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import { isFinzaFounderAccess } from "@/lib/founder/isFinzaFounder"
import { getUserRole } from "@/lib/userRoles"
import { logAudit } from "@/lib/auditLog"
import {
  PETROLEUM_TAX_MODULE_SETTINGS_TABLE,
  isPetroleumTaxModuleEnabled,
} from "@/lib/service/petroleumTax/moduleAvailability"

/**
 * Petroleum Tax module availability configuration (Stage 01 foundation).
 *
 * GET  — read the module availability state for one business (any member).
 * PUT  — activate/deactivate the module for one business. Platform
 *        administrator (Finza founder) only — tenant owners and admins
 *        cannot activate the module themselves.
 *
 * Tenant isolation: reads resolve the caller's membership server-side for
 * every request, so a user can never read another business's module state.
 * Writes are denied to all authenticated/anon users at the database level
 * (RLS); the only write path is this route, which requires
 * isFinzaFounderAccess and performs the write with the service-role client
 * (the same platform-administration pattern as the founder_* tables).
 * Activating the module does not authorize any petroleum-tax posting.
 */

export async function GET(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const businessId = new URL(request.url).searchParams.get("business_id")?.trim() ?? ""
    if (!businessId) {
      return NextResponse.json({ error: "Missing business_id" }, { status: 400 })
    }

    const { data: business } = await supabase
      .from("businesses")
      .select("id")
      .eq("id", businessId)
      .is("archived_at", null)
      .maybeSingle()
    if (!business) {
      return NextResponse.json({ error: "Business not found" }, { status: 404 })
    }

    const role = await getUserRole(supabase, user.id, businessId)
    if (!role) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 })
    }

    const enabled = await isPetroleumTaxModuleEnabled(supabase, businessId)
    return NextResponse.json({ enabled })
  } catch (err: any) {
    console.error("GET /api/service/petroleum-tax/config error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}

export async function PUT(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    // Platform-administrator gate (reuses the canonical Finza founder check:
    // FINZA_FOUNDER_USER_ID env or app_metadata.finza_platform_owner).
    // Tenant owners/admins are intentionally NOT sufficient here.
    if (!isFinzaFounderAccess(user)) {
      return NextResponse.json(
        {
          error:
            "Forbidden: only Finza platform administrators can change the Petroleum Tax module setting",
          code: "PLATFORM_ADMIN_REQUIRED",
        },
        { status: 403 }
      )
    }

    const admin = getSupabaseServiceRoleClient()
    if (!admin) {
      return NextResponse.json(
        { error: "Server misconfigured: SUPABASE_SERVICE_ROLE_KEY missing" },
        { status: 500 }
      )
    }

    const body = await request.json().catch(() => null)
    if (!body || typeof body.enabled !== "boolean") {
      return NextResponse.json(
        { error: "Request body must include a boolean 'enabled' value" },
        { status: 400 }
      )
    }
    const enabled = body.enabled

    const businessId = typeof body.business_id === "string" ? body.business_id.trim() : ""
    if (!businessId) {
      return NextResponse.json({ error: "Missing business_id" }, { status: 400 })
    }

    const { data: business } = await admin
      .from("businesses")
      .select("id, industry")
      .eq("id", businessId)
      .is("archived_at", null)
      .maybeSingle()
    if (!business) {
      return NextResponse.json({ error: "Business not found" }, { status: 404 })
    }

    const industry = String(business.industry ?? "").toLowerCase()
    if (industry !== "service" && industry !== "professional") {
      return NextResponse.json(
        {
          error: "Petroleum Tax is only available for Service workspace businesses",
          code: "NOT_SERVICE_BUSINESS",
        },
        { status: 403 }
      )
    }

    // Service-role write: the table denies all authenticated/anon writes via
    // RLS, so this founder-gated route is the only activation path.
    const { data: row, error: upsertError } = await admin
      .from(PETROLEUM_TAX_MODULE_SETTINGS_TABLE)
      .upsert(
        { business_id: businessId, enabled, configured_by: user.id },
        { onConflict: "business_id" }
      )
      .select("business_id, enabled, updated_at")
      .single()

    if (upsertError || !row) {
      console.error("PUT /api/service/petroleum-tax/config upsert error:", upsertError)
      return NextResponse.json({ error: "Internal error" }, { status: 500 })
    }

    await logAudit({
      businessId,
      userId: user.id,
      actionType: "petroleum_tax.module_availability_updated",
      entityType: "petroleum_tax_module",
      entityId: businessId,
      newValues: { enabled },
      description: `Petroleum Tax module ${enabled ? "enabled" : "disabled"} for the business (platform administrator)`,
      request,
    })

    return NextResponse.json({ enabled: row.enabled })
  } catch (err: any) {
    console.error("PUT /api/service/petroleum-tax/config error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
