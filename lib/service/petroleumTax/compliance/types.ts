/**
 * Stage 08 — petroleum VAT / GSL / CIT integration types.
 */

export type VatTreatment = "standard" | "zero_rated" | "exempt" | "out_of_scope"
export type InputAttribution = "direct_taxable" | "direct_exempt" | "common"
export type ComplianceStatus = "draft" | "incomplete" | "approved" | "superseded"
export type WorkpaperKind = "quarterly" | "annual"

export type VatProductClassification = {
  id: string
  business_id: string
  product_id: string
  vat_treatment: VatTreatment
  legal_reference: string
  version: number
  effective_start_date: string
  effective_end_date: string
  status: "draft" | "approved" | "superseded"
  created_by: string
  approved_by: string | null
  approved_at: string | null
}

export type VatSupplyOverride = {
  id: string
  business_id: string
  batch_id: string
  already_recognized: boolean
  recognized_reference: string | null
  evidence_reference: string | null
  note: string | null
  created_by: string
  created_at: string
  updated_at: string
}

export type VatInputAllocation = {
  id: string
  business_id: string
  period_start_date: string
  period_end_date: string
  source_type: "bill" | "expense" | "journal" | "other"
  source_id: string | null
  source_reference: string
  counterparty: string | null
  vat_amount: string | number
  nhil_amount: string | number
  getfund_amount: string | number
  covid_amount: string | number
  attribution: InputAttribution
  evidence_reference: string
  notes: string | null
  version: number
  status: "active" | "superseded"
  created_by: string
  created_at: string
}

export type VatTurnoverBase = {
  id: string
  business_id: string
  period_start_date: string
  period_end_date: string
  taxable_turnover: string | number
  exempt_turnover: string | number
  currency_code: string
  source_reference: string
  evidence_reference: string
  version: number
  status: "active" | "superseded"
  created_at: string
}

export type VatApportionmentConfig = {
  id: string
  business_id: string
  method: "turnover_ratio"
  rounding_scale: number
  rounding_method: "half_up"
  full_recovery_threshold_percent: string | number | null
  no_recovery_threshold_percent: string | number | null
  common_input_de_minimis: string | number
  official_source_reference: string
  version: number
  effective_start_date: string
  effective_end_date: string
  status: "draft" | "approved" | "superseded"
  created_by: string
  approved_by: string | null
  approved_at: string | null
}

export type VatWorkpaper = {
  id: string
  business_id: string
  period_start_date: string
  period_end_date: string
  version: number
  status: ComplianceStatus
  config_id: string
  config_version: number
  taxable_petroleum_supplies: string | number
  exempt_petroleum_supplies: string | number
  zero_rated_petroleum_supplies: string | number
  out_of_scope_petroleum_supplies: string | number
  already_recognized_supplies: string | number
  taxable_turnover: string | number
  exempt_turnover: string | number
  taxable_ratio_percent: string | number | null
  direct_taxable_input_tax: string | number
  direct_exempt_input_tax: string | number
  common_input_tax: string | number
  recoverable_input_tax: string | number
  non_deductible_input_tax: string | number
  recoverable_vat: string | number
  recoverable_nhil: string | number
  recoverable_getfund: string | number
  recoverable_covid: string | number
  non_deductible_vat: string | number
  non_deductible_nhil: string | number
  non_deductible_getfund: string | number
  non_deductible_covid: string | number
  existing_vat_output_tax: string | number
  existing_vat_input_tax: string | number
  unclassified_input_tax: string | number
  source_input_vat: string | number
  source_input_nhil: string | number
  source_input_getfund: string | number
  source_input_covid: string | number
  excluded_input_tax: string | number
  input_difference_vat: string | number
  input_difference_nhil: string | number
  input_difference_getfund: string | number
  input_difference_covid: string | number
  taxable_output_confirmed: boolean
  taxable_output_reference: string | null
  taxable_output_evidence_reference: string | null
  taxable_output_confirmed_by: string | null
  taxable_output_confirmed_at: string | null
  source_fingerprint: string
  snapshot: Record<string, unknown>
  missing_info: unknown[]
  calculation_hash: string
  prepared_by: string
  prepared_at: string
  approved_by: string | null
  approved_at: string | null
}

