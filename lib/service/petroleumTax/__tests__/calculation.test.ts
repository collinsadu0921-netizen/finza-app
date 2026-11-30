/**
 * Petroleum tax calculation engine (Stage 05).
 *
 * Uses EXPLICITLY LABELLED SYNTHETIC configuration (TEST ONLY) — no official
 * rates are seeded anywhere. Covers: rule selection, effective dates, window
 * applicability, missing/unapproved/expired/legally-unresolved configuration,
 * fixed per-litre/per-kilogram and percentage bases, exact decimal rounding,
 * OMC vs BIDEC liability, duplicate-liability prevention, discrepancies,
 * refunds/corrections, superseded-batch handling, GL mappings, balanced and
 * incomplete journal previews.
 */

import { describe, it, expect } from "@jest/globals"
import { calculateBatchComponents } from "../calculation/calculateBatch"
import {
  resolveHistoricalWindow,
  selectApplicableApplicability,
  selectApplicableRule,
  selectLiabilityConfig,
  selectPolicy,
} from "../calculation/resolveConfiguration"
import type {
  CalculationBatchView,
  CalculationConfiguration,
  ComponentCatalogueView,
  LevyApplicabilityView,
  LiabilityConfigView,
  PolicyView,
  RuleView,
} from "../calculation/types"

// ── Synthetic fixtures (TEST ONLY) ──────────────────────────────────────────
const PRODUCT_PETROL = "product-petrol"
const PRODUCT_LPG = "product-lpg"
const COMP_SPT = "comp-spt"
const COMP_BIDEC_LEVY = "comp-bidec-levy"
const COMP_MARGIN = "comp-dealer-margin"
const ACCOUNT_LIABILITY = "acct-liability"
const ACCOUNT_CLEARING = "acct-clearing"
const ACCOUNT_REVENUE = "acct-revenue"
const ACCOUNT_ADJUST = "acct-adjust"

const COMPONENTS: ComponentCatalogueView[] = [
  { id: COMP_SPT, code: "SPT", name: "Special Petroleum Tax (synthetic)", classification: "statutory_tax" },
  { id: COMP_BIDEC_LEVY, code: "BIDEC-LEVY", name: "BIDEC Levy (synthetic)", classification: "statutory_levy" },
  { id: COMP_MARGIN, code: "DEALER-MARGIN", name: "Dealer Margin (synthetic)", classification: "commercial_margin" },
]

function makeRule(overrides: Partial<RuleView> & { id: string }): RuleView {
  return {
    version: 1,
    business_id: null,
    component_id: COMP_SPT,
    product_id: PRODUCT_PETROL,
    calculation_basis: "per_unit_fixed",
    basis_unit: "litres",
    rate_percent: null,
    fixed_amount: "0.18",
    percentage_base: null,
    rounding_scale: 2,
    rounding_method: "half_up",
    effective_start_date: "2026-01-01",
    effective_end_date: "2026-12-31",
    override_of_rule_id: null,
    override_kind: null,
    status: "approved",
    source_id: "source-1",
    pricing_window_id: null,
    legal_confirmation_required: false,
    source: {
      id: "source-1",
      issuing_authority: "SYNTHETIC NPA (TEST ONLY)",
      document_title: "Synthetic petroleum notice",
      version_label: "1",
    },
    ...overrides,
  }
}

function makeLiability(overrides: Partial<LiabilityConfigView> = {}): LiabilityConfigView {
  return {
    id: "liability-1",
    version: 1,
    component_id: COMP_SPT,
    product_id: PRODUCT_PETROL,
    effective_start_date: "2026-01-01",
    effective_end_date: "2026-12-31",
    liable_party: "omc",
    collecting_party: "omc",
    remitting_party: "omc",
    payee_authority: "Synthetic Revenue Authority (TEST ONLY)",
    tax_point: "importation",
    legal_position: "confirmed",
    status: "approved",
    ...overrides,
  }
}

function makePolicy(overrides: Partial<PolicyView> = {}): PolicyView {
  return {
    id: "policy-1",
    version: 1,
    component_id: COMP_SPT,
    product_id: PRODUCT_PETROL,
    effective_start_date: "2026-01-01",
    effective_end_date: "2026-12-31",
    status: "approved",
    remitting_arrangement: "omc_remits",
    liability_account_id: ACCOUNT_LIABILITY,
    clearing_account_id: ACCOUNT_CLEARING,
    supplier_cost_treatment: "expense",
    recoverable_classification: "non_recoverable",
    revenue_cost_treatment: "cost",
    source_sale_recorded: false,
    revenue_treatment: "full_sale",
    sales_amount_basis: "tax_inclusive",
    revenue_account_id: ACCOUNT_REVENUE,
    adjustment_debit_account_id: ACCOUNT_ADJUST,
    source_journal_reference: null,
    purchase_evidence_reference: null,
    ...overrides,
  }
}

function makeApplicability(overrides: Partial<LevyApplicabilityView> = {}): LevyApplicabilityView {
  return {
    id: "applicability-1",
    business_id: null,
    product_id: PRODUCT_PETROL,
    component_id: COMP_SPT,
    effective_start_date: "2026-01-01",
    effective_end_date: "2026-12-31",
    applicability: "required",
    legal_position: "confirmed",
    status: "approved",
    ...overrides,
  }
}

