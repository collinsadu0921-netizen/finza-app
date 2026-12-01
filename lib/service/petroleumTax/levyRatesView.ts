/**
 * Read model for the Petroleum Tax Levy Rates screen.
 *
 * Shared by the platform-administrator API (all statuses) and the RLS-scoped
 * server loader (approved + superseded history only). It only shapes existing
 * rules/applicability records — it never calculates or posts anything.
 */

export const PETROLEUM_LEVY_CODES = [
  "ENERGY_FUND_LEVY",
  "ROAD_FUND_LEVY",
  "SPT",
  "ESSDRL",
] as const

export type LevyRateStatus =
  | "approved"
  | "pending_review"
  | "draft"
  | "unverified"
  | "superseded"

export type LevyRateRow = {
  id: string
  business_id: string | null
  applicability_id: string | null
  rule_id: string | null
  product_id: string
  component_id: string
  source_id: string | null
  product: string | null
  product_name: string | null
  unit: string | null
  component: string | null
  component_name: string | null
  calculation_basis: string
  rate_percent: string | null
  fixed_amount: string | null
  currency_code: string
  effective_start_date: string
  effective_end_date: string
  applicability: string | null
  legal_position: string | null
  notes: string | null
  status: LevyRateStatus
  version: number
  rule_version: number | null
  created_by: string | null
  submitted_by: string | null
  approved_by: string | null
  created_at: string | null
  approved_at: string | null
}

export type LevyRateAuditRow = {
  id: string
  product_id: string
  component_id: string
  previous_rate: string | null
  new_rate: string
  effective_start_date: string
  effective_end_date: string
  reason: string
  performed_by_email: string | null
  performed_at: string
}

export type LevyRatesCatalogue = {
  products: Array<{ id: string; code: string; name: string; unit: string }>
  components: Array<{ id: string; code: string; name: string; classification: string }>
  sources: Array<{
    id: string
    issuing_authority: string
    document_title: string
    version_label: string | null
  }>
  rates: LevyRateRow[]
  audit: LevyRateAuditRow[]
}

type AnyRow = Record<string, any>

function resolveStatus(row: AnyRow, rule: AnyRow | null): LevyRateStatus {
  if (row.status === "pending_review" || rule?.status === "pending_review") {
    return "pending_review"
  }
  if (row.applicability === "unverified" || rule?.legal_confirmation_required) {
    if (row.status === "approved" && rule?.status === "approved" && row.applicability === "required") {
      return "approved"
    }
    return "unverified"
  }
  if (row.status === "superseded" || rule?.status === "superseded") return "superseded"
  if (row.status === "approved" && rule?.status === "approved") return "approved"
  if (row.status === "approved" && !rule) return "approved"
  return "draft"
}

