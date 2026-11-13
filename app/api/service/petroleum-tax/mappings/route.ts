import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getUserRole } from "@/lib/userRoles"
import { logAudit } from "@/lib/auditLog"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import { validatePetroleumProductMappingInput } from "@/lib/service/petroleumTax/referenceDataValidation"
import { petroleumAdminWriteErrorResponse } from "@/lib/service/petroleumTax/referenceDataApiHelpers"

/**
 * Tenant-scoped OMC product mappings (Stage 02).
 *
 * GET — list this business's OMC product mappings (any member).
 * PUT — create/update one mapping (owner or admin of THIS business only).
 *
 * The module must be enabled for the business (server-side check — a disabled
 * business cannot access module reference data). The official catalogue is
 * never writable here; tenants only map catalogue products to their own
 * external OMC product identifiers. Nothing here creates journals, invoices
 * or tax liabilities.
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

    const role = await getUserRole(supabase, user.id, businessId)
    if (!role) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 })
    }

    if (!(await isPetroleumTaxModuleEnabled(supabase, businessId))) {
      return NextResponse.json(
        { error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" },
        { status: 403 }
      )
    }

    const { data: mappings, error } = await supabase
      .from("petroleum_product_omc_mappings")
      .select(
        "id, product_id, omc_product_code, is_active, created_at, petroleum_products(code, name, unit)"
      )
      .eq("business_id", businessId)
      .order("created_at")
    if (error) throw error

    return NextResponse.json({ mappings: mappings ?? [] })
  } catch (err: any) {
    console.error("GET /api/service/petroleum-tax/mappings error:", err)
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
    const validated = validatePetroleumProductMappingInput(body)
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 })
    }

    const businessId = typeof (body as Record<string, unknown>)?.business_id === "string"
      ? ((body as Record<string, unknown>).business_id as string).trim()
      : ""
    if (!businessId) {
      return NextResponse.json({ error: "Missing business_id" }, { status: 400 })
    }

    // Only the owner or an admin of THIS business may manage its mappings —
    // a user cannot write another business's rows.
    const role = await getUserRole(supabase, user.id, businessId)
    if (role !== "owner" && role !== "admin") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 })
    }

    if (!(await isPetroleumTaxModuleEnabled(supabase, businessId))) {
      return NextResponse.json(
        { error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" },
        { status: 403 }
      )
    }

    // The mapped product must exist in the official catalogue and be active.
    const { data: product } = await supabase
      .from("petroleum_products")
      .select("id, code, is_active")
      .eq("id", validated.value.product_id)
      .maybeSingle()
    if (!product) {
      return NextResponse.json(
        { error: "Product not found in the petroleum catalogue", code: "INVALID_REFERENCE" },
        { status: 404 }
      )
    }
    if ((product as { is_active?: boolean }).is_active !== true) {
      return NextResponse.json(
        { error: "Product is not active in the petroleum catalogue", code: "INVALID_REFERENCE" },
        { status: 400 }
      )
    }

    const { data: row, error } = await supabase
      .from("petroleum_product_omc_mappings")
      .upsert(
        {
          business_id: businessId,
          product_id: validated.value.product_id,
          omc_product_code: validated.value.omc_product_code,
          is_active: validated.value.is_active,
          created_by: user.id,
        },
        { onConflict: "business_id,product_id" }
      )
      .select("id, business_id, product_id, omc_product_code, is_active")
      .single()

    const mapped = petroleumAdminWriteErrorResponse(error)
    if (mapped || !row) {
      console.error("PUT /api/service/petroleum-tax/mappings error:", error)
      return mapped ?? NextResponse.json({ error: "Internal error" }, { status: 500 })
    }

    await logAudit({
      businessId,
      userId: user.id,
      actionType: "petroleum_tax.omc_product_mapping_upserted",
      entityType: "petroleum_product_omc_mapping",
      entityId: row.id as string,
      newValues: {
        product_id: validated.value.product_id,
        omc_product_code: validated.value.omc_product_code,
        is_active: validated.value.is_active,
      },
      description: `Mapped petroleum product to OMC code ${validated.value.omc_product_code}`,
      request,
    })

    return NextResponse.json({ mapping: row })
  } catch (err: any) {
    console.error("PUT /api/service/petroleum-tax/mappings error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
