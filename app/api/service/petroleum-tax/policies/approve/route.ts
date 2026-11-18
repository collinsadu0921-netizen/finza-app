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
 * from the policy's maker (enforced at the database level). The business
 * scope is derived from the policy itself via the caller's RLS-scoped session
 * (never from a client-supplied business_id). Policies flagged for
 * principal-versus-agent review require approval by an accountant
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

    // Trust boundary (Stage 03 security fix): the business scope comes from
    // the policy itself, read through the caller's RLS-scoped session client —
    // never from a client-supplied business_id. Only members of the policy's
    // own business can see the row at all; anything else is a 404.
    const { data: policyRow } = await supabase
      .from("petroleum_tax_business_policies")
      .select("id, business_id")
      .eq("id", validated.value.target_id)
      .maybeSingle()
    if (!policyRow) {
      return NextResponse.json(
        { error: "Policy not found for this business", code: "NOT_FOUND" },
        { status: 404 }
      )
    }
    const businessId = (policyRow as { business_id: string }).business_id

    // Route-level check (the RPC re-validates authoritatively against the
    // same business, including the actor role and maker/checker separation).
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
      return petroleumTaxRuleRpcErrorResponse(error) ?? NextResponse.json({ error: "Internal error" }, { status: 500 })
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
