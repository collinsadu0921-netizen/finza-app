import { NextRequest, NextResponse } from "next/server"
import { getPetroleumTaxRuleAdminContext } from "@/lib/service/petroleumTax/ruleAdminAuth"
import { validatePetroleumApprovalInput } from "@/lib/service/petroleumTax/taxRuleValidation"
import { petroleumTaxRuleRpcErrorResponse } from "@/lib/service/petroleumTax/referenceDataApiHelpers"

/**
 * Platform-administrator approval of a pending petroleum tax rule (Stage 03).
 *
 * The checker must be a different authorized platform administrator than the
 * maker (enforced at the database level — self-approval is rejected, so a
 * single-administrator environment leaves approvals blocked by design).
 * Rules flagged for legal confirmation or accounting review cannot be
 * approved. Optional p_supersedes_rule_id atomically supersedes an approved
 * rule in the same transaction; overlapping approved rules are rejected by
 * the database exclusion constraints.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await getPetroleumTaxRuleAdminContext()
    if (!auth.ok) return auth.response
    const { user, admin } = auth

    const body = await request.json().catch(() => null)
    const validated = validatePetroleumApprovalInput(body, "rule_id")
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 })
    }

    const { data, error } = await admin.rpc("approve_petroleum_tax_rule", {
      p_rule_id: validated.value.target_id,
      p_approved_by: user.id,
      p_supersedes_rule_id: validated.value.supersedes_id,
    })

    if (error) {
      console.error("POST /api/service/petroleum-tax/admin/rules/approve error:", error)
      return petroleumTaxRuleRpcErrorResponse(error) ?? NextResponse.json({ error: "Internal error" }, { status: 500 })
    }

    const rule = Array.isArray(data) ? data[0] : data
    if (!rule) {
      return NextResponse.json({ error: "Internal error" }, { status: 500 })
    }
    return NextResponse.json({ rule }, { status: 200 })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/admin/rules/approve error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
