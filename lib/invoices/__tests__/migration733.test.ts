/**
 * Stage 14 Fix 05 — policy-driven SPT accounting migration.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(
    process.cwd(),
    "supabase/migrations/733_invoice_petroleum_spt_policy_accounting.sql"
  ),
  "utf8"
)

describe("migration 733 invoice petroleum SPT policy accounting", () => {
  it("requires exactly one approved effective SPT policy per product and date", () => {
    expect(sql).toMatch(/invoice_petroleum_spt_policy_is_resolved/)
    expect(sql).toMatch(/p\.status = 'approved'/)
    expect(sql).toMatch(/p\.component_id = v_component_id/)
    expect(sql).toMatch(/v_count <> 1/)
    expect(sql).toMatch(/upper\(c\.code\) = upper\(v_levy->>'component_code'\)/)
  })

  it("supports both OMC-remits and BIDEC-remits treatments", () => {
    expect(sql).toMatch(/v_policy\.remitting_arrangement = 'bidec_remits'/)
    expect(sql).toMatch(/v_policy\.remitting_arrangement IS DISTINCT FROM 'omc_remits'/)
    expect(sql).toMatch(/liability_account_id/)
  })

  it("posts SPT payable out of tax-inclusive revenue and stays idempotent", () => {
    expect(sql).toMatch(/post_invoice_petroleum_spt/)
    expect(sql).toMatch(/entry_type = 'petroleum_spt'/)
    expect(sql).toMatch(/'SPT included in fuel selling price'/)
    expect(sql).toMatch(/v_total <= 0/)
  })

  it("reverses SPT on an applied customer credit note", () => {
    expect(sql).toMatch(/post_credit_note_petroleum_spt/)
    expect(sql).toMatch(/round\(v_total_spt \* least\(v_cn\.total \/ v_invoice\.total, 1\), 2\)/)
    expect(sql).toMatch(/trigger_post_credit_note_petroleum_spt/)
  })

  it("replaces the blanket 728 guard with a policy-aware guard", () => {
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.assert_invoice_petroleum_spt_accounting_resolved/)
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.assert_invoice_journal_spt_accounting_resolved/)
    expect(sql).toMatch(/PETROLEUM_SPT_POLICY_UNRESOLVED/)
  })
})
