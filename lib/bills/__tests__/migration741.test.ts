/**
 * Stage 01 migration guard: petroleum financial inventory foundation.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(
    process.cwd(),
    "supabase/migrations/741_petroleum_financial_inventory.sql"
  ),
  "utf8"
)

describe("migration 741 petroleum financial inventory", () => {
  it("adds business-scoped petroleum inventory and levy receivable accounts", () => {
    expect(sql).toMatch(/Petroleum Inventory/)
    expect(sql).toMatch(/'1460'/)
    expect(sql).toMatch(/Petroleum Levy Receivable/)
    expect(sql).toMatch(/'1465'/)
    expect(sql).toMatch(/ensure_petroleum_inventory_accounts/)
    expect(sql).not.toMatch(/'1450'.*Petroleum Inventory/s)
  })

  it("adds bill-line inventory evidence without physical stock", () => {
    expect(sql).toMatch(/petroleum_inventory BOOLEAN NOT NULL DEFAULT FALSE/)
    expect(sql).toMatch(/petroleum_recoverable_levy_total NUMERIC\(18,2\)/)
    expect(sql).toMatch(/petroleum_non_recoverable_levy_total NUMERIC\(18,2\)/)
    expect(sql).toMatch(/petroleum_inventory_policy_snapshot JSONB/)
    expect(sql).toMatch(/bill_items_petroleum_inventory_check/)
  })

  it("creates the financial receipt evidence table and tenant isolation", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_inventory_receipts/)
    expect(sql).toMatch(/bill_item_id UUID NOT NULL REFERENCES public\.bill_items/)
    expect(sql).toMatch(/UNIQUE \(bill_item_id\)/)
    expect(sql).toMatch(/ENABLE ROW LEVEL SECURITY/)
    expect(sql).toMatch(/finza_user_can_access_business\(petroleum_inventory_receipts\.business_id\)/)
    expect(sql).toMatch(/GRANT SELECT, INSERT ON TABLE public\.petroleum_inventory_receipts TO authenticated/)
  })

  it("posts inventory lines to 1460, recoverable levies to 1465 and credits AP", () => {
    expect(sql).toMatch(/v_petroleum_inventory_account_id := get_account_by_code\(business_id_val, '1460'\)/)
    expect(sql).toMatch(/v_petroleum_levy_receivable_account_id := get_account_by_code\(business_id_val, '1465'\)/)
    expect(sql).toMatch(/v_inventory_cost := ROUND\(v_line_pre_tax - v_recoverable_levy, 2\)/)
    expect(sql).toMatch(/INSERT INTO public\.petroleum_inventory_receipts/)
    expect(sql).toMatch(/ON CONFLICT \(bill_item_id\) DO NOTHING/)
  })

  it("does not rewrite historical bills or introduce a second ledger", () => {
    expect(sql).not.toMatch(/DROP TABLE/)
    expect(sql).not.toMatch(/DELETE FROM public\.bills/)
    expect(sql).not.toMatch(/UPDATE public\.bills/)
    expect(sql).not.toMatch(/INSERT INTO public\.journal_entries/)
  })
})