function makeConfig(opts: {
  rules?: RuleView[]
  liabilities?: LiabilityConfigView[]
  policies?: PolicyView[]
  applicability?: LevyApplicabilityView[]
  windows?: Array<{ id: string; window_code: string; start_date: string; end_date: string; applicability: string; superseded_by_window_id: string | null }>
  components?: ComponentCatalogueView[]
}): CalculationConfiguration {
  const components = opts.components ?? COMPONENTS
  const rulesByProduct = new Map<string, RuleView[]>()
  for (const rule of opts.rules ?? []) {
    const list = rulesByProduct.get(rule.product_id) ?? []
    list.push(rule)
    rulesByProduct.set(rule.product_id, list)
  }

  // Existing tests predate the applicability register. Derive a required
  // applicability row from any configured rule/liability/policy so those
  // fixtures keep their original scope. New tests can pass explicit rows.
  const applicability =
    opts.applicability ??
    (() => {
      const rows: LevyApplicabilityView[] = []
      const seen = new Set<string>()
      for (const row of [
        ...(opts.rules ?? []),
        ...(opts.liabilities ?? []),
        ...(opts.policies ?? []),
      ]) {
        const key = `${row.product_id}|${row.component_id}`
        if (seen.has(key)) continue
        seen.add(key)
        rows.push(makeApplicability({ product_id: row.product_id, component_id: row.component_id }))
      }
      return rows
    })()

  const applicabilityByProduct = new Map<string, LevyApplicabilityView[]>()
  for (const row of applicability) {
    const list = applicabilityByProduct.get(row.product_id) ?? []
    list.push(row)
    applicabilityByProduct.set(row.product_id, list)
  }

  return {
    components,
    componentsById: new Map(components.map((component) => [component.id, component])),
    applicabilityByProduct,
    rulesByProduct,
    liabilityConfigs: opts.liabilities ?? [],
    policies: opts.policies ?? [],
    accountsById: new Map([
      [ACCOUNT_LIABILITY, { id: ACCOUNT_LIABILITY, code: "2250", name: "Petroleum Tax Liability" }],
      [ACCOUNT_CLEARING, { id: ACCOUNT_CLEARING, code: "1300", name: "Petroleum Clearing" }],
      [ACCOUNT_REVENUE, { id: ACCOUNT_REVENUE, code: "4100", name: "Fuel Sales Revenue" }],
      [ACCOUNT_ADJUST, { id: ACCOUNT_ADJUST, code: "4105", name: "Revenue Adjustment" }],
    ]),
    windowsById: new Map((opts.windows ?? []).map((window) => [window.id, window])),
  }
}

