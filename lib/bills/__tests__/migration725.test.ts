/**
 * Stage 13 migration guard. Asserts the Supplier Bill petroleum breakdown is
 * additive, evidence-only, and cannot be opened/posted while unresolved.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(process.cwd(), "supabase/migrations/725_supplier_bill_petroleum_levies.sql"),
  "utf8"
)

describe("migration 725 supplier bill petroleum levies", () => {
  it("adds bill-line petroleum columns without touching existing tables", () => {
    expect(sql).toMatch(/ALTER TABLE public\.bill_items/)
    expect(sql).toMatch(/petroleum_product_id UUID/)
    expect(sql).toMatch(/petroleum_product_code TEXT/)
    expect(sql).toMatch(/petroleum_unit TEXT/)
    expect(sql).toMatch(/petroleum_quantity NUMERIC\(18,6\)/)
    expect(sql).toMatch(/petroleum_transaction_date DATE/)
    expect(sql).toMatch(/petroleum_levy_treatment TEXT/)
    expect(sql).toMatch(/petroleum_calculation_status TEXT/)
    expect(sql).toMatch(/petroleum_levies JSONB NOT NULL DEFAULT '\[\]'::jsonb/)
    expect(sql).toMatch(/petroleum_calculated_total NUMERIC\(18,2\)/)
    expect(sql).toMatch(/petroleum_supplier_total NUMERIC\(18,2\)/)
    expect(sql).toMatch(/petroleum_difference_total NUMERIC\(18,2\)/)
    expect(sql).toMatch(/petroleum_config_fingerprint TEXT/)
    expect(sql).not.toMatch(/DROP TABLE/)
    expect(sql).not.toMatch(/DELETE FROM/)
  })

  it("constrains treatment, status and non-petroleum lines", () => {
    expect(sql).toMatch(/petroleum_levy_treatment IN \('included', 'separate'\)/)
    expect(sql).toMatch(/'configuration_missing'/)
    expect(sql).toMatch(/'legal_confirmation_required'/)
    expect(sql).toMatch(/'invalid_source'/)
    expect(sql).toMatch(/petroleum_product_id IS NOT NULL/)
    expect(sql).toMatch(/petroleum_levies = '\[\]'::jsonb/)
  })

  it("guards opening/posting an unresolved petroleum line", () => {
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.assert_bill_petroleum_levies_resolved/)
    expect(sql).toMatch(/NEW\.status IN \('open', 'partially_paid', 'paid', 'overdue'\)/)
    expect(sql).toMatch(/PETROLEUM_LEVY_UNRESOLVED/)
    expect(sql).toMatch(/NOT IN \('ready', 'discrepancy'\)/)
    expect(sql).toMatch(/BEFORE UPDATE OF status ON public\.bills/)
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.assert_bill_petroleum_levies_resolved/)
  })

  it("does not create a second ledger, tax line or statutory payable", () => {
    expect(sql).not.toMatch(/CREATE TABLE/)
    expect(sql).not.toMatch(/journal_entry/i)
    expect(sql).not.toMatch(/INSERT INTO public\.bills/)
    expect(sql).not.toMatch(/tax_lines/)
  })
})
