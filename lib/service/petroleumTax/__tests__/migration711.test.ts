/**
 * Stage 07 migration guards — UPPF/dealer financial accounting and reuse of
 * the Stage 06 review/approval and hardened 627 ledger path.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "fs"
import { join } from "path"

const sql = readFileSync(
  join(process.cwd(), "supabase/migrations/711_petroleum_financial_accounting.sql"),
  "utf8"
)

describe("Stage 07 financial schema", () => {
  it("adds tenant configurations and financial source documents", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_financial_configs/)
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_financial_events/)
    expect(sql).toMatch(/debit_account_id UUID NOT NULL REFERENCES public\.accounts\(id\)/)
    expect(sql).toMatch(/credit_account_id UUID NOT NULL REFERENCES public\.accounts\(id\)/)
    expect(sql).toMatch(/principal_agent TEXT CHECK/)
    expect(sql).toMatch(/revenue_presentation TEXT CHECK/)
    expect(sql).toMatch(/settlement_direction TEXT NOT NULL/)
    expect(sql).toMatch(/settlement_type TEXT NOT NULL/)
    expect(sql).toMatch(/requires_contract_reference BOOLEAN/)
    expect(sql).toMatch(/requires_evidence_reference BOOLEAN/)
    expect(sql).toMatch(/allow_over_settlement BOOLEAN/)
  })

  it("enforces effective-dated, maker-checked, non-overlapping configurations", () => {
    expect(sql).toMatch(/EXCLUDE USING GIST/)
    expect(sql).toMatch(/daterange\(effective_start_date, effective_end_date, '\[\]'\) WITH &&/)
    expect(sql).toMatch(/WHERE \(status = 'approved'\)/)
    expect(sql).toMatch(/petroleum_financial_configs_accounts_distinct/)
    expect(sql).toMatch(/PETROLEUM_SELF_APPROVAL_NOT_ALLOWED/)
    expect(sql).toMatch(/created_by = p_approved_by/)
  })

  it("does not create accounts or hardcode tenant account numbers", () => {
    expect(sql).not.toMatch(/INSERT INTO public\.accounts/i)
    expect(sql).not.toMatch(/'5100'|'6100'|'1400'|'4150'|'2270'/)
    expect(sql).not.toMatch(/rate_percent|margin_percent|commission_rate/i)
  })

  it("stores source evidence, correction links, idempotency and settlement limits", () => {
    expect(sql).toMatch(/contract_reference TEXT/)
    expect(sql).toMatch(/evidence_reference TEXT/)
    expect(sql).toMatch(/adjustment_reference TEXT/)
    expect(sql).toMatch(/parent_event_id UUID REFERENCES public\.petroleum_financial_events/)
    expect(sql).toMatch(/correction_of_event_id UUID REFERENCES public\.petroleum_financial_events/)
    expect(sql).toMatch(/settled_amount NUMERIC\(18,2\) NOT NULL DEFAULT 0/)
    expect(sql).toMatch(/adjustment_amount NUMERIC\(18,2\) NOT NULL DEFAULT 0/)
    expect(sql).toMatch(/UNIQUE \(business_id, source_system, external_event_id, external_version\)/)
    expect(sql).toMatch(/payload_digest TEXT NOT NULL CHECK/)
    expect(sql).toMatch(/petroleum_financial_events_settlement_check/)
    expect(sql).toMatch(/petroleum_financial_events_adjustment_check/)
    expect(sql).toMatch(/adjustment_amount = e\.adjustment_amount \+ v_event\.declared_amount/)
    expect(sql).toMatch(/adjustment_amount = e\.adjustment_amount - v_event\.declared_amount/)
    expect(sql).toMatch(/PETROLEUM_FINANCIAL_CONFLICT/)
  })
})

describe("Stage 07 reuses the Stage 06 review and hardened ledger", () => {
  it("extends the existing review store rather than creating a parallel one", () => {
    expect(sql).toMatch(/ALTER TABLE public\.petroleum_batch_reviews/)
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS subject_type/)
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS financial_event_id/)
    expect(sql).not.toMatch(/CREATE TABLE[^;]*review/i)
    expect(sql).toMatch(/petroleum_batch_reviews_one_posted_financial_uidx/)
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.approve_petroleum_batch_review/)
    expect(sql).toMatch(/v_review\.subject_type = 'sales_batch'/)
    expect(sql).toMatch(/v_review\.subject_type <> 'financial_event'/)
  })

  it("keeps maker/checker, immutable snapshots and approval gates", () => {
    expect(sql).toMatch(/PETROLEUM_SELF_APPROVAL_NOT_ALLOWED/)
    expect(sql).toMatch(/NEW\.snapshot IS DISTINCT FROM OLD\.snapshot/)
    expect(sql).toMatch(/NEW\.financial_event_id IS DISTINCT FROM OLD\.financial_event_id/)
    expect(sql).toMatch(/PETROLEUM_REVIEW_NOT_APPROVED/)
    expect(sql).toMatch(/PETROLEUM_APPROVAL_STALE/)
    expect(sql).toMatch(/PETROLEUM_FINANCIAL_ALREADY_REVIEWED/)
  })

  it("requires approved policy, evidence, period and settlement checks before posting", () => {
    expect(sql).toMatch(/finza_petroleum_financial_config_for/)
    expect(sql).toMatch(/PETROLEUM_FINANCIAL_POLICY_REQUIRED/)
    expect(sql).toMatch(/PETROLEUM_FINANCIAL_POLICY_STALE/)
    expect(sql).toMatch(/PETROLEUM_FINANCIAL_EVIDENCE_REQUIRED/)
    expect(sql).toMatch(/PETROLEUM_PERIOD_LOCKED/)
    expect(sql).toMatch(/PETROLEUM_SETTLEMENT_EXCEEDS_OUTSTANDING/)
    expect(sql).toMatch(/PETROLEUM_SETTLEMENT_STALE/)
    expect(sql).toMatch(/PETROLEUM_FINANCIAL_PARENT_NOT_POSTED/)
    expect(sql).toMatch(/previously_recognized/)
  })

  it("posts only through the authoritative post_journal_entry with service-role gates", () => {
    expect(sql).toMatch(/v_journal := public\.post_journal_entry\(/)
    expect(sql).toMatch(/'petroleum_financial'/)
    expect(sql).toMatch(/v_reference_type := 'petroleum_financial_reversal'/)
    expect(sql).toMatch(/v_reversed_journal := v_original_review\.journal_entry_id/)
    expect(sql).toMatch(/request\.jwt\.claim\.role', 'service_role'/)
    expect(sql).toMatch(/ELSIF p_reference_type IN \('petroleum_financial', 'petroleum_financial_reversal'\)/)
    expect(sql).toMatch(/internal service-role posting workflow/)
    expect(sql).toMatch(/require an approved financial review/)
    expect(sql).toMatch(/petroleum_batch_reversal/)
    expect(sql).toMatch(/LEDGER_POSTING_ACCOUNT_INVALID/)
  })

  it("grants the workflow and intake RPCs to service_role only", () => {
    for (const fn of [
      "upsert_petroleum_financial_config",
      "approve_petroleum_financial_config",
      "ingest_petroleum_financial_event",
      "record_petroleum_financial_event",
      "prepare_petroleum_financial_review",
      "prepare_petroleum_financial_reversal",
      "post_petroleum_financial_review",
    ]) {
      expect(sql).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\([^)]*\\) FROM PUBLIC, anon, authenticated`))
      expect(sql).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}\\([^)]*\\) TO service_role`))
    }
  })

  it("does not alter statutory VAT/CIT/WHT logic", () => {
    expect(sql).not.toMatch(/post_vat|post_cit|wht_rates|wht_remittance/i)
  })
})
