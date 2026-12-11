/**
 * Stage 03 migration guard: petroleum COGS and inventory release.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(process.cwd(), "supabase/migrations/744_petroleum_cogs.sql"),
  "utf8"
)

describe("migration 744 petroleum COGS", () => {
  it("adds a petroleum COGS account and explicit costing policy", () => {
    expect(sql).toMatch(/Cost of Goods Sold - Petroleum/)
    expect(sql).toMatch(/'5010'/)
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_costing_policies/)
    expect(sql).toMatch(/method IN \('weighted_average'\)/)
    expect(sql).toMatch(/petroleum_costing_policies_one_approved_idx/)
    expect(sql).toMatch(/set_petroleum_costing_policy/)
  })

  it("stores COGS drafts, postings and audit events", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_cogs_postings/)
    expect(sql).toMatch(/sale_movement_id UUID NOT NULL/)
    expect(sql).toMatch(/cogs_amount NUMERIC\(18,2\) NOT NULL CHECK \(cogs_amount > 0\)/)
    expect(sql).toMatch(/petroleum_cogs_postings_active_sale_idx/)
    expect(sql).toMatch(/status IN \('pending_approval', 'posted'\)/)
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_cogs_events/)
    expect(sql).toMatch(/action IN \('draft_created', 'posted', 'reversed'\)/)
  })

  it("calculates weighted-average COGS and reconciles confirmed received fuel", () => {
    expect(sql).toMatch(/weighted_average/)
    expect(sql).toMatch(/SUM\(r\.acquisition_cost\)/)
    expect(sql).toMatch(/SUM\(bi\.qty\)/)
    expect(sql).toMatch(/movement_type IN \('receipt', 'correction'\)/)
    expect(sql).toMatch(/PETROLEUM_COGS_INSUFFICIENT_RECEIVED/)
    expect(sql).toMatch(/PETROLEUM_COGS_INSUFFICIENT_INVENTORY/)
    expect(sql).toMatch(/PETROLEUM_COGS_COST_BASIS_MISSING/)
  })

  it("posts only after approval and preserves the original journal on reversal", () => {
    expect(sql).toMatch(/status = 'pending_approval'/)
    expect(sql).toMatch(/approve_and_post_petroleum_cogs/)
    expect(sql).toMatch(/post_journal_entry/)
    expect(sql).toMatch(/'petroleum_cogs'/)
    expect(sql).toMatch(/'reversal'/)
    expect(sql).toMatch(/v_posting\.journal_entry_id/)
    expect(sql).toMatch(/reversal_journal_entry_id/)
    expect(sql).toMatch(/reverse_petroleum_cogs_posting/)
  })

  it("does not change Supplier Bills, revenue, VAT or levies", () => {
    expect(sql).not.toMatch(/UPDATE public\.bills/)
    expect(sql).not.toMatch(/INSERT INTO public\.bills/)
    expect(sql).not.toMatch(/reference_type.*invoice/)
    expect(sql).not.toMatch(/VAT Payable|NHIL Payable|GETFund Payable|covid/i)
  })
})
