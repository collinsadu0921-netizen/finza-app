/**
 * Stage 14 Fix 01 migration guard: petroleum VAT classification evidence and
 * fail-closed SPT accounting on invoice issuance/posting.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(process.cwd(), "supabase/migrations/728_invoice_petroleum_vat_and_spt_guards.sql"),
  "utf8"
)

describe("migration 728 petroleum VAT and SPT guards", () => {
  it("persists the VAT classification used for a petroleum line", () => {
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS petroleum_vat_treatment TEXT/)
    expect(sql).toMatch(/petroleum_vat_treatment IN \('exempt', 'taxable'\)/)
    expect(sql).toMatch(/petroleum_product_id IS NOT NULL/)
  })

  it("detects a calculated SPT component without guessing from totals", () => {
    expect(sql).toMatch(/invoice_petroleum_has_due_spt/)
    expect(sql).toMatch(/upper\(coalesce\(levy->>'component_code', ''\)\) = 'SPT'/)
    expect(sql).toMatch(/left\(upper\(coalesce\(levy->>'component_code', ''\)\), 4\) = 'SPT_'/)
    expect(sql).toMatch(/SPECIAL_PETROLEUM/)
    expect(sql).toMatch(/calculated_amount/)
    expect(sql).toMatch(/'calculated_amount'\)::numeric > 0/)
  })

  it("fails closed on issuance and on any invoice journal", () => {
    expect(sql).toMatch(/PETROLEUM_SPT_ACCOUNTING_UNRESOLVED/)
    expect(sql).toMatch(/trigger_assert_invoice_petroleum_spt_accounting_resolved/)
    expect(sql).toMatch(/AFTER INSERT OR UPDATE OF status ON public\.invoices/)
    expect(sql).toMatch(/DEFERRABLE INITIALLY DEFERRED/)
    expect(sql).toMatch(/trigger_assert_invoice_journal_spt_accounting_resolved/)
    expect(sql).toMatch(/BEFORE INSERT ON public\.journal_entries/)
    expect(sql).toMatch(/reference_type = 'invoice'/)
  })

  it("does not rewrite the invoice ledger function or historical journals", () => {
    expect(sql).not.toMatch(/CREATE OR REPLACE FUNCTION public\.post_invoice_to_ledger/)
    expect(sql).not.toMatch(/UPDATE\s+public\.journal_entry_lines/i)
    expect(sql).not.toMatch(/DELETE\s+FROM\s+public\.journal_entries/i)
    expect(sql).not.toMatch(/UPDATE\s+public\.invoices\s+SET/i)
  })
})