function makeBatch(overrides: Partial<CalculationBatchView> & { lines?: CalculationBatchView["lines"] } = {}): CalculationBatchView {
  const lines =
    overrides.lines ??
    [
      {
        id: "line-1",
        line_no: 1,
        product_id: PRODUCT_PETROL,
        product_code: "PETROL",
        product_name: "Petrol",
        unit: "litres",
        quantity: "1000.000000",
        gross_sales: "1200.00",
        discounts: "50.00",
        refunds: "0.00",
        net_sales: "1150.00",
        transaction_classification: "sale",
        component_amounts: null,
      },
    ]
  return {
    id: "batch-1",
    business_id: "business-a",
    business_date: "2026-06-15",
    source_system: "omc_system",
    external_batch_id: "OMC-1",
    external_version: 1,
    currency_code: "GHS",
    status: "accepted",
    correction_of_batch_id: null,
    superseded_by_batch_id: null,
    npa_pricing_window_id: null,
    ...overrides,
    lines,
  }
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe("rule selection and effective dates", () => {
  it("selects the approved rule effective on the business date (historical accuracy)", () => {
    const rules = [
      makeRule({ id: "rule-jan", version: 1, effective_start_date: "2026-01-01", effective_end_date: "2026-01-31", fixed_amount: "0.10" }),
      makeRule({ id: "rule-feb", version: 2, effective_start_date: "2026-02-01", effective_end_date: "2026-02-28", fixed_amount: "0.20" }),
    ]
    const january = selectApplicableRule(rules, COMP_SPT, PRODUCT_PETROL, "2026-01-15")
    const february = selectApplicableRule(rules, COMP_SPT, PRODUCT_PETROL, "2026-02-15")
    const march = selectApplicableRule(rules, COMP_SPT, PRODUCT_PETROL, "2026-03-15")
    expect(january.rule?.id).toBe("rule-jan")
    expect(february.rule?.id).toBe("rule-feb")
    expect(march.rule).toBeNull()
    expect(march.reason).toMatch(/no approved rule/)
  })

  it("never selects draft, pending or superseded rules", () => {
    for (const status of ["draft", "pending_review", "superseded"]) {
      const selection = selectApplicableRule(
        [makeRule({ id: `rule-${status}`, status })],
        COMP_SPT,
        PRODUCT_PETROL,
        "2026-06-15"
      )
      expect(selection.rule).toBeNull()
    }
  })

  it("prefers an approved override over the base rule (single applicable rule — no double counting)", () => {
    const rules = [
      makeRule({ id: "rule-base", fixed_amount: "0.18" }),
      makeRule({
        id: "rule-override",
        version: 2,
        fixed_amount: "0.10",
        override_of_rule_id: "rule-base",
        override_kind: "temporary_override",
      }),
    ]
    const selection = selectApplicableRule(rules, COMP_SPT, PRODUCT_PETROL, "2026-06-15")
    expect(selection.rule?.id).toBe("rule-override")
    expect(selection.baseRule?.id).toBe("rule-base")
  })
})

describe("liability and policy resolution", () => {
  it("requires an approved, legally confirmed liability configuration", () => {
    expect(selectLiabilityConfig([makeLiability()], COMP_SPT, PRODUCT_PETROL, "2026-06-15").config).not.toBeNull()
    expect(
      selectLiabilityConfig(
        [makeLiability({ status: "pending_review", legal_position: "legal_confirmation_required" })],
        COMP_SPT,
        PRODUCT_PETROL,
        "2026-06-15"
      ).unconfirmed
    ).toBe(true)
    expect(selectLiabilityConfig([], COMP_SPT, PRODUCT_PETROL, "2026-06-15").config).toBeNull()
  })

  it("requires an approved tenant policy for the accounting mapping", () => {
    expect(selectPolicy([makePolicy()], COMP_SPT, PRODUCT_PETROL, "2026-06-15")?.id).toBe("policy-1")
    expect(selectPolicy([makePolicy({ status: "draft" })], COMP_SPT, PRODUCT_PETROL, "2026-06-15")).toBeNull()
  })
})

describe("historical window resolution", () => {
  const window = {
    id: "window-1",
    window_code: "2026-06-A",
    start_date: "2026-06-01",
    end_date: "2026-06-15",
    applicability: "all_products",
    superseded_by_window_id: null,
  }

  it("resolves the current window for dates in range", () => {
    const result = resolveHistoricalWindow(new Map([[window.id, window]]), window.id, "2026-06-10")
    expect(result.window?.id).toBe("window-1")
    expect(result.superseded).toBe(false)
  })

  it("accepts a legitimately superseded historical window for late submissions", () => {
    const superseded = { ...window, superseded_by_window_id: "window-2" }
    const result = resolveHistoricalWindow(new Map([[superseded.id, superseded]]), superseded.id, "2026-06-10")
    expect(result.window?.id).toBe("window-1")
    expect(result.superseded).toBe(true)
  })

  it("does not apply a window outside its dates (general or product-specific alike)", () => {
    const specific = { ...window, applicability: "specific_products" }
    expect(resolveHistoricalWindow(new Map([[specific.id, specific]]), specific.id, "2026-07-01").window).toBeNull()
  })
})

describe("calculated amounts (synthetic configuration)", () => {
  it("calculates a fixed amount per litre", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({ rules: [makeRule({ id: "rule-1" })], liabilities: [makeLiability()], policies: [makePolicy()] })
    )
    const component = result.lines[0].components[0]
    expect(component.calculated_amount).toBe("180.00")
    expect(component.status).toBe("ready")
    expect(component.rule?.version).toBe(1)
    expect(component.liability?.remitting_party).toBe("omc")
    expect(result.status).toBe("ready")
  })

  it("calculates a fixed amount per kilogram for LPG", () => {
    const line = {
      ...makeBatch().lines[0],
      product_id: PRODUCT_LPG,
      product_code: "LPG",
      unit: "kilograms",
      quantity: "200.500000",
    }
    const result = calculateBatchComponents(
      makeBatch({ lines: [line] }),
      makeConfig({
        rules: [makeRule({ id: "rule-lpg", product_id: PRODUCT_LPG, basis_unit: "kilograms", fixed_amount: "0.25" })],
        liabilities: [makeLiability({ product_id: PRODUCT_LPG })],
        policies: [makePolicy({ product_id: PRODUCT_LPG })],
      })
    )
    expect(result.lines[0].components[0].calculated_amount).toBe("50.13")
  })

  it("calculates a percentage of the explicitly configured basis", () => {
    const percentageRule = makeRule({
      id: "rule-pct",
      calculation_basis: "percentage",
      basis_unit: null,
      fixed_amount: null,
      rate_percent: "2.5",
      percentage_base: "net_sales",
    })
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({ rules: [percentageRule], liabilities: [makeLiability()], policies: [makePolicy()] })
    )
    const component = result.lines[0].components[0]
    expect(component.calculated_amount).toBe("28.75") // 2.5% of 1150.00
    expect(component.basis_amount).toBe("1150.00")

    const grossBasis = calculateBatchComponents(
      makeBatch(),
      makeConfig({
        rules: [{ ...percentageRule, percentage_base: "gross_sales" }],
        liabilities: [makeLiability()],
        policies: [makePolicy()],
      })
    )
    expect(grossBasis.lines[0].components[0].calculated_amount).toBe("30.00")
  })

  it("blocks when the percentage basis is missing — no basis is assumed", () => {
    const percentageRule = makeRule({
      id: "rule-pct",
      calculation_basis: "percentage",
      basis_unit: null,
      fixed_amount: null,
      rate_percent: "2.5",
      percentage_base: null,
    })
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({ rules: [percentageRule], liabilities: [makeLiability()], policies: [makePolicy()] })
    )
    expect(result.lines[0].components[0].calculated_amount).toBeNull()
    expect(result.lines[0].components[0].status).toBe("configuration_missing")
  })

  it("blocks a rule whose unit does not match the product unit (no conversion)", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({
        rules: [makeRule({ id: "rule-1", basis_unit: "kilograms" })],
        liabilities: [makeLiability()],
        policies: [makePolicy()],
      })
    )
    expect(result.lines[0].components[0].calculated_amount).toBeNull()
    expect(result.lines[0].components[0].issues.join(" ")).toMatch(/never converted/)
  })

  it("handles approved suspensions as a zero amount for the period", () => {
    const rules = [
      makeRule({ id: "rule-base" }),
      makeRule({ id: "rule-suspension", version: 2, override_of_rule_id: "rule-base", override_kind: "suspension" }),
    ]
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({ rules, liabilities: [makeLiability()], policies: [makePolicy()] })
    )
    expect(result.lines[0].components[0].calculated_amount).toBe("0.00")
    expect(result.lines[0].components[0].issues.join(" ")).toMatch(/suspended/)
  })
})

