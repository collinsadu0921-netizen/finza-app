/**
 * Stage 10 database-boundary guard for petroleum VAT submissions.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "fs"
import { join } from "path"

const sql = readFileSync(
  join(process.cwd(), "supabase/migrations/715_petroleum_vat_return_submission_guard.sql"),
  "utf8"
)

describe("petroleum VAT return submission guard", () => {
  it("enforces reconciliation for submitted and paid transitions", () => {
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.finza_guard_petroleum_vat_return_status/)
    expect(sql).toMatch(/NEW\.status IN \('submitted', 'paid'\)/)
    expect(sql).toMatch(/get_petroleum_vat_return_reconciliation/)
    expect(sql).toMatch(/PETROLEUM_VAT_RETURN_NOT_RECONCILED/)
    expect(sql).toMatch(/AFTER UPDATE OF status ON public\.vat_returns/)
    expect(sql).toMatch(/SECURITY DEFINER/)
  })

  it("does not write financial records or recalculate tax", () => {
    expect(sql).not.toMatch(/INSERT INTO public\./)
    expect(sql).not.toMatch(/UPDATE public\./)
    expect(sql).not.toMatch(/DELETE FROM public\./)
    expect(sql).not.toMatch(/calculateGhana|post_journal_entry/)
  })
})
