/**
 * Stage 10 integration guard: the petroleum post_journal_entry redefinition
 * depends on the direct journal write authorization helper from the 598/627
 * lineage. Environments predating 598 must receive it before posting is used.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "fs"
import { join } from "path"

const sql = readFileSync(
  join(process.cwd(), "supabase/migrations/714_petroleum_ledger_posting_authority.sql"),
  "utf8"
)

describe("Stage 10 ledger posting compatibility", () => {
  it("installs the exact direct journal authorization helper", () => {
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.finza_assert_direct_journal_write_authorized/)
    expect(sql).toMatch(/LEDGER_POSTING_PERMISSION_DENIED/)
    expect(sql).toMatch(/LEDGER_POSTING_SUBSCRIPTION_READ_ONLY/)
    expect(sql).toMatch(/LEDGER_POSTING_TIER_REQUIRED/)
    expect(sql).toMatch(/LEDGER_POSTING_READ_ONLY/)
    expect(sql).toMatch(/finza_user_can_access_business/)
    expect(sql).toMatch(/finza_business_can_write_service_records/)
    expect(sql).toMatch(/finza_business_has_service_min_tier/)
    expect(sql).toMatch(/finza_user_has_permission/)
    expect(sql).toMatch(/SECURITY DEFINER/)
    expect(sql).toMatch(/SET search_path = public, pg_catalog/)
  })

  it("does not redefine the ledger posting function or write financial records", () => {
    expect(sql).not.toMatch(/CREATE OR REPLACE FUNCTION public\.post_journal_entry/)
    expect(sql).not.toMatch(/INSERT INTO public\.journal_entries/i)
    expect(sql).not.toMatch(/UPDATE public\.(journal_entries|vat_returns|cit_provisions)/i)
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.finza_assert_direct_journal_write_authorized\(UUID\) FROM PUBLIC, anon, authenticated/)
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.finza_assert_direct_journal_write_authorized\(UUID\) TO service_role/)
  })
})