describe("blocked calculations (missing/unapproved/expired/legal)", () => {
  it("returns configuration_missing with no amount when no approved rule applies", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({ liabilities: [makeLiability()], policies: [makePolicy()] })
    )
    expect(result.lines[0].components).toHaveLength(1)
    expect(result.lines[0].components[0]).toMatchObject({
      component_code: "SPT",
      calculated_amount: null,
      status: "configuration_missing",
    })
    expect(result.status).toBe("configuration_missing")
  })

  it("blocks when the approved rule is not effective on the business date (expired)", () => {
    const lineWithReported = {
      ...makeBatch().lines[0],
      component_amounts: [{ component_code: "SPT", amount: "180.00" }],
    }
    const result = calculateBatchComponents(
      makeBatch({ business_date: "2027-06-15", lines: [lineWithReported] }),
      makeConfig({ rules: [makeRule({ id: "rule-1" })], liabilities: [makeLiability()], policies: [makePolicy()] })
    )
    expect(result.lines[0].components[0].calculated_amount).toBeNull()
    expect(result.lines[0].components[0].reported_amount).toBe("180.00")
    expect(result.status).toBe("configuration_missing")
  })

  it("blocks the component when the legal position is unconfirmed", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({
        rules: [makeRule({ id: "rule-1" })],
        liabilities: [makeLiability({ status: "pending_review", legal_position: "legal_confirmation_required" })],
        policies: [makePolicy()],
      })
    )
    const component = result.lines[0].components[0]
    expect(component.calculated_amount).toBeNull()
    expect(component.status).toBe("legal_confirmation_required")
    expect(result.status).toBe("legal_confirmation_required")
    expect(result.journal_preview.credit_total).toBe("0.00")
  })

  it("blocks when the liability configuration is missing entirely", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({ rules: [makeRule({ id: "rule-1" })], liabilities: [], policies: [makePolicy()] })
    )
    expect(result.lines[0].components[0].calculated_amount).toBeNull()
    expect(result.lines[0].components[0].status).toBe("configuration_missing")
  })

  it("blocks when the rule itself is flagged for legal confirmation", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({
        rules: [makeRule({ id: "rule-1", legal_confirmation_required: true })],
        liabilities: [makeLiability()],
        policies: [makePolicy()],
      })
    )
    expect(result.lines[0].components[0].calculated_amount).toBeNull()
  })
})

describe("OMC vs BIDEC liability treatment", () => {
  it("creates an OMC liability preview only when the OMC remits", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({ rules: [makeRule({ id: "rule-1" })], liabilities: [makeLiability()], policies: [makePolicy()] })
    )
    expect(result.lines[0].components[0].treatment).toBe("omc_remits_liability")
    expect(result.journal_preview.status).toBe("ready")
    expect(result.journal_preview.balanced).toBe(true)
    expect(result.omc_remittable_total).toBe("180.00")
  })

  it("does not create an OMC government liability when BIDEC remits", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({
        rules: [makeRule({ id: "rule-1", component_id: COMP_BIDEC_LEVY })],
        liabilities: [makeLiability({ component_id: COMP_BIDEC_LEVY, remitting_party: "bidec" })],
        policies: [
          makePolicy({
            component_id: COMP_BIDEC_LEVY,
            remitting_arrangement: "bidec_remits",
            liability_account_id: null,
            purchase_evidence_reference: "PURCHASE-INV-0001",
          }),
        ],
      })
    )
    const component = result.lines[0].components[0]
    expect(component.treatment).toBe("supplier_borne_bidec")
    expect(component.calculated_amount).toBe("180.00")
    // No petroleum liability credit line is ever produced for BIDEC-remits.
    expect(
      result.journal_preview.lines.filter((line) => line.account_id === ACCOUNT_LIABILITY)
    ).toHaveLength(0)
    expect(result.omc_remittable_total).toBeNull()
    expect(result.journal_preview.treatments[0].description).toMatch(/Supplier-borne/)
  })

  it("treats margins as non-tax components (never a government liability)", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({
        rules: [makeRule({ id: "rule-margin", component_id: COMP_MARGIN, fixed_amount: "0.05" })],
        policies: [makePolicy({ component_id: COMP_MARGIN, liability_account_id: null })],
      })
    )
    const component = result.lines[0].components[0]
    expect(component.classification).toBe("commercial_margin")
    expect(component.treatment).toBe("non_tax_margin")
    expect(component.calculated_amount).toBe("50.00")
    expect(
      result.journal_preview.lines.filter((line) => line.account_id === ACCOUNT_LIABILITY)
    ).toHaveLength(0)
  })

  it("prevents duplicate liability for the same component (base + override yields one result)", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({
        rules: [
          makeRule({ id: "rule-base", fixed_amount: "0.18" }),
          makeRule({ id: "rule-override", version: 2, fixed_amount: "0.10", override_of_rule_id: "rule-base", override_kind: "temporary_override" }),
        ],
        liabilities: [makeLiability()],
        policies: [makePolicy()],
      })
    )
    expect(result.lines[0].components).toHaveLength(1)
    expect(result.lines[0].components[0].calculated_amount).toBe("100.00")
    const liabilityCredits = result.journal_preview.lines.filter(
      (line) => line.account_id === ACCOUNT_LIABILITY
    )
    expect(liabilityCredits).toHaveLength(1)
    expect(liabilityCredits[0].amount).toBe("100.00")
  })
})

