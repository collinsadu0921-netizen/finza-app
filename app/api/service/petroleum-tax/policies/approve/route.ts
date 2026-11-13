import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getUserRole } from "@/lib/userRoles"
import { logAudit } from "@/lib/auditLog"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import { validatePetroleumApprovalInput } from "@/lib/service/petroleumTax/taxRuleValidation"
import { petroleumTaxRuleRpcErrorResponse } from "@/lib/service/petroleumTax/referenceDataApiHelpers"

/**
 * Approval of a tenant petroleum accounting policy (Stage 03).
 *
 * Requires the business owner or an accountant — and the approver must differ
 * from the policy's maker (enforced at the database level). Policies flagged
 * for principal-versus-agent review require approval by an accountant
 * specifically. Optional p_supersedes_policy_id supersedes the prior approved
 * version atomically. No journals or accounting entries are created.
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

    const body = await request.json().catch(() => null)
    const validated = validatePetroleumApprovalInput(body, "policy_id")
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 })
    }

    // Route-level check (the RPC re-validates authoritatively, including the
    // policy's own business scope).
    const businessId =
      typeof (body as Record<string, unknown>)?.business_id === "string"
        ? ((body as Record<string, unknown>).business_id as string).trim()
        : ""
    if (!businessId) {
      return NextResponse.json({ error: "Missing business_id" }, { status: 400 })
    }

    const role = await getUserRole(supabase, user.id, businessId)
    if (role !== "owner" && role !== "accountant") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 })
    }

    if (!(await isPetroleumTaxModuleEnabled(supabase, businessId))) {
      return NextResponse.json(
        { error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" },
        { status: 403 }
      )
    }

    const { getSupabaseServiceRoleClient } = await import("@/lib/supabaseServiceRole")
    const admin = getSupabaseServiceRoleClient()
    if (!admin) {
      return NextResponse.json(
        { error: "Server misconfigured: SUPABASE_SERVICE_ROLE_KEY missing" },
        { status: 500 }
      )
    }

    const { data, error } = await admin.rpc("approve_petroleum_tax_business_policy", {
      p_policy_id: validated.value.target_id,
      p_approved_by: user.id,
      p_supersedes_policy_id: validated.value.supersedes_id,
    })

    if (error) {
      console.error("POST /api/service/petroleum-tax/policies/approve error:", error)
      return petroleumTaxRuleRpcErrorResponse(error)
    }

    const policy = Array.isArray(data) ? data[0] : data
    if (!policy) {
      return NextResponse.json({ error: "Internal error" }, { status: 500 })
    }

    await logAudit({
      businessId,
      userId: user.id,
      actionType: "petroleum_tax.business_policy_approved",
      entityType: "petroleum_tax_business_policy",
      entityId: policy.id as string,
      newValues: { version: policy.version, supersedes: validated.value.supersedes_id },
      description: "Approved petroleum accounting policy version",
      request,
    })

    return NextResponse.json({ policy }, { status: 200 })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/policies/approve error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
