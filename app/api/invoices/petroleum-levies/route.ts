import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getUserRole } from "@/lib/userRoles"
import {
  calculateInvoicePetroleumLine,
  type InvoicePetroleumLineInput,
} from "@/lib/invoices/petroleumLevy"

/**
 * Server-authoritative petroleum disclosure preview for a Customer Invoice
 * line. The browser sends only the product, quantity, date and line total.
 * Approved rates, applicability and rules are always loaded server-side.
 * No write occurs here.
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
          line_total?: string | number
          treatment?: string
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

    if (body.treatment != null && body.treatment !== "included") {
      return NextResponse.json(
        {
          error:
            "Separately charging petroleum levies on a customer invoice is not enabled. No approved policy or accounting integration currently supports it.",
          code: "PETROLEUM_INVOICE_TREATMENT_UNVERIFIED",
        },
        { status: 422 }
      )
    }

    const input: InvoicePetroleumLineInput = {
      productId: String(body.product_id ?? "").trim(),
      quantity: body.quantity ?? "",
      transactionDate: String(body.transaction_date ?? "").trim(),
      lineTotal: body.line_total == null ? null : body.line_total,
    }

    const result = await calculateInvoicePetroleumLine(supabase, businessId, input)
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status }
      )
    }

    return NextResponse.json({
      petroleum: result.value,
      vat_treatment: result.vat.treatment,
      vat_classification: result.vat,
    })
  } catch (error: unknown) {
    console.error("POST /api/invoices/petroleum-levies error:", error)
    return NextResponse.json({ error: "Internal error" }, { status: 500 })
  }
}
