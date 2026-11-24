import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getUserRole } from "@/lib/userRoles"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"

/**
 * Tenant-scoped petroleum products available on Supplier Bills.
 *
 * Only products the business has explicitly mapped (petroleum_product_omc_
 * mappings) and that are active in the official catalogue are offered. The
 * module must be enabled. Read-only: no rate, liability or bill data is
 * created here.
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

    const enabled = await isPetroleumTaxModuleEnabled(supabase, businessId)
    if (!enabled) {
      return NextResponse.json({ products: [], module_enabled: false })
    }

    const { data, error } = await supabase
      .from("petroleum_product_omc_mappings")
      .select(
        "product_id, omc_product_code, is_active, petroleum_products(id, code, name, unit, is_active)"
      )
      .eq("business_id", businessId)
      .eq("is_active", true)

    if (error) throw error

    const products = new Map<
      string,
      { id: string; code: string; name: string; unit: string; omc_product_code: string | null }
    >()
    for (const row of data ?? []) {
      const nested = (row as Record<string, unknown>).petroleum_products as
        | Record<string, unknown>
        | Array<Record<string, unknown>>
        | null
      const product = Array.isArray(nested) ? nested[0] : nested
      if (!product || product.is_active !== true) continue
      const id = String(product.id ?? "")
      if (!id || products.has(id)) continue
      products.set(id, {
        id,
        code: String(product.code ?? ""),
        name: String(product.name ?? ""),
        unit: String(product.unit ?? ""),
        omc_product_code:
          (row as Record<string, unknown>).omc_product_code == null
            ? null
            : String((row as Record<string, unknown>).omc_product_code),
      })
    }

    return NextResponse.json({
      products: Array.from(products.values()).sort((a, b) => a.code.localeCompare(b.code)),
      module_enabled: true,
    })
  } catch (error: unknown) {
    console.error("GET /api/bills/petroleum-products error:", error)
    return NextResponse.json({ error: "Internal error" }, { status: 500 })
  }
}
