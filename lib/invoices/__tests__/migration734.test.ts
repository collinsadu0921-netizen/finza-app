/**
 * Stage 14 Fix 05 — dedicated SPT journal reference types.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(
    process.cwd(),
    "supabase/migrations/734_post_journal_entry_petroleum_spt_types.sql"
  ),
  "utf8"
)

describe("migration 734 petroleum SPT journal reference types", () => {
  it("allows invoice SPT postings only for issued invoices", () => {
    expect(sql).toMatch(/p_reference_type = 'invoice_petroleum_spt'/)
    expect(sql).toMatch(/invoice_status NOT IN \('sent', 'paid', 'partially_paid'\)/)
  })

  it("allows credit note SPT reversals only for applied credit notes", () => {
    expect(sql).toMatch(/p_reference_type = 'credit_note_petroleum_spt'/)
    expect(sql).toMatch(/status = 'applied'/)
  })

  it("preserves the existing revenue and tenant guards", () => {
    expect(sql).toMatch(/has_revenue_line/)
    expect(sql).toMatch(/LEDGER_POSTING_ACCOUNT_INVALID/)
    expect(sql).toMatch(/Journal entry must balance/)
  })
})
