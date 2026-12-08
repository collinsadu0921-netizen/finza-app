import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getUserRole } from "@/lib/userRoles"
import {
  calculateSupplierBillPetroleumLine,
  type PetroleumBillLineInput,
  type PetroleumLevyTreatment,
  type SupplierReportedLevyAmount,
} from "@/lib/bills/petroleumLevy"

/**
 * Server-authoritative levy preview for a Supplier Bill line (Stage 13).
 *
 * The browser sends only the petroleum product, quantity, transaction date,
 * treatment and optional supplier-reported amounts. Approved rates, rules and
 * applicability are always loaded server-side; the client cannot submit a
 * rate, status, rule id or calculated amount. No write occurs here.
 */
export async function POST(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const body = (await request.json().catch(() => null)) as
      | (Record<string, unknown> & {
          business_id?: string
          product_id?: string
          quantity?: string | number
          transaction_date?: string
          treatment?: PetroleumLevyTreatment
          supplier_amounts?: SupplierReportedLevyAmount[]
        })
      | null
    if (!body) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 })
    }

    const businessId = String(body.business_id ?? "").trim()
    if (!businessId) {
      return NextResponse.json({ error: "Missing business_id" }, { status: 400 })
    }

    const role = await getUserRole(supabase, user.id, businessId)
    if (!role) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 })
    }

    const input: PetroleumBillLineInput = {
      productId: String(body.product_id ?? "").trim(),
      quantity: body.quantity ?? "",
      transactionDate: String(body.transaction_date ?? "").trim(),
      treatment: body.treatment as PetroleumLevyTreatment,
      supplierAmounts: Array.isArray(body.supplier_amounts) ? body.supplier_amounts : null,
      lineTotal:
        body.line_total == null ? null : (body.line_total as string | number | null),
    }

    const result = await calculateSupplierBillPetroleumLine(supabase, businessId, input)
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status }
      )
    }

    return NextResponse.json({ petroleum: result.value, vat: result.vat })
  } catch (error: unknown) {
    console.error("POST /api/bills/petroleum-levies error:", error)
    return NextResponse.json({ error: "Internal error" }, { status: 500 })
  }
}