describe("discrepancies, refunds and corrections", () => {
  it("detects source-reported versus calculated differences", () => {
    const reportedLine = {
      ...makeBatch().lines[0],
      component_amounts: [{ component_code: "SPT", amount: "170.00" }],
    }
    const result = calculateBatchComponents(
      makeBatch({ lines: [reportedLine] }),
      makeConfig({ rules: [makeRule({ id: "rule-1" })], liabilities: [makeLiability()], policies: [makePolicy()] })
    )
    const component = result.lines[0].components[0]
    expect(component.calculated_amount).toBe("180.00")
    expect(component.reported_amount).toBe("170.00")
    expect(component.difference).toBe("10.00")
    expect(component.status).toBe("discrepancy")
    expect(result.status).toBe("discrepancy")
  })

  it("preserves refunds as negative amounts", () => {
    const refundLine = {
      ...makeBatch().lines[0],
      quantity: "-100.000000",
      gross_sales: "-120.00",
      net_sales: "-120.00",
      transaction_classification: "refund",
    }
    const result = calculateBatchComponents(
      makeBatch({ lines: [refundLine] }),
      makeConfig({ rules: [makeRule({ id: "rule-1" })], liabilities: [makeLiability()], policies: [makePolicy()] })
    )
    expect(result.lines[0].components[0].calculated_amount).toBe("-18.00")
    expect(result.journal_preview.status).toBe("incomplete")
    expect(result.journal_preview.missing.join(" ")).toMatch(/negative/)
  })

  it("flags superseded source batches for exclusion from current totals", () => {
    const result = calculateBatchComponents(
      makeBatch({ status: "superseded", superseded_by_batch_id: "batch-2" }),
      makeConfig({ rules: [makeRule({ id: "rule-1" })], liabilities: [makeLiability()], policies: [makePolicy()] })
    )
    expect(result.issues.join(" ")).toMatch(/superseded by a correction/)
    expect(result.status).toBe("ready") // historical preview still available
  })

  it("notes corrections and remains traceable to the original", () => {
    const result = calculateBatchComponents(
      makeBatch({ correction_of_batch_id: "batch-0" }),
      makeConfig({ rules: [makeRule({ id: "rule-1" })], liabilities: [makeLiability()], policies: [makePolicy()] })
    )
    expect(result.issues.join(" ")).toMatch(/Source correction of batch batch-0/)
  })
})


