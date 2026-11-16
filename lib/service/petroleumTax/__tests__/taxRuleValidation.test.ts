/**
 * Stage 03 rule / liability / policy validators.
 *
 * Covers: calculation-basis pairing (fixed per-unit vs percentage), litres
 * vs kilograms distinctness, dates, party/tax-point enums, legal positions,
 * override pairing, GL treatment enums, and approval input.
 */

import { describe, it, expect } from "@jest/globals"
import {
  validatePetroleumTaxRuleInput,
  validatePetroleumLiabilityConfigInput,
  validatePetroleumBusinessPolicyInput,
  validatePetroleumApprovalInput,
  PETROLEUM_PARTIES,
  PETROLEUM_TAX_POINTS,
} from "../taxRuleValidation"

const COMPONENT = "11111111-1111-4111-8111-111111111111"
const PRODUCT = "22222222-2222-4222-8222-222222222222"
const SOURCE = "33333333-3333-4333-8333-333333333333"
const BUSINESS = "44444444-4444-4444-8444-444444444444"
const ACCOUNT = "55555555-5555-4555-8555-555555555555"

const validFixedRule = {
  component_id: COMPONENT,
  product_id: PRODUCT,
  source_id: SOURCE,
  calculation_basis: "per_unit_fixed",
  basis_unit: "litres",
  fixed_amount: "0.18",
  effective_start_date: "2026-01-01",
  effective_end_date: "2026-01-15",
}

describe("validatePetroleumTaxRuleInput", () => {
  it("accepts a valid fixed per-unit rule (NUMERIC string, never a float)", () => {
    const result = validatePetroleumTaxRuleInput(validFixedRule)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.fixed_amount).toBe("0.18")
      expect(result.value.basis_unit).toBe("litres")
      expect(result.value.rate_percent).toBeNull()
      expect(result.value.currency_code).toBe("GHS")
      expect(result.value.submit_for_review).toBe(false)
    }
  })

  it("accepts a valid percentage rule with an explicit percentage base", () => {
    const result = validatePetroleumTaxRuleInput({
      ...validFixedRule,
      calculation_basis: "percentage",
      rate_percent: "2.5",
      percentage_base: "net_sales",
      basis_unit: undefined,
      fixed_amount: undefined,
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.rate_percent).toBe("2.5")
      expect(result.value.percentage_base).toBe("net_sales")
      expect(result.value.basis_unit).toBeNull()
      expect(result.value.fixed_amount).toBeNull()
      expect(result.value.rounding_scale).toBe(2)
      expect(result.value.rounding_method).toBe("half_up")
    }
  })

  it("requires an explicit percentage_base — no basis is ever assumed", () => {
    const withoutBase = validatePetroleumTaxRuleInput({
      ...validFixedRule,
      calculation_basis: "percentage",
      rate_percent: "2.5",
      basis_unit: undefined,
      fixed_amount: undefined,
    })
    expect(withoutBase.ok).toBe(false)
    expect(
      validatePetroleumTaxRuleInput({
        ...validFixedRule,
        calculation_basis: "percentage",
        rate_percent: "2.5",
        percentage_base: "turnover",
        basis_unit: undefined,
        fixed_amount: undefined,
      }).ok
    ).toBe(false)
  })

  it("validates rounding configuration (only half_up is supported)", () => {
    expect(validatePetroleumTaxRuleInput({ ...validFixedRule, rounding_scale: 2 }).ok).toBe(true)
    expect(validatePetroleumTaxRuleInput({ ...validFixedRule, rounding_scale: 9 }).ok).toBe(false)
    expect(
      validatePetroleumTaxRuleInput({ ...validFixedRule, rounding_method: "bankers" }).ok
    ).toBe(false)
  })

  it("rejects mixed or incomplete basis pairings", () => {
    // percentage with a unit
    expect(
      validatePetroleumTaxRuleInput({
        ...validFixedRule,
        calculation_basis: "percentage",
        rate_percent: "2.5",
        fixed_amount: undefined,
      }).ok
    ).toBe(false)
    // per_unit_fixed without an amount
    expect(
      validatePetroleumTaxRuleInput({ ...validFixedRule, fixed_amount: undefined }).ok
    ).toBe(false)
    // per_unit_fixed with a rate
    expect(
      validatePetroleumTaxRuleInput({ ...validFixedRule, rate_percent: "1" }).ok
    ).toBe(false)
    // unsupported basis
    expect(
      validatePetroleumTaxRuleInput({ ...validFixedRule, calculation_basis: "formula" }).ok
    ).toBe(false)
    // percentage out of range
    expect(
      validatePetroleumTaxRuleInput({
        ...validFixedRule,
        calculation_basis: "percentage",
        basis_unit: undefined,
        fixed_amount: undefined,
        rate_percent: "150",
      }).ok
    ).toBe(false)
    expect(
      validatePetroleumTaxRuleInput({
        ...validFixedRule,
        calculation_basis: "percentage",
        basis_unit: undefined,
        fixed_amount: undefined,
        rate_percent: "0",
      }).ok
    ).toBe(false)
  })

  it("keeps litres and kilograms distinct and rejects other units", () => {
    const kilograms = validatePetroleumTaxRuleInput({ ...validFixedRule, basis_unit: "kilograms" })
    expect(kilograms.ok).toBe(true)
    for (const unit of ["gallons", "kg", "l", "litre", ""] ) {
      expect(validatePetroleumTaxRuleInput({ ...validFixedRule, basis_unit: unit }).ok).toBe(false)
    }
  })

  it("validates dates, currency and references", () => {
    expect(
      validatePetroleumTaxRuleInput({ ...validFixedRule, effective_end_date: "2025-12-31" }).ok
    ).toBe(false)
    expect(
      validatePetroleumTaxRuleInput({ ...validFixedRule, effective_start_date: "01/01/2026" }).ok
    ).toBe(false)
    expect(validatePetroleumTaxRuleInput({ ...validFixedRule, currency_code: "cedis" }).ok).toBe(false)
    expect(validatePetroleumTaxRuleInput({ ...validFixedRule, component_id: "nope" }).ok).toBe(false)
    expect(validatePetroleumTaxRuleInput({ ...validFixedRule, source_id: null }).ok).toBe(false)
  })

  it("requires override references and kinds together", () => {
    expect(
      validatePetroleumTaxRuleInput({
        ...validFixedRule,
        override_of_rule_id: "66666666-6666-4666-8666-666666666666",
      }).ok
    ).toBe(false)
    expect(
      validatePetroleumTaxRuleInput({
        ...validFixedRule,
        override_kind: "temporary_override",
      }).ok
    ).toBe(false)
    expect(
      validatePetroleumTaxRuleInput({
        ...validFixedRule,
        override_of_rule_id: "66666666-6666-4666-8666-666666666666",
        override_kind: "sporadic",
      }).ok
    ).toBe(false)
    expect(
      validatePetroleumTaxRuleInput({
        ...validFixedRule,
        override_of_rule_id: "66666666-6666-4666-8666-666666666666",
        override_kind: "suspension",
      }).ok
    ).toBe(true)
  })
})

