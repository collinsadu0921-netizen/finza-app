/**
 * UPPF and dealer financial accounting types (Stage 07).
 *
 * These types describe tenant-configured financial events. No rate, margin,
 * account or treatment is hardcoded: event definitions only describe the
 * document family and the evidence/scope rules enforced by the database.
 */

export type FinancialCategory = "uppf" | "dealer"

export type FinancialEventType =
  | "uppf_contribution"
  | "uppf_claim"
  | "uppf_adjustment"
  | "uppf_settlement"
  | "dealer_recognition"
  | "dealer_commission"
  | "dealer_adjustment"
  | "dealer_settlement"

export type DealerArrangement =
  | ""
  | "company_owned"
  | "dealer_operated"
  | "commission"
  | "independent"

export type SettlementDirection = "" | "outbound" | "inbound"
export type SettlementType = "" | "payment" | "offset" | "adjustment"

export type FinancialEventStatus =
  | "validated"
  | "posted"
  | "partially_settled"
  | "settled"
  | "reversed"
  | "cancelled"

export type FinancialConfigStatus = "draft" | "approved" | "superseded"

export type FinancialEventDefinition = {
  type: FinancialEventType
  category: FinancialCategory
  label: string
  description: string
  isSettlement: boolean
  isAdjustment: boolean
  requiresDealerArrangement: boolean
}

export const FINANCIAL_EVENT_DEFINITIONS: Record<
  FinancialEventType,
  FinancialEventDefinition
> = {
  uppf_contribution: {
    type: "uppf_contribution",
    category: "uppf",
    label: "UPPF contribution",
    description: "Contribution/payable due under the approved UPPF arrangement.",
    isSettlement: false,
    isAdjustment: false,
    requiresDealerArrangement: false,
  },
  uppf_claim: {
    type: "uppf_claim",
    category: "uppf",
    label: "UPPF claim",
    description: "UPPF claim/recovery supported by the approved claim evidence.",
    isSettlement: false,
    isAdjustment: false,
    requiresDealerArrangement: false,
  },
  uppf_adjustment: {
    type: "uppf_adjustment",
    category: "uppf",
    label: "UPPF adjustment",
    description: "Rejection or correction adjustment linked to an earlier UPPF document.",
    isSettlement: false,
    isAdjustment: true,
    requiresDealerArrangement: false,
  },
  uppf_settlement: {
    type: "uppf_settlement",
    category: "uppf",
    label: "UPPF settlement",
    description: "Payment or offset clearing a posted UPPF receivable/payable.",
    isSettlement: true,
    isAdjustment: false,
    requiresDealerArrangement: false,
  },
  dealer_recognition: {
    type: "dealer_recognition",
    category: "dealer",
    label: "Dealer sales recognition",
    description:
      "Contract-justified recognition for a company-owned, dealer-operated, commission or independent arrangement.",
    isSettlement: false,
    isAdjustment: false,
    requiresDealerArrangement: true,
  },
  dealer_commission: {
    type: "dealer_commission",
    category: "dealer",
    label: "Dealer commission",
    description: "Commission or margin payable under the approved dealer contract.",
    isSettlement: false,
    isAdjustment: false,
    requiresDealerArrangement: true,
  },
  dealer_adjustment: {
    type: "dealer_adjustment",
    category: "dealer",
    label: "Dealer adjustment",
    description: "Contractual deduction or correction linked to an earlier dealer document.",
    isSettlement: false,
    isAdjustment: true,
    requiresDealerArrangement: true,
  },
  dealer_settlement: {
    type: "dealer_settlement",
    category: "dealer",
    label: "Dealer settlement",
    description: "Payment or offset clearing a posted dealer receivable/payable.",
    isSettlement: true,
    isAdjustment: false,
    requiresDealerArrangement: true,
  },
}

export const FINANCIAL_EVENT_TYPES = Object.keys(
  FINANCIAL_EVENT_DEFINITIONS
) as FinancialEventType[]

export function financialEventDefinition(type: string): FinancialEventDefinition | null {
  return FINANCIAL_EVENT_DEFINITIONS[type as FinancialEventType] ?? null
}

export function financialCategoryOf(type: string): FinancialCategory | null {
  return financialEventDefinition(type)?.category ?? null
}

export type FinancialConfigRow = {
  id: string
  business_id: string
  event_type: FinancialEventType
  dealer_arrangement: DealerArrangement
  settlement_direction: SettlementDirection
  settlement_type: SettlementType
  principal_agent: "principal" | "agent" | null
  revenue_presentation: "gross" | "net" | null
  debit_account_id: string
  credit_account_id: string
  requires_contract_reference: boolean
  requires_evidence_reference: boolean
  allow_over_settlement: boolean
  version: number
  effective_start_date: string
  effective_end_date: string
  status: FinancialConfigStatus
  created_by: string
  approved_by: string | null
  approved_at: string | null
}

export type FinancialEventRow = {
  id: string
  business_id: string
  integration_id: string | null
  source_system: string
  external_event_id: string
  external_version: number
  event_type: FinancialEventType
  dealer_arrangement: DealerArrangement
  settlement_direction: SettlementDirection
  settlement_type: SettlementType
  counterparty: string
  business_date: string
  currency_code: string
  product_id: string | null
  quantity: string | number | null
  unit: "litres" | "kilograms" | null
  declared_amount: string | number
  contract_reference: string | null
  evidence_reference: string | null
  adjustment_reference: string | null
  parent_event_id: string | null
  correction_of_event_id: string | null
  status: FinancialEventStatus
  journal_entry_id: string | null
  posted_at: string | null
  recognition_status: "recognized" | "previously_recognized" | null
  settled_amount: string | number
  adjustment_amount: string | number
  settled_at: string | null
  payload_digest: string
  checksum: string
  received_by: string | null
  received_at: string
}

export type FinancialReviewRow = {
  id: string
  business_id: string
  subject_type: "sales_batch" | "financial_event"
  batch_id: string | null
  financial_event_id: string | null
  review_kind: "original" | "reversal"
  reverses_review_id: string | null
  accounting_treatment: string
  snapshot: FinancialSnapshot
  snapshot_hash: string
  status: "pending_review" | "approved" | "rejected" | "posted" | "invalidated" | "reversed"
  prepared_by: string
  prepared_at: string
  decided_by: string | null
  decided_at: string | null
  rejection_reason: string | null
  reversal_reason: string | null
  journal_entry_id: string | null
  posted_by: string | null
  posted_at: string | null
}

export type FinancialSnapshotLine = {
  account_id: string
  debit: string
  credit: string
  description: string
}

export type FinancialSnapshot = {
  schema_version: 1
  subject: "financial_event"
  business_id: string
  event_id: string
  event_type: FinancialEventType
  dealer_arrangement: DealerArrangement
  settlement_direction: SettlementDirection
  currency_code: string
  business_date: string
  posting_date: string
  amount: string
  previously_recognized: boolean
  policy_id: string
  policy_version: number
  contract_reference: string | null
  evidence_reference: string | null
  adjustment_reference: string | null
  parent_event_id: string | null
  settlement_type: SettlementType | null
  parent_outstanding_before: string | null
  lines: FinancialSnapshotLine[]
  review_kind?: "original" | "reversal"
  reverses_review_id?: string | null
}