describe("journal preview — arrangement-aware accounting", () => {
  function previewOf(configurable: Parameters<typeof makeConfig>[0]) {
    return calculateBatchComponents(makeBatch(), makeConfig(configurable)).journal_preview
  }

  it("1. full-sale preview (unrecorded, tax-inclusive): revenue, receipts and liability balance", () => {
    const preview = previewOf({
      rules: [makeRule({ id: "rule-1" })],
      liabilities: [makeLiability()],
      policies: [makePolicy()],
    })
    expect(preview.preview_kind).toBe("complete_sale")
    expect(preview.status).toBe("ready")
    expect(preview.balanced).toBe(true)
    expect(preview.postable).toBe(false)
    expect(preview.basis.source_sale_recorded).toBe(false)
    expect(preview.basis.sales_amount_basis).toBe("tax_inclusive")
    // DR receipts 1150.00 (tax-inclusive) / CR revenue 970.00 / CR liability 180.00
    expect(preview.debit_total).toBe("1150.00")
    expect(preview.credit_total).toBe("1150.00")
    expect(preview.lines.find((line) => line.account_id === ACCOUNT_CLEARING)?.side).toBe("debit")
    expect(preview.lines.find((line) => line.account_id === ACCOUNT_REVENUE)?.amount).toBe("970.00")
    expect(preview.lines.find((line) => line.account_id === ACCOUNT_LIABILITY)?.amount).toBe("180.00")
    expect(preview.notes.join(" ")).toMatch(/Full-sale preview/)
  })

  it("2. full-sale preview (tax-exclusive): the tax is added to receipts", () => {
    const preview = previewOf({
      rules: [makeRule({ id: "rule-1" })],
      liabilities: [makeLiability()],
      policies: [makePolicy({ sales_amount_basis: "tax_exclusive" })],
    })
    expect(preview.preview_kind).toBe("complete_sale")
    expect(preview.balanced).toBe(true)
    expect(preview.debit_total).toBe("1330.00") // 1150 net + 180 tax
    expect(preview.lines.find((line) => line.account_id === ACCOUNT_REVENUE)?.amount).toBe("1150.00")
    expect(preview.lines.find((line) => line.account_id === ACCOUNT_LIABILITY)?.amount).toBe("180.00")
  })

  it("3. adjustment-only preview for an already-recorded sale (no revenue/cash duplication)", () => {
    const preview = previewOf({
      rules: [makeRule({ id: "rule-1" })],
      liabilities: [makeLiability()],
      policies: [
        makePolicy({
          source_sale_recorded: true,
          revenue_treatment: "adjustment_only",
          source_journal_reference: "JE-2026-00042",
        }),
      ],
    })
    expect(preview.preview_kind).toBe("adjustment")
    expect(preview.status).toBe("adjustment")
    expect(preview.balanced).toBe(true)
    expect(preview.basis.source_sale_recorded).toBe(true)
    expect(preview.basis.source_journal_reference).toBe("JE-2026-00042")
    // Only the adjustment: DR adjustment, CR liability. The mapped clearing
    // and revenue accounts must NOT appear.
    expect(preview.lines.some((line) => line.account_id === ACCOUNT_CLEARING)).toBe(false)
    expect(preview.lines.some((line) => line.account_id === ACCOUNT_REVENUE)).toBe(false)
    expect(preview.lines.find((line) => line.account_id === ACCOUNT_ADJUST)?.amount).toBe("180.00")
    expect(preview.lines.find((line) => line.account_id === ACCOUNT_LIABILITY)?.amount).toBe("180.00")
    expect(preview.debit_total).toBe("180.00")
    expect(preview.credit_total).toBe("180.00")
    expect(preview.notes.join(" ")).toMatch(/Adjustment-only preview/)
  })

  it("4. recorded sale without a source reference is incomplete (duplicate-risk guard)", () => {
    const preview = previewOf({
      rules: [makeRule({ id: "rule-1" })],
      liabilities: [makeLiability()],
      policies: [
        makePolicy({
          source_sale_recorded: true,
          revenue_treatment: "adjustment_only",
          source_journal_reference: null,
        }),
      ],
    })
    expect(preview.status).toBe("incomplete")
    expect(preview.missing.join(" ")).toMatch(/Source journal\/transaction reference missing/)
    expect(preview.lines).toHaveLength(0)
  })

  it("5. supplier-borne charge: requires purchase evidence and never creates a liability", () => {
    const withoutEvidence = previewOf({
      rules: [makeRule({ id: "rule-1", component_id: COMP_BIDEC_LEVY })],
      liabilities: [makeLiability({ component_id: COMP_BIDEC_LEVY, remitting_party: "bidec" })],
      policies: [
        makePolicy({
          component_id: COMP_BIDEC_LEVY,
          remitting_arrangement: "bidec_remits",
          source_sale_recorded: true,
          revenue_treatment: "adjustment_only",
          source_journal_reference: "JE-1",
          supplier_cost_treatment: "inventory_cost",
          purchase_evidence_reference: null,
        }),
      ],
    })
    expect(withoutEvidence.status).toBe("incomplete")
    expect(withoutEvidence.missing.join(" ")).toMatch(/Purchase evidence reference missing/)
    expect(withoutEvidence.lines).toHaveLength(0)

    const withEvidence = previewOf({
      rules: [makeRule({ id: "rule-1", component_id: COMP_BIDEC_LEVY })],
      liabilities: [makeLiability({ component_id: COMP_BIDEC_LEVY, remitting_party: "bidec" })],
      policies: [
        makePolicy({
          component_id: COMP_BIDEC_LEVY,
          remitting_arrangement: "bidec_remits",
          source_sale_recorded: true,
          revenue_treatment: "adjustment_only",
          source_journal_reference: "JE-1",
          supplier_cost_treatment: "inventory_cost",
          purchase_evidence_reference: "PURCHASE-INV-77",
        }),
      ],
    })
    expect(withEvidence.preview_kind).toBe("no_entry_required")
    expect(withEvidence.lines).toHaveLength(0)
    expect(withEvidence.treatments[0].description).toMatch(/purchase evidence: PURCHASE-INV-77/)
  })

  it("6. different tenants' approved policies drive different GL mappings", () => {
    const tenantA = previewOf({
      rules: [makeRule({ id: "rule-1" })],
      liabilities: [makeLiability()],
      policies: [makePolicy({ liability_account_id: ACCOUNT_LIABILITY })],
    })
    const tenantB = previewOf({
      rules: [makeRule({ id: "rule-1" })],
      liabilities: [makeLiability()],
      policies: [makePolicy({ liability_account_id: ACCOUNT_ADJUST })],
    })
    expect(
      tenantA.lines.find((line) => line.side === "credit" && line.amount === "180.00")?.account_id
    ).toBe(ACCOUNT_LIABILITY)
    expect(
      tenantB.lines.find((line) => line.side === "credit" && line.amount === "180.00")?.account_id
    ).toBe(ACCOUNT_ADJUST)
  })

  it("7. missing or unapproved configuration blocks the preview", () => {
    const noPolicy = previewOf({
      rules: [makeRule({ id: "rule-1" })],
      liabilities: [makeLiability()],
      policies: [],
    })
    expect(noPolicy.status).toBe("incomplete")
    expect(noPolicy.missing.join(" ")).toMatch(/policy missing/)

    const missingRevenue = previewOf({
      rules: [makeRule({ id: "rule-1" })],
      liabilities: [makeLiability()],
      policies: [makePolicy({ revenue_account_id: null })],
    })
    expect(missingRevenue.status).toBe("incomplete")
    expect(missingRevenue.missing.join(" ")).toMatch(/Revenue account mapping missing/)
    expect(missingRevenue.lines).toHaveLength(0)

    const missingLiability = previewOf({
      rules: [makeRule({ id: "rule-1" })],
      liabilities: [makeLiability()],
      policies: [makePolicy({ liability_account_id: null })],
    })
    expect(missingLiability.status).toBe("incomplete")
    expect(missingLiability.missing.join(" ")).toMatch(/Liability account mapping missing/)
  })

  it("8. a balanced preview is never automatically complete or postable", () => {
    // No lines and a zero debit/credit total is trivially 'balanced', but the
    // missing purchase evidence keeps the preview incomplete and non-postable.
    const preview = previewOf({
      rules: [makeRule({ id: "rule-1", component_id: COMP_BIDEC_LEVY })],
      liabilities: [makeLiability({ component_id: COMP_BIDEC_LEVY, remitting_party: "bidec" })],
      policies: [
        makePolicy({
          component_id: COMP_BIDEC_LEVY,
          source_sale_recorded: true,
          revenue_treatment: "adjustment_only",
          source_journal_reference: "JE-1",
          supplier_cost_treatment: "inventory_cost",
          purchase_evidence_reference: null,
        }),
      ],
    })
    expect(preview.balanced).toBe(true)
    expect(preview.status).toBe("incomplete")
    expect(preview.postable).toBe(false)
  })

  it("9. net-negative refunds require review and fabricate no entry", () => {
    const refundLine = {
      ...makeBatch().lines[0],
      quantity: "-100.000000",
      gross_sales: "-120.00",
      net_sales: "-120.00",
      transaction_classification: "refund",
    }
    const result = calculateBatchComponents(
      makeBatch({ lines: [refundLine] }),
      makeConfig({
        rules: [makeRule({ id: "rule-1" })],
        liabilities: [makeLiability()],
        policies: [makePolicy()],
      })
    )
    expect(result.journal_preview.status).toBe("incomplete")
    expect(result.journal_preview.lines).toHaveLength(0)
    expect(result.journal_preview.missing.join(" ")).toMatch(/negative/)
  })

  it("10. conflicting approved policies across components block the arrangement", () => {
    const preview = previewOf({
      rules: [
        makeRule({ id: "rule-spt", component_id: COMP_SPT }),
        makeRule({ id: "rule-margin", component_id: COMP_MARGIN, fixed_amount: "0.05" }),
      ],
      liabilities: [makeLiability()],
      policies: [
        makePolicy({ component_id: COMP_SPT }),
        makePolicy({
          id: "policy-2",
          component_id: COMP_MARGIN,
          source_sale_recorded: true,
          revenue_treatment: "adjustment_only",
          source_journal_reference: "JE-9",
        }),
      ],
    })
    expect(preview.status).toBe("incomplete")
    expect(preview.missing.join(" ")).toMatch(/disagree on the accounting basis/)
    expect(preview.lines).toHaveLength(0)
  })

  it("11. no-entry-required when a recorded sale has no OMC liability", () => {
    const preview = previewOf({
      rules: [makeRule({ id: "rule-1", component_id: COMP_BIDEC_LEVY })],
      liabilities: [makeLiability({ component_id: COMP_BIDEC_LEVY, remitting_party: "bidec" })],
      policies: [
        makePolicy({
          component_id: COMP_BIDEC_LEVY,
          source_sale_recorded: true,
          revenue_treatment: "adjustment_only",
          source_journal_reference: "JE-1",
          supplier_cost_treatment: "not_applicable",
          purchase_evidence_reference: null,
        }),
      ],
    })
    expect(preview.preview_kind).toBe("no_entry_required")
    expect(preview.status).toBe("no_entry_required")
    expect(preview.balanced).toBe(true)
    expect(preview.lines).toHaveLength(0)
    expect(preview.notes.join(" ")).toMatch(/already recorded/)
  })

  it("12. preview output is pure data (no persistence, no posting)", () => {
    const preview = previewOf({
      rules: [makeRule({ id: "rule-1" })],
      liabilities: [makeLiability()],
      policies: [makePolicy()],
    })
    expect(Object.keys(preview).sort()).toEqual(
      [
        "balanced",
        "basis",
        "credit_total",
        "debit_total",
        "lines",
        "missing",
        "notes",
        "postable",
        "preview_kind",
        "status",
        "treatments",
      ].sort()
    )
    expect(preview.postable).toBe(false)
  })
})

