/**
 * Stage 08 — VAT classification, mixed-input apportionment and GSL math.
 * Synthetic test data only; no statutory rate is asserted.
 */

import { describe, it, expect } from "@jest/globals"
import {
  calculateGslWorkpaper,
  calculateVatApportionment,
  calculateVatReturnReconciliation,
  classifyPetroleumSupplies,
  findEffectiveApproved,
  formatAmount,
  numberValue,
  roundHalfUp,
  sumGslPayments,
  sumsByAttribution,
} from "../compliance/calculations"
import type {
  VatApportionmentConfig,
  VatProductClassification,
} from "../compliance/types"

function classification(overrides: Partial<VatProductClassification> = {}): VatProductClassification {
  return {
    id: "c1",
    business_id: "b1",
    product_id: "p1",
    vat_treatment: "exempt",
    legal_reference: "TEST LEGAL REF",
    version: 1,
    effective_start_date: "2026-01-01",
    effective_end_date: "2026-12-31",
    status: "approved",
    created_by: "u1",
    approved_by: "u2",
    approved_at: "2026-01-01T00:00:00Z",
    ...overrides,
  }
}

function apportionmentConfig(overrides: Partial<VatApportionmentConfig> = {}): VatApportionmentConfig {
  return {
    id: "cfg1",
    business_id: "b1",
    method: "turnover_ratio",
    rounding_scale: 2,
    rounding_method: "half_up",
    full_recovery_threshold_percent: 90,
    no_recovery_threshold_percent: 10,
    common_input_de_minimis: 0,
    official_source_reference: "SYNTHETIC TEST RULE",
    version: 1,
    effective_start_date: "2026-01-01",
    effective_end_date: "2026-12-31",
    status: "approved",
    created_by: "u1",
    approved_by: "u2",
    approved_at: "2026-01-01T00:00:00Z",
    ...overrides,
  }
}

describe("petroleum VAT supply classification", () => {
  it("separates exempt, zero-rated, standard and out-of-scope bases", () => {
    const result = classifyPetroleumSupplies({
      lines: [
        { batch_id: "b1", product_id: "p1", business_date: "2026-06-01", net_sales: 1000 },
        { batch_id: "b1", product_id: "p2", business_date: "2026-06-01", net_sales: 500 },
        { batch_id: "b1", product_id: "p3", business_date: "2026-06-01", net_sales: 200 },
        { batch_id: "b1", product_id: "p4", business_date: "2026-06-01", net_sales: 50 },
      ],
      classifications: [
        classification({ id: "c1", product_id: "p1", vat_treatment: "exempt" }),
        classification({ id: "c2", product_id: "p2", vat_treatment: "zero_rated" }),
        classification({ id: "c3", product_id: "p3", vat_treatment: "standard" }),
        classification({ id: "c4", product_id: "p4", vat_treatment: "out_of_scope" }),
      ],
      overrides: [],
    })
    expect(result).toMatchObject({
      exempt: 1000,
      zeroRated: 500,
      taxable: 200,
      outOfScope: 50,
      alreadyRecognized: 0,
      missingClassificationCount: 0,
    })
  })

  it("excludes an already-recognised batch from the base", () => {
    const result = classifyPetroleumSupplies({
      lines: [{ batch_id: "b2", product_id: "p1", business_date: "2026-06-01", net_sales: 400 }],
      classifications: [classification()],
      overrides: [{ batch_id: "b2", already_recognized: true }],
    })
    expect(result.exempt).toBe(0)
    expect(result.alreadyRecognized).toBe(400)
  })

  it("marks missing classifications instead of guessing a treatment", () => {
    const result = classifyPetroleumSupplies({
      lines: [{ batch_id: "b1", product_id: "pX", business_date: "2026-06-01", net_sales: 300 }],
      classifications: [classification()],
      overrides: [],
    })
    expect(result.missingClassificationCount).toBe(1)
    expect(result.missingClassificationBase).toBe(300)
    expect(result.exempt + result.taxable + result.zeroRated + result.outOfScope).toBe(0)
  })

  it("respects effective dates when resolving classification", () => {
    const result = classifyPetroleumSupplies({
      lines: [{ batch_id: "b1", product_id: "p1", business_date: "2027-02-01", net_sales: 100 }],
      classifications: [classification({ effective_end_date: "2026-12-31" })],
      overrides: [],
    })
    expect(result.missingClassificationCount).toBe(1)
  })
})

