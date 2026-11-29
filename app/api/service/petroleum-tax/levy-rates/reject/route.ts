import { NextRequest, NextResponse } from "next/server"
import { getPetroleumTaxRuleAdminContext } from "@/lib/service/petroleumTax/ruleAdminAuth"

/**
 * Return a pending levy rate to draft. The reason is recorded on the
 * applicability note; the rate itself becomes editable again.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await getPetroleumTaxRuleAdminContext()
    if (!auth.ok) return auth.response
    const { user, admin } = auth

    const body = await request.json().catch(() => null)
    const ruleId = body?.rule_id ? String(body.rule_id) : ""
    const applicabilityId = body?.applicability_id ? String(body.applicability_id) : ""
    const reason = typeof body?.reason === "string" ? body.reason.trim() : ""
    if (!ruleId || !applicabilityId) {
      return NextResponse.json(
        { error: "Both the rate rule and the applicability decision are required." },
        { status: 400 }
      )
    }

    const { data: applicability, error: lookupError } = await admin
      .from("petroleum_product_levy_applicability")
      .select("id, notes, status")
      .eq("id", applicabilityId)
      .maybeSingle()
    if (lookupError || !applicability) {
      return NextResponse.json({ error: "Applicability decision not found." }, { status: 404 })
    }
    if (applicability.status !== "pending_review") {
      return NextResponse.json({ error: "Only pending levy rates can be rejected." }, { status: 400 })
    }

    const note = `${applicability.notes ? `${applicability.notes}\n` : ""}Rejected by ${user.id}${
      reason ? `: ${reason}` : ""
    }`

    const { error: ruleError } = await admin
      .from("petroleum_tax_rules")
      .update({ status: "draft", submitted_by: null, submitted_at: null })
      .eq("id", ruleId)
      .eq("status", "pending_review")
    if (ruleError) {
      return NextResponse.json({ error: ruleError.message }, { status: 400 })
    }

    const { error: applicabilityError } = await admin
      .from("petroleum_product_levy_applicability")
      .update({
        status: "draft",
        submitted_by: null,
        submitted_at: null,
        notes: note,
      })
      .eq("id", applicabilityId)
      .eq("status", "pending_review")
    if (applicabilityError) {
      return NextResponse.json({ error: applicabilityError.message }, { status: 400 })
    }

    return NextResponse.json({ ok: true })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/levy-rates/reject error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
