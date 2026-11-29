/**
 * Stage 14 Fix 05 — database backstop for stale petroleum calculations.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(
    process.cwd(),
    "supabase/migrations/732_invoice_petroleum_calculation_current_guard.sql"
  ),
  "utf8"
)

describe("migration 732 petroleum calculation current guard", () => {
  it("re-derives applicability, rule, liability and expected amount", () => {
    expect(sql).toMatch(/invoice_petroleum_calculation_is_current/)
    expect(sql).toMatch(/petroleum_product_levy_applicability/)
    expect(sql).toMatch(/petroleum_tax_rules/)
    expect(sql).toMatch(/petroleum_tax_liability_configs/)
    expect(sql).toMatch(/v_expected := round\(v_rule\.fixed_amount \* v_qty/)
    expect(sql).toMatch(/v_expected := round\(v_net \* v_rule\.rate_percent \/ 100/)
  })

  it("compares stored components, rule versions and amounts", () => {
    expect(sql).toMatch(/v_stored->>'rule_id'/)
    expect(sql).toMatch(/v_stored->>'rule_version'/)
    expect(sql).toMatch(/v_stored->>'calculated_amount'/)
    expect(sql).toMatch(/v_expected_count <> v_stored_count/)
  })

  it("fails closed on missing applicability and unverified levies", () => {
    expect(sql).toMatch(/v_app\.applicability = 'unverified'/)
    expect(sql).toMatch(/no approved applicability decision|a\.status = 'approved'/)
    expect(sql).toMatch(/PETROLEUM_CALCULATION_STALE/)
  })

  it("is an issuance constraint trigger that leaves ordinary invoices alone", () => {
    expect(sql).toMatch(/CREATE CONSTRAINT TRIGGER trigger_assert_invoice_petroleum_calculation_current/)
    expect(sql).toMatch(/NEW\.status IN \('sent', 'paid', 'partially_paid'\)/)
    expect(sql).toMatch(/petroleum_product_id IS NOT NULL/)
  })
})
