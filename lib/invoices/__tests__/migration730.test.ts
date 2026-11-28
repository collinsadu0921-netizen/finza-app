/**
 * Stage 14 Fix 03 migration guard: evidence binding, identity immutability and
 * deletion protection.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(
    process.cwd(),
    "supabase/migrations/730_invoice_petroleum_evidence_binding_and_immutability.sql"
  ),
  "utf8"
)

describe("migration 730 petroleum evidence binding", () => {
  it("requires classification evidence and a transaction date for new petroleum lines", () => {
    expect(sql).toMatch(/invoice_items_petroleum_vat_classification_required_check/)
    expect(sql).toMatch(/invoice_items_petroleum_transaction_date_required_check/)
    expect(sql).toMatch(/NOT VALID/)
  })

  it("binds evidence to business, product, approved classification and effective date", () => {
    expect(sql).toMatch(/validate_invoice_petroleum_vat_evidence/)
    expect(sql).toMatch(/c\.business_id = v_business_id/)
    expect(sql).toMatch(/c\.product_id = NEW\.petroleum_product_id/)
    expect(sql).toMatch(/c\.status = 'approved'/)
    expect(sql).toMatch(/v_transaction_date BETWEEN c\.effective_start_date AND c\.effective_end_date/)
    expect(sql).toMatch(/PETROLEUM_VAT_EVIDENCE_MISMATCH/)
  })

  it("checks tenant mapping, product activity and module availability", () => {
    expect(sql).toMatch(/m\.business_id = v_business_id/)
    expect(sql).toMatch(/m\.is_active = TRUE/)
    expect(sql).toMatch(/PETROLEUM_PRODUCT_NOT_MAPPED/)
    expect(sql).toMatch(/PETROLEUM_PRODUCT_INACTIVE/)
    expect(sql).toMatch(/PETROLEUM_MODULE_DISABLED/)
  })

  it("protects issued petroleum identity and deletion", () => {
    expect(sql).toMatch(/assert_invoice_petroleum_identity_immutable/)
    expect(sql).toMatch(/PETROLEUM_IDENTITY_IMMUTABLE/)
    expect(sql).toMatch(/assert_invoice_petroleum_line_not_deleted/)
    expect(sql).toMatch(/PETROLEUM_LINE_DELETE_FORBIDDEN/)
    expect(sql).toMatch(/assert_invoice_petroleum_delete_allowed/)
    expect(sql).toMatch(/PETROLEUM_INVOICE_DELETE_FORBIDDEN/)
  })

  it("does not alter SPT accounting or historical journals", () => {
    expect(sql).not.toMatch(/PETROLEUM_SPT_ACCOUNTING_UNRESOLVED/)
    expect(sql).not.toMatch(/UPDATE\s+public\.journal_entry_lines/i)
    expect(sql).not.toMatch(/UPDATE\s+public\.invoices\s+SET/i)
  })
})
