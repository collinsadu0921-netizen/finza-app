/**
 * Stage 02 fix guard: cumulative partial receipt matching.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(
    process.cwd(),
    "supabase/migrations/743_petroleum_partial_receipt_matching.sql"
  ),
  "utf8"
)

describe("migration 743 partial receipt matching", () => {
  it("removes the one-live-receipt constraint and adds a cumulative index", () => {
    expect(sql).toMatch(
      /DROP INDEX IF EXISTS public\.petroleum_fuel_movements_one_active_receipt_idx/
    )
    expect(sql).toMatch(/petroleum_fuel_movements_receipt_match_idx/)
    expect(sql).not.toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS petroleum_fuel_movements_one_active_receipt_idx/)
  })

  it("exposes billed, received and remaining quantities", () => {
    expect(sql).toMatch(/CREATE OR REPLACE VIEW public\.petroleum_fuel_receipt_positions/)
    expect(sql).toMatch(/WITH \(security_invoker = true\)/)
    expect(sql).toMatch(/billed_quantity/)
    expect(sql).toMatch(/received_quantity/)
    expect(sql).toMatch(/remaining_quantity/)
    expect(sql).toMatch(/active_receipt_count/)
  })

  it("accumulates matched receipts and receipt corrections", () => {
    expect(sql).toMatch(/SUM\(m\.quantity\)/)
    expect(sql).toMatch(/m\.movement_type IN \('receipt', 'correction'\)/)
    expect(sql).toMatch(/m\.status = 'matched'/)
  })

  it("matches partially, completes, and rejects excess without changing the bill", () => {
    expect(sql).toMatch(/MATCHED_PARTIAL_RECEIPT/)
    expect(sql).toMatch(/MATCHED_TO_SUPPLIER_BILL_LINE/)
    expect(sql).toMatch(/BILL_LINE_FULLY_RECEIVED/)
    expect(sql).toMatch(/EXCESS_RECEIPT_QUANTITY/)
    expect(sql).toMatch(/v_remaining_quantity := v_billed_quantity - v_received_quantity/)
    expect(sql).toMatch(/p_quantity > v_remaining_quantity/)
    expect(sql).not.toMatch(/INSERT INTO public\.journal_entries/)
    expect(sql).not.toMatch(/UPDATE public\.bills/)
  })

  it("re-matches receipt corrections after superseding the original", () => {
    expect(sql).toMatch(/a receipt correction quantity must be positive/)
    expect(sql).toMatch(/v_correction\.matched_inventory_receipt_id/)
    expect(sql).toMatch(/UPDATE public\.petroleum_fuel_movements m[\s\S]*status = v_status/)
    expect(sql).toMatch(/superseded_by_movement_id = v_movement_id/)
  })

  it("preserves tenant isolation and identity idempotency", () => {
    expect(sql).toMatch(/r\.business_id = v_integration\.business_id/)
    expect(sql).toMatch(/m\.business_id = v_integration\.business_id/)
    expect(sql).toMatch(/m\.source_system = v_integration\.source_system/)
    expect(sql).toMatch(/PETROLEUM_MOVEMENT_CONFLICT/)
  })
})
