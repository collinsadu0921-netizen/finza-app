/**
 * Configuration resolution for petroleum tax calculations (Stage 05).
 *
 * All resolution is deterministic and evidence-based:
 * - only APPROVED rules are usable (draft/pending/superseded/expired never are);
 * - an approved override of an underlying rule replaces that rule's base
 *   value for the override's effective dates (suspension => zero for the period);
 * - the applicable liability configuration must be APPROVED (legal position
 *   confirmed) for the component, product and business date;
 * - the applicable tenant accounting policy must be APPROVED for the
 *   component, product and business date;
 * - pricing windows are resolved historically: the current window for the
 *   date is preferred, otherwise the superseded window that covered the date
 *   remains valid (late submissions are never rejected merely because a
 *   window was later superseded).
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import type {
  AccountView,
  BatchLineView,
  CalculationBatchView,
  ComponentCatalogueView,
  LevyApplicabilityView,
  LiabilityConfigView,
  PolicyView,
  RuleView,
} from "./types"

export type PricingWindowRef = {
  id: string
  window_code: string
  start_date: string
  end_date: string
  applicability: string
  superseded_by_window_id: string | null
}

export type CalculationConfiguration = {
  components: ComponentCatalogueView[]
  componentsById: Map<string, ComponentCatalogueView>
  /**
   * Authoritative product x levy applicability. This is independent of rate
   * rules so a missing rule cannot make a required levy disappear.
   */
  applicabilityByProduct: Map<string, LevyApplicabilityView[]>
  rulesByProduct: Map<string, RuleView[]>
  liabilityConfigs: LiabilityConfigView[]
  policies: PolicyView[]
  accountsById: Map<string, AccountView>
  windowsById: Map<string, PricingWindowRef>
}

type Row = Record<string, unknown>

function one(value: unknown): Row | null {
  if (Array.isArray(value)) return (value[0] as Row) ?? null
  return (value as Row) ?? null
}

/** True when `date` falls within the inclusive effective range. */
export function isEffectiveOn(
  row: { effective_start_date: string; effective_end_date: string },
  date: string
): boolean {
  return row.effective_start_date <= date && date <= row.effective_end_date
}

/**
 * Picks the approved applicability rows effective for a product on a date.
 * A missing row is not an exemption: the engine must treat no coverage as a
 * configuration error unless the product is explicitly marked not_applicable.
 */
export function selectApplicableApplicability(
  rows: LevyApplicabilityView[],
  productId: string,
  date: string
): LevyApplicabilityView[] {
  const matching = rows.filter(
    (row) =>
      row.product_id === productId &&
      row.status === "approved" &&
      isEffectiveOn(row, date)
  )

  // A business-specific decision overrides the platform baseline for that
  // product/levy; baseline coverage is still used for other components.
  const byComponent = new Map<string, LevyApplicabilityView[]>()
  for (const row of matching) {
    const list = byComponent.get(row.component_id) ?? []
    list.push(row)
    byComponent.set(row.component_id, list)
  }

  const resolved: LevyApplicabilityView[] = []
  for (const list of byComponent.values()) {
    const businessRows = list.filter((row) => row.business_id != null)
    const pool = businessRows.length > 0 ? businessRows : list.filter((row) => row.business_id == null)
    // The database exclusion constraint guarantees one approved row per
    // scope/component/product/date.
    resolved.push(pool[0])
  }
  return resolved
}

/**
 * Picks the applicable approved rule for a component/product/date.
 * Overrides take precedence over their underlying base rule. Returns null and
 * a reason when no approved configuration applies.
 */
