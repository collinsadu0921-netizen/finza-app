/**
 * Migration content guards for the Petroleum Tax module availability table.
 *
 * Locks in the reviewed Stage 01 decisions:
 * - enabled defaults to FALSE (a row can never silently activate the module),
 * - no rows are seeded (disabled by default for every existing tenant),
 * - RLS is enabled and members may only SELECT,
 * - no INSERT/UPDATE policies or grants: all tenant writes are denied at the
 *   database level — activation is platform-administrator-only via the
 *   founder-gated service-role API,
 * - numbered 706 so it sorts after main's migration 705 (ordering fix).
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "fs"
import { join } from "path"

const MIGRATION_FILE = "706_petroleum_tax_module_settings.sql"
const sql = readFileSync(
  join(process.cwd(), "supabase", "migrations", MIGRATION_FILE),
  "utf8"
)

describe(`Migration ${MIGRATION_FILE}`, () => {
  it("defines enabled with DEFAULT FALSE so an inserted row cannot activate the module by itself", () => {
    expect(sql).toMatch(/enabled\s+BOOLEAN\s+NOT\s+NULL\s+DEFAULT\s+FALSE/i)
    expect(sql).not.toMatch(/enabled\s+BOOLEAN\s+NOT\s+NULL\s+DEFAULT\s+TRUE/i)
  })

  it("seeds no configuration rows (no default activation for existing tenants)", () => {
    expect(sql).not.toMatch(/INSERT\s+INTO\s+public\.petroleum_tax_module_settings/i)
  })

  it("enables row level security", () => {
    expect(sql).toMatch(
      /ALTER\s+TABLE\s+public\.petroleum_tax_module_settings\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/i
    )
  })

  it("lets business members read their own state (SELECT policy + grant)", () => {
    expect(sql).toMatch(/FOR\s+SELECT/i)
    expect(sql).toMatch(/finza_user_can_access_business/i)
    expect(sql).toMatch(/GRANT\s+SELECT\s+ON\s+TABLE\s+public\.petroleum_tax_module_settings\s+TO\s+authenticated/i)
  })

  it("denies all tenant writes at the database level (no write policies, no write grants)", () => {
    expect(sql).not.toMatch(/FOR\s+INSERT/i)
    expect(sql).not.toMatch(/FOR\s+UPDATE/i)
    expect(sql).not.toMatch(/FOR\s+DELETE/i)
    expect(sql).not.toMatch(/GRANT\s+(ALL|INSERT|UPDATE|DELETE)/i)
    expect(sql).toMatch(/REVOKE\s+ALL\s+ON\s+TABLE\s+public\.petroleum_tax_module_settings\s+FROM\s+anon,\s*authenticated/i)
  })

  it("is numbered 706 so it applies after main's migration 705 (ordering fix)", () => {
    expect(MIGRATION_FILE).toBe("706_petroleum_tax_module_settings.sql")
  })
})