describe("Stage 11 Fix 01 - mandatory levy completeness", () => {
  it("blocks a required levy when no approved rule exists", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({ applicability: [makeApplicability()] })
    )
    const spt = result.lines[0].components.find((component) => component.component_code === "SPT")
    expect(result.status).toBe("configuration_missing")
    expect(result.omc_remittable_total).toBeNull()
    expect(spt).toMatchObject({
      component_code: "SPT",
      calculated_amount: null,
      status: "configuration_missing",
    })
    expect(spt?.issues.join(" ")).toMatch(/SPT is required/)
    expect(spt?.issues.join(" ")).toMatch(/no approved rule/)
  })

  it("blocks a source-reported levy when no applicability is configured", () => {
    const batch = makeBatch()
    batch.lines[0].component_amounts = [{ component_code: "SPT", amount: "180.00" }]
    const result = calculateBatchComponents(batch, makeConfig({ applicability: [] }))
    expect(result.status).toBe("configuration_missing")
    const spt = result.lines[0].components.find((component) => component.component_code === "SPT")
    expect(spt).toMatchObject({ calculated_amount: null, status: "configuration_missing" })
    expect(spt?.issues.join(" ")).toMatch(/no approved levy applicability/)
  })

  it("blocks an unverified applicability instead of treating it as exempt", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({
        applicability: [
          makeApplicability({
            applicability: "unverified",
            legal_position: "legal_confirmation_required",
          }),
        ],
        rules: [makeRule({ id: "rule-1" })],
      })
    )
    const spt = result.lines[0].components.find((component) => component.component_code === "SPT")
    expect(result.status).toBe("legal_confirmation_required")
    expect(spt).toMatchObject({ calculated_amount: null, status: "legal_confirmation_required" })
    expect(spt?.issues.join(" ")).toMatch(/unverified/)
  })

  it("allows a legally not-applicable levy without a false missing-rate error", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({
        applicability: [makeApplicability({ applicability: "not_applicable" })],
        rules: [makeRule({ id: "rule-1" })],
      })
    )
    expect(result.status).toBe("ready")
    expect(result.lines[0].components).toHaveLength(0)
  })

  it("surfaces a source-reported amount for a legally not-applicable levy", () => {
    const batch = makeBatch()
    batch.lines[0].component_amounts = [{ component_code: "SPT", amount: "180.00" }]
    const result = calculateBatchComponents(
      batch,
      makeConfig({
        applicability: [makeApplicability({ applicability: "not_applicable" })],
      })
    )
    expect(result.status).toBe("discrepancy")
    expect(result.lines[0].components).toHaveLength(1)
    expect(result.lines[0].components[0]).toMatchObject({
      component_code: "SPT",
      calculated_amount: null,
      reported_amount: "180.00",
      status: "discrepancy",
    })
    expect(result.lines[0].components[0].issues.join(" ")).toMatch(/legally not applicable/)
  })

  it("does not fall back to an expired rule", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({
        applicability: [makeApplicability()],
        rules: [
          makeRule({
            id: "expired",
            effective_start_date: "2025-01-01",
            effective_end_date: "2025-12-31",
          }),
        ],
      })
    )
    expect(result.status).toBe("configuration_missing")
    expect(result.lines[0].components[0].calculated_amount).toBeNull()
  })

  it("does not apply an unapproved rule", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({
        applicability: [makeApplicability()],
        rules: [makeRule({ id: "draft", status: "draft" })],
      })
    )
    expect(result.status).toBe("configuration_missing")
    expect(result.lines[0].components[0].calculated_amount).toBeNull()
  })

  it("treats applicability boundaries as inclusive and blocks outside them", () => {
    const start = "2026-01-01"
    const end = "2026-01-31"
    const config = makeConfig({
      applicability: [makeApplicability({ effective_start_date: start, effective_end_date: end })],
      rules: [
        makeRule({
          id: "rule-jan",
          effective_start_date: start,
          effective_end_date: end,
        }),
      ],
      liabilities: [makeLiability({ effective_start_date: start, effective_end_date: end })],
      policies: [makePolicy({ effective_start_date: start, effective_end_date: end })],
    })
    const inside = calculateBatchComponents(makeBatch({ business_date: end }), config)
    const outside = calculateBatchComponents(makeBatch({ business_date: "2026-02-01" }), config)
    expect(inside.status).toBe("ready")
    expect(outside.status).toBe("configuration_missing")
  })

  it("is deterministic across repeated calculations", () => {
    const config = makeConfig({
      applicability: [makeApplicability()],
      rules: [makeRule({ id: "rule-1" })],
      liabilities: [makeLiability()],
      policies: [makePolicy()],
    })
    const first = calculateBatchComponents(makeBatch(), config)
    const second = calculateBatchComponents(makeBatch(), config)
    expect(second).toEqual(first)
  })

  it("blocks a statutory levy that has an approved rule but no applicability decision", () => {
    const newLevy: ComponentCatalogueView = {
      id: "comp-new-levy",
      code: "NEW-LEVY",
      name: "New statutory levy (synthetic)",
      classification: "statutory_levy",
    }
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({
        components: [...COMPONENTS, newLevy],
        applicability: [makeApplicability()],
        rules: [
          makeRule({ id: "rule-spt" }),
          makeRule({ id: "rule-new", component_id: "comp-new-levy", fixed_amount: "0.10" }),
        ],
        liabilities: [makeLiability()],
        policies: [makePolicy()],
      })
    )
    expect(result.status).toBe("configuration_missing")
    const added = result.lines[0].components.find((component) => component.component_code === "NEW-LEVY")
    expect(added).toMatchObject({
      component_code: "NEW-LEVY",
      calculated_amount: null,
      status: "configuration_missing",
    })
    expect(added?.issues.join(" ")).toMatch(/no approved applicability decision/)
  })

  it("blocks a date gap between applicability periods", () => {
    const config = makeConfig({
      applicability: [
        makeApplicability({
          id: "app-jan",
          effective_start_date: "2026-01-01",
          effective_end_date: "2026-01-31",
        }),
        makeApplicability({
          id: "app-mar",
          effective_start_date: "2026-03-01",
          effective_end_date: "2026-12-31",
        }),
      ],
      rules: [
        makeRule({
          id: "rule-1",
          effective_start_date: "2026-01-01",
          effective_end_date: "2026-12-31",
        }),
      ],
      liabilities: [makeLiability()],
      policies: [makePolicy()],
    })
    const result = calculateBatchComponents(makeBatch({ business_date: "2026-02-15" }), config)
    expect(result.status).toBe("configuration_missing")
    expect(result.lines[0].components[0]).toMatchObject({
      component_code: "SPT",
      calculated_amount: null,
      status: "configuration_missing",
    })
    expect(result.lines[0].components[0].issues.join(" ")).toMatch(/no approved applicability decision/)
  })

  it("still calculates a non-statutory component that has no applicability row", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({
        applicability: [makeApplicability()],
        rules: [
          makeRule({ id: "rule-spt" }),
          makeRule({ id: "rule-margin", component_id: COMP_MARGIN, fixed_amount: "0.05" }),
        ],
        liabilities: [makeLiability()],
        policies: [makePolicy()],
      })
    )
    expect(result.status).toBe("ready")
    expect(
      result.lines[0].components.map((component) => component.component_code).sort()
    ).toEqual(["DEALER-MARGIN", "SPT"])
    const margin = result.lines[0].components.find(
      (component) => component.component_code === "DEALER-MARGIN"
    )
    expect(margin?.calculated_amount).toBe("50.00")
  })
})

