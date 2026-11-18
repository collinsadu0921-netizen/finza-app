import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getUserRole } from "@/lib/userRoles"
import { logAudit } from "@/lib/auditLog"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import { validatePetroleumBusinessPolicyInput } from "@/lib/service/petroleumTax/taxRuleValidation"
import { petroleumTaxRuleRpcErrorResponse } from "@/lib/service/petroleumTax/referenceDataApiHelpers"

/**
 * Tenant-scoped petroleum accounting policies (Stage 03).
 *
 * GET  — list this business's policies (any member; drafts included — the
 *        business owns them). Module must be enabled for the business.
 * POST — create/update a DRAFT policy (owner or admin of THIS business only),
 *        mapping to the business's own chart of accounts inside one atomic
 *        database transaction. The RPC re-validates the actor's role,
 *        the account references and the liability-config link server-side.
 *        No accounts are created and no journals are posted.
 */

function requireModuleDisabledResponse() {
  return NextResponse.json(
    { error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" },
    { status: 403 }
  )
}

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
      return requireModuleDisabledResponse()
    }

    const { data: policies, error } = await supabase
      .from("petroleum_tax_business_policies")
      .select(
        `id, component_id, product_id, liability_config_id, remitting_arrangement,
         liability_account_id, supplier_cost_treatment, recoverable_classification,
         clearing_account_id, revenue_cost_treatment, principal_agent_review_required,
         version, effective_start_date, effective_end_date, status,
         created_by, created_at, approved_by, approved_at,
         superseded_by_policy_id, superseded_at,
         petroleum_price_components(code, name, classification),
         petroleum_products(code, name, unit)`
      )
      .eq("business_id", businessId)
      .order("created_at", { ascending: false })
    if (error) throw error

    return NextResponse.json({ policies: policies ?? [] })
  } catch (err: any) {
    console.error("GET /api/service/petroleum-tax/policies error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}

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
    const validated = validatePetroleumBusinessPolicyInput(body)
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 })
    }
    const input = validated.value

    // Only the owner or an admin of THIS business may draft policies. The RPC
    // re-validates this at the database level (tenant isolation).
    const role = await getUserRole(supabase, user.id, input.business_id)
    if (role !== "owner" && role !== "admin") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 })
    }

    if (!(await isPetroleumTaxModuleEnabled(supabase, input.business_id))) {
      return requireModuleDisabledResponse()
    }

    // The upsert runs in one transaction with service-role authority; every
    // actor, account and reference check happens inside the database.
    const { getSupabaseServiceRoleClient } = await import("@/lib/supabaseServiceRole")
    const admin = getSupabaseServiceRoleClient()
    if (!admin) {
      return NextResponse.json(
        { error: "Server misconfigured: SUPABASE_SERVICE_ROLE_KEY missing" },
        { status: 500 }
      )
    }

    const { data, error } = await admin.rpc("upsert_petroleum_tax_business_policy", {
      p_policy_id: input.policy_id,
      p_business_id: input.business_id,
      p_component_id: input.component_id,
      p_product_id: input.product_id,
      p_liability_config_id: input.liability_config_id,
      p_remitting_arrangement: input.remitting_arrangement,
      p_liability_account_id: input.liability_account_id,
      p_supplier_cost_treatment: input.supplier_cost_treatment,
      p_recoverable_classification: input.recoverable_classification,
      p_clearing_account_id: input.clearing_account_id,
      p_revenue_cost_treatment: input.revenue_cost_treatment,
      p_source_sale_recorded: input.source_sale_recorded,
      p_revenue_treatment: input.revenue_treatment,
      p_sales_amount_basis: input.sales_amount_basis,
      p_revenue_account_id: input.revenue_account_id,
      p_adjustment_debit_account_id: input.adjustment_debit_account_id,
      p_source_journal_reference: input.source_journal_reference,
      p_purchase_evidence_reference: input.purchase_evidence_reference,
      p_effective_start_date: input.effective_start_date,
      p_effective_end_date: input.effective_end_date,
      p_performed_by: user.id,
    })

    if (error) {
      console.error("POST /api/service/petroleum-tax/policies error:", error)
      return petroleumTaxRuleRpcErrorResponse(error) ?? NextResponse.json({ error: "Internal error" }, { status: 500 })
    }

    const policy = Array.isArray(data) ? data[0] : data
    if (!policy) {
      return NextResponse.json({ error: "Internal error" }, { status: 500 })
    }

    await logAudit({
      businessId: input.business_id,
      userId: user.id,
      actionType: "petroleum_tax.business_policy_upserted",
      entityType: "petroleum_tax_business_policy",
      entityId: policy.id as string,
      newValues: {
        component_id: input.component_id,
        product_id: input.product_id,
        version: policy.version,
      },
      description: "Drafted petroleum accounting policy version",
      request,
    })

    return NextResponse.json({ policy }, { status: 201 })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/policies error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
