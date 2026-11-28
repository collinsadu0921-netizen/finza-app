/**
 * Stage 14 Fix 03 — petroleum evidence revalidation at issuance.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { revalidatePetroleumInvoiceEvidence } from "../petroleumEvidenceRevalidation"

jest.mock("@/lib/service/petroleumTax/moduleAvailability", () => ({
  isPetroleumTaxModuleEnabled: jest.fn(),
}))
jest.mock("@/lib/invoices/petroleumLevy", () => {
  const actual = jest.requireActual("@/lib/invoices/petroleumLevy") as Record<string, unknown>
  return { ...actual, resolveInvoicePetroleumVatClassification: jest.fn() }
})

import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import { resolveInvoicePetroleumVatClassification } from "@/lib/invoices/petroleumLevy"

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

function petroleumRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "item-1",
    product_service_id: null,
    material_id: null,
    petroleum_product_id: PRODUCT,
    petroleum_product_code: "PMS",
    petroleum_transaction_date: "2026-11-24",
    petroleum_charge_treatment: "included",
    petroleum_calculation_status: "ready",
    petroleum_vat_classification_id: CLASSIFICATION,
    petroleum_vat_classification_version: 1,
    petroleum_vat_treatment: "exempt",
    petroleum_vat_legal_reference: vat.legalReference,
    petroleum_vat_effective_start: vat.effectiveStart,
    petroleum_vat_effective_end: vat.effectiveEnd,
    petroleum_levies: [],
    ...overrides,
  }
}

function client(options: {
  rows?: Array<Record<string, unknown>>
  productActive?: boolean
  mapping?: boolean
} = {}) {
  const rows = options.rows ?? [petroleumRow()]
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
      if (table === "petroleum_products") {
        const builder: any = {}
        builder.select = jest.fn(() => builder)
        builder.eq = jest.fn(() => builder)
        builder.maybeSingle = jest.fn(() =>
          Promise.resolve({
            data: { id: PRODUCT, code: "PMS", is_active: options.productActive !== false },
            error: null,
          })
        )
        return builder
      }
      if (table === "petroleum_product_omc_mappings") {
        const builder: any = {}
        builder.select = jest.fn(() => builder)
        builder.eq = jest.fn(() => builder)
        builder.maybeSingle = jest.fn(() =>
          Promise.resolve({
            data: options.mapping === false ? null : { id: "mapping-1", is_active: true },
            error: null,
          })
        )
        return builder
      }
      throw new Error(`Unexpected table ${table}`)
    }),
  } as any
}

describe("revalidatePetroleumInvoiceEvidence", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(isPetroleumTaxModuleEnabled as jest.Mock).mockResolvedValue(true)
    ;(resolveInvoicePetroleumVatClassification as jest.Mock).mockResolvedValue({
      ok: true,
      value: vat,
    })
  })

  it("returns immediately for an ordinary invoice without petroleum lookups", async () => {
    const result = await revalidatePetroleumInvoiceEvidence(
      client({ rows: [] }),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result).toEqual({ ok: true, hasPetroleumLines: false, sptDue: false })
    expect(isPetroleumTaxModuleEnabled).not.toHaveBeenCalled()
    expect(resolveInvoicePetroleumVatClassification).not.toHaveBeenCalled()
  })

  it("accepts current approved evidence", async () => {
    const result = await revalidatePetroleumInvoiceEvidence(
      client(),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result).toEqual({ ok: true, hasPetroleumLines: true, sptDue: false })
    expect(resolveInvoicePetroleumVatClassification).toHaveBeenCalledWith(
      expect.anything(),
      BUSINESS,
      PRODUCT,
      "2026-11-24"
    )
  })

  it("rejects stale classification evidence", async () => {
    const result = await revalidatePetroleumInvoiceEvidence(
      client({ rows: [petroleumRow({ petroleum_vat_classification_version: 2 })] }),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_VAT_EVIDENCE_STALE")
  })

  it("rejects missing classification evidence", async () => {
    const result = await revalidatePetroleumInvoiceEvidence(
      client({ rows: [petroleumRow({ petroleum_vat_classification_id: null })] }),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_VAT_CLASSIFICATION_UNRESOLVED")
  })

  it("rejects a missing active mapping", async () => {
    const result = await revalidatePetroleumInvoiceEvidence(
      client({ mapping: false }),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_PRODUCT_NOT_MAPPED")
  })

  it("rejects an inactive product", async () => {
    const result = await revalidatePetroleumInvoiceEvidence(
      client({ productActive: false }),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_PRODUCT_INACTIVE")
  })

  it("rejects a mixed ordinary/petroleum identity", async () => {
    const result = await revalidatePetroleumInvoiceEvidence(
      client({ rows: [petroleumRow({ product_service_id: "ordinary-1" })] }),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_IDENTITY_CONFLICT")
  })

  it("reports SPT due without deciding the accounting treatment", async () => {
    const result = await revalidatePetroleumInvoiceEvidence(
      client({
        rows: [
          petroleumRow({
            petroleum_levies: [{ component_code: "SPT", calculated_amount: "100.00" }],
          }),
        ],
      }),
      BUSINESS,
      INVOICE,
      "2026-11-24"
    )
    expect(result).toEqual({ ok: true, hasPetroleumLines: true, sptDue: true })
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
