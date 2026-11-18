/**
 * Stage 09 migration guards — statutory workpapers, reconciliation, filing and
 * payment tracking without a second ledger, tax engine or automatic filing.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "fs"
import { join } from "path"

const sql = readFileSync(
  join(process.cwd(), "supabase/migrations/713_petroleum_statutory_workpapers.sql"),
  "utf8"
)

describe("Stage 09 statutory schema", () => {
  it("adds obligation configuration with no hardcoded deadline or responsible party", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_statutory_obligation_configs/)
    expect(sql).toMatch(/reporting_frequency TEXT NOT NULL/)
    expect(sql).toMatch(/return_type TEXT NOT NULL/)
    expect(sql).toMatch(/responsible_entity TEXT NOT NULL/)
    expect(sql).toMatch(/due_month_offset SMALLINT NOT NULL/)
    expect(sql).toMatch(/due_day_of_month SMALLINT NOT NULL/)
    expect(sql).toMatch(/official_source_reference TEXT NOT NULL/)
    expect(sql).toMatch(/EXCLUDE USING GIST/)
    expect(sql).toMatch(/PETROLEUM_SELF_APPROVAL_NOT_ALLOWED/)
    expect(sql).not.toMatch(/due_month_offset SMALLINT NOT NULL DEFAULT/)
    expect(sql).not.toMatch(/due_day_of_month SMALLINT NOT NULL DEFAULT/)
    expect(sql).not.toMatch(/responsible_entity TEXT[^\n]*DEFAULT 'omc'/)
  })

  it("stores versioned workpapers and component lines", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_statutory_workpapers/)
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_statutory_workpaper_lines/)
    expect(sql).toMatch(/source_fingerprint TEXT NOT NULL/)
    expect(sql).toMatch(/calculated_total NUMERIC\(18,2\)/)
    expect(sql).toMatch(/recognized_total NUMERIC\(18,2\)/)
    expect(sql).toMatch(/omc_remittable_total NUMERIC\(18,2\)/)
    expect(sql).toMatch(/reconciliation JSONB NOT NULL/)
    expect(sql).toMatch(/missing_info JSONB NOT NULL/)
    expect(sql).toMatch(/treatment TEXT NOT NULL CHECK/)
    expect(sql).toMatch(/recognized_liability NUMERIC\(18,2\)/)
    expect(sql).toMatch(/batch_refs JSONB NOT NULL/)
    expect(sql).toMatch(/journal_refs JSONB NOT NULL/)
  })

  it("separates filing evidence from payment/credit evidence", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_statutory_filings/)
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_statutory_payments/)
    expect(sql).toMatch(/acknowledgement_reference TEXT NOT NULL/)
    expect(sql).toMatch(/filed_amount NUMERIC\(18,2\) NOT NULL CHECK \(filed_amount > 0\)/)
    expect(sql).toMatch(/entry_type TEXT NOT NULL CHECK \(entry_type IN \('payment', 'credit', 'adjustment'\)\)/)
    expect(sql).toMatch(/journal_entry_id UUID REFERENCES public\.journal_entries\(id\)/)
    expect(sql).toMatch(/PETROLEUM_STATUTORY_PAYMENTS_IDENTITY_KEY|petroleum_statutory_payments_identity_key/)
  })
})

describe("Stage 09 controls", () => {
  it("keeps approved workpapers, lines, filings and payments immutable", () => {
    expect(sql).toMatch(/PETROLEUM_STATUTORY_WORKPAPER_IMMUTABLE/)
    expect(sql).toMatch(/PETROLEUM_STATUTORY_LINE_IMMUTABLE/)
    expect(sql).toMatch(/PETROLEUM_STATUTORY_FILING_IMMUTABLE/)
    expect(sql).toMatch(/PETROLEUM_STATUTORY_PAYMENT_IMMUTABLE/)
    expect(sql).toMatch(/BEFORE UPDATE ON public\.petroleum_statutory_workpapers/)
    expect(sql).toMatch(/BEFORE UPDATE OR DELETE ON public\.petroleum_statutory_workpaper_lines/)
    expect(sql).toMatch(/BEFORE UPDATE ON public\.petroleum_statutory_filings/)
    expect(sql).toMatch(/BEFORE UPDATE OR DELETE ON public\.petroleum_statutory_payments/)
  })

  it("enforces maker-checker and source-fingerprint invalidation", () => {
    expect(sql).toMatch(/prepared_by = p_approved_by OR v_row\.submitted_by = p_approved_by/)
    expect(sql).toMatch(/PETROLEUM_STATUTORY_WORKPAPER_STALE/)
    expect(sql).toMatch(/p_expected_fingerprint IS DISTINCT FROM v_row\.source_fingerprint/)
    expect(sql).toMatch(/created_by = p_approved_by/)
  })

  it("revalidates the approved workpaper at filing time", () => {
    expect(sql).toMatch(/p_expected_fingerprint TEXT DEFAULT NULL/)
    expect(sql).toMatch(/PETROLEUM_STATUTORY_WORKPAPER_STALE/)
    expect(sql).toMatch(/before filing/)
    expect(sql).toMatch(/before amending the filing/)
  })

  it("rejects filing amounts that differ from the approved recognised liability", () => {
    expect(sql).toMatch(/PETROLEUM_STATUTORY_FILING_AMOUNT_MISMATCH/)
    expect(sql).toMatch(/ABS\(v_recognized - p_filed_amount\) > 0\.01/)
    expect(sql).toMatch(/PETROLEUM_STATUTORY_CONFIG_REQUIRED/)
    expect(sql).toMatch(/responsible_entity <> 'omc'/)
  })

  it("makes filing and payment recording idempotent", () => {
    expect(sql).toMatch(/acknowledgement_reference = BTRIM\(p_acknowledgement_reference\)/)
    expect(sql).toMatch(/p\.reference = BTRIM\(p_reference\)/)
    expect(sql).toMatch(/RETURN QUERY SELECT v_existing\.id/)
    expect(sql).toMatch(/petroleum_statutory_filings_ack_key/)
    expect(sql).toMatch(/petroleum_statutory_payments_identity_key/)
  })

  it("never posts journals, files returns or changes the ledger", () => {
    expect(sql).not.toMatch(/post_journal_entry/)
    expect(sql).not.toMatch(/INSERT INTO public\.journal_entries/i)
    expect(sql).not.toMatch(/UPDATE public\.journal_entries/i)
    expect(sql).not.toMatch(/INSERT INTO public\.vat_returns|UPDATE public\.vat_returns/i)
    expect(sql).not.toMatch(/INSERT INTO public\.cit_provisions|UPDATE public\.cit_provisions/i)
    expect(sql).not.toMatch(/DELETE FROM public\./)
  })

  it("does not hardcode statutory rates", () => {
    expect(sql).not.toMatch(/0\.15|0\.025|2\.5\s*%|15\s*%|5\s*%/)
    expect(sql).not.toMatch(/rate_percent\s+NUMERIC[^\n]*DEFAULT/i)
  })

  it("uses business-scoped RLS and service-role-only writes", () => {
    expect(sql).toMatch(/ENABLE ROW LEVEL SECURITY/)
    expect(sql).toMatch(/finza_user_can_access_business/)
    expect(sql).toMatch(/REVOKE ALL ON TABLE public\.%I FROM anon, authenticated/)
    for (const fn of [
      "upsert_petroleum_statutory_obligation_config",
      "approve_petroleum_statutory_obligation_config",
      "save_petroleum_statutory_workpaper",
      "submit_petroleum_statutory_workpaper",
      "approve_petroleum_statutory_workpaper",
      "record_petroleum_statutory_filing",
      "amend_petroleum_statutory_filing",
      "mark_petroleum_statutory_amendment_required",
      "record_petroleum_statutory_payment",
    ]) {
      expect(sql).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\([^)]*\\) FROM PUBLIC, anon, authenticated`))
      expect(sql).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}\\([^)]*\\) TO service_role`))
    }
  })
})
