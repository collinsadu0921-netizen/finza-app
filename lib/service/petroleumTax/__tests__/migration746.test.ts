/**
 * Follow-up guard: receipt evidence cannot be removed by Supplier Bill or line
 * deletion. Draft bills without financial inventory remain deletable.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(
    process.cwd(),
    "supabase/migrations/746_petroleum_inventory_receipt_foreign_keys.sql"
  ),
  "utf8"
)

describe("migration 746 petroleum inventory receipt foreign keys", () => {
  it("prevents cascading receipt deletion from bills and bill items", () => {
    expect(sql).toMatch(/petroleum_inventory_receipts_bill_id_fkey/)
    expect(sql).toMatch(/FOREIGN KEY \(bill_id\) REFERENCES public\.bills\(id\) ON DELETE RESTRICT/)
    expect(sql).toMatch(/petroleum_inventory_receipts_bill_item_id_fkey/)
    expect(sql).toMatch(
      /FOREIGN KEY \(bill_item_id\) REFERENCES public\.bill_items\(id\) ON DELETE RESTRICT/
    )
    expect(sql).not.toMatch(/FOREIGN KEY[\s\S]*?ON DELETE CASCADE/)
  })

  it("does not rewrite or delete existing evidence", () => {
    expect(sql).not.toMatch(/DELETE FROM/)
    expect(sql).not.toMatch(/UPDATE public\.petroleum_inventory_receipts/)
    expect(sql).not.toMatch(/INSERT INTO public\.petroleum_inventory_receipts/)
    expect(sql).not.toMatch(/DROP TABLE/)
  })
})