describe("mixed-input VAT apportionment", () => {
  const directTaxable = { vat: 300, nhil: 0, getfund: 0, covid: 0 }
  const directExempt = { vat: 100, nhil: 0, getfund: 0, covid: 0 }
  const common = { vat: 600, nhil: 0, getfund: 0, covid: 0 }

  it("apportions common input tax by the approved turnover ratio", () => {
    const result = calculateVatApportionment({
      config: apportionmentConfig(),
      directTaxable,
      directExempt,
      common,
      taxableTurnover: 6000,
      exemptTurnover: 4000,
    })
    expect(result.ratioPercent).toBe(60)
    expect(result.recoveryFactor).toBeCloseTo(0.6)
    expect(result.recoverableCommon.vat).toBe(360)
    expect(result.recoverableTotal).toBe(660)
    expect(result.nonDeductibleTotal).toBe(340)
    expect(result.missing).toHaveLength(0)
  })

  it("applies full-recovery and no-recovery thresholds from configuration", () => {
    const full = calculateVatApportionment({
      config: apportionmentConfig({ full_recovery_threshold_percent: 50 }),
      directTaxable,
      directExempt,
      common,
      taxableTurnover: 6000,
      exemptTurnover: 4000,
    })
    expect(full.recoveryFactor).toBe(1)
    expect(full.recoverableCommon.vat).toBe(600)

    const none = calculateVatApportionment({
      config: apportionmentConfig({ no_recovery_threshold_percent: 70 }),
      directTaxable,
      directExempt,
      common,
      taxableTurnover: 6000,
      exemptTurnover: 4000,
    })
    expect(none.recoveryFactor).toBe(0)
    expect(none.recoverableCommon.vat).toBe(0)
  })

  it("uses the configured de-minimis and rounding", () => {
    const result = calculateVatApportionment({
      config: apportionmentConfig({
        common_input_de_minimis: 1000,
        rounding_scale: 0,
      }),
      directTaxable,
      directExempt,
      common: { vat: 601, nhil: 0, getfund: 0, covid: 0 },
      taxableTurnover: 6000,
      exemptTurnover: 4000,
    })
    expect(result.recoveryFactor).toBe(1)
    expect(result.recoverableCommon.vat).toBe(601)
  })

  it("returns an incomplete result when turnover is missing or zero", () => {
    const result = calculateVatApportionment({
      config: apportionmentConfig(),
      directTaxable,
      directExempt,
      common,
      taxableTurnover: 0,
      exemptTurnover: 0,
    })
    expect(result.ratioPercent).toBeNull()
    expect(result.recoveryFactor).toBe(0)
    expect(result.missing.join(" ")).toContain("turnover")
  })

  it("aggregates explicit attributions and ignores superseded records", () => {
    const breakdown = sumsByAttribution([
      { attribution: "direct_taxable", vat_amount: "300", nhil_amount: "10", getfund_amount: "0", covid_amount: "0", status: "active" },
      { attribution: "direct_exempt", vat_amount: "100", nhil_amount: "0", getfund_amount: "0", covid_amount: "0", status: "active" },
      { attribution: "common", vat_amount: "600", nhil_amount: "0", getfund_amount: "0", covid_amount: "0", status: "active" },
      { attribution: "common", vat_amount: "999", nhil_amount: "0", getfund_amount: "0", covid_amount: "0", status: "superseded" },
    ])
    expect(breakdown.direct_taxable.vat).toBe(300)
    expect(breakdown.direct_taxable.nhil).toBe(10)
    expect(breakdown.common.vat).toBe(600)
  })

  it("uses the ordinary ratio exactly at the 5% and 95% boundaries", () => {
    const low = calculateVatApportionment({
      config: apportionmentConfig({ full_recovery_threshold_percent: 95, no_recovery_threshold_percent: 5 }),
      directTaxable: { vat: 0, nhil: 0, getfund: 0, covid: 0 },
      directExempt: { vat: 0, nhil: 0, getfund: 0, covid: 0 },
      common: { vat: 1000, nhil: 0, getfund: 0, covid: 0 },
      taxableTurnover: 5,
      exemptTurnover: 95,
    })
    expect(low.ratioPercent).toBe(5)
    expect(low.recoveryFactor).toBeCloseTo(0.05)
    expect(low.recoverableCommon.vat).toBe(50)

    const high = calculateVatApportionment({
      config: apportionmentConfig({ full_recovery_threshold_percent: 95, no_recovery_threshold_percent: 5 }),
      directTaxable: { vat: 0, nhil: 0, getfund: 0, covid: 0 },
      directExempt: { vat: 0, nhil: 0, getfund: 0, covid: 0 },
      common: { vat: 1000, nhil: 0, getfund: 0, covid: 0 },
      taxableTurnover: 95,
      exemptTurnover: 5,
    })
    expect(high.ratioPercent).toBe(95)
    expect(high.recoveryFactor).toBeCloseTo(0.95)
    expect(high.recoverableCommon.vat).toBe(950)
  })

  it("applies no recovery below 5% and full recovery above 95%", () => {
    const below = calculateVatApportionment({
      config: apportionmentConfig({ full_recovery_threshold_percent: 95, no_recovery_threshold_percent: 5 }),
      directTaxable: { vat: 0, nhil: 0, getfund: 0, covid: 0 },
      directExempt: { vat: 0, nhil: 0, getfund: 0, covid: 0 },
      common: { vat: 1000, nhil: 0, getfund: 0, covid: 0 },
      taxableTurnover: 4.99,
      exemptTurnover: 95.01,
    })
    expect(below.recoveryFactor).toBe(0)

    const above = calculateVatApportionment({
      config: apportionmentConfig({ full_recovery_threshold_percent: 95, no_recovery_threshold_percent: 5 }),
      directTaxable: { vat: 0, nhil: 0, getfund: 0, covid: 0 },
      directExempt: { vat: 0, nhil: 0, getfund: 0, covid: 0 },
      common: { vat: 1000, nhil: 0, getfund: 0, covid: 0 },
      taxableTurnover: 95.01,
      exemptTurnover: 4.99,
    })
    expect(above.recoveryFactor).toBe(1)
  })
})

