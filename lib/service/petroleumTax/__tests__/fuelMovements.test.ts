/**
 * Stage 02 — external fuel movement validation and digest.
 */

import { describe, it, expect } from "@jest/globals"
import {
  computeFuelMovementDigest,
  validateFuelMovementInput,
} from "../movements/fuelMovements"

const BASE = {
  external_movement_id: "MOVE-001",
  external_version: 1,
  movement_type: "receipt",
  omc_product_code: "AGO",
  product_id: "59972674-8d9e-410c-8792-b935d01b7297",
  quantity: "1000",
  unit: "litres",
  business_date: "2026-12-10",
  supplier_bill_number: "STG02-BILL-001",
  source_reference: "RECEIPT-REF-1",
  checksum: "a".repeat(16),
}

describe("validateFuelMovementInput", () => {
  it("accepts a valid receipt", () => {
    const result = validateFuelMovementInput(BASE)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.quantity).toBe("1000.000000")
    expect(result.value.unit).toBe("litres")
  })

  it("requires a supplier bill number on a receipt", () => {
    const result = validateFuelMovementInput({ ...BASE, supplier_bill_number: undefined })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.some((error) => /supplier_bill_number/.test(error.message))).toBe(true)
  })

  it("requires a parent and reason for a reversal and quantity zero", () => {
    const result = validateFuelMovementInput({
      ...BASE,
      movement_type: "reversal",
      quantity: "0",
      supplier_bill_number: undefined,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.some((error) => /parent_external_movement_id/.test(error.message))).toBe(true)
    expect(result.errors.some((error) => /reversal_reason/.test(error.message))).toBe(true)
  })

  it("accepts a valid reversal", () => {
    const result = validateFuelMovementInput({
      ...BASE,
      movement_type: "reversal",
      quantity: "0",
      supplier_bill_number: undefined,
      parent_external_movement_id: "MOVE-001",
      reversal_reason: "Corrected delivery",
      checksum: "b".repeat(16),
    })
    expect(result.ok).toBe(true)
  })

  it("requires a correction reference", () => {
    const result = validateFuelMovementInput({
      ...BASE,
      movement_type: "correction",
      quantity: "990",
      supplier_bill_number: undefined,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.some((error) => /correction_of_external_movement_id/.test(error.message))).toBe(
      true
    )
  })

  it("accepts signed adjustments but rejects zero", () => {
    const negative = validateFuelMovementInput({
      ...BASE,
      movement_type: "adjustment",
      quantity: "-50",
      supplier_bill_number: undefined,
      checksum: "c".repeat(16),
    })
    expect(negative.ok).toBe(true)

    const zero = validateFuelMovementInput({
      ...BASE,
      movement_type: "adjustment",
      quantity: "0",
      supplier_bill_number: undefined,
    })
    expect(zero.ok).toBe(false)
  })

  it("rejects non-litre units", () => {
    const result = validateFuelMovementInput({ ...BASE, unit: "kilograms" })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.some((error) => /unit must be litres/.test(error.message))).toBe(true)
  })

  it("rejects a malformed checksum", () => {
    const result = validateFuelMovementInput({ ...BASE, checksum: "xyz" })
    expect(result.ok).toBe(false)
  })
})

describe("computeFuelMovementDigest", () => {
  it("is stable and ignores object key order", () => {
    const first = validateFuelMovementInput(BASE)
    expect(first.ok).toBe(true)
    if (!first.ok) return

    const shuffled = {
      checksum: BASE.checksum,
      business_date: BASE.business_date,
      product_id: BASE.product_id,
      quantity: BASE.quantity,
      unit: BASE.unit,
      movement_type: BASE.movement_type,
      external_version: BASE.external_version,
      external_movement_id: BASE.external_movement_id,
      supplier_bill_number: BASE.supplier_bill_number,
      omc_product_code: BASE.omc_product_code,
      source_reference: BASE.source_reference,
    }
    const second = validateFuelMovementInput(shuffled)
    expect(second.ok).toBe(true)
    if (!second.ok) return

    expect(computeFuelMovementDigest(first.value)).toBe(
      computeFuelMovementDigest(second.value)
    )
    expect(computeFuelMovementDigest(first.value)).toMatch(/^[0-9a-f]{64}$/)
  })

  it("changes when quantity changes", () => {
    const first = validateFuelMovementInput(BASE)
    const second = validateFuelMovementInput({ ...BASE, quantity: "999" })
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    if (!first.ok || !second.ok) return
    expect(computeFuelMovementDigest(first.value)).not.toBe(
      computeFuelMovementDigest(second.value)
    )
  })
})
