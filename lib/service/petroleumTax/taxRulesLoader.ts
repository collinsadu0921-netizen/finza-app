/**
 * Server-side loader for the Petroleum Tax Rules view (Stage 03).
 *
 * Read-only. Runs under the ordinary (RLS-scoped) server client, so signed-in
 * users see APPROVED and SUPERSEDED official rules/liability configs only —
 * drafts never leak. Business policies are tenant-scoped (all statuses, own
 * business only). Nothing here calculates taxes or creates entries.
 */

import type { SupabaseClient } from "@supabase/supabase-js"

export type PetroleumRuleView = {
  id: string
  version: number
  calculation_basis: "per_unit_fixed" | "percentage"
  basis_unit: string | null
  rate_percent: string | null
  fixed_amount: string | null
  currency_code: string
  effective_start_date: string
  effective_end_date: string
  override_of_rule_id: string | null
  override_kind: string | null
  status: string
  component: { code: string; name: string; classification: string } | null
  product: { code: string; name: string; unit: string } | null
  source: { issuing_authority: string; document_title: string; version_label: string } | null
  pricing_window_code: string | null
}

export type PetroleumLiabilityConfigView = {
  id: string
  version: number
  effective_start_date: string
  effective_end_date: string
  liable_party: string
  collecting_party: string | null
  remitting_party: string | null
  payee_authority: string
  tax_point: string
  legal_position: string
  status: string
  component: { code: string; name: string } | null
  product: { code: string; name: string } | null
  source: { issuing_authority: string; document_title: string } | null
}

export type PetroleumBusinessPolicyView = {
  id: string
  version: number
  effective_start_date: string
  effective_end_date: string
  remitting_arrangement: string | null
  liability_account_id: string | null
  clearing_account_id: string | null
  supplier_cost_treatment: string | null
  recoverable_classification: string | null
  revenue_cost_treatment: string | null
  status: string
  component: { code: string; name: string } | null
  product: { code: string; name: string } | null
  liability_config: { legal_position: string; status: string } | null
}

export type PetroleumTaxRulesSnapshot = {
  rules: PetroleumRuleView[]
  liabilityConfigs: PetroleumLiabilityConfigView[]
  policies: PetroleumBusinessPolicyView[]
  accountsById: Map<string, { code: string; name: string }>
  catalogueComponents: Array<{ id: string; code: string; name: string }>
}

const RULE_SELECT = `id, version, calculation_basis, basis_unit, rate_percent, fixed_amount,
  currency_code, effective_start_date, effective_end_date, override_of_rule_id, override_kind, status,
  petroleum_price_components!petroleum_tax_rules_component_id_fkey(code, name, classification),
  petroleum_products!petroleum_tax_rules_product_id_fkey(code, name, unit),
  petroleum_reference_sources!petroleum_tax_rules_source_id_fkey(issuing_authority, document_title, version_label),
  petroleum_pricing_windows!petroleum_tax_rules_pricing_window_id_fkey(window_code)`

const CONFIG_SELECT = `id, version, effective_start_date, effective_end_date,
  liable_party, collecting_party, remitting_party, payee_authority, tax_point, legal_position, status,
  petroleum_price_components!petroleum_tax_liability_configs_component_id_fkey(code, name),
  petroleum_products!petroleum_tax_liability_configs_product_id_fkey(code, name),
  petroleum_reference_sources!petroleum_tax_liability_configs_source_id_fkey(issuing_authority, document_title)`

const POLICY_SELECT = `id, version, effective_start_date, effective_end_date,
  remitting_arrangement, liability_account_id, clearing_account_id,
  supplier_cost_treatment, recoverable_classification, revenue_cost_treatment, status,
  petroleum_price_components!petroleum_tax_business_policies_component_id_fkey(code, name),
  petroleum_products!petroleum_tax_business_policies_product_id_fkey(code, name),
  petroleum_tax_liability_configs!petroleum_tax_business_policies_liability_config_id_fkey(legal_position, status)`

type EmbeddedRow = Record<string, unknown>

function firstEmbedded(value: unknown): EmbeddedRow | null {
  if (Array.isArray(value)) return (value[0] as EmbeddedRow) ?? null
  return (value as EmbeddedRow) ?? null
}