export type VatReturnReconciliation = {
  business_id: string
  period_start_date: string
  period_end_date: string
  workpaper: {
    id: string
    version: number
    status: ComplianceStatus
    stale: boolean
    source_fingerprint: string
    recoverable_input_tax: number | string
    non_deductible_input_tax: number | string
    existing_vat_output_tax: number | string
    taxable_petroleum_supplies: number | string
    taxable_output_confirmed: boolean
    taxable_output_reference: string | null
    taxable_output_evidence_reference: string | null
  } | null
  vat_return: {
    id: string
    status: string
    input_adjustment: number | string
    total_input_tax: number | string
    ledger_input_tax: number | string
    ledger_output_tax: number | string
    total_output_tax: number | string
    output_adjustment: number | string
    net_vat_payable: number | string
    net_vat_refund: number | string
  } | null
  differences: {
    required_input_adjustment: number | string
    input_adjustment_difference: number | string
    input_tax_difference: number | string
    output_tax_difference: number | string
    return_output_difference: number | string
  }
  output_recognized: boolean
  reconciled: boolean
  blocking_reasons: string[]
}

export type GslConfig = {
  id: string
  business_id: string
  levy_code: string
  label: string
  basis: "accounting_profit"
  rate_percent: string | number
  category: "A"
  frequency: "quarterly" | "annual" | "both"
  rounding_scale: number
  rounding_method: "half_up"
  official_source_reference: string
  cit_deductible: false
  version: number
  effective_start_date: string
  effective_end_date: string
  status: "draft" | "approved" | "superseded"
  created_by: string
  approved_by: string | null
  approved_at: string | null
}

export type GslPayment = {
  id: string
  business_id: string
  fiscal_year: number
  quarter: number
  payment_date: string
  entry_type: "payment" | "credit"
  amount: string | number
  reference: string
  evidence_reference: string
  notes: string | null
  created_by: string
  created_at: string
}

export type GslWorkpaper = {
  id: string
  business_id: string
  fiscal_year: number
  quarter: number
  workpaper_kind: WorkpaperKind
  period_start_date: string
  period_end_date: string
  version: number
  status: ComplianceStatus
  config_id: string
  config_version: number
  basis: string
  rate_percent: string | number
  accounting_profit: string | number
  adjustments: Array<{ label?: string; amount?: string | number; evidence_reference?: string }>
  adjustment_total: string | number
  taxable_basis: string | number
  calculated_provision: string | number
  prior_quarterly_provision: string | number
  payments_credits: string | number
  outstanding: string | number
  cit_deductible: boolean
  profit_source: Record<string, unknown>
  snapshot: Record<string, unknown>
  missing_info: unknown[]
  calculation_hash: string
  prepared_by: string
  prepared_at: string
  approved_by: string | null
  approved_at: string | null
}

export type CitIntegrationView = {
  fiscal_year: number
  period_start_date: string
  period_end_date: string
  existing_cit: {
    provision_total: number | string
    adjustments_total: number | string
    provisions: Array<{
      id: string
      provision_type: string
      period_label: string
      fiscal_year: number | null
      quarter: number | null
      period_start: string | null
      period_end: string | null
      chargeable_income: number | string
      cit_amount: number | string
      status: string
    }>
  }
  gsl: {
    total_provision: number | string
    suggested_cit_add_back: number | string
    annual_workpaper_used: boolean
  }
  petroleum_posted: { revenue: number | string; expense: number | string }
  posting_completeness: {
    unposted_batches: number
    unposted_financial_events: number
    fully_posted: boolean
  }
  provisional: boolean
  financials?: {
    source: string
    profit_before_tax: number | string | null
    net_profit: number | string | null
    revenue: number | string | null
    expenses: number | string | null
    error: string | null
  }
}
