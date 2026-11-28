/**
 * Stage 14 Fix 02 migration guard: approved classification evidence, four
 * treatments, dual-identity rejection and issued-evidence immutability.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(
    process.cwd(),
    "supabase/migrations/729_invoice_petroleum_vat_classification_evidence.sql"
  ),
  "utf8"
)

describe("migration 729 invoice petroleum VAT classification evidence", () => {
  it("persists the approved classification identity and legal evidence", () => {
    expect(sql).toMatch(/petroleum_vat_classification_id UUID/)
    expect(sql).toMatch(/petroleum_vat_classification_version INTEGER/)
    expect(sql).toMatch(/petroleum_vat_legal_reference TEXT/)
    expect(sql).toMatch(/petroleum_vat_effective_start DATE/)
    expect(sql).toMatch(/petroleum_vat_effective_end DATE/)
    expect(sql).toMatch(/REFERENCES public\.petroleum_vat_product_classifications\(id\)/)
  })

  it("supports the four treatments and preserves legacy taxable rows", () => {
    expect(sql).toMatch(/'standard'/)
    expect(sql).toMatch(/'zero_rated'/)
    expect(sql).toMatch(/'exempt'/)
    expect(sql).toMatch(/'out_of_scope'/)
    expect(sql).toMatch(/'taxable'/)
  })

  it("rejects mixed ordinary and petroleum identities without rewriting legacy rows", () => {
    expect(sql).toMatch(/invoice_items_petroleum_vat_identity_check/)
    expect(sql).toMatch(/product_service_id IS NULL AND material_id IS NULL/)
    expect(sql).toMatch(/NOT VALID/)
  })

  it("requires complete evidence when a classification is recorded", () => {
    expect(sql).toMatch(/invoice_items_petroleum_vat_evidence_check/)
    expect(sql).toMatch(/petroleum_vat_effective_end >= petroleum_vat_effective_start/)
  })

  it("immutably protects issued petroleum VAT evidence", () => {
    expect(sql).toMatch(/assert_invoice_petroleum_vat_evidence_only_on_draft/)
    expect(sql).toMatch(/BEFORE UPDATE OF/)
    expect(sql).toMatch(/PETROLEUM_VAT_EVIDENCE_IMMUTABLE/)
  })

  it("does not alter SPT guards or historical journals", () => {
    expect(sql).not.toMatch(/PETROLEUM_SPT_ACCOUNTING_UNRESOLVED/)
    expect(sql).not.toMatch(/UPDATE\s+public\.invoices\s+SET/i)
    expect(sql).not.toMatch(/UPDATE\s+public\.journal_entry_lines/i)
  })
})