export async function loadPetroleumTaxRulesSnapshot(
  supabase: SupabaseClient,
  businessId: string | null
): Promise<PetroleumTaxRulesSnapshot> {
  const [rulesRes, configsRes, policiesRes, accountsRes, componentsRes] = await Promise.all([
    supabase
      .from("petroleum_tax_rules")
      .select(RULE_SELECT)
      .in("status", ["approved", "superseded"])
      .order("effective_start_date", { ascending: false }),
    supabase
      .from("petroleum_tax_liability_configs")
      .select(CONFIG_SELECT)
      .in("status", ["approved", "superseded"])
      .order("effective_start_date", { ascending: false }),
    businessId
      ? supabase
          .from("petroleum_tax_business_policies")
          .select(POLICY_SELECT)
          .eq("business_id", businessId)
          .order("created_at", { ascending: false })
      : Promise.resolve({ data: [], error: null }),
    businessId
      ? supabase
          .from("accounts")
          .select("id, code, name")
          .eq("business_id", businessId)
          .is("deleted_at", null)
      : Promise.resolve({ data: [], error: null }),
    supabase.from("petroleum_price_components").select("id, code, name"),
  ])

  const failure =
    rulesRes.error ?? configsRes.error ?? policiesRes.error ?? accountsRes.error ?? componentsRes.error
  if (failure) {
    throw new Error(`Failed to load petroleum tax rules: ${failure.message}`)
  }

  const rules: PetroleumRuleView[] = ((rulesRes.data ?? []) as EmbeddedRow[]).map((r) => {
    const window = firstEmbedded(r.petroleum_pricing_windows)
    return {
      id: r.id as string,
      version: r.version as number,
      calculation_basis: r.calculation_basis as PetroleumRuleView["calculation_basis"],
      basis_unit: (r.basis_unit as string | null) ?? null,
      rate_percent: (r.rate_percent as string | null) ?? null,
      fixed_amount: (r.fixed_amount as string | null) ?? null,
      currency_code: r.currency_code as string,
      effective_start_date: r.effective_start_date as string,
      effective_end_date: r.effective_end_date as string,
      override_of_rule_id: (r.override_of_rule_id as string | null) ?? null,
      override_kind: (r.override_kind as string | null) ?? null,
      status: r.status as string,
      component: firstEmbedded(r.petroleum_price_components) as PetroleumRuleView["component"],
      product: firstEmbedded(r.petroleum_products) as PetroleumRuleView["product"],
      source: firstEmbedded(r.petroleum_reference_sources) as PetroleumRuleView["source"],
      pricing_window_code: (window?.window_code as string | null) ?? null,
    }
  })

  const liabilityConfigs: PetroleumLiabilityConfigView[] = ((configsRes.data ?? []) as EmbeddedRow[]).map(
    (c) => ({
      id: c.id as string,
      version: c.version as number,
      effective_start_date: c.effective_start_date as string,
      effective_end_date: c.effective_end_date as string,
      liable_party: c.liable_party as string,
      collecting_party: (c.collecting_party as string | null) ?? null,
      remitting_party: (c.remitting_party as string | null) ?? null,
      payee_authority: c.payee_authority as string,
      tax_point: c.tax_point as string,
      legal_position: c.legal_position as string,
      status: c.status as string,
      component: firstEmbedded(c.petroleum_price_components) as PetroleumLiabilityConfigView["component"],
      product: firstEmbedded(c.petroleum_products) as PetroleumLiabilityConfigView["product"],
      source: firstEmbedded(c.petroleum_reference_sources) as PetroleumLiabilityConfigView["source"],
    })
  )

  const policies: PetroleumBusinessPolicyView[] = ((policiesRes.data ?? []) as EmbeddedRow[]).map((p) => ({
    id: p.id as string,
    version: p.version as number,
    effective_start_date: p.effective_start_date as string,
    effective_end_date: p.effective_end_date as string,
    remitting_arrangement: (p.remitting_arrangement as string | null) ?? null,
    liability_account_id: (p.liability_account_id as string | null) ?? null,
    clearing_account_id: (p.clearing_account_id as string | null) ?? null,
    supplier_cost_treatment: (p.supplier_cost_treatment as string | null) ?? null,
    recoverable_classification: (p.recoverable_classification as string | null) ?? null,
    revenue_cost_treatment: (p.revenue_cost_treatment as string | null) ?? null,
    status: p.status as string,
    component: firstEmbedded(p.petroleum_price_components) as PetroleumBusinessPolicyView["component"],
    product: firstEmbedded(p.petroleum_products) as PetroleumBusinessPolicyView["product"],
    liability_config: firstEmbedded(
      p.petroleum_tax_liability_configs
    ) as PetroleumBusinessPolicyView["liability_config"],
  }))

  const accountsById = new Map<string, { code: string; name: string }>()
  for (const a of (accountsRes.data ?? []) as EmbeddedRow[]) {
    accountsById.set(a.id as string, { code: a.code as string, name: a.name as string })
  }

  return {
    rules,
    liabilityConfigs,
    policies,
    accountsById,
    catalogueComponents: ((componentsRes.data ?? []) as EmbeddedRow[]).map((c) => ({
      id: c.id as string,
      code: c.code as string,
      name: c.name as string,
    })),
  }
}