describe("VAT workpaper-to-return reconciliation", () => {
  it("requires the return adjustment that removes non-deductible input tax", () => {
    const result = calculateVatReturnReconciliation({
      workpaper: {
        status: "approved",
        stale: false,
        taxablePetroleumSupplies: 0,
        existingVatOutputTax: 0,
        taxableOutputConfirmed: false,
        recoverableInputTax: 600,
      },
      vatReturn: {
        ledgerInputTax: 1000,
        inputAdjustment: 0,
        totalOutputTax: 0,
        outputAdjustment: 0,
        ledgerOutputTax: 0,
      },
    })
    expect(result.requiredInputAdjustment).toBe(-400)
    expect(result.inputAdjustmentDifference).toBe(400)
    expect(result.reconciled).toBe(false)
  })

  it("reconciles when the recorded adjustment matches and output is confirmed", () => {
    const result = calculateVatReturnReconciliation({
      workpaper: {
        status: "approved",
        stale: false,
        taxablePetroleumSupplies: 5000,
        existingVatOutputTax: 750,
        taxableOutputConfirmed: true,
        recoverableInputTax: 600,
      },
      vatReturn: {
        ledgerInputTax: 600,
        inputAdjustment: 0,
        totalOutputTax: 750,
        outputAdjustment: 0,
        ledgerOutputTax: 750,
      },
    })
    expect(result.requiredInputAdjustment).toBe(0)
    expect(result.reconciled).toBe(true)
  })

  it("blocks a stale workpaper even when figures match", () => {
    const result = calculateVatReturnReconciliation({
      workpaper: {
        status: "approved",
        stale: true,
        taxablePetroleumSupplies: 0,
        existingVatOutputTax: 0,
        taxableOutputConfirmed: false,
        recoverableInputTax: 0,
      },
      vatReturn: {
        ledgerInputTax: 0,
        inputAdjustment: 0,
        totalOutputTax: 0,
        outputAdjustment: 0,
        ledgerOutputTax: 0,
      },
    })
    expect(result.reconciled).toBe(false)
    expect(result.blockingReasons.join(" ")).toContain("changed")
  })

  it("does not block non-petroleum returns with no workpaper", () => {
    const result = calculateVatReturnReconciliation({
      workpaper: null,
      vatReturn: {
        ledgerInputTax: 100,
        inputAdjustment: 0,
        totalOutputTax: 150,
        outputAdjustment: 0,
        ledgerOutputTax: 150,
      },
    })
    expect(result.reconciled).toBe(true)
  })
})

