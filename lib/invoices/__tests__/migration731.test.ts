/**
 * Stage 14 Fix 03 migration guard: issuance evidence, line insertion and full
 * petroleum snapshot immutability.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(
    process.cwd(),
    "supabase/migrations/731_invoice_petroleum_issuance_evidence_guard.sql"
  ),
  "utf8"
)

describe("migration 731 petroleum issuance evidence guard", () => {
  it("only allows petroleum lines to be added to drafts", () => {
    expect(sql).toMatch(/assert_invoice_petroleum_line_insert_draft_only/)
    expect(sql).toMatch(/PETROLEUM_LINE_INSERT_FORBIDDEN/)
    expect(sql).toMatch(/BEFORE INSERT ON public\.invoice_items/)
  })

  it("freezes the full petroleum snapshot after draft", () => {
    expect(sql).toMatch(/assert_invoice_petroleum_snapshot_immutable/)
    expect(sql).toMatch(/PETROLEUM_SNAPSHOT_IMMUTABLE/)
    expect(sql).toMatch(/petroleum_levies IS DISTINCT FROM NEW\.petroleum_levies/)
    expect(sql).toMatch(/petroleum_transaction_date IS DISTINCT FROM NEW\.petroleum_transaction_date/)
    expect(sql).toMatch(/petroleum_quantity IS DISTINCT FROM NEW\.petroleum_quantity/)
  })

  it("revalidates approved, effective and tenant-bound evidence at issuance", () => {
    expect(sql).toMatch(/assert_invoice_petroleum_evidence_resolved/)
    expect(sql).toMatch(/CREATE CONSTRAINT TRIGGER trigger_assert_invoice_petroleum_evidence_resolved/)
    expect(sql).toMatch(/c\.business_id = NEW\.business_id/)
    expect(sql).toMatch(/c\.product_id = v_line\.petroleum_product_id/)
    expect(sql).toMatch(/c\.status = 'approved'/)
    expect(sql).toMatch(/v_transaction_date BETWEEN c\.effective_start_date AND c\.effective_end_date/)
    expect(sql).toMatch(/PETROLEUM_VAT_EVIDENCE_STALE/)
    expect(sql).toMatch(/PETROLEUM_PRODUCT_NOT_MAPPED/)
    expect(sql).toMatch(/PETROLEUM_MODULE_DISABLED/)
  })

  it("does not rewrite existing rows or journal history", () => {
    expect(sql).not.toMatch(/UPDATE\s+public\.invoice_items\s+SET/i)
    expect(sql).not.toMatch(/UPDATE\s+public\.invoices\s+SET/i)
    expect(sql).not.toMatch(/UPDATE\s+public\.journal_entry_lines/i)
    expect(sql).not.toMatch(/DELETE FROM public\.invoice_items/i)
  })
})
