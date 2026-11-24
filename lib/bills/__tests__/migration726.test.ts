/**
 * Stage 13 Fix 01 migration guard: explicit price basis, uniqueness and
 * finalization guards.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(
    process.cwd(),
    "supabase/migrations/726_supplier_bill_petroleum_totals_and_uniqueness.sql"
  ),
  "utf8"
)

describe("migration 726 supplier bill petroleum totals and uniqueness", () => {
  it("adds the explicit price basis and payable levy columns", () => {
    expect(sql).toMatch(/petroleum_pricing_basis_version SMALLINT NOT NULL DEFAULT 1/)
    expect(sql).toMatch(/petroleum_payable_levy_total NUMERIC\(18,2\)/)
    expect(sql).toMatch(/petroleum_supplier_amounts_complete BOOLEAN NOT NULL DEFAULT FALSE/)
    expect(sql).toMatch(/petroleum_pricing_basis_version IN \(1, 2\)/)
    expect(sql).toMatch(/'reconciliation_required'/)
  })

  it("enforces supplier invoice uniqueness per business, supplier and reference", () => {
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS bills_active_supplier_reference_key/)
    expect(sql).toMatch(/business_id,/)
    expect(sql).toMatch(/COALESCE\(supplier_id::text, 'name:' \|\| lower\(btrim\(supplier_name\)\)\)/)
    expect(sql).toMatch(/lower\(btrim\(bill_number\)\)/)
    expect(sql).toMatch(/WHERE deleted_at IS NULL/)
    expect(sql).toMatch(/DUPLICATE_BILL_REFERENCES/)
  })

  it("treats unresolved and legacy petroleum lines as not finalized", () => {
    expect(sql).toMatch(/bill_petroleum_levies_are_resolved/)
    expect(sql).toMatch(/NOT IN \('ready', 'discrepancy'\)/)
    expect(sql).toMatch(/petroleum_pricing_basis_version, 1\) < 2/)
  })

  it("protects insertion, status transitions and journal posting", () => {
    expect(sql).toMatch(/CREATE CONSTRAINT TRIGGER trigger_assert_bill_petroleum_levies_resolved/)
    expect(sql).toMatch(/AFTER INSERT OR UPDATE OF status ON public\.bills/)
    expect(sql).toMatch(/DEFERRABLE INITIALLY DEFERRED/)
    expect(sql).toMatch(/CREATE TRIGGER trigger_assert_petroleum_line_only_on_draft/)
    expect(sql).toMatch(/PETROLEUM_LINE_REQUIRES_DRAFT/)
    expect(sql).toMatch(/CREATE TRIGGER trigger_assert_bill_journal_petroleum_resolved/)
    expect(sql).toMatch(/BEFORE INSERT ON public\.journal_entries/)
    expect(sql).toMatch(/PETROLEUM_LEVY_UNRESOLVED/)
  })

  it("does not rewrite prior migrations or introduce a second ledger", () => {
    expect(sql).not.toMatch(/DROP TABLE/)
    expect(sql).not.toMatch(/DELETE FROM public\.bills/)
    expect(sql).not.toMatch(/UPDATE public\.bills/)
    expect(sql).not.toMatch(/journal_entry_lines/)
    expect(sql).not.toMatch(/INSERT INTO public\.journal_entries/)
    expect(sql).not.toMatch(/post_bill_to_ledger/)
  })
})
