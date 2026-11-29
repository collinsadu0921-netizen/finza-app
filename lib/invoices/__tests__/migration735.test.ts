/**
 * Stage 14 cleanup — invoice SPT removal and simplified calculation backstop.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(process.cwd(), "supabase/migrations/735_petroleum_invoice_cleanup.sql"),
  "utf8"
)

describe("migration 735 petroleum invoice cleanup", () => {
  it("removes the invoice-side SPT posting and guards", () => {
    expect(sql).toMatch(/DROP TRIGGER IF EXISTS trigger_post_invoice_petroleum_spt/)
    expect(sql).toMatch(/DROP TRIGGER IF EXISTS trigger_post_credit_note_petroleum_spt/)
    expect(sql).toMatch(/DROP FUNCTION IF EXISTS public\.post_invoice_petroleum_spt/)
    expect(sql).toMatch(/DROP FUNCTION IF EXISTS public\.post_credit_note_petroleum_spt/)
    expect(sql).toMatch(/DROP FUNCTION IF EXISTS public\.invoice_petroleum_has_due_spt/)
  })

  it("restores the standard ledger function", () => {
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.post_journal_entry/)
    expect(sql).toMatch(/Revenue journal entries must reference an issued invoice/)
  })

  it("keeps a lightweight invoice evidence backstop", () => {
    expect(sql).toMatch(/invoice_petroleum_calculation_is_current/)
    expect(sql).toMatch(/petroleum_config_fingerprint.*\^\[0-9a-f\]\{64\}\$/)
    expect(sql).toMatch(/v_component_count <> v_required_count/)
    expect(sql).toMatch(/r\.version = \(v_component->>'rule_version'\)::INTEGER/)
    expect(sql).toMatch(/v_expected := round\(v_rule\.fixed_amount \* v_qty/)
    expect(sql).toMatch(/v_sum IS DISTINCT FROM v_item\.petroleum_calculated_total/)
  })

  it("keeps the existing issuance trigger but no SPT liability trigger", () => {
    expect(sql).not.toMatch(/DROP TRIGGER IF EXISTS trigger_assert_invoice_petroleum_calculation_current/)
    expect(sql).not.toMatch(/CREATE TRIGGER trigger_post_invoice_petroleum_spt/)
    expect(sql).not.toMatch(/CREATE TRIGGER trigger_post_credit_note_petroleum_spt/)
  })
})