describe("business-scoped levy selection", () => {
  const BUSINESS_A = "business-a"
  const BUSINESS_B = "business-b"

  it("prefers a business rate over the platform baseline", () => {
    const rules = [
      makeRule({ id: "baseline", business_id: null, version: 4, fixed_amount: "0.46" }),
      makeRule({ id: "business", business_id: BUSINESS_A, version: 1, fixed_amount: "2.13" }),
    ]
    const selected = selectApplicableRule(rules, COMP_SPT, PRODUCT_PETROL, "2026-06-15")
    expect(selected.rule?.id).toBe("business")
    expect(selected.rule?.business_id).toBe(BUSINESS_A)
  })

  it("keeps the baseline for a business without its own rate", () => {
    const rules = [
      makeRule({ id: "baseline", business_id: null, version: 4, fixed_amount: "0.46" }),
      makeRule({ id: "business-a", business_id: BUSINESS_A, version: 1, fixed_amount: "2.13" }),
    ]
    // The loader only passes the caller's business scope plus the baseline, so
    // BUSINESS_B sees the baseline row and never BUSINESS_A's rate.
    const scopedForB = rules.filter((rule) => rule.business_id === null)
    const selected = selectApplicableRule(scopedForB, COMP_SPT, PRODUCT_PETROL, "2026-06-15")
    expect(selected.rule?.id).toBe("baseline")
  })

  it("prefers a business applicability over the baseline for that component", () => {
    const rows = [
      makeApplicability({ id: "baseline", business_id: null, applicability: "unverified", legal_position: "legal_confirmation_required" }),
      makeApplicability({ id: "business", business_id: BUSINESS_A, applicability: "required" }),
    ]
    const selected = selectApplicableApplicability(rows, PRODUCT_PETROL, "2026-06-15")
    expect(selected).toHaveLength(1)
    expect(selected[0].id).toBe("business")
  })
})