export function buildLevyRatesCatalogue(input: {
  products: AnyRow[]
  components: AnyRow[]
  sources: AnyRow[]
  rules: AnyRow[]
  applicability: AnyRow[]
}): LevyRatesCatalogue {
  const { products, components, sources, rules, applicability } = input

  const rulesFor = (productId: string, componentId: string, start: string, end: string, businessId: string | null) =>
    rules
      .filter(
        (rule) =>
          rule.product_id === productId &&
          rule.component_id === componentId &&
          (rule.business_id ?? null) === businessId &&
          rule.effective_start_date <= end &&
          rule.effective_end_date >= start
      )
      .sort((a, b) => Number(b.version) - Number(a.version))

  const rates: LevyRateRow[] = applicability.map((row) => {
    const rule = rulesFor(
      row.product_id,
      row.component_id,
      row.effective_start_date,
      row.effective_end_date,
      row.business_id ?? null
    )[0] ?? null
    const product = products.find((p) => p.id === row.product_id)
    const component = components.find((c) => c.id === row.component_id)
    return {
      id: `${row.product_id}:${row.component_id}:${row.effective_start_date}:${row.id}`,
      business_id: (row.business_id as string | null) ?? null,
      applicability_id: row.id,
      rule_id: rule?.id ?? null,
      product_id: row.product_id,
      component_id: row.component_id,
      source_id: row.source_id ?? rule?.source_id ?? null,
      product: product?.code ?? null,
      product_name: product?.name ?? null,
      unit: product?.unit ?? rule?.basis_unit ?? null,
      component: component?.code ?? null,
      component_name: component?.name ?? null,
      calculation_basis: rule?.calculation_basis ?? "per_unit_fixed",
      rate_percent: rule?.rate_percent ?? null,
      fixed_amount: rule?.fixed_amount ?? null,
      currency_code: rule?.currency_code ?? "GHS",
      effective_start_date: row.effective_start_date,
      effective_end_date: row.effective_end_date,
      applicability: row.applicability,
      legal_position: row.legal_position,
      notes: row.notes ?? null,
      status: resolveStatus(row, rule),
      version: row.version,
      rule_version: rule?.version ?? null,
      created_by: row.created_by ?? rule?.created_by ?? null,
      submitted_by: row.submitted_by ?? rule?.submitted_by ?? null,
      approved_by: row.approved_by ?? rule?.approved_by ?? null,
      created_at: row.created_at ?? rule?.created_at ?? null,
      approved_at: row.approved_at ?? rule?.approved_at ?? null,
    }
  })

  // A rate rule without a matching applicability decision is still visible as
  // incomplete configuration rather than silently hidden.
  for (const rule of rules) {
    const matched = rates.some(
      (row) =>
        row.rule_id === rule.id ||
        (row.product_id === rule.product_id &&
          row.component_id === rule.component_id &&
          (row.business_id ?? null) === ((rule.business_id as string | null) ?? null) &&
          row.effective_start_date <= rule.effective_end_date &&
          row.effective_end_date >= rule.effective_start_date)
    )
    if (matched) continue
    const product = products.find((p) => p.id === rule.product_id)
    const component = components.find((c) => c.id === rule.component_id)
    rates.push({
      id: `${rule.product_id}:${rule.component_id}:rule:${rule.id}`,
      business_id: (rule.business_id as string | null) ?? null,
      applicability_id: null,
      rule_id: rule.id,
      product_id: rule.product_id,
      component_id: rule.component_id,
      source_id: rule.source_id,
      product: product?.code ?? null,
      product_name: product?.name ?? null,
      unit: product?.unit ?? rule.basis_unit,
      component: component?.code ?? null,
      component_name: component?.name ?? null,
      calculation_basis: rule.calculation_basis,
      rate_percent: rule.rate_percent,
      fixed_amount: rule.fixed_amount,
      currency_code: rule.currency_code,
      effective_start_date: rule.effective_start_date,
      effective_end_date: rule.effective_end_date,
      applicability: null,
      legal_position: null,
      notes: "No applicability decision recorded",
      status:
        rule.status === "pending_review"
          ? "pending_review"
          : rule.legal_confirmation_required
            ? "unverified"
            : rule.status === "approved"
              ? "approved"
              : rule.status === "superseded"
                ? "superseded"
                : "draft",
      version: rule.version,
      rule_version: rule.version,
      created_by: rule.created_by,
      submitted_by: rule.submitted_by,
      approved_by: rule.approved_by,
      created_at: rule.created_at,
      approved_at: rule.approved_at,
    })
  }

  return {
    products: products.map((p) => ({ id: p.id, code: p.code, name: p.name, unit: p.unit })),
    components: components.map((c) => ({
      id: c.id,
      code: c.code,
      name: c.name,
      classification: c.classification,
    })),
    sources: sources.map((s) => ({
      id: s.id,
      issuing_authority: s.issuing_authority,
      document_title: s.document_title,
      version_label: s.version_label ?? null,
    })),
    rates,
    audit: [],
  }
}
