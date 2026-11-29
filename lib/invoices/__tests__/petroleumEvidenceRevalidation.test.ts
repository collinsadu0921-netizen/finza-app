/**
 * Stage 14 Fix 05 — petroleum evidence revalidation at issuance.
 *
 * Proves that issuance recalculates the levies with the current approved
 * configuration and rejects changed amounts, rule versions or fingerprints.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { revalidatePetroleumInvoiceEvidence } from "../petroleumEvidenceRevalidation"

jest.mock("@/lib/service/petroleumTax/moduleAvailability", () => ({
  isPetroleumTaxModuleEnabled: jest.fn(),
}))
jest.mock("@/lib/invoices/petroleumLevy", () => {
  const actual = jest.requireActual("@/lib/invoices/petroleumLevy") as Record<string, unknown>
  return {
    ...actual,
    calculateInvoicePetroleumLine: jest.fn(),
    resolveInvoicePetroleumVatClassification: jest.fn(),
  }
})
jest.mock("@/lib/invoices/petroleumSptPolicy", () => ({
  resolveInvoiceSptPolicy: jest.fn(),
}))

import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import { calculateInvoicePetroleumLine } from "@/lib/invoices/petroleumLevy"
import { resolveInvoiceSptPolicy } from "@/lib/invoices/petroleumSptPolicy"

const BUSINESS = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const INVOICE = "invoice-1"
const PRODUCT = "product-pms"
const CLASSIFICATION = "classification-pms"

const vat = {
  id: CLASSIFICATION,
  version: 1,
  treatment: "exempt" as const,
  legalReference: "Act 1151 (2025) First Schedule para 15",
  effectiveStart: "2026-01-01",
  effectiveEnd: "2026-12-31",
}

const sptComponent = {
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
  source_reference: "Special Petroleum Tax Act, 2014 (Act 879)",
}

const calculatedValue = {
  product_id: PRODUCT,
  product_code: "PMS",
  product_name: "Premium Motor Spirit (Petrol)",
  unit: "litres",
  quantity: "10.000000",
  transaction_date: "2026-11-24",
  treatment: "included" as const,
  status: "ready" as const,
  components: [sptComponent],
  calculated_total: "10.00",
  supplier_reported_total: null,
  difference_total: null,
  payable_levy_total: null,
  supplier_amounts_complete: true,
  issues: [],
  config_fingerprint: "fp-1",
}

function petroleumRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "item-1",
    qty: 10,
    unit_price: 10,
    discount_amount: 0,
    line_subtotal: 100,
    product_service_id: null,
    material_id: null,
    petroleum_product_id: PRODUCT,
    petroleum_product_code: "PMS",
    petroleum_quantity: 10,
    petroleum_unit: "litres",
    petroleum_transaction_date: "2026-11-24",
    petroleum_charge_treatment: "included",
    petroleum_calculation_status: "ready",
    petroleum_vat_classification_id: CLASSIFICATION,
    petroleum_vat_classification_version: 1,
    petroleum_vat_treatment: "exempt",
    petroleum_vat_legal_reference: vat.legalReference,
    petroleum_vat_effective_start: vat.effectiveStart,
    petroleum_vat_effective_end: vat.effectiveEnd,
    petroleum_calculated_total: "10.00",
    petroleum_config_fingerprint: "fp-1",
    petroleum_levies: [sptComponent],
    ...overrides,
  }
}

function client(rows: Array<Record<string, unknown>> = [petroleumRow()]) {
  return {
    from: jest.fn((table: string) => {
      if (table === "invoices") {
        const builder: any = {}
        builder.select = jest.fn(() => builder)
        builder.eq = jest.fn(() => builder)
        builder.maybeSingle = jest.fn(() =>
          Promise.resolve({
            data: { id: INVOICE, business_id: BUSINESS, issue_date: "2026-11-24", status: "draft" },
            error: null,
          })
        )
        return builder
      }
      if (table === "invoice_items") {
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

function calculatorResult(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    value: { ...calculatedValue, ...overrides },
    vat,
  }
}

describe("revalidatePetroleumInvoiceEvidence — Fix 05", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(isPetroleumTaxModuleEnabled as jest.Mock).mockResolvedValue(true)
    ;(calculateInvoicePetroleumLine as jest.Mock).mockResolvedValue(calculatorResult())
    ;(resolveInvoiceSptPolicy as jest.Mock).mockResolvedValue({
      ok: true,
      policy: {
        id: "policy-spt",
        version: 1,
        remittingArrangement: "omc_remits",
        liabilityAccountId: "liability-account",
        effectiveStart: "2026-01-01",
        effectiveEnd: "2026-12-31",
      },
    })
  })

  it("returns immediately for an ordinary invoice without petroleum lookups", async () => {
    const result = await revalidatePetroleumInvoiceEvidence(
      client([]),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result).toEqual({
      ok: true,
      hasPetroleumLines: false,
      sptDue: false,
      sptTreatments: [],
    })
    expect(isPetroleumTaxModuleEnabled).not.toHaveBeenCalled()
    expect(calculateInvoicePetroleumLine).not.toHaveBeenCalled()
    expect(resolveInvoiceSptPolicy).not.toHaveBeenCalled()
  })

  it("accepts current approved evidence and resolves the SPT policy", async () => {
    const result = await revalidatePetroleumInvoiceEvidence(
      client(),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result).toEqual({
      ok: true,
      hasPetroleumLines: true,
      sptDue: true,
      sptTreatments: ["omc_remits"],
    })
    expect(calculateInvoicePetroleumLine).toHaveBeenCalledWith(
      expect.anything(),
      BUSINESS,
      expect.objectContaining({
        productId: PRODUCT,
        transactionDate: "2026-11-24",
        quantity: 10,
      })
    )
    expect(resolveInvoiceSptPolicy).toHaveBeenCalledWith(
      expect.anything(),
      BUSINESS,
      PRODUCT,
      "2026-11-24",
      "SPT"
    )
  })

  it("accepts an upstream BIDEC policy without an OMC treatment", async () => {
    ;(resolveInvoiceSptPolicy as jest.Mock).mockResolvedValue({
      ok: true,
      policy: {
        id: "policy-spt",
        version: 1,
        remittingArrangement: "bidec_remits",
        liabilityAccountId: null,
        effectiveStart: "2026-01-01",
        effectiveEnd: "2026-12-31",
      },
    })
    const result = await revalidatePetroleumInvoiceEvidence(
      client(),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result).toEqual({
      ok: true,
      hasPetroleumLines: true,
      sptDue: true,
      sptTreatments: ["bidec_remits"],
    })
  })

  it("rejects a changed SPT amount", async () => {
    ;(calculateInvoicePetroleumLine as jest.Mock).mockResolvedValue(
      calculatorResult({
        components: [{ ...sptComponent, calculated_amount: "12.00" }],
        calculated_total: "12.00",
      })
    )
    const result = await revalidatePetroleumInvoiceEvidence(
      client(),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_CALCULATION_STALE")
  })

  it("rejects a changed rule version", async () => {
    ;(calculateInvoicePetroleumLine as jest.Mock).mockResolvedValue(
      calculatorResult({
        components: [{ ...sptComponent, rule_version: 2 }],
      })
    )
    const result = await revalidatePetroleumInvoiceEvidence(
      client(),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_CALCULATION_STALE")
  })

  it("rejects a changed configuration fingerprint", async () => {
    ;(calculateInvoicePetroleumLine as jest.Mock).mockResolvedValue(
      calculatorResult({ config_fingerprint: "fp-2" })
    )
    const result = await revalidatePetroleumInvoiceEvidence(
      client(),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_CALCULATION_STALE")
  })

  it("rejects a missing SPT accounting policy", async () => {
    ;(resolveInvoiceSptPolicy as jest.Mock).mockResolvedValue({
      ok: false,
      status: 422,
      code: "PETROLEUM_SPT_POLICY_UNRESOLVED",
      error: "No approved SPT policy covers this product and date.",
    })
    const result = await revalidatePetroleumInvoiceEvidence(
      client(),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_SPT_POLICY_UNRESOLVED")
  })

  it("rejects stale VAT classification evidence", async () => {
    const result = await revalidatePetroleumInvoiceEvidence(
      client([petroleumRow({ petroleum_vat_classification_version: 2 })]),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_VAT_EVIDENCE_STALE")
  })

  it("rejects a mixed ordinary/petroleum identity", async () => {
    const result = await revalidatePetroleumInvoiceEvidence(
      client([petroleumRow({ product_service_id: "ordinary-1" })]),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_IDENTITY_CONFLICT")
  })

  it("rejects an unresolved current calculation", async () => {
    ;(calculateInvoicePetroleumLine as jest.Mock).mockResolvedValue(
      calculatorResult({ status: "legal_confirmation_required" })
    )
    const result = await revalidatePetroleumInvoiceEvidence(
      client(),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_LEVY_UNRESOLVED")
  })

  it("rejects issuance when the module is disabled", async () => {
    ;(isPetroleumTaxModuleEnabled as jest.Mock).mockResolvedValue(false)
    const result = await revalidatePetroleumInvoiceEvidence(
      client(),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("MODULE_DISABLED")
  })
})
