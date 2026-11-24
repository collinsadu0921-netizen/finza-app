/**
 * Supplier Bill petroleum levy adapter (Stage 13).
 *
 * Uses explicitly synthetic configuration; no official rate is asserted.
 */

import { describe, it, expect } from "@jest/globals"
import { buildPetroleumLevyResult, isPetroleumLevyResolved } from "../petroleumLevy"
import type { CalculationConfiguration } from "@/lib/service/petroleumTax/calculation/resolveConfiguration"
import type {
  ComponentCatalogueView,
  LevyApplicabilityView,
  LiabilityConfigView,
  PolicyView,
  RuleView,
} from "@/lib/service/petroleumTax/calculation/types"

const PRODUCT = { id: "product-ago", code: "AGO", name: "Diesel (synthetic)", unit: "litres" }

const COMPONENTS: ComponentCatalogueView[] = [
  { id: "c-energy", code: "ENERGY_FUND_LEVY", name: "Energy Fund", classification: "statutory_levy" },
  { id: "c-ess", code: "ESSDRL", name: "ESSDRL", classification: "statutory_levy" },
  { id: "c-road", code: "ROAD_FUND_LEVY", name: "Road Fund", classification: "statutory_levy" },
  { id: "c-spt", code: "SPT", name: "SPT", classification: "statutory_tax" },
]

function rule(
  id: string,
  componentId: string,
  fixedAmount: string,
  start: string,
  end: string
): RuleView {
  return {
    id,
    version: 1,
    component_id: componentId,
    product_id: PRODUCT.id,
    calculation_basis: "per_unit_fixed",
    basis_unit: "litres",
    rate_percent: null,
    fixed_amount: fixedAmount,
    percentage_base: null,
    rounding_scale: 2,
    rounding_method: "half_up",
    effective_start_date: start,
    effective_end_date: end,
    override_of_rule_id: null,
    override_kind: null,
    status: "approved",
    source_id: "source-synthetic",
    pricing_window_id: null,
    legal_confirmation_required: false,
    source: {
      id: "source-synthetic",
      issuing_authority: "SYNTHETIC (TEST ONLY)",
      document_title: "Synthetic petroleum notice",
      version_label: "1",
    },
  }
}

function liability(componentId: string): LiabilityConfigView {
  return {
    id: `liab-${componentId}`,
    version: 1,
    component_id: componentId,
    product_id: PRODUCT.id,
    effective_start_date: "2025-01-01",
    effective_end_date: "2026-12-31",
    liable_party: "bidec",
    collecting_party: "bidec",
    remitting_party: "bidec",
    payee_authority: "GRA",
    tax_point: "first_sale",
    legal_position: "confirmed",
    status: "approved",
  }
}

function applicability(
  componentId: string,
  overrides: Partial<LevyApplicabilityView> = {}
): LevyApplicabilityView {
  return {
    id: `app-${componentId}`,
    product_id: PRODUCT.id,
    component_id: componentId,
    effective_start_date: "2025-01-01",
    effective_end_date: "2026-12-31",
    applicability: "required",
    legal_position: "confirmed",
    status: "approved",
    ...overrides,
  }
}

function makeConfig(opts: {
  rates?: { currentEss?: string | null; historicalEss?: string | null }
  applicability?: LevyApplicabilityView[]
  includeEssRule?: boolean
} = {}): CalculationConfiguration {
  const currentEss = opts.rates?.currentEss ?? "1.93"
  const historicalEss = opts.rates?.historicalEss ?? "0.93"
  const includeEssRule = opts.includeEssRule ?? true

  const rules: RuleView[] = [
    rule("r-energy", "c-energy", "0.01", "2025-01-01", "2026-12-31"),
    rule("r-road", "c-road", "0.48", "2025-01-01", "2026-12-31"),
    rule("r-spt", "c-spt", "0.46", "2025-01-01", "2026-12-31"),
  ]
  if (historicalEss != null) {
    rules.push(rule("r-ess-hist", "c-ess", historicalEss, "2025-01-01", "2025-12-31"))
  }
  if (includeEssRule && currentEss != null) {
    rules.push(rule("r-ess-current", "c-ess", currentEss, "2026-01-01", "2026-12-31"))
  }

  const apps =
    opts.applicability ??
    COMPONENTS.map((component) => applicability(component.id))

  return {
    components: COMPONENTS,
    componentsById: new Map(COMPONENTS.map((component) => [component.id, component])),
    applicabilityByProduct: new Map([[PRODUCT.id, apps]]),
    rulesByProduct: new Map([[PRODUCT.id, rules]]),
    liabilityConfigs: COMPONENTS.map((component) => liability(component.id)),
    policies: [] as PolicyView[],
    accountsById: new Map(),
    windowsById: new Map(),
  }
}