describe("GSL workpaper", () => {
  const config = { rate_percent: 1.5, rounding_scale: 2 }

  it("calculates provision, payments/credits and outstanding from approved data", () => {
    const result = calculateGslWorkpaper({
      config,
      accountingProfit: 100000,
      adjustments: [{ label: "Approved add-back", amount: 5000, evidence_reference: "E1" }],
      paymentsCredits: 100,
    })
    expect(result.adjustmentTotal).toBe(5000)
    expect(result.taxableBasis).toBe(105000)
    expect(result.calculatedProvision).toBe(1575)
    expect(result.outstanding).toBe(1475)
  })

  it("excludes adjustments without evidence and reports them as missing", () => {
    const result = calculateGslWorkpaper({
      config,
      accountingProfit: 100000,
      adjustments: [{ label: "No evidence", amount: 5000 }],
    })
    expect(result.adjustmentTotal).toBe(0)
    expect(result.calculatedProvision).toBe(1500)
    expect(result.missing.join(" ")).toContain("evidence")
  })

  it("marks annual true-up incomplete until four quarterly workpapers are approved", () => {
    const result = calculateGslWorkpaper({
      config,
      accountingProfit: 100000,
      adjustments: [],
      expectedQuarterlyCount: 4,
      approvedQuarterlyCount: 3,
    })
    expect(result.missing.join(" ")).toContain("four approved quarterly")
  })

  it("never produces a negative provision for a loss", () => {
    const result = calculateGslWorkpaper({
      config,
      accountingProfit: -50000,
      adjustments: [],
    })
    expect(result.taxableBasis).toBe(-50000)
    expect(result.calculatedProvision).toBe(0)
  })

  it("sums payments and credits with annual/quarter scope", () => {
    const payments = [
      { fiscal_year: 2026, quarter: 1, entry_type: "payment" as const, amount: 100 },
      { fiscal_year: 2026, quarter: 0, entry_type: "credit" as const, amount: 25 },
      { fiscal_year: 2026, quarter: 2, entry_type: "payment" as const, amount: 50 },
    ]
    expect(sumGslPayments(payments, 2026, 1)).toBe(75)
    expect(sumGslPayments(payments, 2026, 0)).toBe(125)
  })
})

describe("helpers", () => {
  it("rounds half-up and formats amounts", () => {
    expect(roundHalfUp(1.005, 2)).toBe(1.01)
    expect(roundHalfUp(-1.005, 2)).toBe(-1.01)
    expect(formatAmount("12.5")).toBe("12.50")
    expect(numberValue("3.25")).toBe(3.25)
  })

  it("resolves the approved effective configuration, not a draft or expired version", () => {
    const rows = [
      classification({ id: "old", version: 1, effective_end_date: "2026-05-31" }),
      classification({ id: "current", version: 2 }),
      classification({ id: "draft", version: 3, status: "draft" }),
    ]
    expect(findEffectiveApproved(rows, "2026-06-15")?.id).toBe("current")
    expect(findEffectiveApproved(rows, "2027-06-15")).toBeNull()
  })
})
