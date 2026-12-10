/**
 * Stage 01 — petroleum financial inventory policy resolver.
 */

import { describe, it, expect } from "@jest/globals"
import { resolveBillLinePetroleumInventory } from "../petroleumInventory"

const BUSINESS = "business-1"
const PRODUCT = "product-ago"
const DATE = "2026-12-10"

type PolicyRow = {
  id: string
  version: number
  component_id: string
  supplier_cost_treatment: string | null
  recoverable_classification: string | null
  effective_start_date: string
  effective_end_date: string
  status: string
}

function client(params: {
  components?: Array<{ id: string; code: string }>
  policies?: PolicyRow[]
  componentError?: unknown
  policyError?: unknown
}) {
  return {
    from: (table: string) => {
      if (table === "petroleum_price_components") {
        const builder: any = {}
        builder.select = () => builder
        builder.in = () =>
          Promise.resolve({
            data: params.components ?? [],
            error: params.componentError ?? null,
          })
        return builder
      }
      if (table === "petroleum_tax_business_policies") {
        const builder: any = {}
        builder.select = () => builder
        builder.eq = () => builder
        builder.lte = () => builder
        builder.gte = () => builder
        builder.order = () =>
          Promise.resolve({
            data: params.policies ?? [],
            error: params.policyError ?? null,
          })
        return builder
      }
      throw new Error(`Unexpected table ${table}`)
    },
  } as any
}

const levy = (code: string, amount: string) => ({
  component_code: code,
  calculated_amount: amount,
})

const policy = (overrides: Partial<PolicyRow> = {}): PolicyRow => ({
  id: "policy-1",
  version: 1,
  component_id: "component-spt",
  supplier_cost_treatment: "inventory_cost",
  recoverable_classification: "non_recoverable",
  effective_start_date: "2026-01-01",
  effective_end_date: "2026-12-31",
  status: "approved",
  ...overrides,
})

describe("resolveBillLinePetroleumInventory", () => {
  it("defaults to the requested resale flag when no approved policy exists", async () => {
    const result = await resolveBillLinePetroleumInventory(
      client({
        components: [{ id: "component-spt", code: "SPT" }],
        policies: [],
      }),
      {
        businessId: BUSINESS,
        productId: PRODUCT,
        transactionDate: DATE,
        levyComponents: [levy("SPT", "100.00")],
        requestedInventory: true,
      }
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.inventory).toBe(true)
    expect(result.value.recoverable_levy_total).toBe(0)
    expect(result.value.non_recoverable_levy_total).toBe(100)
  })

  it("uses an inventory_cost policy and includes non-recoverable levies once", async () => {
    const result = await resolveBillLinePetroleumInventory(
      client({
        components: [{ id: "component-spt", code: "SPT" }],
        policies: [policy()],
      }),
      {
        businessId: BUSINESS,
        productId: PRODUCT,
        transactionDate: DATE,
        levyComponents: [levy("SPT", "100.00")],
        requestedInventory: false,
      }
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.inventory).toBe(true)
    expect(result.value.supplier_cost_treatment).toBe("inventory_cost")
    expect(result.value.recoverable_levy_total).toBe(0)
    expect(result.value.non_recoverable_levy_total).toBe(100)
  })

  it("forces expense when the approved policy says expense", async () => {
    const result = await resolveBillLinePetroleumInventory(
      client({
        components: [{ id: "component-spt", code: "SPT" }],
        policies: [policy({ supplier_cost_treatment: "expense" })],
      }),
      {
        businessId: BUSINESS,
        productId: PRODUCT,
        transactionDate: DATE,
        levyComponents: [levy("SPT", "100.00")],
        requestedInventory: true,
      }
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.inventory).toBe(false)
  })

  it("moves recoverable levies out of inventory cost", async () => {
    const result = await resolveBillLinePetroleumInventory(
      client({
        components: [{ id: "component-spt", code: "SPT" }],
        policies: [
          policy({
            supplier_cost_treatment: "inventory_cost",
            recoverable_classification: "recoverable",
          }),
        ],
      }),
      {
        businessId: BUSINESS,
        productId: PRODUCT,
        transactionDate: DATE,
        levyComponents: [levy("SPT", "100.00")],
        requestedInventory: true,
      }
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.recoverable_levy_total).toBe(100)
    expect(result.value.non_recoverable_levy_total).toBe(0)
    expect(result.value.recoverable_classification).toBe("recoverable")
  })

  it("treats partially recoverable levies conservatively as inventory cost", async () => {
    const result = await resolveBillLinePetroleumInventory(
      client({
        components: [{ id: "component-spt", code: "SPT" }],
        policies: [policy({ recoverable_classification: "partially_recoverable" })],
      }),
      {
        businessId: BUSINESS,
        productId: PRODUCT,
        transactionDate: DATE,
        levyComponents: [levy("SPT", "100.00")],
        requestedInventory: true,
      }
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.recoverable_levy_total).toBe(0)
    expect(result.value.non_recoverable_levy_total).toBe(100)
  })

  it("rejects conflicting expense and inventory policies", async () => {
    const result = await resolveBillLinePetroleumInventory(
      client({
        components: [
          { id: "component-spt", code: "SPT" },
          { id: "component-ess", code: "ESSDRL" },
        ],
        policies: [
          policy({ id: "p-expense", component_id: "component-spt", supplier_cost_treatment: "expense" }),
          policy({ id: "p-inventory", component_id: "component-ess", supplier_cost_treatment: "inventory_cost" }),
        ],
      }),
      {
        businessId: BUSINESS,
        productId: PRODUCT,
        transactionDate: DATE,
        levyComponents: [levy("SPT", "100.00"), levy("ESSDRL", "50.00")],
        requestedInventory: true,
      }
    )

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_INVENTORY_POLICY_CONFLICT")
  })

  it("respects the requested flag when policies are not_applicable", async () => {
    const result = await resolveBillLinePetroleumInventory(
      client({
        components: [{ id: "component-spt", code: "SPT" }],
        policies: [policy({ supplier_cost_treatment: "not_applicable" })],
      }),
      {
        businessId: BUSINESS,
        productId: PRODUCT,
        transactionDate: DATE,
        levyComponents: [levy("SPT", "100.00")],
        requestedInventory: false,
      }
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.inventory).toBe(false)
  })
})