export function selectApplicableRule(
  rules: RuleView[],
  componentId: string,
  productId: string,
  date: string
): { rule: RuleView | null; baseRule: RuleView | null; reason: string | null } {
  const matching = rules.filter(
    (rule) =>
      rule.component_id === componentId &&
      rule.product_id === productId &&
      rule.status === "approved" &&
      isEffectiveOn(rule, date)
  )
  // Business-specific rates override the platform baseline. If a business has
  // any approved rate for this component/product/date, the baseline is ignored.
  const businessRows = matching.filter((rule) => rule.business_id != null)
  const candidate = businessRows.length > 0
    ? businessRows
    : matching.filter((rule) => rule.business_id == null)

  const overrides = candidate
    .filter((rule) => rule.override_of_rule_id != null)
    .sort((a, b) => b.version - a.version)
  const bases = candidate
    .filter((rule) => rule.override_of_rule_id == null)
    .sort((a, b) => b.version - a.version)

  if (overrides.length > 0) {
    const override = overrides[0]
    const underlying = bases.find((rule) => rule.id === override.override_of_rule_id) ?? null
    // An approved override always has an approved underlying rule (enforced
    // at approval time); if it is missing the configuration is inconsistent.
    if (!underlying) {
      return { rule: null, baseRule: null, reason: "approved override has no approved underlying rule" }
    }
    return { rule: override, baseRule: underlying, reason: null }
  }
  if (bases.length > 0) {
    return { rule: bases[0], baseRule: bases[0], reason: null }
  }
  return { rule: null, baseRule: null, reason: "no approved rule is effective on the business date" }
}

/** Picks the approved liability configuration effective on the date. */
export function selectLiabilityConfig(
  configs: LiabilityConfigView[],
  componentId: string,
  productId: string,
  date: string
): { config: LiabilityConfigView | null; unconfirmed: boolean } {
  const scoped = configs.filter(
    (config) =>
      config.component_id === componentId &&
      config.product_id === productId &&
      isEffectiveOn(config, date)
  )
  const approved = scoped
    .filter((config) => config.status === "approved" && config.legal_position === "confirmed")
    .sort((a, b) => b.version - a.version)
  if (approved.length > 0) return { config: approved[0], unconfirmed: false }
  const unresolved = scoped.some((config) => config.legal_position !== "confirmed")
  return { config: null, unconfirmed: unresolved }
}

/** Picks the approved tenant accounting policy effective on the date. */
export function selectPolicy(
  policies: PolicyView[],
  componentId: string,
  productId: string,
  date: string
): PolicyView | null {
  const applicable = policies
    .filter(
      (policy) =>
        policy.component_id === componentId &&
        policy.product_id === productId &&
        policy.status === "approved" &&
        isEffectiveOn(policy, date)
    )
    .sort((a, b) => b.version - a.version)
  return applicable[0] ?? null
}

/**
 * Historical pricing-window resolution: prefer the current window covering
 * the date; otherwise accept the (superseded) window that covered the date.
 */
export function resolveHistoricalWindow(
  windows: Map<string, PricingWindowRef>,
  windowId: string | null,
  date: string
): { window: PricingWindowRef | null; superseded: boolean } {
  if (!windowId) return { window: null, superseded: false }
  const window = windows.get(windowId) ?? null
  if (!window) return { window: null, superseded: false }
  if (date < window.start_date || date > window.end_date) return { window: null, superseded: false }
  return { window, superseded: window.superseded_by_window_id != null }
}

