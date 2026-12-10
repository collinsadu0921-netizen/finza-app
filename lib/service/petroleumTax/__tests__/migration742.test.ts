/**
 * Stage 02 migration guard: external fuel movement evidence and matching.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(process.cwd(), "supabase/migrations/742_petroleum_fuel_movements.sql"),
  "utf8"
)

describe("migration 742 petroleum fuel movements", () => {
  it("creates immutable movement, rejection and audit tables", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_fuel_movements/)
    expect(sql).toMatch(/external_movement_id TEXT NOT NULL/)
    expect(sql).toMatch(/movement_type TEXT NOT NULL CHECK/)
    expect(sql).toMatch(/parent_movement_id UUID REFERENCES public\.petroleum_fuel_movements/)
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_fuel_movement_rejections/)
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_fuel_movement_audit/)
    expect(sql).toMatch(/PETROLEUM_MOVEMENT_IMMUTABLE/)
  })

  it("enforces tenant-scoped idempotency and one live receipt match", () => {
    expect(sql).toMatch(
      /UNIQUE \(business_id, source_system, external_movement_id, external_version\)/
    )
    expect(sql).toMatch(/petroleum_fuel_movements_one_active_receipt_idx/)
    expect(sql).toMatch(/matched_inventory_receipt_id IS NOT NULL/)
    expect(sql).toMatch(/status IN \('matched', 'recorded'\)/)
  })

  it("matches receipts using bill number, product and quantity only", () => {
    expect(sql).toMatch(/lower\(BTRIM\(b\.bill_number\)\) = lower\(BTRIM\(p_supplier_bill_number\)\)/)
    expect(sql).toMatch(/bi\.petroleum_product_id = p_product_id/)
    expect(sql).toMatch(/bi\.qty = p_quantity/)
    expect(sql).toMatch(/PRODUCT_QUANTITY_MISMATCH/)
    expect(sql).toMatch(/SUPPLIER_BILL_NOT_FOUND/)
    expect(sql).toMatch(/AMBIGUOUS_INVENTORY_RECEIPT/)
    expect(sql).toMatch(/INVENTORY_RECEIPT_ALREADY_MATCHED/)
  })

  it("records sales evidence without journals or COGS", () => {
    expect(sql).toMatch(/SALES_EVIDENCE_RECORDED/)
    expect(sql).not.toMatch(/INSERT INTO public\.journal_entries/)
    expect(sql).not.toMatch(/post_journal_entry\(/)
  })

  it("links corrections and reversals without deleting history", () => {
    expect(sql).toMatch(/CORRECTION_REQUIRES_REVIEW/)
    expect(sql).toMatch(/REVERSAL_RECORDED/)
    expect(sql).toMatch(/superseded_by_movement_id/)
    expect(sql).toMatch(/reversed_by_movement_id/)
    expect(sql).not.toMatch(/DELETE FROM public\.petroleum_fuel_movements/)
  })
})
