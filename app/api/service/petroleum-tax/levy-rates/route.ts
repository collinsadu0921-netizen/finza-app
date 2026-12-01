import { NextRequest, NextResponse } from "next/server"
import {
  PETROLEUM_LEVY_CODES,
  buildLevyRatesCatalogue,
} from "@/lib/service/petroleumTax/levyRatesView"
import {
  isLevyRateAuthFailure,
  requireLevyRateApiContext,
} from "@/lib/service/petroleumTax/levyRateApiAuth"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"

/**
 * Business-scoped Levy Rates management.
 *
 * GET  — business rates (all statuses) plus the platform baseline.
 * POST — create/update a draft rate and its applicability for THIS business,
 *        optionally submitting both for maker/checker review.
 *
 * Authorization and tenant isolation are enforced by the business-role guard
 * and by the database RPCs (business membership + business_id scope checks).
 */

const MANAGER_ROLES = ["owner", "admin", "accountant"] as const

export async function GET(request: NextRequest) {
  try {
    const businessId = request.nextUrl.searchParams.get("business_id")
    const auth = await requireLevyRateApiContext(businessId, {
      allowedRoles: [...MANAGER_ROLES],
    })
    if (isLevyRateAuthFailure(auth)) return auth.response
    const { admin, businessId: scopedBusinessId } = auth
    if (!(await isPetroleumTaxModuleEnabled(admin, scopedBusinessId))) {
      return NextResponse.json(
        { error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" },
        { status: 403 }
      )
    }
    const scope = `business_id.is.null,business_id.eq.${scopedBusinessId}`

    const [productsRes, componentsRes, sourcesRes, rulesRes, applicabilityRes, auditRes] =
      await Promise.all([
      admin
        .from("petroleum_products")
        .select("id, code, name, unit, is_active")
        .eq("is_active", true)
        .order("code"),
      admin
        .from("petroleum_price_components")
        .select("id, code, name, classification")
        .in("code", [...PETROLEUM_LEVY_CODES])
        .order("code"),
      admin
        .from("petroleum_reference_sources")
        .select("id, issuing_authority, document_title, version_label")
        .order("created_at", { ascending: false }),
      admin
        .from("petroleum_tax_rules")
        .select(
          `id, business_id, component_id, product_id, source_id, version, calculation_basis,
           basis_unit, rate_percent, fixed_amount, currency_code,
           effective_start_date, effective_end_date, legal_confirmation_required,
           accounting_review_required, status, created_by, submitted_by, approved_by,
           created_at, submitted_at, approved_at, superseded_by_rule_id,
           petroleum_price_components(code, name),
           petroleum_products(code, name, unit)`
        )
        .or(scope)
        .order("effective_start_date", { ascending: false }),
      admin
        .from("petroleum_product_levy_applicability")
        .select(
          `id, business_id, product_id, component_id, source_id, version,
           effective_start_date, effective_end_date, applicability, legal_position,
           status, notes, created_by, submitted_by, approved_by,
           created_at, submitted_at, approved_at, superseded_by_applicability_id`
        )
        .or(scope)
        .order("effective_start_date", { ascending: false }),
      admin
        .from("petroleum_levy_rate_audit")
        .select(
          `id, product_id, component_id, previous_rate, new_rate,
           effective_start_date, effective_end_date, reason,
           performed_by_email, performed_at`
        )
        .eq("business_id", scopedBusinessId)
        .order("performed_at", { ascending: false })
        .limit(50),
    ])

    const failure =
      productsRes.error ??
      componentsRes.error ??
      sourcesRes.error ??
      rulesRes.error ??
      applicabilityRes.error ??
      auditRes.error
    if (failure) throw failure

    return NextResponse.json({
      business_id: scopedBusinessId,
      role: auth.role,
      ...buildLevyRatesCatalogue({
        products: (productsRes.data ?? []) as any[],
        components: (componentsRes.data ?? []) as any[],
        sources: (sourcesRes.data ?? []) as any[],
        rules: (rulesRes.data ?? []) as any[],
        applicability: (applicabilityRes.data ?? []) as any[],
      }),
      audit: auditRes.data ?? [],
    })
  } catch (err: any) {
    console.error("GET /api/service/petroleum-tax/levy-rates error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => null)
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 })
    }
    const businessId = String(body.business_id ?? "").trim()
    const auth = await requireLevyRateApiContext(businessId, {
      allowedRoles: [...MANAGER_ROLES],
    })
    if (isLevyRateAuthFailure(auth)) return auth.response
    const { userId, admin, businessId: scopedBusinessId } = auth
    if (!(await isPetroleumTaxModuleEnabled(admin, scopedBusinessId))) {
      return NextResponse.json(
        { error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" },
        { status: 403 }
      )
    }

    const productId = String(body.product_id ?? "").trim()
    const componentId = String(body.component_id ?? "").trim()
    const sourceId = String(body.source_id ?? "").trim()
    const fixedAmount = String(body.fixed_amount ?? "").trim()
    const effectiveStart = String(body.effective_start_date ?? "").trim()
    const effectiveEnd = String(body.effective_end_date ?? "").trim()
    const applicability = String(body.applicability ?? "").trim()
    const submitForReview = body.submit_for_review === true
    const notes = typeof body.notes === "string" ? body.notes.trim() : null
    const ruleId = body.rule_id ? String(body.rule_id) : null
    const applicabilityId = body.applicability_id ? String(body.applicability_id) : null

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

    const [{ data: product, error: productError }, { data: component, error: componentError }] =
      await Promise.all([
        admin.from("petroleum_products").select("id, unit, is_active").eq("id", productId).maybeSingle(),
        admin
          .from("petroleum_price_components")
          .select("id, code")
          .eq("id", componentId)
          .maybeSingle(),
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

    const legalConfirmationRequired = applicability === "unverified"
    const legalPosition = legalConfirmationRequired ? "legal_confirmation_required" : "confirmed"

    const { data: ruleData, error: ruleError } = await admin.rpc(
      "upsert_petroleum_tax_rule_draft",
      {
        p_rule_id: ruleId,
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
        p_legal_confirmation_required: legalConfirmationRequired,
        p_accounting_review_required: false,
        p_submit_for_review: submitForReview,
        p_performed_by: userId,
        p_business_id: scopedBusinessId,
      }
    )
    if (ruleError) {
      return NextResponse.json({ error: ruleError.message }, { status: 400 })
    }

    const { data: applicabilityData, error: applicabilityError } = await admin.rpc(
      "upsert_petroleum_levy_applicability",
      {
        p_applicability_id: applicabilityId,
        p_product_id: productId,
        p_component_id: componentId,
        p_source_id: sourceId,
        p_effective_start_date: effectiveStart,
        p_effective_end_date: effectiveEnd,
        p_applicability: applicability,
        p_legal_position: legalPosition,
        p_notes: notes,
        p_submit_for_review: submitForReview,
        p_performed_by: userId,
        p_business_id: scopedBusinessId,
      }
    )
    if (applicabilityError) {
      return NextResponse.json(
        {
          error: applicabilityError.message,
          rule_id: (Array.isArray(ruleData) ? ruleData[0] : ruleData)?.id ?? null,
        },
        { status: 400 }
      )
    }

    return NextResponse.json(
      {
        rule: Array.isArray(ruleData) ? ruleData[0] : ruleData,
        applicability: Array.isArray(applicabilityData)
          ? applicabilityData[0]
          : applicabilityData,
      },
      { status: 201 }
    )
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/levy-rates error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
