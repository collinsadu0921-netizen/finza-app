/**
 * Stage 09 — statutory workpaper, reconciliation and compliance-tracking types.
 */

export type StatutoryTreatment =
  | "omc_remittable"
  | "bidec_remitted"
  | "non_tax_margin"
  | "claim_recovery"
  | "no_entry_required"
  | "blocked"

export type StatutoryLineStatus =
  | "ready"
  | "discrepancy"
  | "blocked"
  | "no_entry"
  | "supplier_borne"
  | "unrecognized"

export type StatutoryBatchRef = {
  batch_id: string
  external_batch_id: string
  business_date: string
  review_id: string | null
  review_snapshot_hash: string | null
  journal_entry_id: string | null
}

export type StatutoryJournalRef = {
  journal_entry_id: string
  reference_type: string | null
  date: string | null
}

export type StatutoryWorkpaperLine = {
  id?: string
  business_id?: string
  workpaper_id?: string
  component_id: string
  component_code: string
  component_name: string
  classification: string
  product_id: string | null
  product_code: string | null
  product_name: string | null
  quantity: string
  unit: string | null
  rule_id: string | null
  rule_version: number | null
  calculation_basis: string | null
  rate_percent: string | null
  fixed_amount: string | null
  percentage_base: string | null
  rule_effective_start_date: string | null
  rule_effective_end_date: string | null
  source_id: string | null
  source_reference: string | null
  liable_party: string | null
  collecting_party: string | null
  remitting_party: string | null
  payee_authority: string | null
  tax_point: string | null
  treatment: StatutoryTreatment
  calculated_amount: string
  recognized_liability: string
  source_reported_amount: string
  variance: string
  status: StatutoryLineStatus
  batch_refs: StatutoryBatchRef[]
  journal_refs: StatutoryJournalRef[]
  issues: string[]
}

export type StatutoryReconciliationSummary = {
  accepted_batches: number
  superseded_batches: number
  posted_batches: number
  unposted_batches: number
  source_declared_net: string
  source_line_net: string
  source_variance: string
  calculated_total: string
  recognized_total: string
  omc_remittable_total: string
  supplier_borne_total: string
  no_entry_required_total: string
  posted_declared_net: string
  difference_explanations: string[]
}

export type StatutoryWorkpaperPreview = {
  business_id: string
  period_start_date: string
  period_end_date: string
  status: "ready" | "incomplete"
  source_fingerprint: string
  calculated_total: string
  recognized_total: string
  omc_remittable_total: string
  source_net_total: string
  posted_net_total: string
  reconciliation: StatutoryReconciliationSummary
  missing_info: string[]
  warnings: string[]
  snapshot: Record<string, unknown>
  lines: StatutoryWorkpaperLine[]
}

export type StatutoryObligationConfig = {
  id: string
  business_id: string
  component_id: string
  version: number
  reporting_frequency: "monthly" | "quarterly" | "annual"
  return_type: "internal_reconciliation" | "statutory_return"
  filing_authority: string
  responsible_entity: string
  requires_filing: boolean
  due_month_offset: number
  due_day_of_month: number
  required_document_codes: string[]
  official_source_reference: string
  effective_start_date: string
  effective_end_date: string
  status: "draft" | "pending_review" | "approved" | "superseded"
  created_by: string
  approved_by: string | null
  approved_at: string | null
}

export type StatutoryWorkpaper = {
  id: string
  business_id: string
  period_start_date: string
  period_end_date: string
  version: number
  status: "draft" | "incomplete" | "pending_review" | "approved" | "superseded"
  source_fingerprint: string
  calculated_total: string | number
  recognized_total: string | number
  omc_remittable_total: string | number
  source_net_total: string | number
  posted_net_total: string | number
  reconciliation: StatutoryReconciliationSummary
  missing_info: string[]
  prepared_by: string
  prepared_at: string
  submitted_by: string | null
  submitted_at: string | null
  approved_by: string | null
  approved_at: string | null
}

export type StatutoryFiling = {
  id: string
  business_id: string
  workpaper_id: string
  component_id: string
  period_start_date: string
  period_end_date: string
  version: number
  status: "filed" | "amendment_required" | "amended" | "superseded"
  filed_amount: string | number
  filing_date: string
  acknowledgement_reference: string
  filing_authority: string
  evidence_reference: string
  notes: string | null
  amendment_evidence_reference?: string | null
  amendment_of_filing_id: string | null
  superseded_by_filing_id: string | null
  created_by: string
  created_at: string
}

export type StatutoryPayment = {
  id: string
  business_id: string
  workpaper_id: string
  filing_id: string | null
  component_id: string
  period_start_date: string
  period_end_date: string
  entry_type: "payment" | "credit" | "adjustment"
  amount: string | number
  payment_date: string
  reference: string
  evidence_reference: string
  journal_entry_id: string | null
  created_by: string
  created_at: string
}

export type StatutoryComponentStatus = {
  component_id: string
  component_code: string
  component_name: string
  calculated_amount: string
  recognized_liability: string
  filed_amount: string
  filing_status: "not_filed" | "filed" | "amendment_required" | "amended" | "superseded"
  filing_id: string | null
  filing_reference: string | null
  filing_date: string | null
  due_date: string | null
  paid_amount: string
  linked_paid_amount: string
  payment_reconciled: boolean
  outstanding: string
  payment_status: "outstanding" | "evidence_recorded" | "partially_paid" | "settled" | "not_applicable"
  required_document_codes: string[]
  evidence_reference: string | null
  responsible_entity: string | null
  return_type: string | null
}

export type StatutoryWorkpaperView = StatutoryWorkpaper & {
  lines: StatutoryWorkpaperLine[]
  components: StatutoryComponentStatus[]
}

export type StatutoryComplianceLink = {
  vat: {
    workpaper_id: string | null
    status: string | null
    recoverable_input_tax: string | null
    non_deductible_input_tax: string | null
    taxable_output_confirmed: boolean
    reconciled: boolean | null
    blocking_reasons: string[]
  }
  gsl: {
    workpaper_id: string | null
    workpaper_kind: string | null
    status: string | null
    calculated_provision: string | null
    outstanding: string | null
    missing_info: string[]
  }
  cit_url: string
}