describe("validatePetroleumLiabilityConfigInput", () => {
  const validConfig = {
    component_id: COMPONENT,
    product_id: PRODUCT,
    source_id: SOURCE,
    effective_start_date: "2026-01-01",
    effective_end_date: "2026-12-31",
    liable_party: "omc",
    collecting_party: "bidec",
    remitting_party: "omc",
    payee_authority: "Ghana Revenue Authority",
    tax_point: "importation",
    legal_position: "legal_confirmation_required",
  }

  it("accepts both OMC-remits and BIDEC-remits style party configurations", () => {
    const omcRemits = validatePetroleumLiabilityConfigInput(validConfig)
    expect(omcRemits.ok).toBe(true)

    const bidecRemits = validatePetroleumLiabilityConfigInput({
      ...validConfig,
      liable_party: "bidec",
      remitting_party: "bidec",
    })
    expect(bidecRemits.ok).toBe(true)
  })

  it("defaults the legal position to legal_confirmation_required (no invented conclusions)", () => {
    const result = validatePetroleumLiabilityConfigInput({
      ...validConfig,
      legal_position: undefined,
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value.legal_position).toBe("legal_confirmation_required")
  })

  it("rejects invalid parties, tax points, payees and legal positions", () => {
    expect(validatePetroleumLiabilityConfigInput({ ...validConfig, liable_party: "gra" }).ok).toBe(false)
    expect(validatePetroleumLiabilityConfigInput({ ...validConfig, collecting_party: "bank" }).ok).toBe(false)
    expect(validatePetroleumLiabilityConfigInput({ ...validConfig, tax_point: "everywhere" }).ok).toBe(false)
    expect(validatePetroleumLiabilityConfigInput({ ...validConfig, payee_authority: "" }).ok).toBe(false)
    expect(validatePetroleumLiabilityConfigInput({ ...validConfig, legal_position: "rumour" }).ok).toBe(false)
    expect(validatePetroleumLiabilityConfigInput({ ...validConfig, effective_end_date: "2025-01-01" }).ok).toBe(false)

    expect(PETROLEUM_PARTIES).toContain("omc")
    expect(PETROLEUM_PARTIES).toContain("bidec")
    expect(PETROLEUM_TAX_POINTS).toContain("importation")
  })
})

describe("validatePetroleumBusinessPolicyInput", () => {
  const validPolicy = {
    business_id: BUSINESS,
    component_id: COMPONENT,
    product_id: PRODUCT,
    effective_start_date: "2026-01-01",
    effective_end_date: "2026-12-31",
    remitting_arrangement: "omc_remits",
    liability_account_id: ACCOUNT,
    supplier_cost_treatment: "expense",
    recoverable_classification: "non_recoverable",
    revenue_cost_treatment: "cost",
  }

  it("accepts a valid policy with GL mappings", () => {
    const result = validatePetroleumBusinessPolicyInput(validPolicy)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value.remitting_arrangement).toBe("omc_remits")
  })

  it("rejects unsupported treatment enums and arrangements", () => {
    expect(
      validatePetroleumBusinessPolicyInput({ ...validPolicy, remitting_arrangement: "everyone_remits" }).ok
    ).toBe(false)
    expect(
      validatePetroleumBusinessPolicyInput({ ...validPolicy, supplier_cost_treatment: "shred" }).ok
    ).toBe(false)
    expect(
      validatePetroleumBusinessPolicyInput({ ...validPolicy, recoverable_classification: "mostly" }).ok
    ).toBe(false)
    expect(
      validatePetroleumBusinessPolicyInput({ ...validPolicy, revenue_cost_treatment: "maybe" }).ok
    ).toBe(false)
  })

  it("requires business/component/product UUIDs and valid dates", () => {
    expect(validatePetroleumBusinessPolicyInput({ ...validPolicy, business_id: "x" }).ok).toBe(false)
    expect(validatePetroleumBusinessPolicyInput({ ...validPolicy, product_id: null }).ok).toBe(false)
    expect(
      validatePetroleumBusinessPolicyInput({ ...validPolicy, effective_end_date: "2025-12-31" }).ok
    ).toBe(false)
  })

  it("enforces the accounting-basis controls (Stage 05 fix)", () => {
    // Recorded sales require adjustment-only treatment AND a source reference.
    const validRecorded = validatePetroleumBusinessPolicyInput({
      ...validPolicy,
      source_sale_recorded: true,
      revenue_treatment: "adjustment_only",
      source_journal_reference: "JE-2026-00042",
      revenue_account_id: null,
      adjustment_debit_account_id: null,
    })
    expect(validRecorded.ok).toBe(true)

    expect(
      validatePetroleumBusinessPolicyInput({
        ...validPolicy,
        source_sale_recorded: true,
        revenue_treatment: "adjustment_only",
        source_journal_reference: null,
      }).ok
    ).toBe(false)

    // Unrecorded sales must use full-sale treatment; mixing arrangements is
    // rejected to prevent duplicate revenue/cash recognition.
    expect(
      validatePetroleumBusinessPolicyInput({
        ...validPolicy,
        source_sale_recorded: false,
        revenue_treatment: "adjustment_only",
      }).ok
    ).toBe(false)
    expect(
      validatePetroleumBusinessPolicyInput({
        ...validPolicy,
        source_sale_recorded: true,
        revenue_treatment: "full_sale",
        source_journal_reference: "JE-1",
      }).ok
    ).toBe(false)

    // Explicit sales basis only.
    expect(
      validatePetroleumBusinessPolicyInput({ ...validPolicy, sales_amount_basis: "guess" }).ok
    ).toBe(false)
    expect(
      validatePetroleumBusinessPolicyInput({ ...validPolicy, sales_amount_basis: "tax_exclusive" }).ok
    ).toBe(true)
  })
})

describe("validatePetroleumApprovalInput", () => {
  it("requires a target UUID and allows an optional supersede target", () => {
    expect(validatePetroleumApprovalInput({ rule_id: COMPONENT }, "rule_id").ok).toBe(true)
    expect(
      validatePetroleumApprovalInput({ rule_id: COMPONENT, supersedes_id: PRODUCT }, "rule_id").ok
    ).toBe(true)
    expect(validatePetroleumApprovalInput({ rule_id: "nope" }, "rule_id").ok).toBe(false)
    expect(validatePetroleumApprovalInput({ rule_id: null }, "rule_id").ok).toBe(false)
  })
})