function build(config: CalculationConfiguration, overrides: Partial<Parameters<typeof buildPetroleumLevyResult>[0]> = {}) {
  return buildPetroleumLevyResult({
    businessId: "business-1",
    product: PRODUCT,
    quantity: "1000.000000",
    transactionDate: "2026-11-24",
    treatment: "included",
    config,
    ...overrides,
  })
}

describe("supplier bill petroleum levy adapter", () => {
  it("calculates the four applicable levies without touching the bill total", () => {
    const result = build(makeConfig())
    expect(result.status).toBe("ready")
    expect(result.components).toHaveLength(4)
    expect(result.calculated_total).toBe("2880.00")
    expect(result.supplier_reported_total).toBeNull()
    expect(result.difference_total).toBeNull()
    expect(result.config_fingerprint).toHaveLength(64)
    const ess = result.components.find((component) => component.component_code === "ESSDRL")
    expect(ess).toMatchObject({
      rule_id: "r-ess-current",
      rule_version: 1,
      fixed_amount: "1.93",
      calculated_amount: "1930.00",
      status: "ready",
    })
  })

  it("uses the effective historical rate rather than the current one", () => {
    const result = build(makeConfig(), { transactionDate: "2025-05-01" })
    expect(result.status).toBe("ready")
    const ess = result.components.find((component) => component.component_code === "ESSDRL")
    expect(ess?.rule_id).toBe("r-ess-hist")
    expect(ess?.calculated_amount).toBe("930.00")
    expect(result.calculated_total).toBe("1880.00")
  })

  it("blocks an unverified levy and withholds the total", () => {
    const apps = COMPONENTS.map((component) =>
      component.id === "c-ess"
        ? applicability("c-ess", {
            applicability: "unverified",
            legal_position: "legal_confirmation_required",
          })
        : applicability(component.id)
    )
    const result = build(makeConfig({ applicability: apps }))
    expect(result.status).toBe("legal_confirmation_required")
    expect(result.calculated_total).toBeNull()
    const ess = result.components.find((component) => component.component_code === "ESSDRL")
    expect(ess).toMatchObject({ calculated_amount: null, status: "legal_confirmation_required" })
  })

  it("blocks a missing levy rate instead of silently omitting the levy", () => {
    const result = build(makeConfig({ includeEssRule: false }))
    expect(result.status).toBe("configuration_missing")
    expect(result.calculated_total).toBeNull()
    const ess = result.components.find((component) => component.component_code === "ESSDRL")
    expect(ess).toMatchObject({ calculated_amount: null, status: "configuration_missing" })
    expect(ess?.issues.join(" ")).toMatch(/no approved rule/)
  })

  it("reconciles a supplier-reported amount without changing the calculated amount", () => {
    const result = build(makeConfig(), {
      supplierAmounts: [{ component_code: "ESSDRL", amount: "1900.00" }],
    })
    expect(result.status).toBe("discrepancy")
    expect(result.calculated_total).toBe("2880.00")
    expect(result.supplier_reported_total).toBe("1900.00")
    expect(result.difference_total).toBe("980.00")
    const ess = result.components.find((component) => component.component_code === "ESSDRL")
    expect(ess?.calculated_amount).toBe("1930.00")
    expect(ess?.supplier_reported_amount).toBe("1900.00")
    expect(ess?.difference).toBe("30.00")
  })

  it("flags a separate-charge line total below the calculated levies", () => {
    const result = build(makeConfig(), {
      treatment: "separate",
      lineTotal: "1000.00",
      supplierAmounts: [
        { component_code: "ENERGY_FUND_LEVY", amount: "10.00" },
        { component_code: "ESSDRL", amount: "1930.00" },
        { component_code: "ROAD_FUND_LEVY", amount: "480.00" },
        { component_code: "SPT", amount: "460.00" },
      ],
    })
    expect(result.status).toBe("discrepancy")
    expect(result.issues.join(" ")).toMatch(/lower than the separately charged levies/)
    expect(result.payable_levy_total).toBe("2880.00")
  })

  it("accepts a separate-charge line total that covers the levies", () => {
    const result = build(makeConfig(), {
      treatment: "separate",
      lineTotal: "3000.00",
      supplierAmounts: [
        { component_code: "ENERGY_FUND_LEVY", amount: "10.00" },
        { component_code: "ESSDRL", amount: "1930.00" },
        { component_code: "ROAD_FUND_LEVY", amount: "480.00" },
        { component_code: "SPT", amount: "460.00" },
      ],
    })
    expect(result.status).toBe("ready")
    expect(result.payable_levy_total).toBe("2880.00")
  })

  it("requires supplier-reported amounts before a separate line can be finalized", () => {
    const result = build(makeConfig(), { treatment: "separate" })
    expect(result.status).toBe("reconciliation_required")
    expect(result.supplier_amounts_complete).toBe(false)
    expect(result.payable_levy_total).toBe("2880.00")
    expect(result.calculated_total).toBeNull()
    expect(isPetroleumLevyResolved(result.status)).toBe(false)
  })

  it("keeps included levies out of the payable", () => {
    const result = build(makeConfig())
    expect(result.status).toBe("ready")
    expect(result.payable_levy_total).toBeNull()
    expect(result.supplier_amounts_complete).toBe(true)
  })

  it("uses the supplier-reported total once for a complete separate line", () => {
    const result = build(makeConfig(), {
      treatment: "separate",
      lineTotal: "12000.00",
      supplierAmounts: [
        { component_code: "ENERGY_FUND_LEVY", amount: "10.00" },
        { component_code: "ESSDRL", amount: "1900.00" },
        { component_code: "ROAD_FUND_LEVY", amount: "480.00" },
        { component_code: "SPT", amount: "460.00" },
      ],
    })
    expect(result.status).toBe("discrepancy")
    expect(result.payable_levy_total).toBe("2850.00")
    expect(result.difference_total).toBe("30.00")
    const ess = result.components.find((component) => component.component_code === "ESSDRL")
    expect(ess?.calculated_amount).toBe("1930.00")
    expect(ess?.supplier_reported_amount).toBe("1900.00")
  })

  it("treats a confirmed not-applicable levy as no charge", () => {
    const apps = COMPONENTS.map((component) =>
      component.id === "c-ess"
        ? applicability("c-ess", { applicability: "not_applicable" })
        : applicability(component.id)
    )
    const result = build(makeConfig({ applicability: apps }))
    expect(result.status).toBe("ready")
    expect(result.components.map((component) => component.component_code)).not.toContain("ESSDRL")
    expect(result.calculated_total).toBe("950.00")
  })

  it("changes the configuration fingerprint when an approved rate changes", () => {
    const a = build(makeConfig({ rates: { currentEss: "1.93" } }))
    const b = build(makeConfig({ rates: { currentEss: "0.93" } }))
    expect(a.config_fingerprint).not.toBe(b.config_fingerprint)
  })

  it("blocks the levy when its liability configuration is unconfirmed", () => {
    const config = makeConfig()
    config.liabilityConfigs = config.liabilityConfigs.map((row) =>
      row.component_id === "c-ess"
        ? { ...row, legal_position: "legal_confirmation_required" }
        : row
    )
    const result = build(config)
    expect(result.status).toBe("legal_confirmation_required")
    expect(result.calculated_total).toBeNull()
    const ess = result.components.find((component) => component.component_code === "ESSDRL")
    expect(ess).toMatchObject({ calculated_amount: null, status: "legal_confirmation_required" })
  })

  it("only treats ready and discrepancy as resolved", () => {
    expect(isPetroleumLevyResolved("ready")).toBe(true)
    expect(isPetroleumLevyResolved("discrepancy")).toBe(true)
    expect(isPetroleumLevyResolved("configuration_missing")).toBe(false)
    expect(isPetroleumLevyResolved("legal_confirmation_required")).toBe(false)
    expect(isPetroleumLevyResolved("invalid_source")).toBe(false)
    expect(isPetroleumLevyResolved(null)).toBe(false)
  })
})
