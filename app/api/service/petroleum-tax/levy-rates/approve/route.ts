import { NextRequest, NextResponse } from "next/server"
import { getPetroleumTaxRuleAdminContext } from "@/lib/service/petroleumTax/ruleAdminAuth"

/**
 * Approve one levy rate (rule + applicability) with maker/checker separation.
 * Any overlapping approved record for the same product/levy/period is
 * superseded atomically by the existing approval RPCs.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await getPetroleumTaxRuleAdminContext()
    if (!auth.ok) return auth.response
    const { user, admin } = auth

    const body = await request.json().catch(() => null)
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
        "id, product_id, component_id, effective_start_date, effective_end_date, status"
      )
      .eq("id", ruleId)
      .maybeSingle()
    if (ruleLookupError || !rule) {
      return NextResponse.json({ error: "Rate rule not found." }, { status: 404 })
    }

    const { data: applicability, error: applicabilityLookupError } = await admin
      .from("petroleum_product_levy_applicability")
      .select(
        "id, product_id, component_id, effective_start_date, effective_end_date, status"
      )
      .eq("id", applicabilityId)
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
        .eq("product_id", rule.product_id)
        .eq("component_id", rule.component_id)
        .eq("status", "approved"),
      admin
        .from("petroleum_product_levy_applicability")
        .select("id, effective_start_date, effective_end_date")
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
        p_approved_by: user.id,
        p_supersedes_rule_id: overlappingRule[0]?.id ?? null,
      }
    )
    if (ruleError) {
      return NextResponse.json({ error: ruleError.message }, { status: 400 })
    }

    const { data: approvedApp, error: applicabilityError } = await admin.rpc(
      "approve_petroleum_levy_applicability",
      {
        p_applicability_id: applicabilityId,
        p_approved_by: user.id,
        p_supersedes_applicability_id: overlappingApplicability[0]?.id ?? null,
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
