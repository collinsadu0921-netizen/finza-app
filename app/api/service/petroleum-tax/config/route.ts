import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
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
 * PUT  — enable/disable the module for one business (owner or admin only).
 *
 * Tenant isolation: the business row and the caller's role are resolved
 * server-side for every request, so a user can never read or change another
 * business's module configuration. RLS on petroleum_tax_module_settings
 * double-guards the write. Enabling the module does not authorize any
 * petroleum-tax posting.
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

    const { data: business } = await supabase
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

    // Only the owner or an admin of THIS business may change its module state.
    // A user cannot enable the module for another business: getUserRole returns
    // null unless the caller owns or belongs to the resolved business.
    const role = await getUserRole(supabase, user.id, businessId)
    if (role !== "owner" && role !== "admin") {
      return NextResponse.json(
        {
          error:
            "Forbidden: only the business owner or an admin can change the Petroleum Tax module setting",
        },
        { status: 403 }
      )
    }

    const { data: row, error: upsertError } = await supabase
      .from(PETROLEUM_TAX_MODULE_SETTINGS_TABLE)
      .upsert(
        { business_id: businessId, enabled, configured_by: user.id },
        { onConflict: "business_id" }
      )
      .select("business_id, enabled, updated_at")
      .single()

    if (upsertError || !row) {
      // RLS permits writes only for the owner/admin of that business.
      const upsertErrorMessage = (upsertError as { message?: string } | null)?.message ?? ""
      const rlsDenied =
        !row || /row-level security|permission denied/i.test(upsertErrorMessage)
      console.error("PUT /api/service/petroleum-tax/config upsert error:", upsertError)
      return NextResponse.json(
        { error: rlsDenied ? "Forbidden" : "Internal error" },
        { status: rlsDenied ? 403 : 500 }
      )
    }

    await logAudit({
      businessId,
      userId: user.id,
      actionType: "petroleum_tax.module_availability_updated",
      entityType: "petroleum_tax_module",
      entityId: businessId,
      newValues: { enabled },
      description: `Petroleum Tax module ${enabled ? "enabled" : "disabled"} for the business`,
      request,
    })

    return NextResponse.json({ enabled: row.enabled })
  } catch (err: any) {
    console.error("PUT /api/service/petroleum-tax/config error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
