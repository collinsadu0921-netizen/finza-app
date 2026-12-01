import { NextRequest, NextResponse } from "next/server"
import {
  isLevyRateAuthFailure,
  requireLevyRateApiContext,
} from "@/lib/service/petroleumTax/levyRateApiAuth"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"

/**
 * Return a pending business levy rate to draft. The rejection and the
 * rejecting administrator are recorded by the database RPC.
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => null)
    const businessId = String(body?.business_id ?? "").trim()
    const auth = await requireLevyRateApiContext(businessId, {
      allowedRoles: ["owner", "accountant"],
    })
    if (isLevyRateAuthFailure(auth)) return auth.response
    const { userId, admin, businessId: scopedBusinessId } = auth
    if (!(await isPetroleumTaxModuleEnabled(admin, scopedBusinessId))) {
      return NextResponse.json(
        { error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" },
        { status: 403 }
      )
    }

    const ruleId = body?.rule_id ? String(body.rule_id) : ""
    const applicabilityId = body?.applicability_id ? String(body.applicability_id) : ""
    const reason = typeof body?.reason === "string" ? body.reason.trim() : ""
    if (!ruleId || !applicabilityId) {
      return NextResponse.json(
        { error: "Both the rate rule and the applicability decision are required." },
        { status: 400 }
      )
    }

    const { error } = await admin.rpc("reject_petroleum_levy_rate", {
      p_business_id: scopedBusinessId,
      p_rule_id: ruleId,
      p_applicability_id: applicabilityId,
      p_performed_by: userId,
      p_reason: reason || null,
    })
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }

    return NextResponse.json({ ok: true })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/levy-rates/reject error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
