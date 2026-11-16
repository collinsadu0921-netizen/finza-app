/**
 * Petroleum tax rule / liability / business-policy validation (Stage 03).
 *
 * Pure validators shared by the platform-admin and tenant APIs. They mirror
 * the database RPC checks so obvious errors fail fast at the API boundary;
 * the RPCs remain the authoritative validators inside one transaction.
 *
 * Rates and amounts are NUMERIC in PostgreSQL and are passed as strings —
 * never floats. No calculation happens anywhere in this stage.
 */

import {
  PETROLEUM_MEASUREMENT_UNITS,
  type PetroleumMeasurementUnit,
} from "./referenceDataValidation"

export const PETROLEUM_RULE_CALCULATION_BASES = ["per_unit_fixed", "percentage"] as const
export type PetroleumRuleCalculationBasis = (typeof PETROLEUM_RULE_CALCULATION_BASES)[number]

export const PETROLEUM_PARTIES = [
  "omc",
  "bidec",
  "marketer",
  "dealer",
  "importer",
  "other",
] as const
export type PetroleumParty = (typeof PETROLEUM_PARTIES)[number]

export const PETROLEUM_TAX_POINTS = [
  "importation",
  "ex_factory",
  "first_sale",
  "bulk_sale",
  "retail_sale",
  "other",
] as const
export type PetroleumTaxPoint = (typeof PETROLEUM_TAX_POINTS)[number]

export const PETROLEUM_LEGAL_POSITIONS = ["confirmed", "legal_confirmation_required"] as const
export type PetroleumLegalPosition = (typeof PETROLEUM_LEGAL_POSITIONS)[number]

export const PETROLEUM_REMITTING_ARRANGEMENTS = ["omc_remits", "bidec_remits"] as const
export type PetroleumRemittingArrangement = (typeof PETROLEUM_REMITTING_ARRANGEMENTS)[number]

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STRICT_ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string }

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
}

function validateUuid(value: unknown, field: string): ValidationResult<string> {
  if (typeof value !== "string" || !UUID_PATTERN.test(value.trim())) {
    return { ok: false, error: `${field} must be a valid UUID` }
  }
  return { ok: true, value: value.trim().toLowerCase() }
}

function validateOptionalUuid(value: unknown, field: string): ValidationResult<string | null> {
  if (value == null || (typeof value === "string" && value.trim() === "")) {
    return { ok: true, value: null }
  }
  return validateUuid(value, field)
}

