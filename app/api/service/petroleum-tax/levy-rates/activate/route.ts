import { NextRequest, NextResponse } from "next/server"
import {
  PETROLEUM_LEVY_CODES,
} from "@/lib/service/petroleumTax/levyRatesView"
import {
  isLevyRateAuthFailure,
  requireLevyRateApiContext,
} from "@/lib/service/petroleumTax/levyRateApiAuth"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"

/**
 * Save and immediately activate a business levy rate.
 *
 * Owner/admin/accountant may activate their own proposal. The database
 * activation RPC supersedes the overlapping approved rate, records the
 * previous/new rate and the required reason, and keeps the conflict and
 * historical protections.
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => null)
    const businessId = String(body?.business_id ?? "").trim()
    const auth = await requireLevyRateApiContext(businessId, {
      allowedRoles: ["owner", "admin", "accountant"],
    })
    if (isLevyRateAuthFailure(auth)) return auth.response
    const { userId, admin, businessId: scopedBusinessId } = auth
    if (!(await isPetroleumTaxModuleEnabled(admin, scopedBusinessId))) {
      return NextResponse.json(
        { error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" },
        { status: 403 }
      )
    }

    const reason = typeof body?.reason === "string" ? body.reason.trim() : ""
    if (reason.length < 3) {
      return NextResponse.json(
        { error: "A reason of at least 3 characters is required." },
        { status: 400 }
      )
    }

    let ruleId = body?.rule_id ? String(body.rule_id) : ""
    let applicabilityId = body?.applicability_id ? String(body.applicability_id) : ""
    const hasFormValues = Boolean(body?.product_id)

    if (hasFormValues) {
      const productId = String(body.product_id ?? "").trim()
      const componentId = String(body.component_id ?? "").trim()
      const sourceId = String(body.source_id ?? "").trim()
      const fixedAmount = String(body.fixed_amount ?? "").trim()
      const effectiveStart = String(body.effective_start_date ?? "").trim()
      const effectiveEnd = String(body.effective_end_date ?? "").trim()
      const applicability = String(body.applicability ?? "").trim()
      const notes = typeof body.notes === "string" ? body.notes.trim() : null

      if (!productId || !componentId || !sourceId) {
        return NextResponse.json(
          { error: "Product, levy and supporting source are required." },
          { status: 400 }
        )
      }
      if (!/^\d+(\.\d{1,6})?$/.test(fixedAmount) || Number(fixedAmount) < 0) {
        return NextResponse.json({ error: "Rate must be a non-negative amount." }, { status: 400 })
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveStart) || !/^\d{4}-\d{2}-\d{2}$/.test(effectiveEnd)) {
        return NextResponse.json({ error: "Effective dates are required." }, { status: 400 })
      }
      if (effectiveEnd < effectiveStart) {
        return NextResponse.json(
          { error: "Effective end date must not be before the start date." },
          { status: 400 }
        )
      }
      if (!["required", "not_applicable", "unverified"].includes(applicability)) {
        return NextResponse.json({ error: "Invalid applicability status." }, { status: 400 })
      }
      if (applicability !== "required") {
        return NextResponse.json(
          { error: "Only a confirmed required applicability can be activated." },
          { status: 400 }
        )
      }

      const [{ data: product, error: productError }, { data: component, error: componentError }] =
        await Promise.all([
          admin.from("petroleum_products").select("id, unit, is_active").eq("id", productId).maybeSingle(),
          admin.from("petroleum_price_components").select("id, code").eq("id", componentId).maybeSingle(),
        ])
      if (productError || !product || product.is_active !== true) {
        return NextResponse.json({ error: "Petroleum product is not active." }, { status: 400 })
      }
      if (
        componentError ||
        !component ||
        !(PETROLEUM_LEVY_CODES as readonly string[]).includes(component.code)
      ) {
        return NextResponse.json({ error: "Levy is not managed here." }, { status: 400 })
      }

      const { data: ruleData, error: ruleError } = await admin.rpc(
        "upsert_petroleum_tax_rule_draft",
        {
          p_rule_id: ruleId || null,
          p_component_id: componentId,
          p_product_id: productId,
          p_source_id: sourceId,
          p_pricing_window_id: null,
          p_calculation_basis: "per_unit_fixed",
          p_basis_unit: product.unit,
          p_rate_percent: null,
          p_fixed_amount: fixedAmount,
          p_percentage_base: null,
          p_rounding_scale: 2,
          p_rounding_method: "half_up",
          p_currency_code: "GHS",
          p_effective_start_date: effectiveStart,
          p_effective_end_date: effectiveEnd,
          p_override_of_rule_id: null,
          p_override_kind: null,
          p_legal_confirmation_required: false,
          p_accounting_review_required: false,
          p_submit_for_review: false,
          p_performed_by: userId,
          p_business_id: scopedBusinessId,
        }
      )
      if (ruleError) {
        return NextResponse.json({ error: ruleError.message }, { status: 400 })
      }
      ruleId = (Array.isArray(ruleData) ? ruleData[0] : ruleData)?.id ?? ""

      const { data: applicabilityData, error: applicabilityError } = await admin.rpc(
        "upsert_petroleum_levy_applicability",
        {
          p_applicability_id: applicabilityId || null,
          p_product_id: productId,
          p_component_id: componentId,
          p_source_id: sourceId,
          p_effective_start_date: effectiveStart,
          p_effective_end_date: effectiveEnd,
          p_applicability: applicability,
          p_legal_position: "confirmed",
          p_notes: notes,
          p_submit_for_review: false,
          p_performed_by: userId,
          p_business_id: scopedBusinessId,
        }
      )
      if (applicabilityError) {
        return NextResponse.json(
          { error: applicabilityError.message, rule_id: ruleId || null },
          { status: 400 }
        )
      }
      applicabilityId =
        (Array.isArray(applicabilityData) ? applicabilityData[0] : applicabilityData)?.id ?? ""
    }

    if (!ruleId || !applicabilityId) {
      return NextResponse.json(
        { error: "The rate rule and applicability decision are required." },
        { status: 400 }
      )
    }

    const { data, error } = await admin.rpc("activate_petroleum_levy_rate", {
      p_business_id: scopedBusinessId,
      p_rule_id: ruleId,
      p_applicability_id: applicabilityId,
      p_performed_by: userId,
      p_reason: reason,
    })
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }

    return NextResponse.json({
      rule: Array.isArray(data) ? data[0] : data,
    })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/levy-rates/activate error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