export async function loadCalculationConfiguration(
  supabase: SupabaseClient,
  businessId: string,
  productIds: string[],
  date: string,
  windowId: string | null
): Promise<CalculationConfiguration> {
  const [
    componentsRes,
    applicabilityRes,
    rulesRes,
    configsRes,
    policiesRes,
    accountsRes,
    windowRes,
  ] = await Promise.all([
    supabase.from("petroleum_price_components").select("id, code, name, classification"),
    supabase
      .from("petroleum_product_levy_applicability")
      .select(
        "id, business_id, product_id, component_id, effective_start_date, effective_end_date, applicability, legal_position, status"
      )
      .in("product_id", productIds.length > 0 ? productIds : ["00000000-0000-0000-0000-000000000000"])
      .eq("status", "approved")
      .or(`business_id.is.null,business_id.eq.${businessId}`)
      .limit(2000),
    supabase
      .from("petroleum_tax_rules")
      .select(
        `id, business_id, version, component_id, product_id, calculation_basis, basis_unit, rate_percent,
         fixed_amount, percentage_base, rounding_scale, rounding_method,
         effective_start_date, effective_end_date, override_of_rule_id, override_kind,
         status, source_id, pricing_window_id, legal_confirmation_required,
         petroleum_reference_sources(id, issuing_authority, document_title, version_label)`
      )
      .in("product_id", productIds.length > 0 ? productIds : ["00000000-0000-0000-0000-000000000000"])
      .eq("status", "approved")
      .or(`business_id.is.null,business_id.eq.${businessId}`)
      .limit(2000),
    supabase
      .from("petroleum_tax_liability_configs")
      .select(
        "id, version, component_id, product_id, effective_start_date, effective_end_date, liable_party, collecting_party, remitting_party, payee_authority, tax_point, legal_position, status"
      )
      .in("product_id", productIds.length > 0 ? productIds : ["00000000-0000-0000-0000-000000000000"])
      .limit(2000),
    supabase
      .from("petroleum_tax_business_policies")
      .select(
        "id, version, component_id, product_id, effective_start_date, effective_end_date, status, remitting_arrangement, liability_account_id, clearing_account_id, supplier_cost_treatment, recoverable_classification, revenue_cost_treatment, source_sale_recorded, revenue_treatment, sales_amount_basis, revenue_account_id, adjustment_debit_account_id, source_journal_reference, purchase_evidence_reference"
      )
      .eq("business_id", businessId)
      .limit(2000),
    supabase.from("accounts").select("id, code, name").eq("business_id", businessId).is("deleted_at", null),
    windowId
      ? supabase
          .from("petroleum_pricing_windows")
          .select("id, window_code, start_date, end_date, applicability, superseded_by_window_id")
          .eq("id", windowId)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ])

  const failure =
    componentsRes.error ??
    applicabilityRes.error ??
    rulesRes.error ??
    configsRes.error ??
    policiesRes.error ??
    accountsRes.error
  if (failure) {
    throw new Error(`Failed to load calculation configuration: ${failure.message}`)
  }

  const components = ((componentsRes.data ?? []) as Row[]).map((row) => ({
    id: row.id as string,
    code: row.code as string,
    name: row.name as string,
    classification: row.classification as string,
  }))
  const componentsById = new Map(components.map((component) => [component.id, component]))

  const applicability: LevyApplicabilityView[] = ((applicabilityRes.data ?? []) as Row[]).map((row) => ({
    id: row.id as string,
    business_id: (row.business_id as string | null) ?? null,
    product_id: row.product_id as string,
    component_id: row.component_id as string,
    effective_start_date: row.effective_start_date as string,
    effective_end_date: row.effective_end_date as string,
    applicability: row.applicability as LevyApplicabilityView["applicability"],
    legal_position: row.legal_position as string,
    status: row.status as string,
  }))
  const applicabilityByProduct = new Map<string, LevyApplicabilityView[]>()
  for (const row of applicability) {
    const list = applicabilityByProduct.get(row.product_id) ?? []
    list.push(row)
    applicabilityByProduct.set(row.product_id, list)
  }

  const rules: RuleView[] = ((rulesRes.data ?? []) as Row[]).map((row) => ({
    id: row.id as string,
    business_id: (row.business_id as string | null) ?? null,
    version: row.version as number,
    component_id: row.component_id as string,
    product_id: row.product_id as string,
    calculation_basis: row.calculation_basis as RuleView["calculation_basis"],
    basis_unit: (row.basis_unit as string | null) ?? null,
    rate_percent: row.rate_percent != null ? String(row.rate_percent) : null,
    fixed_amount: row.fixed_amount != null ? String(row.fixed_amount) : null,
    percentage_base: (row.percentage_base as RuleView["percentage_base"]) ?? null,
    rounding_scale: Number(row.rounding_scale ?? 2),
    rounding_method: (row.rounding_method as string) ?? "half_up",
    effective_start_date: row.effective_start_date as string,
    effective_end_date: row.effective_end_date as string,
    override_of_rule_id: (row.override_of_rule_id as string | null) ?? null,
    override_kind: (row.override_kind as RuleView["override_kind"]) ?? null,
    status: row.status as string,
    source_id: row.source_id as string,
    pricing_window_id: (row.pricing_window_id as string | null) ?? null,
    legal_confirmation_required: Boolean(row.legal_confirmation_required),
    source: one(row.petroleum_reference_sources) as RuleView["source"],
  }))

  const rulesByProduct = new Map<string, RuleView[]>()
  for (const rule of rules) {
    const list = rulesByProduct.get(rule.product_id) ?? []
    list.push(rule)
    rulesByProduct.set(rule.product_id, list)
  }

  const liabilityConfigs: LiabilityConfigView[] = ((configsRes.data ?? []) as Row[]).map((row) => ({
    id: row.id as string,
    version: row.version as number,
    component_id: row.component_id as string,
    product_id: row.product_id as string,
    effective_start_date: row.effective_start_date as string,
    effective_end_date: row.effective_end_date as string,
    liable_party: row.liable_party as string,
    collecting_party: (row.collecting_party as string | null) ?? null,
    remitting_party: (row.remitting_party as string | null) ?? null,
    payee_authority: row.payee_authority as string,
    tax_point: row.tax_point as string,
    legal_position: row.legal_position as string,
    status: row.status as string,
  }))

  const policies: PolicyView[] = ((policiesRes.data ?? []) as Row[]).map((row) => ({
    id: row.id as string,
    version: row.version as number,
    component_id: row.component_id as string,
    product_id: row.product_id as string,
    effective_start_date: row.effective_start_date as string,
    effective_end_date: row.effective_end_date as string,
    status: row.status as string,
    remitting_arrangement: (row.remitting_arrangement as string | null) ?? null,
    liability_account_id: (row.liability_account_id as string | null) ?? null,
    clearing_account_id: (row.clearing_account_id as string | null) ?? null,
    supplier_cost_treatment: (row.supplier_cost_treatment as string | null) ?? null,
    recoverable_classification: (row.recoverable_classification as string | null) ?? null,
    revenue_cost_treatment: (row.revenue_cost_treatment as string | null) ?? null,
    source_sale_recorded: Boolean(row.source_sale_recorded),
    revenue_treatment: (row.revenue_treatment as string) ?? "full_sale",
    sales_amount_basis: (row.sales_amount_basis as string) ?? "tax_inclusive",
    revenue_account_id: (row.revenue_account_id as string | null) ?? null,
    adjustment_debit_account_id: (row.adjustment_debit_account_id as string | null) ?? null,
    source_journal_reference: (row.source_journal_reference as string | null) ?? null,
    purchase_evidence_reference: (row.purchase_evidence_reference as string | null) ?? null,
  }))

  const accountsById = new Map(
    ((accountsRes.data ?? []) as Row[]).map((row) => [
      row.id as string,
      { id: row.id as string, code: row.code as string, name: row.name as string },
    ])
  )

  const windowsById = new Map<string, PricingWindowRef>()
  if (windowRes.data) {
    const row = windowRes.data as Row
    windowsById.set(row.id as string, {
      id: row.id as string,
      window_code: row.window_code as string,
      start_date: row.start_date as string,
      end_date: row.end_date as string,
      applicability: row.applicability as string,
      superseded_by_window_id: (row.superseded_by_window_id as string | null) ?? null,
    })
  }

  return {
    components,
    componentsById,
    applicabilityByProduct,
    rulesByProduct,
    liabilityConfigs,
    policies,
    accountsById,
    windowsById,
  }
}
