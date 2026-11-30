/**
 * Stage 05 calculation types.
 *
 * Every result is derived exclusively from approved, effective-dated
 * configuration (rules, liability configs, tenant policies). Nothing here
 * contains or assumes a statutory rate, a commercial price, remittance
 * responsibility or an accounting treatment.
 */

export type CalculationStatus =
  | "ready"
  | "configuration_missing"
  | "legal_confirmation_required"
  | "discrepancy"
  | "invalid_source"

export type RuleView = {
  id: string
  business_id: string | null
  version: number
  component_id: string
  product_id: string
  calculation_basis: "per_unit_fixed" | "percentage"
  basis_unit: string | null
  rate_percent: string | null
  fixed_amount: string | null
  percentage_base: "gross_sales" | "net_sales" | null
  rounding_scale: number
  rounding_method: string
  effective_start_date: string
  effective_end_date: string
  override_of_rule_id: string | null
  override_kind: "temporary_override" | "suspension" | null
  status: string
  source_id: string
  pricing_window_id: string | null
  legal_confirmation_required: boolean
  source: {
    id: string
    issuing_authority: string
    document_title: string
    version_label: string
  } | null
}

export type LiabilityConfigView = {
  id: string
  version: number
  component_id: string
  product_id: string
  effective_start_date: string
  effective_end_date: string
  liable_party: string
  collecting_party: string | null
  remitting_party: string | null
  payee_authority: string
  tax_point: string
  legal_position: string
  status: string
}

export type PolicyView = {
  id: string
  version: number
  component_id: string
  product_id: string
  effective_start_date: string
  effective_end_date: string
  status: string
  remitting_arrangement: string | null
  liability_account_id: string | null
  clearing_account_id: string | null
  supplier_cost_treatment: string | null
  recoverable_classification: string | null
  revenue_cost_treatment: string | null
  source_sale_recorded: boolean
  revenue_treatment: string
  sales_amount_basis: string
  revenue_account_id: string | null
  adjustment_debit_account_id: string | null
  source_journal_reference: string | null
  purchase_evidence_reference: string | null
}

export type ComponentCatalogueView = {
  id: string
  code: string
  name: string
  classification: string
}

export type LevyApplicabilityStatus = "required" | "not_applicable" | "unverified"

export type LevyApplicabilityView = {
  id: string
  business_id: string | null
  product_id: string
  component_id: string
  effective_start_date: string
  effective_end_date: string
  applicability: LevyApplicabilityStatus
  legal_position: string
  status: string
}

export type AccountView = { id: string; code: string; name: string }

export type BatchLineView = {
  id: string
  line_no: number
  product_id: string
  product_code: string
  product_name: string
  unit: string
  quantity: string
  gross_sales: string
  discounts: string
  refunds: string
  net_sales: string
  transaction_classification: string
  component_amounts: Array<{ component_code: string; amount: string }> | null
}

export type CalculationBatchView = {
  id: string
  business_id: string
  business_date: string
  source_system: string
  external_batch_id: string
  external_version: number
  currency_code: string
  status: string
  correction_of_batch_id: string | null
  superseded_by_batch_id: string | null
  npa_pricing_window_id: string | null
  lines: BatchLineView[]
}

export type CalculatedComponent = {
  component_code: string
  component_name: string
  classification: string
  rule: {
    id: string
    version: number
    calculation_basis: string
    basis_unit: string | null
    rate_percent: string | null
    fixed_amount: string | null
    percentage_base: string | null
    rounding_scale: number
    rounding_method: string
    effective_start_date: string
    effective_end_date: string
    override_kind: string | null
    supersedes_rule_id: string | null
    pricing_window_id: string | null
    source: RuleView["source"]
  } | null
  quantity: string
  unit: string
  basis_amount: string | null
  /** Populated only when sufficient approved configuration exists. */
  calculated_amount: string | null
  reported_amount: string | null
  difference: string | null
  liability: {
    config_id: string
    version: number
    liable_party: string
    collecting_party: string | null
    remitting_party: string | null
    payee_authority: string
    tax_point: string
    legal_position: string
  } | null
  treatment:
    | "omc_remits_liability"
    | "supplier_borne_bidec"
    | "non_tax_margin"
    | "claim_recovery"
    | null
  policy: {
    id: string
    version: number
    liability_account_id: string | null
    clearing_account_id: string | null
    supplier_cost_treatment: string | null
    recoverable_classification: string | null
    revenue_cost_treatment: string | null
    remitting_arrangement: string | null
    source_sale_recorded: boolean
    revenue_treatment: string
    sales_amount_basis: string
    revenue_account_id: string | null
    adjustment_debit_account_id: string | null
    source_journal_reference: string | null
    purchase_evidence_reference: string | null
  } | null
  status: CalculationStatus
  issues: string[]
}

export type LineCalculation = {
  line: BatchLineView
  components: CalculatedComponent[]
  status: CalculationStatus
  issues?: string[]
}

export type JournalPreviewLine = {
  side: "debit" | "credit"
  account_id: string
  account_code: string | null
  account_name: string | null
  amount: string
  description: string
  component_code: string | null
}

export type JournalPreviewKind =
  | "complete_sale"
  | "adjustment"
  | "no_entry_required"
  | "incomplete"

export type JournalPreview = {
  status: "ready" | "adjustment" | "no_entry_required" | "incomplete"
  preview_kind: JournalPreviewKind
  balanced: boolean
  /** Previews are never postable in this stage. */
  postable: false
  lines: JournalPreviewLine[]
  debit_total: string
  credit_total: string
  missing: string[]
  treatments: Array<{ component_code: string; treatment: string; description: string }>
  /** The approved accounting basis the preview was built from. */
  basis: {
    source_sale_recorded: boolean | null
    revenue_treatment: string | null
    sales_amount_basis: string | null
    source_journal_reference: string | null
  }
  notes: string[]
}

export type BatchCalculation = {
  business_id: string
  batch: {
    id: string
    business_date: string
    source_system: string
    external_batch_id: string
    external_version: number
    currency_code: string
    status: string
    correction_of_batch_id: string | null
    superseded_by_batch_id: string | null
  }
  status: CalculationStatus
  issues: string[]
  lines: LineCalculation[]
  omc_remittable_total: string | null
  journal_preview: JournalPreview
}
