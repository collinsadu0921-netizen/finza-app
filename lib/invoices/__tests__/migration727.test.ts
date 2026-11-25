/**
 * Stage 14 migration guard: invoice petroleum disclosure is informational only
 * and finalization/posting remains fail-closed.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(process.cwd(), "supabase/migrations/727_customer_invoice_petroleum_levies.sql"),
  "utf8"
)

describe("migration 727 customer invoice petroleum levies", () => {
  it("adds invoice-line petroleum evidence columns", () => {
    expect(sql).toMatch(/ALTER TABLE public\.invoice_items/)
    expect(sql).toMatch(/petroleum_product_id UUID/)
    expect(sql).toMatch(/petroleum_product_code TEXT/)
    expect(sql).toMatch(/petroleum_unit TEXT/)
    expect(sql).toMatch(/petroleum_quantity NUMERIC\(18,6\)/)
    expect(sql).toMatch(/petroleum_transaction_date DATE/)
    expect(sql).toMatch(/petroleum_charge_treatment TEXT/)
    expect(sql).toMatch(/petroleum_calculation_status TEXT/)
    expect(sql).toMatch(/petroleum_levies JSONB NOT NULL DEFAULT '\[\]'::jsonb/)
    expect(sql).toMatch(/petroleum_calculated_total NUMERIC\(18,2\)/)
    expect(sql).toMatch(/petroleum_config_fingerprint TEXT/)
    expect(sql).toMatch(/petroleum_calculation_version SMALLINT NOT NULL DEFAULT 1/)
  })

  it("allows only included treatment with no customer payable addition", () => {
    expect(sql).toMatch(/petroleum_charge_treatment = 'included'/)
    expect(sql).toMatch(/CHECK \(petroleum_payable_levy_total IS NULL\)/)
    expect(sql).not.toMatch(/'separate'/)
  })

  it("guards invoice issuance and any invoice journal posting", () => {
    expect(sql).toMatch(/invoice_petroleum_levies_are_resolved/)
    expect(sql).toMatch(/NOT IN \('ready', 'discrepancy'\)/)
    expect(sql).toMatch(/CREATE CONSTRAINT TRIGGER trigger_assert_invoice_petroleum_levies_resolved/)
    expect(sql).toMatch(/AFTER INSERT OR UPDATE OF status ON public\.invoices/)
    expect(sql).toMatch(/DEFERRABLE INITIALLY DEFERRED/)
    expect(sql).toMatch(/PETROLEUM_LINE_REQUIRES_DRAFT/)
    expect(sql).toMatch(/BEFORE INSERT ON public\.journal_entries/)
    expect(sql).toMatch(/reference_type = 'invoice'/)
    expect(sql).toMatch(/PETROLEUM_LEVY_UNRESOLVED/)
  })

  it("does not create tax lines, payables or ledger entries", () => {
    expect(sql).not.toMatch(/ADD COLUMN[^;]*tax_lines/)
    expect(sql).not.toMatch(/INSERT INTO public\.journal_entries/)
    expect(sql).not.toMatch(/UPDATE\s+public\.invoices\s+SET/i)
    expect(sql).not.toMatch(/post_invoice_to_ledger/)
  })
})
