import { NextRequest, NextResponse } from "next/server"
import { getPetroleumTaxRuleAdminContext } from "@/lib/service/petroleumTax/ruleAdminAuth"
import { validatePetroleumTaxRuleInput } from "@/lib/service/petroleumTax/taxRuleValidation"
import { petroleumTaxRuleRpcErrorResponse } from "@/lib/service/petroleumTax/referenceDataApiHelpers"

/**
 * Platform-administrator maintenance of petroleum tax rules (Stage 03).
 *
 * GET  — list all rules (all statuses; drafts are platform-internal).
 * POST — create/update a DRAFT rule (optionally submitting it for review) in
 *        one atomic database transaction. Statutory rates are never seeded
 *        automatically; every value comes from a verified official source.
 */
export async function GET() {
  try {
    const auth = await getPetroleumTaxRuleAdminContext()
    if (!auth.ok) return auth.response
    const { admin } = auth

    const { data: rules, error } = await admin
      .from("petroleum_tax_rules")
      .select(
        `id, component_id, product_id, source_id, pricing_window_id, version,
         calculation_basis, basis_unit, rate_percent, fixed_amount, currency_code,
         effective_start_date, effective_end_date, override_of_rule_id, override_kind,
         legal_confirmation_required, accounting_review_required, status,
         created_by, created_at, submitted_by, submitted_at, approved_by, approved_at,
         superseded_by_rule_id, superseded_at,
         petroleum_price_components(code, name, classification),
         petroleum_products(code, name, unit),
         petroleum_reference_sources(id, issuing_authority, document_title, version_label)`
      )
      .order("created_at", { ascending: false })
    if (error) throw error

    return NextResponse.json({ rules: rules ?? [] })
  } catch (err: any) {
    console.error("GET /api/service/petroleum-tax/admin/rules error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await getPetroleumTaxRuleAdminContext()
    if (!auth.ok) return auth.response
    const { user, admin } = auth

    const body = await request.json().catch(() => null)
    const validated = validatePetroleumTaxRuleInput(body)
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 })
    }
    const input = validated.value

    const { data, error } = await admin.rpc("upsert_petroleum_tax_rule_draft", {
      p_rule_id: input.rule_id,
      p_component_id: input.component_id,
      p_product_id: input.product_id,
      p_source_id: input.source_id,
      p_pricing_window_id: input.pricing_window_id,
      p_calculation_basis: input.calculation_basis,
      p_basis_unit: input.basis_unit,
      p_rate_percent: input.rate_percent,
      p_fixed_amount: input.fixed_amount,
      p_percentage_base: input.percentage_base,
      p_rounding_scale: input.rounding_scale,
      p_rounding_method: input.rounding_method,
      p_currency_code: input.currency_code,
      p_effective_start_date: input.effective_start_date,
      p_effective_end_date: input.effective_end_date,
      p_override_of_rule_id: input.override_of_rule_id,
      p_override_kind: input.override_kind,
      p_legal_confirmation_required: input.legal_confirmation_required,
      p_accounting_review_required: input.accounting_review_required,
      p_submit_for_review: input.submit_for_review,
      p_performed_by: user.id,
    })

    if (error) {
      console.error("POST /api/service/petroleum-tax/admin/rules error:", error)
      return petroleumTaxRuleRpcErrorResponse(error) ?? NextResponse.json({ error: "Internal error" }, { status: 500 })
    }

    const rule = Array.isArray(data) ? data[0] : data
    if (!rule) {
      return NextResponse.json({ error: "Internal error" }, { status: 500 })
    }
    return NextResponse.json({ rule }, { status: 201 })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/admin/rules error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