function isValidIsoDate(value: string): boolean {
  if (!STRICT_ISO_DATE.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function validateDateRange(
  start: unknown,
  end: unknown
): ValidationResult<{ start_date: string; end_date: string }> {
  if (typeof start !== "string" || !isValidIsoDate(start.trim())) {
    return { ok: false, error: "effective_start_date must be an ISO date (YYYY-MM-DD)" }
  }
  if (typeof end !== "string" || !isValidIsoDate(end.trim())) {
    return { ok: false, error: "effective_end_date must be an ISO date (YYYY-MM-DD)" }
  }
  if (end.trim() < start.trim()) {
    return { ok: false, error: "effective_end_date must be on or after effective_start_date" }
  }
  return { ok: true, value: { start_date: start.trim(), end_date: end.trim() } }
}

/** Parses a decimal value (string or number) into a normalized string. */
function validateDecimal(
  value: unknown,
  field: string,
  opts: { minInclusive?: string; maxInclusive?: string; required: boolean }
): ValidationResult<string | null> {
  if (value == null || (typeof value === "string" && value.trim() === "")) {
    if (opts.required) return { ok: false, error: `${field} is required` }
    return { ok: true, value: null }
  }
  const raw = typeof value === "number" ? String(value) : String(value).trim()
  if (!/^\d+(\.\d+)?$/.test(raw)) {
    return { ok: false, error: `${field} must be a non-negative decimal number` }
  }
  // Numeric comparison (never lexicographic: "2.5" must not exceed "100").
  const numeric = Number(raw)
  if (opts.minInclusive != null && numeric < Number(opts.minInclusive)) {
    return { ok: false, error: `${field} must be at least ${opts.minInclusive}` }
  }
  if (opts.maxInclusive != null && numeric > Number(opts.maxInclusive)) {
    return { ok: false, error: `${field} must be at most ${opts.maxInclusive}` }
  }
  return { ok: true, value: raw }
}

// ─── Rules ───────────────────────────────────────────────────────────────────

export type PetroleumTaxRuleInput = {
  rule_id: string | null
  component_id: string
  product_id: string
  source_id: string
  pricing_window_id: string | null
  calculation_basis: PetroleumRuleCalculationBasis
  basis_unit: PetroleumMeasurementUnit | null
  rate_percent: string | null
  fixed_amount: string | null
  percentage_base: "gross_sales" | "net_sales" | null
  rounding_scale: number
  rounding_method: "half_up"
  currency_code: string
  effective_start_date: string
  effective_end_date: string
  override_of_rule_id: string | null
  override_kind: "temporary_override" | "suspension" | null
  legal_confirmation_required: boolean
  accounting_review_required: boolean
  submit_for_review: boolean
}

export function validatePetroleumTaxRuleInput(raw: unknown): ValidationResult<PetroleumTaxRuleInput> {
  if (!isRecord(raw)) return { ok: false, error: "Request body must be a JSON object" }

  const ruleId = validateOptionalUuid(raw.rule_id, "rule_id")
  if (!ruleId.ok) return ruleId
  const componentId = validateUuid(raw.component_id, "component_id")
  if (!componentId.ok) return componentId
  const productId = validateUuid(raw.product_id, "product_id")
  if (!productId.ok) return productId
  const sourceId = validateUuid(raw.source_id, "source_id")
  if (!sourceId.ok) return sourceId
  const windowId = validateOptionalUuid(raw.pricing_window_id, "pricing_window_id")
  if (!windowId.ok) return windowId
  const overrideOf = validateOptionalUuid(raw.override_of_rule_id, "override_of_rule_id")
  if (!overrideOf.ok) return overrideOf

  const dates = validateDateRange(raw.effective_start_date, raw.effective_end_date)
  if (!dates.ok) return dates

  const basis = typeof raw.calculation_basis === "string" ? raw.calculation_basis : ""
  if (!PETROLEUM_RULE_CALCULATION_BASES.includes(basis as PetroleumRuleCalculationBasis)) {
    return { ok: false, error: "calculation_basis must be per_unit_fixed or percentage" }
  }

  let basisUnit: PetroleumMeasurementUnit | null = null
  let ratePercent: string | null = null
  let fixedAmount: string | null = null
  let percentageBase: "gross_sales" | "net_sales" | null = null

  if (basis === "per_unit_fixed") {
    const unit = typeof raw.basis_unit === "string" ? raw.basis_unit.trim().toLowerCase() : ""
    if (!PETROLEUM_MEASUREMENT_UNITS.includes(unit as PetroleumMeasurementUnit)) {
      return {
        ok: false,
        error: `per_unit_fixed rules require basis_unit (${PETROLEUM_MEASUREMENT_UNITS.join(" | ")}) — litres and kilograms are distinct`,
      }
    }
    basisUnit = unit as PetroleumMeasurementUnit
    const amount = validateDecimal(raw.fixed_amount, "fixed_amount", { required: true, minInclusive: "0" })
    if (!amount.ok) return amount
    fixedAmount = amount.value
    if (raw.rate_percent != null) {
      return { ok: false, error: "per_unit_fixed rules must not set rate_percent" }
    }
    if (raw.percentage_base != null) {
      return { ok: false, error: "per_unit_fixed rules must not set percentage_base" }
    }
  } else {
    const rate = validateDecimal(raw.rate_percent, "rate_percent", {
      required: true,
      minInclusive: "0.000001",
      maxInclusive: "100",
    })
    if (!rate.ok) return rate
    ratePercent = rate.value
    if (raw.basis_unit != null) {
      return { ok: false, error: "percentage rules must not set basis_unit" }
    }
    if (raw.fixed_amount != null) {
      return { ok: false, error: "percentage rules must not set fixed_amount" }
    }
    // The percentage basis is explicit approved configuration — never assumed.
    const base = typeof raw.percentage_base === "string" ? raw.percentage_base : ""
    if (base !== "gross_sales" && base !== "net_sales") {
      return {
        ok: false,
        error: "percentage rules require an explicit percentage_base (gross_sales or net_sales)",
      }
    }
    percentageBase = base
  }

  // Approved rounding configuration (only half_up is supported).
  const roundingScaleRaw = raw.rounding_scale == null ? 2 : Number(raw.rounding_scale)
  if (!Number.isInteger(roundingScaleRaw) || roundingScaleRaw < 0 || roundingScaleRaw > 6) {
    return { ok: false, error: "rounding_scale must be an integer between 0 and 6" }
  }
  const roundingMethodRaw =
    typeof raw.rounding_method === "string" && raw.rounding_method.trim() !== ""
      ? raw.rounding_method.trim()
      : "half_up"
  if (roundingMethodRaw !== "half_up") {
    return { ok: false, error: "rounding_method must be half_up (the only supported method)" }
  }

  const currency =
    typeof raw.currency_code === "string" && raw.currency_code.trim() !== ""
      ? raw.currency_code.trim().toUpperCase()
      : "GHS"
  if (!/^[A-Z]{3}$/.test(currency)) {
    return { ok: false, error: "currency_code must be a 3-letter ISO code (default GHS)" }
  }

  const overrideKindRaw = typeof raw.override_kind === "string" ? raw.override_kind : null
  if (overrideKindRaw != null && !["temporary_override", "suspension"].includes(overrideKindRaw)) {
    return { ok: false, error: "override_kind must be temporary_override or suspension" }
  }
  if ((overrideOf.value == null) !== (overrideKindRaw == null)) {
    return { ok: false, error: "override_of_rule_id and override_kind must be provided together" }
  }

  if (raw.legal_confirmation_required != null && typeof raw.legal_confirmation_required !== "boolean") {
    return { ok: false, error: "legal_confirmation_required must be a boolean" }
  }
  if (raw.accounting_review_required != null && typeof raw.accounting_review_required !== "boolean") {
    return { ok: false, error: "accounting_review_required must be a boolean" }
  }
  if (raw.submit_for_review != null && typeof raw.submit_for_review !== "boolean") {
    return { ok: false, error: "submit_for_review must be a boolean" }
  }

  return {
    ok: true,
    value: {
      rule_id: ruleId.value,
      component_id: componentId.value,
      product_id: productId.value,
      source_id: sourceId.value,
      pricing_window_id: windowId.value,
      calculation_basis: basis as PetroleumRuleCalculationBasis,
      basis_unit: basisUnit,
      rate_percent: ratePercent,
      fixed_amount: fixedAmount,
      percentage_base: percentageBase,
      rounding_scale: roundingScaleRaw,
      rounding_method: "half_up",
      currency_code: currency,
      effective_start_date: dates.value.start_date,
      effective_end_date: dates.value.end_date,
      override_of_rule_id: overrideOf.value,
      override_kind: overrideKindRaw as PetroleumTaxRuleInput["override_kind"],
      legal_confirmation_required:
        raw.legal_confirmation_required == null ? false : (raw.legal_confirmation_required as boolean),
      accounting_review_required:
        raw.accounting_review_required == null ? false : (raw.accounting_review_required as boolean),
      submit_for_review: raw.submit_for_review == null ? false : (raw.submit_for_review as boolean),
    },
  }
}

// ─── Liability configs ───────────────────────────────────────────────────────

export type PetroleumLiabilityConfigInput = {
  config_id: string | null
  component_id: string
  product_id: string
  source_id: string
  effective_start_date: string
  effective_end_date: string
  liable_party: PetroleumParty
  collecting_party: PetroleumParty | null
  remitting_party: PetroleumParty | null
  payee_authority: string
  tax_point: PetroleumTaxPoint
  legal_position: PetroleumLegalPosition
  notes: string | null
  submit_for_review: boolean
}

export function validatePetroleumLiabilityConfigInput(
  raw: unknown
): ValidationResult<PetroleumLiabilityConfigInput> {
  if (!isRecord(raw)) return { ok: false, error: "Request body must be a JSON object" }

  const configId = validateOptionalUuid(raw.config_id, "config_id")
  if (!configId.ok) return configId
  const componentId = validateUuid(raw.component_id, "component_id")
  if (!componentId.ok) return componentId
  const productId = validateUuid(raw.product_id, "product_id")
  if (!productId.ok) return productId
  const sourceId = validateUuid(raw.source_id, "source_id")
  if (!sourceId.ok) return sourceId

  const dates = validateDateRange(raw.effective_start_date, raw.effective_end_date)
  if (!dates.ok) return dates

  const partyError = (field: string): string => `${field} must be one of: ${PETROLEUM_PARTIES.join(", ")}`

  const liable = typeof raw.liable_party === "string" ? raw.liable_party : ""
  if (!PETROLEUM_PARTIES.includes(liable as PetroleumParty)) {
    return { ok: false, error: partyError("liable_party") }
  }
  const collecting =
    raw.collecting_party == null || raw.collecting_party === ""
      ? null
      : (raw.collecting_party as string)
  if (collecting != null && !PETROLEUM_PARTIES.includes(collecting as PetroleumParty)) {
    return { ok: false, error: partyError("collecting_party") }
  }
  const remitting =
    raw.remitting_party == null || raw.remitting_party === ""
      ? null
      : (raw.remitting_party as string)
  if (remitting != null && !PETROLEUM_PARTIES.includes(remitting as PetroleumParty)) {
    return { ok: false, error: partyError("remitting_party") }
  }

  const payee = typeof raw.payee_authority === "string" ? raw.payee_authority.trim() : ""
  if (payee.length < 1 || payee.length > 120) {
    return { ok: false, error: "payee_authority is required (1-120 characters)" }
  }

  const taxPoint = typeof raw.tax_point === "string" ? raw.tax_point : ""
  if (!PETROLEUM_TAX_POINTS.includes(taxPoint as PetroleumTaxPoint)) {
    return {
      ok: false,
      error: `tax_point must be one of: ${PETROLEUM_TAX_POINTS.join(", ")}`,
    }
  }

  const legalPosition =
    typeof raw.legal_position === "string" && raw.legal_position !== ""
      ? raw.legal_position
      : "legal_confirmation_required"
  if (!PETROLEUM_LEGAL_POSITIONS.includes(legalPosition as PetroleumLegalPosition)) {
    return {
      ok: false,
      error: "legal_position must be confirmed or legal_confirmation_required",
    }
  }

  const notes =
    typeof raw.notes === "string" && raw.notes.trim() !== "" ? raw.notes.trim() : null
  if (notes != null && notes.length > 500) {
    return { ok: false, error: "notes must be at most 500 characters" }
  }

  if (raw.submit_for_review != null && typeof raw.submit_for_review !== "boolean") {
    return { ok: false, error: "submit_for_review must be a boolean" }
  }

  return {
    ok: true,
    value: {
      config_id: configId.value,
      component_id: componentId.value,
      product_id: productId.value,
      source_id: sourceId.value,
      effective_start_date: dates.value.start_date,
      effective_end_date: dates.value.end_date,
      liable_party: liable as PetroleumParty,
      collecting_party: collecting as PetroleumParty | null,
      remitting_party: remitting as PetroleumParty | null,
      payee_authority: payee,
      tax_point: taxPoint as PetroleumTaxPoint,
      legal_position: legalPosition as PetroleumLegalPosition,
      notes,
      submit_for_review: raw.submit_for_review == null ? false : (raw.submit_for_review as boolean),
    },
  }
}

// ─── Business policies ───────────────────────────────────────────────────────

export type PetroleumBusinessPolicyInput = {
  policy_id: string | null
  business_id: string
  component_id: string
  product_id: string
  liability_config_id: string | null
  remitting_arrangement: PetroleumRemittingArrangement | null
  liability_account_id: string | null
  supplier_cost_treatment: "expense" | "inventory_cost" | "capitalise" | "not_applicable" | null
  recoverable_classification:
    | "recoverable"
    | "non_recoverable"
    | "partially_recoverable"
    | "not_applicable"
    | null
  clearing_account_id: string | null
  revenue_cost_treatment: "revenue" | "cost" | "not_applicable" | null
  source_sale_recorded: boolean
  revenue_treatment: "full_sale" | "adjustment_only"
  sales_amount_basis: "tax_inclusive" | "tax_exclusive"
  revenue_account_id: string | null
  adjustment_debit_account_id: string | null
  source_journal_reference: string | null
  purchase_evidence_reference: string | null
  effective_start_date: string
  effective_end_date: string
}

const SUPPLIER_COST_TREATMENTS = ["expense", "inventory_cost", "capitalise", "not_applicable"] as const
const RECOVERABLE_CLASSIFICATIONS = [
  "recoverable",
  "non_recoverable",
  "partially_recoverable",
  "not_applicable",
] as const
const REVENUE_COST_TREATMENTS = ["revenue", "cost", "not_applicable"] as const

function optionalEnum<T extends readonly string[]>(
  value: unknown,
  field: string,
  allowed: T
): ValidationResult<T[number] | null> {
  if (value == null || value === "") return { ok: true, value: null }
  if (typeof value !== "string" || !allowed.includes(value as T[number])) {
    return { ok: false, error: `${field} must be one of: ${allowed.join(", ")}` }
  }
  return { ok: true, value: value as T[number] }
}

export function validatePetroleumBusinessPolicyInput(
  raw: unknown
): ValidationResult<PetroleumBusinessPolicyInput> {
  if (!isRecord(raw)) return { ok: false, error: "Request body must be a JSON object" }

  const policyId = validateOptionalUuid(raw.policy_id, "policy_id")
  if (!policyId.ok) return policyId
  const businessId = validateUuid(raw.business_id, "business_id")
  if (!businessId.ok) return businessId
  const componentId = validateUuid(raw.component_id, "component_id")
  if (!componentId.ok) return componentId
  const productId = validateUuid(raw.product_id, "product_id")
  if (!productId.ok) return productId
  const liabilityConfig = validateOptionalUuid(raw.liability_config_id, "liability_config_id")
  if (!liabilityConfig.ok) return liabilityConfig
  const liabilityAccount = validateOptionalUuid(raw.liability_account_id, "liability_account_id")
  if (!liabilityAccount.ok) return liabilityAccount
  const clearingAccount = validateOptionalUuid(raw.clearing_account_id, "clearing_account_id")
  if (!clearingAccount.ok) return clearingAccount

  const dates = validateDateRange(raw.effective_start_date, raw.effective_end_date)
  if (!dates.ok) return dates

  const arrangement = optionalEnum(raw.remitting_arrangement, "remitting_arrangement", PETROLEUM_REMITTING_ARRANGEMENTS)
  if (!arrangement.ok) return arrangement
  const supplierCost = optionalEnum(raw.supplier_cost_treatment, "supplier_cost_treatment", SUPPLIER_COST_TREATMENTS)
  if (!supplierCost.ok) return supplierCost
  const recoverable = optionalEnum(raw.recoverable_classification, "recoverable_classification", RECOVERABLE_CLASSIFICATIONS)
  if (!recoverable.ok) return recoverable
  const revenueCost = optionalEnum(raw.revenue_cost_treatment, "revenue_cost_treatment", REVENUE_COST_TREATMENTS)
  if (!revenueCost.ok) return revenueCost

  // Accounting-basis controls (Stage 05 fix). Recorded source sales require
  // adjustment-only treatment plus a source journal reference; unrecorded
  // sales require full-sale treatment. Mixing them would duplicate revenue or
  // cash recognition.
  if (raw.source_sale_recorded != null && typeof raw.source_sale_recorded !== "boolean") {
    return { ok: false, error: "source_sale_recorded must be a boolean" }
  }
  const sourceSaleRecorded =
    raw.source_sale_recorded == null ? false : (raw.source_sale_recorded as boolean)

  const revenueTreatment =
    typeof raw.revenue_treatment === "string" && raw.revenue_treatment !== ""
      ? raw.revenue_treatment
      : "full_sale"
  if (revenueTreatment !== "full_sale" && revenueTreatment !== "adjustment_only") {
    return { ok: false, error: "revenue_treatment must be full_sale or adjustment_only" }
  }
  if (sourceSaleRecorded !== (revenueTreatment === "adjustment_only")) {
    return {
      ok: false,
      error:
        "a recorded source sale requires adjustment_only; an unrecorded sale requires full_sale",
    }
  }

  const salesAmountBasis =
    typeof raw.sales_amount_basis === "string" && raw.sales_amount_basis !== ""
      ? raw.sales_amount_basis
      : "tax_inclusive"
  if (salesAmountBasis !== "tax_inclusive" && salesAmountBasis !== "tax_exclusive") {
    return { ok: false, error: "sales_amount_basis must be tax_inclusive or tax_exclusive" }
  }

  const revenueAccount = validateOptionalUuid(raw.revenue_account_id, "revenue_account_id")
  if (!revenueAccount.ok) return revenueAccount
  const adjustmentAccount = validateOptionalUuid(
    raw.adjustment_debit_account_id,
    "adjustment_debit_account_id"
  )
  if (!adjustmentAccount.ok) return adjustmentAccount

  const sourceJournal =
    typeof raw.source_journal_reference === "string" && raw.source_journal_reference.trim() !== ""
      ? raw.source_journal_reference.trim()
      : null
  if (sourceJournal != null && sourceJournal.length > 200) {
    return { ok: false, error: "source_journal_reference must be at most 200 characters" }
  }
  if (sourceSaleRecorded && sourceJournal == null) {
    return {
      ok: false,
      error:
        "a recorded source sale requires a source_journal_reference to prevent duplicate recognition",
    }
  }

  const purchaseEvidence =
    typeof raw.purchase_evidence_reference === "string" &&
    raw.purchase_evidence_reference.trim() !== ""
      ? raw.purchase_evidence_reference.trim()
      : null
  if (purchaseEvidence != null && purchaseEvidence.length > 200) {
    return { ok: false, error: "purchase_evidence_reference must be at most 200 characters" }
  }

  return {
    ok: true,
    value: {
      policy_id: policyId.value,
      business_id: businessId.value,
      component_id: componentId.value,
      product_id: productId.value,
      liability_config_id: liabilityConfig.value,
      remitting_arrangement: arrangement.value,
      liability_account_id: liabilityAccount.value,
      supplier_cost_treatment: supplierCost.value,
      recoverable_classification: recoverable.value,
      clearing_account_id: clearingAccount.value,
      revenue_cost_treatment: revenueCost.value,
      source_sale_recorded: sourceSaleRecorded,
      revenue_treatment: revenueTreatment as "full_sale" | "adjustment_only",
      sales_amount_basis: salesAmountBasis as "tax_inclusive" | "tax_exclusive",
      revenue_account_id: revenueAccount.value,
      adjustment_debit_account_id: adjustmentAccount.value,
      source_journal_reference: sourceJournal,
      purchase_evidence_reference: purchaseEvidence,
      effective_start_date: dates.value.start_date,
      effective_end_date: dates.value.end_date,
    },
  }
}

// ─── Approvals ───────────────────────────────────────────────────────────────

export type PetroleumApprovalInput = {
  target_id: string
  supersedes_id: string | null
}

export function validatePetroleumApprovalInput(
  raw: unknown,
  targetField: string
): ValidationResult<PetroleumApprovalInput> {
  if (!isRecord(raw)) return { ok: false, error: "Request body must be a JSON object" }
  const target = validateUuid(raw[targetField], targetField)
  if (!target.ok) return target
  const supersedes = validateOptionalUuid(raw.supersedes_id, "supersedes_id")
  if (!supersedes.ok) return supersedes
  return { ok: true, value: { target_id: target.value, supersedes_id: supersedes.value } }
}
