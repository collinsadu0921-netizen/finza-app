/**
 * Customer invoice petroleum adapter (Stage 14).
 * Synthetic configuration only; no official rate is asserted.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import {
  calculateInvoicePetroleumLine,
  isPetroleumLevyResolved,
  toInvoicePetroleumItemColumns,
} from "../petroleumLevy"

jest.mock("@/lib/service/petroleumTax/calculation/resolveConfiguration", () => {
  const actual = jest.requireActual(
    "@/lib/service/petroleumTax/calculation/resolveConfiguration"
  ) as Record<string, unknown>
  return { ...actual, loadCalculationConfiguration: jest.fn() }
})
jest.mock("@/lib/service/petroleumTax/moduleAvailability", () => ({
  isPetroleumTaxModuleEnabled: jest.fn(),
}))

import { loadCalculationConfiguration } from "@/lib/service/petroleumTax/calculation/resolveConfiguration"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import type { CalculationConfiguration } from "@/lib/service/petroleumTax/calculation/resolveConfiguration"

const BUSINESS = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const PRODUCT = { id: "product-pms", code: "PMS", name: "Petrol", unit: "litres", is_active: true }
const DEFAULT_CLASSIFICATION = {
  id: "vat-class-1",
  product_id: PRODUCT.id,
  vat_treatment: "exempt",
  legal_reference: "Act 1151 (2025) First Schedule para 15",
  version: 1,
  effective_start_date: "2026-01-01",
  effective_end_date: "2026-12-31",
  status: "approved",
}
let lastClassificationQuery: { lte?: string; gte?: string } | null = null

function config(essStatus: "required" | "unverified" = "required"): CalculationConfiguration {
  const components = [
    { id: "c-energy", code: "ENERGY_FUND_LEVY", name: "Energy Fund", classification: "statutory_levy" },
    { id: "c-ess", code: "ESSDRL", name: "ESSDRL", classification: "statutory_levy" },
  ]
  return {
    components,
    componentsById: new Map(components.map((c) => [c.id, c])),
    applicabilityByProduct: new Map([
      [
        PRODUCT.id,
        components.map((component) => ({
          id: `app-${component.id}`,
          product_id: PRODUCT.id,
          component_id: component.id,
          effective_start_date: "2025-01-01",
          effective_end_date: "2026-12-31",
          applicability: component.id === "c-ess" ? essStatus : ("required" as const),
          legal_position:
            component.id === "c-ess" && essStatus === "unverified"
              ? "legal_confirmation_required"
              : "confirmed",
          status: "approved",
        })),
      ],
    ]),
    rulesByProduct: new Map([
      [
        PRODUCT.id,
        [
          {
            id: "r-energy",
            version: 1,
            component_id: "c-energy",
            product_id: PRODUCT.id,
            calculation_basis: "per_unit_fixed" as const,
            basis_unit: "litres",
            rate_percent: null,
            fixed_amount: "0.01",
            percentage_base: null,
            rounding_scale: 2,
            rounding_method: "half_up",
            effective_start_date: "2025-01-01",
            effective_end_date: "2026-12-31",
            override_of_rule_id: null,
            override_kind: null,
            status: "approved",
            source_id: "s1",
            pricing_window_id: null,
            legal_confirmation_required: false,
            source: { id: "s1", issuing_authority: "TEST", document_title: "Test", version_label: "1" },
          },
          {
            id: "r-ess",
            version: 1,
            component_id: "c-ess",
            product_id: PRODUCT.id,
            calculation_basis: "per_unit_fixed" as const,
            basis_unit: "litres",
            rate_percent: null,
            fixed_amount: "1.93",
            percentage_base: null,
            rounding_scale: 2,
            rounding_method: "half_up",
            effective_start_date: "2025-01-01",
            effective_end_date: "2026-12-31",
            override_of_rule_id: null,
            override_kind: null,
            status: "approved",
            source_id: "s1",
            pricing_window_id: null,
            legal_confirmation_required: false,
            source: { id: "s1", issuing_authority: "TEST", document_title: "Test", version_label: "1" },
          },
        ],
      ],
    ]),
    liabilityConfigs: components.map((component) => ({
      id: `liab-${component.id}`,
      version: 1,
      component_id: component.id,
      product_id: PRODUCT.id,
      effective_start_date: "2025-01-01",
      effective_end_date: "2026-12-31",
      liable_party: "omc",
      collecting_party: "omc",
      remitting_party: "omc",
      payee_authority: "GRA",
      tax_point: "first_sale",
      legal_position: "confirmed",
      status: "approved",
    })),
    policies: [],
    accountsById: new Map(),
    windowsById: new Map(),
  }
}

function client(options: {
  mapped?: boolean
  active?: boolean
  product?: typeof PRODUCT
  classifications?: Array<Record<string, unknown>> | null
} = {}) {
  const product = options.product ?? PRODUCT
  const classifications =
    options.classifications === undefined
      ? [{ ...DEFAULT_CLASSIFICATION, product_id: product.id }]
      : options.classifications
  return {
    from: jest.fn((table: string) => {
      if (table === "petroleum_product_omc_mappings") {
        const builder: any = {}
        builder.select = jest.fn(() => builder)
        builder.eq = jest.fn(() => builder)
        builder.maybeSingle = jest.fn(() =>
          Promise.resolve({
            data: options.mapped === false ? null : { product_id: product.id, is_active: true },
            error: null,
          })
        )
        return builder
      }
      if (table === "petroleum_products") {
        const builder: any = {}
        builder.select = jest.fn(() => builder)
        builder.eq = jest.fn(() => builder)
        builder.maybeSingle = jest.fn(() =>
          Promise.resolve({
            data: { ...product, is_active: options.active !== false },
            error: null,
          })
        )
        return builder
      }
      if (table === "petroleum_vat_product_classifications") {
        const builder: any = {}
        builder.select = jest.fn(() => builder)
        builder.eq = jest.fn(() => builder)
        builder.lte = jest.fn((_column: string, value: string) => {
          lastClassificationQuery = { ...lastClassificationQuery, lte: value }
          return builder
        })
        builder.gte = jest.fn((_column: string, value: string) => {
          lastClassificationQuery = { ...lastClassificationQuery, gte: value }
          return builder
        })
        builder.order = jest.fn(() => Promise.resolve({ data: classifications, error: null }))
        return builder
      }
      throw new Error(`Unexpected table ${table}`)
    }),
  } as any
}

describe("customer invoice petroleum adapter", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    lastClassificationQuery = null
    ;(isPetroleumTaxModuleEnabled as jest.Mock).mockResolvedValue(true)
    ;(loadCalculationConfiguration as jest.Mock).mockResolvedValue(config())
  })

  it("returns an included-only breakdown without a payable addition", async () => {
    const result = await calculateInvoicePetroleumLine(client(), BUSINESS, {
      productId: PRODUCT.id,
      quantity: 1000,
      transactionDate: "2026-11-24",
      lineTotal: 115000,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.treatment).toBe("included")
    expect(result.value.status).toBe("ready")
    expect(result.value.payable_levy_total).toBeNull()
    expect(result.value.calculated_total).toBe("1940.00")
    expect(result.value.components).toHaveLength(2)
  })

  it("passes an unresolved statutory configuration through as blocked", async () => {
    ;(loadCalculationConfiguration as jest.Mock).mockResolvedValue(config("unverified"))
    const result = await calculateInvoicePetroleumLine(client(), BUSINESS, {
      productId: PRODUCT.id,
      quantity: 1000,
      transactionDate: "2026-11-24",
      lineTotal: 115000,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.status).toBe("legal_confirmation_required")
    expect(result.value.calculated_total).toBeNull()
  })

  it("rejects an unmapped product", async () => {
    const result = await calculateInvoicePetroleumLine(client({ mapped: false }), BUSINESS, {
      productId: PRODUCT.id,
      quantity: 1000,
      transactionDate: "2026-11-24",
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PRODUCT_NOT_MAPPED")
    expect(result.status).toBe(422)
  })

  it("rejects a disabled module", async () => {
    ;(isPetroleumTaxModuleEnabled as jest.Mock).mockResolvedValue(false)
    const result = await calculateInvoicePetroleumLine(client(), BUSINESS, {
      productId: PRODUCT.id,
      quantity: 1000,
      transactionDate: "2026-11-24",
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("MODULE_DISABLED")
  })

  it("persists approved VAT classification evidence", async () => {
    const result = await calculateInvoicePetroleumLine(client(), BUSINESS, {
      productId: PRODUCT.id,
      quantity: 1000,
      transactionDate: "2026-11-24",
      lineTotal: 115000,
    })
    if (!result.ok) throw new Error("expected success")
    const columns = toInvoicePetroleumItemColumns(result.value, result.vat)
    expect(columns.petroleum_charge_treatment).toBe("included")
    expect(columns.petroleum_vat_treatment).toBe("exempt")
    expect(columns.petroleum_vat_classification_id).toBe("vat-class-1")
    expect(columns.petroleum_vat_classification_version).toBe(1)
    expect(columns.petroleum_vat_legal_reference).toContain("Act 1151")
    expect(columns.petroleum_vat_effective_start).toBe("2026-01-01")
    expect(columns.petroleum_vat_effective_end).toBe("2026-12-31")
    expect(columns.petroleum_payable_levy_total).toBeNull()
    expect(columns.petroleum_calculation_version).toBe(1)
    expect(columns.petroleum_product_id).toBe(PRODUCT.id)
  })

  it("filters approved classifications by the transaction date", async () => {
    const result = await calculateInvoicePetroleumLine(client(), BUSINESS, {
      productId: PRODUCT.id,
      quantity: 1000,
      transactionDate: "2026-11-24",
      lineTotal: 115000,
    })
    expect(result.ok).toBe(true)
    expect(lastClassificationQuery).toEqual({
      lte: "2026-11-24",
      gte: "2026-11-24",
    })
  })

  it("does not exempt a product merely because its name contains Petrol", async () => {
    const standardProduct = {
      ...PRODUCT,
      code: "STG10PMS",
      name: "STAGE10 Petrol (TEST)",
    }
    const result = await calculateInvoicePetroleumLine(
      client({
        product: standardProduct,
        classifications: [
          {
            ...DEFAULT_CLASSIFICATION,
            product_id: standardProduct.id,
            vat_treatment: "standard",
          },
        ],
      }),
      BUSINESS,
      {
        productId: standardProduct.id,
        quantity: 1000,
        transactionDate: "2026-11-24",
        lineTotal: 115000,
      }
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.vat.treatment).toBe("standard")
    const columns = toInvoicePetroleumItemColumns(result.value, result.vat)
    expect(columns.petroleum_vat_treatment).toBe("standard")
  })

  it("fails closed when no approved classification covers the date", async () => {
    const result = await calculateInvoicePetroleumLine(
      client({ classifications: [] }),
      BUSINESS,
      {
        productId: PRODUCT.id,
        quantity: 1000,
        transactionDate: "2026-11-24",
        lineTotal: 115000,
      }
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("VAT_CLASSIFICATION_UNRESOLVED")
    expect(result.status).toBe(422)
  })

  it("fails closed on conflicting approved classifications", async () => {
    const result = await calculateInvoicePetroleumLine(
      client({
        classifications: [
          { ...DEFAULT_CLASSIFICATION },
          { ...DEFAULT_CLASSIFICATION, id: "vat-class-2", version: 2 },
        ],
      }),
      BUSINESS,
      {
        productId: PRODUCT.id,
        quantity: 1000,
        transactionDate: "2026-11-24",
        lineTotal: 115000,
      }
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("VAT_CLASSIFICATION_CONFLICT")
  })

  it("only treats ready and discrepancy as resolved", () => {
    expect(isPetroleumLevyResolved("ready")).toBe(true)
    expect(isPetroleumLevyResolved("discrepancy")).toBe(true)
    expect(isPetroleumLevyResolved("legal_confirmation_required")).toBe(false)
    expect(isPetroleumLevyResolved("configuration_missing")).toBe(false)
  })
})
