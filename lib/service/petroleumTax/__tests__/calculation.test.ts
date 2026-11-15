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
  selectApplicableRule,
  selectLiabilityConfig,
  selectPolicy,
} from "../calculation/resolveConfiguration"
import type {
  CalculationBatchView,
  CalculationConfiguration,
  ComponentCatalogueView,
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

const COMPONENTS: ComponentCatalogueView[] = [
  { id: COMP_SPT, code: "SPT", name: "Special Petroleum Tax (synthetic)", classification: "statutory_tax" },
  { id: COMP_BIDEC_LEVY, code: "BIDEC-LEVY", name: "BIDEC Levy (synthetic)", classification: "statutory_levy" },
  { id: COMP_MARGIN, code: "DEALER-MARGIN", name: "Dealer Margin (synthetic)", classification: "commercial_margin" },
]

function makeRule(overrides: Partial<RuleView> & { id: string }): RuleView {
  return {
    version: 1,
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
    ...overrides,
  }
}

function makeConfig(opts: {
  rules?: RuleView[]
  liabilities?: LiabilityConfigView[]
  policies?: PolicyView[]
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
  return {
    components,
    componentsById: new Map(components.map((component) => [component.id, component])),
    rulesByProduct,
    liabilityConfigs: opts.liabilities ?? [],
    policies: opts.policies ?? [],
    accountsById: new Map([
      [ACCOUNT_LIABILITY, { id: ACCOUNT_LIABILITY, code: "2250", name: "Petroleum Tax Liability" }],
      [ACCOUNT_CLEARING, { id: ACCOUNT_CLEARING, code: "1300", name: "Petroleum Clearing" }],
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
    expect(result.lines[0].components).toHaveLength(0)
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
        policies: [makePolicy({ component_id: COMP_BIDEC_LEVY, remitting_arrangement: "bidec_remits" })],
      })
    )
    const component = result.lines[0].components[0]
    expect(component.treatment).toBe("supplier_borne_bidec")
    expect(component.calculated_amount).toBe("180.00")
    expect(result.journal_preview.lines).toHaveLength(0)
    expect(result.journal_preview.status).toBe("no_liability")
    expect(result.journal_preview.treatments[0].description).toMatch(/Supplier-borne/)
    expect(result.omc_remittable_total).toBeNull()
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
    expect(result.journal_preview.status).toBe("no_liability")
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
    expect(result.journal_preview.lines.filter((line) => line.side === "credit")).toHaveLength(1)
    expect(result.journal_preview.credit_total).toBe("100.00")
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

describe("journal preview", () => {
  it("produces a balanced tax-collection preview with tenant GL mappings", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({ rules: [makeRule({ id: "rule-1" })], liabilities: [makeLiability()], policies: [makePolicy()] })
    )
    const preview = result.journal_preview
    expect(preview.status).toBe("ready")
    expect(preview.balanced).toBe(true)
    expect(preview.debit_total).toBe("180.00")
    expect(preview.credit_total).toBe("180.00")
    const debit = preview.lines.find((line) => line.side === "debit")
    const credit = preview.lines.find((line) => line.side === "credit")
    expect(debit?.account_id).toBe(ACCOUNT_CLEARING)
    expect(debit?.account_code).toBe("1300")
    expect(credit?.account_id).toBe(ACCOUNT_LIABILITY)
    expect(credit?.account_code).toBe("2250")
  })

  it("shows missing requirements instead of fabricating a balanced entry", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({
        rules: [makeRule({ id: "rule-1" })],
        liabilities: [makeLiability()],
        policies: [makePolicy({ liability_account_id: null })],
      })
    )
    const preview = result.journal_preview
    expect(preview.status).toBe("incomplete")
    expect(preview.balanced).toBe(false)
    expect(preview.lines).toHaveLength(0)
    expect(preview.missing.join(" ")).toMatch(/Liability account mapping missing/)
  })

  it("reports a no-liability preview when nothing is OMC-remittable", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({
        rules: [makeRule({ id: "rule-1", component_id: COMP_BIDEC_LEVY })],
        liabilities: [makeLiability({ component_id: COMP_BIDEC_LEVY, remitting_party: "bidec" })],
        policies: [makePolicy({ component_id: COMP_BIDEC_LEVY })],
      })
    )
    expect(result.journal_preview.status).toBe("no_liability")
    expect(result.journal_preview.balanced).toBe(true)
    expect(result.journal_preview.lines).toHaveLength(0)
  })

  it("never creates journal records — the preview is pure data", () => {
    const result = calculateBatchComponents(
      makeBatch(),
      makeConfig({ rules: [makeRule({ id: "rule-1" })], liabilities: [makeLiability()], policies: [makePolicy()] })
    )
    // Structure only: a preview object with lines/totals; no persistence API.
    expect(Object.keys(result.journal_preview).sort()).toEqual(
      ["balanced", "credit_total", "debit_total", "lines", "missing", "status", "treatments"].sort()
    )
  })
})
