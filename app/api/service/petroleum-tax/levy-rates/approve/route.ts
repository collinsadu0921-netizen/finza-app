import { NextRequest, NextResponse } from "next/server"
import {
  isLevyRateAuthFailure,
  requireLevyRateApiContext,
} from "@/lib/service/petroleumTax/levyRateApiAuth"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"

/**
 * Approve one business levy rate (rule + applicability).
 *
 * Approval requires the business owner or an accountant; the database also
 * rejects self-approval and cross-business scope. Any overlapping approved
 * record for the same business/product/levy/period is superseded atomically.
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
    if (!ruleId || !applicabilityId) {
      return NextResponse.json(
        { error: "Both the rate rule and the applicability decision are required." },
        { status: 400 }
      )
    }

    const { data: rule, error: ruleLookupError } = await admin
      .from("petroleum_tax_rules")
      .select(
        "id, business_id, product_id, component_id, effective_start_date, effective_end_date, status"
      )
      .eq("id", ruleId)
      .eq("business_id", scopedBusinessId)
      .maybeSingle()
    if (ruleLookupError || !rule) {
      return NextResponse.json({ error: "Rate rule not found." }, { status: 404 })
    }

    const { data: applicability, error: applicabilityLookupError } = await admin
      .from("petroleum_product_levy_applicability")
      .select(
        "id, business_id, product_id, component_id, effective_start_date, effective_end_date, status"
      )
      .eq("id", applicabilityId)
      .eq("business_id", scopedBusinessId)
      .maybeSingle()
    if (applicabilityLookupError || !applicability) {
      return NextResponse.json({ error: "Applicability decision not found." }, { status: 404 })
    }

    if (
      rule.product_id !== applicability.product_id ||
      rule.component_id !== applicability.component_id
    ) {
      return NextResponse.json(
        { error: "Rate and applicability must belong to the same product and levy." },
        { status: 400 }
      )
    }
    if (rule.status !== "pending_review" || applicability.status !== "pending_review") {
      return NextResponse.json(
        { error: "Only pending levy rates can be approved." },
        { status: 400 }
      )
    }

    const overlaps = (row: {
      effective_start_date: string
      effective_end_date: string
    }) =>
      row.effective_start_date <= rule.effective_end_date &&
      row.effective_end_date >= rule.effective_start_date

    const [approvedRules, approvedApplicability] = await Promise.all([
      admin
        .from("petroleum_tax_rules")
        .select("id, effective_start_date, effective_end_date")
        .eq("business_id", scopedBusinessId)
        .eq("product_id", rule.product_id)
        .eq("component_id", rule.component_id)
        .eq("status", "approved"),
      admin
        .from("petroleum_product_levy_applicability")
        .select("id, effective_start_date, effective_end_date")
        .eq("business_id", scopedBusinessId)
        .eq("product_id", applicability.product_id)
        .eq("component_id", applicability.component_id)
        .eq("status", "approved"),
    ])
    if (approvedRules.error || approvedApplicability.error) {
      return NextResponse.json({ error: "Could not check overlapping rates." }, { status: 500 })
    }
    const overlappingRule = (approvedRules.data ?? []).filter(overlaps)
    const overlappingApplicability = (approvedApplicability.data ?? []).filter(overlaps)
    if (overlappingRule.length > 1 || overlappingApplicability.length > 1) {
      return NextResponse.json(
        {
          error:
            "More than one approved record overlaps this period. Resolve the configuration conflict first.",
        },
        { status: 409 }
      )
    }

    const { data: approvedRule, error: ruleError } = await admin.rpc(
      "approve_petroleum_tax_rule",
      {
        p_rule_id: ruleId,
        p_approved_by: userId,
        p_supersedes_rule_id: overlappingRule[0]?.id ?? null,
        p_business_id: scopedBusinessId,
      }
    )
    if (ruleError) {
      return NextResponse.json({ error: ruleError.message }, { status: 400 })
    }

    const { data: approvedApp, error: applicabilityError } = await admin.rpc(
      "approve_petroleum_levy_applicability",
      {
        p_applicability_id: applicabilityId,
        p_approved_by: userId,
        p_supersedes_applicability_id: overlappingApplicability[0]?.id ?? null,
        p_business_id: scopedBusinessId,
      }
    )
    if (applicabilityError) {
      return NextResponse.json(
        {
          error: applicabilityError.message,
          rule_id: (Array.isArray(approvedRule) ? approvedRule[0] : approvedRule)?.id ?? null,
        },
        { status: 400 }
      )
    }

    return NextResponse.json({
      rule: Array.isArray(approvedRule) ? approvedRule[0] : approvedRule,
      applicability: Array.isArray(approvedApp) ? approvedApp[0] : approvedApp,
    })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/levy-rates/approve error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
