/**
 * Security guard: petroleum inventory receipts are written only by trusted
 * Supplier Bill posting, never by authenticated tenant clients.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(process.cwd(), "supabase/migrations/745_petroleum_inventory_write_security.sql"),
  "utf8"
)

describe("migration 745 petroleum inventory write security", () => {
  it("removes direct client INSERT rights and the writer policy", () => {
    expect(sql).toMatch(/DROP POLICY IF EXISTS "Petroleum inventory receipt writers"/)
    expect(sql).toMatch(
      /REVOKE ALL ON TABLE public\.petroleum_inventory_receipts FROM anon, authenticated;/
    )
    expect(sql).toMatch(
      /GRANT SELECT ON TABLE public\.petroleum_inventory_receipts TO authenticated;/
    )
    expect(sql).not.toMatch(/GRANT[^;]*INSERT[^;]*TO authenticated/)
    expect(sql).not.toMatch(/FOR INSERT/)
  })

  it("adds an append-only guard for insert, update and delete", () => {
    expect(sql).toMatch(/petroleum_inventory_receipts_guard_write/)
    expect(sql).toMatch(/SECURITY INVOKER/)
    expect(sql).toMatch(/PETROLEUM_INVENTORY_WRITE_FORBIDDEN/)
    expect(sql).toMatch(/BEFORE INSERT OR UPDATE OR DELETE/)
    expect(sql).toMatch(/ERRCODE = '42501'/)
  })

  it("moves legitimate posting behind SECURITY DEFINER triggers", () => {
    expect(sql).toMatch(/ALTER FUNCTION public\.trigger_post_bill\(\) SECURITY DEFINER;/)
    expect(sql).toMatch(
      /ALTER FUNCTION public\.trigger_post_bill_payment\(\) SECURITY DEFINER;/
    )
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.post_bill_to_ledger\(uuid, text, text, text\)/
    )
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.post_bill_to_ledger_pkgb_body\(uuid, text, text, text\)/
    )
  })

  it("does not rewrite bills, journals, receipts or COGS history", () => {
    expect(sql).not.toMatch(/UPDATE public\.bills/)
    expect(sql).not.toMatch(/UPDATE public\.journal_entries/)
    expect(sql).not.toMatch(/UPDATE public\.petroleum_inventory_receipts/)
    expect(sql).not.toMatch(/DELETE FROM public\.petroleum_inventory_receipts/)
    expect(sql).not.toMatch(/INSERT INTO public\.journal_entries/)
    expect(sql).not.toMatch(/petroleum_cogs_postings/)
    expect(sql).not.toMatch(/DROP TABLE/)
  })
})
