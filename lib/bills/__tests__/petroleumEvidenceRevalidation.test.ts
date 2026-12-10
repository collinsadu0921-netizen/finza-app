/**
 * Supplier Bill petroleum stale-rule revalidation.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { revalidatePetroleumBillEvidence } from "../petroleumEvidenceRevalidation"

jest.mock("@/lib/bills/petroleumLevy", () => {
  const actual = jest.requireActual("@/lib/bills/petroleumLevy") as Record<string, unknown>
  return { ...actual, calculateSupplierBillPetroleumLine: jest.fn() }
})
jest.mock("@/lib/bills/petroleumInventory", () => ({
  resolveBillLinePetroleumInventory: jest.fn(),
}))

import { calculateSupplierBillPetroleumLine } from "@/lib/bills/petroleumLevy"
import { resolveBillLinePetroleumInventory } from "@/lib/bills/petroleumInventory"

const BUSINESS = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const BILL = "bill-1"
const PRODUCT = "product-pms"

const component = {
  component_code: "SPT",
  component_name: "Special Petroleum Tax",
  classification: "statutory_tax",
  applicability_status: "required",
  applicability_id: "app-spt",
  rule_id: "rule-spt",
  rule_version: 1,
  calculation_basis: "per_unit_fixed",
  basis_unit: "litres",
  fixed_amount: "1.00",
  rate_percent: null,
  quantity: "10",
  unit: "litres",
  calculated_amount: "10.00",
  supplier_reported_amount: null,
  difference: null,
  status: "ready",
  issues: [],
  source_reference: null,
}

const calculated = {
  product_id: PRODUCT,
  product_code: "PMS",
  product_name: "Petrol",
  unit: "litres",
  quantity: "10.000000",
  transaction_date: "2026-02-15",
  treatment: "included" as const,
  status: "ready" as const,
  components: [component],
  calculated_total: "10.00",
  supplier_reported_total: null,
  difference_total: null,
  payable_levy_total: null,
  supplier_amounts_complete: true,
  issues: [],
  config_fingerprint: "fp-1",
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: "item-1",
    qty: 10,
    unit_price: 10,
    discount_amount: 0,
    line_subtotal: 100,
    petroleum_product_id: PRODUCT,
    petroleum_product_code: "PMS",
    petroleum_quantity: 10,
    petroleum_unit: "litres",
    petroleum_transaction_date: "2026-02-15",
    petroleum_levy_treatment: "included",
    petroleum_vat_treatment: "standard",
    petroleum_inventory: false,
    petroleum_recoverable_levy_total: 0,
    petroleum_calculation_status: "ready",
    petroleum_calculated_total: "10.00",
    petroleum_supplier_total: null,
    petroleum_difference_total: null,
    petroleum_payable_levy_total: null,
    petroleum_supplier_amounts_complete: true,
    petroleum_config_fingerprint: "fp-1",
    petroleum_levies: [component],
    ...overrides,
  }
}

function client(rows: Array<Record<string, unknown>> = [row()]) {
  return {
    from: jest.fn((table: string) => {
      if (table === "bills") {
        const builder: any = {}
        builder.select = jest.fn(() => builder)
        builder.eq = jest.fn(() => builder)
        builder.maybeSingle = jest.fn(() =>
          Promise.resolve({
            data: { id: BILL, business_id: BUSINESS, issue_date: "2026-02-15", status: "draft" },
            error: null,
          })
        )
        return builder
      }
      if (table === "bill_items") {
        const builder: any = {}
        builder.select = jest.fn(() => builder)
        builder.eq = jest.fn(() => builder)
        builder.not = jest.fn(() => Promise.resolve({ data: rows, error: null }))
        return builder
      }
      throw new Error(`Unexpected table ${table}`)
    }),
  } as any
}

describe("revalidatePetroleumBillEvidence", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(calculateSupplierBillPetroleumLine as jest.Mock).mockResolvedValue({
      ok: true,
      value: calculated,
      vat: {
        id: "vat-class-standard",
        version: 1,
        treatment: "standard",
        legalReference: "SYNTHETIC TEST CLASSIFICATION",
        effectiveStart: "2025-01-01",
        effectiveEnd: "2026-12-31",
      },
    })
    ;(resolveBillLinePetroleumInventory as jest.Mock).mockResolvedValue({
      ok: true,
      value: {
        inventory: false,
        recoverable_levy_total: 0,
        non_recoverable_levy_total: 100,
        supplier_cost_treatment: "expense",
        recoverable_classification: "non_recoverable",
        policy_snapshot: [],
        conflict: null,
      },
    })
  })

  it("accepts a current bill", async () => {
    const result = await revalidatePetroleumBillEvidence(
      client(),
      BUSINESS,
      BILL,
      "2026-02-15"
    )
    expect(result).toEqual({ ok: true, hasPetroleumLines: true })
  })

  it("returns immediately for an ordinary bill", async () => {
    const result = await revalidatePetroleumBillEvidence(
      client([]),
      BUSINESS,
      BILL,
      "2026-02-15"
    )
    expect(result).toEqual({ ok: true, hasPetroleumLines: false })
    expect(calculateSupplierBillPetroleumLine).not.toHaveBeenCalled()
  })

  it("rejects a changed amount or fingerprint", async () => {
    ;(calculateSupplierBillPetroleumLine as jest.Mock).mockResolvedValue({
      ok: true,
      value: { ...calculated, calculated_total: "12.00", config_fingerprint: "fp-2" },
      vat: {
        id: "vat-class-standard",
        version: 1,
        treatment: "standard",
        legalReference: "SYNTHETIC TEST CLASSIFICATION",
        effectiveStart: "2025-01-01",
        effectiveEnd: "2026-12-31",
      },
    })
    const result = await revalidatePetroleumBillEvidence(
      client(),
      BUSINESS,
      BILL,
      "2026-02-15"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_CALCULATION_STALE")
  })

  it("rejects an unresolved current calculation", async () => {
    ;(calculateSupplierBillPetroleumLine as jest.Mock).mockResolvedValue({
      ok: true,
      value: { ...calculated, status: "legal_confirmation_required" },
      vat: {
        id: "vat-class-standard",
        version: 1,
        treatment: "standard",
        legalReference: "SYNTHETIC TEST CLASSIFICATION",
        effectiveStart: "2025-01-01",
        effectiveEnd: "2026-12-31",
      },
    })
    const result = await revalidatePetroleumBillEvidence(
      client(),
      BUSINESS,
      BILL,
      "2026-02-15"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_LEVY_UNRESOLVED")
  })

  it("rejects a changed approved VAT treatment", async () => {
    ;(calculateSupplierBillPetroleumLine as jest.Mock).mockResolvedValue({
      ok: true,
      value: calculated,
      vat: {
        id: "vat-class-exempt",
        version: 1,
        treatment: "exempt",
        legalReference: "SYNTHETIC TEST CLASSIFICATION",
        effectiveStart: "2025-01-01",
        effectiveEnd: "2026-12-31",
      },
    })
    const result = await revalidatePetroleumBillEvidence(
      client(),
      BUSINESS,
      BILL,
      "2026-02-15"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_CALCULATION_STALE")
  })

  it("rejects a changed approved inventory policy", async () => {
    ;(resolveBillLinePetroleumInventory as jest.Mock).mockResolvedValue({
      ok: true,
      value: {
        inventory: true,
        recoverable_levy_total: 0,
        non_recoverable_levy_total: 100,
        supplier_cost_treatment: "inventory_cost",
        recoverable_classification: "non_recoverable",
        policy_snapshot: [],
        conflict: null,
      },
    })
    const result = await revalidatePetroleumBillEvidence(
      client(),
      BUSINESS,
      BILL,
      "2026-02-15"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_INVENTORY_POLICY_STALE")
  })
})
