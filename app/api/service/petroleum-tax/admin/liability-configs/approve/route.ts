import { NextRequest, NextResponse } from "next/server"
import { getPetroleumTaxRuleAdminContext } from "@/lib/service/petroleumTax/ruleAdminAuth"
import { validatePetroleumApprovalInput } from "@/lib/service/petroleumTax/taxRuleValidation"
import { petroleumTaxRuleRpcErrorResponse } from "@/lib/service/petroleumTax/referenceDataApiHelpers"

/**
 * Platform-administrator approval of a pending liability configuration.
 * Requires a different authorized administrator than the maker, and the
 * legal position must be CONFIRMED — 'legal_confirmation_required' positions
 * (e.g. unconfirmed Customs Act 1179 operative positions) can never be
 * approved. Optional p_supersedes_config_id supersedes atomically.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await getPetroleumTaxRuleAdminContext()
    if (!auth.ok) return auth.response
    const { user, admin } = auth

    const body = await request.json().catch(() => null)
    const validated = validatePetroleumApprovalInput(body, "config_id")
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 })
    }

    const { data, error } = await admin.rpc("approve_petroleum_tax_liability_config", {
      p_config_id: validated.value.target_id,
      p_approved_by: user.id,
      p_supersedes_config_id: validated.value.supersedes_id,
    })

    if (error) {
      console.error("POST /api/service/petroleum-tax/admin/liability-configs/approve error:", error)
      return petroleumTaxRuleRpcErrorResponse(error) ?? NextResponse.json({ error: "Internal error" }, { status: 500 })
    }

    const config = Array.isArray(data) ? data[0] : data
    if (!config) {
      return NextResponse.json({ error: "Internal error" }, { status: 500 })
    }
    return NextResponse.json({ liability_config: config }, { status: 200 })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/admin/liability-configs/approve error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
