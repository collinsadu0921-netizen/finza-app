/**
 * Migration content guards for the petroleum reference-data foundation.
 *
 * Locks in the reviewed Stage 02 decisions:
 * - litres and kilograms are distinct CHECK-constrained units; no conversion
 *   factor exists anywhere in the schema,
 * - component classifications are CHECK-constrained to the five values,
 * - duplicate identifiers are prevented by UNIQUE constraints within scope,
 * - overlapping pricing windows are prevented by a daterange EXCLUDE
 *   constraint (btree_gist pattern from migration 132),
 * - shared catalogue tables deny all tenant writes (no write policies or
 *   grants) — platform-administrator writes only, via the service role,
 * - sources are immutable (history retained across versions),
 * - nothing is seeded, no float types, and no journal/invoice/tax-liability
 *   structures are created.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "fs"
import { join } from "path"

const MIGRATION_FILE = "707_petroleum_reference_data.sql"
const sql = readFileSync(join(process.cwd(), "supabase", "migrations", MIGRATION_FILE), "utf8")

/** DDL only — comment prose stripped so column-level guards target the actual schema, not documentation. */
const ddl = sql
  .split("\n")
  .filter((line) => !line.trim().startsWith("--"))
  .join("\n")

const SHARED_TABLES = [
  "petroleum_reference_sources",
  "petroleum_products",
  "petroleum_price_components",
  "petroleum_pricing_windows",
  "petroleum_pricing_window_products",
] as const

describe(`Migration ${MIGRATION_FILE}`, () => {
  it("constrains units to litres and kilograms and never converts them", () => {
    expect(sql).toMatch(/unit\s+TEXT\s+NOT\s+NULL\s*\n?\s*CHECK\s*\(unit\s+IN\s*\('litres',\s*'kilograms'\)\)/i)
    // No conversion column or expression anywhere in the DDL.
    expect(ddl).not.toMatch(/conversion|convert|_factor/i)
  })

  it("constrains component classifications to the five controlled values", () => {
    expect(sql).toMatch(/classification\s+TEXT\s+NOT\s+NULL/i)
    for (const classification of [
      "statutory_tax",
      "statutory_levy",
      "regulatory_margin",
      "commercial_margin",
      "claim_recovery",
    ]) {
      expect(sql).toContain(`'${classification}'`)
    }
    expect(sql).not.toMatch(/classification[^()]*'gsl'/i)
    expect(sql).not.toMatch(/classification[^()]*'cit'/i)
  })

  it("rejects duplicate identifiers within their intended scope (UNIQUE constraints)", () => {
    expect(sql).toMatch(/petroleum_products_code_key\s+UNIQUE\s*\(code\)/)
    expect(sql).toMatch(/petroleum_price_components_code_key\s+UNIQUE\s*\(code\)/)
    expect(sql).toMatch(/petroleum_pricing_windows_code_key\s+UNIQUE\s*\(window_code\)/)
    expect(sql).toMatch(
      /petroleum_product_omc_mappings_product_key\s+UNIQUE\s*\(business_id,\s*product_id\)/
    )
    expect(sql).toMatch(
      /petroleum_product_omc_mappings_code_key\s+UNIQUE\s*\(business_id,\s*omc_product_code\)/
    )
  })

  it("prevents conflicting overlaps at the database level with SCOPED daterange EXCLUDE constraints", () => {
    // General windows: two current general windows cannot overlap.
    expect(sql).toMatch(
      /EXCLUDE\s+USING\s+GIST\s*\(daterange\(start_date,\s*end_date,\s*'\[\]'\)\s+WITH\s+&&\)\s*\n?\s*WHERE\s*\(applicability\s*=\s*'all_products'\s+AND\s+superseded_by_window_id\s+IS\s+NULL\)/i
    )
    // Product applicability: two current windows cannot claim the same product
    // for overlapping dates (windows for different products may overlap).
    expect(sql).toMatch(
      /EXCLUDE\s+USING\s+GIST\s*\(\s*product_id\s+WITH\s*=,\s*daterange\(start_date,\s*end_date,\s*'\[\]'\)\s+WITH\s+&&\s*\)\s*\n?\s*WHERE\s*\(is_current\)/i
    )
    expect(sql).toMatch(/CHECK\s*\(end_date\s*>=\s*start_date\)/)
    // Exactly two scoped (partial) exclusion constraints — no global overlap ban.
    const constraintBlocks = sql
      .split(/CONSTRAINT\s+petroleum_[a-z_]+\s*\n?\s*EXCLUDE USING GIST/)
      .slice(1)
    expect(constraintBlocks.length).toBe(2)
    for (const block of constraintBlocks) {
      expect(block).toMatch(/WITH\s+&&/)
      expect(block).toMatch(/WHERE\s*\(/)
    }
  })

  it("distinguishes general and product-specific windows (applicability scope)", () => {
    expect(sql).toMatch(
      /applicability TEXT NOT NULL DEFAULT 'all_products'\s*\n?\s*CHECK\s*\(applicability IN \('all_products',\s*'specific_products'\)\)/i
    )
  })

  it("supports authorized supersession while retaining historical windows", () => {
    // The supersession FK is deferred (self-referential forward link inside the
    // atomic RPC transaction) but still enforced at COMMIT.
    expect(sql).toMatch(/superseded_by_window_id UUID,/)
    expect(sql).toMatch(
      /CONSTRAINT petroleum_pricing_windows_superseded_by_fkey\s*\n?\s*FOREIGN KEY \(superseded_by_window_id\)\s*\n?\s*REFERENCES public\.petroleum_pricing_windows\(id\)\s*\n?\s*DEFERRABLE INITIALLY DEFERRED/
    )
    expect(sql).toMatch(/superseded_at TIMESTAMPTZ/)
    // No delete policy or grant anywhere: superseded history is never removed.
    expect(sql).not.toMatch(/FOR DELETE/i)
  })

  it("keeps applicability rows in sync with their window (database triggers)", () => {
    expect(sql).toMatch(
      /CREATE TRIGGER petroleum_pricing_window_products_sync\s*\n?\s*BEFORE INSERT OR UPDATE OF window_id,\s*product_id ON public\.petroleum_pricing_window_products/i
    )
    expect(sql).toMatch(
      /CREATE TRIGGER petroleum_pricing_window_products_on_supersession\s*\n?\s*AFTER UPDATE OF superseded_by_window_id ON public\.petroleum_pricing_windows/i
    )
    // The sync trigger rejects applicability rows on general windows.
    expect(sql).toMatch(/PETROLEUM_WINDOW_SCOPE_INVALID/i)
    // Trigger functions are not directly executable by tenants.
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.petroleum_pricing_window_products_sync\(\) FROM PUBLIC, anon, authenticated/i
    )
  })

  it("defines the atomic pricing-window RPC (single transaction, row lock, restricted execution)", () => {
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.create_petroleum_pricing_window\(/)
    expect(sql).toMatch(
      /LANGUAGE plpgsql\s*\n?\s*SECURITY DEFINER\s*\n?\s*SET search_path = public, pg_catalog/
    )
    // Row locking serializes concurrent supersession attempts.
    expect(sql).toMatch(/FOR UPDATE/)
    // Mark-superseded and insert-replacement live in one function body —
    // one PostgreSQL transaction, no compensating application updates.
    expect(sql).toMatch(
      /UPDATE public\.petroleum_pricing_windows w\s*\n?\s*SET superseded_by_window_id/
    )
    expect(sql).toMatch(
      /INSERT INTO public\.petroleum_pricing_windows \(/
    )
    // Service-role only: no tenant can execute the RPC.
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.create_petroleum_pricing_window\([^)]*\) FROM PUBLIC, anon, authenticated/
    )
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.create_petroleum_pricing_window\([^)]*\) TO service_role/
    )
    expect(sql).not.toMatch(
      /GRANT EXECUTE ON FUNCTION public\.create_petroleum_pricing_window\([^)]*\) TO authenticated/
    )
  })

  it("requires provenance: products, components and windows reference a recorded source", () => {
    const sourceFks = sql.match(/source_id UUID NOT NULL REFERENCES public\.petroleum_reference_sources\(id\)/g)
    expect(sourceFks).not.toBeNull()
    expect(sourceFks!.length).toBe(3)
  })

  it("enables RLS on every petroleum reference table", () => {
    for (const table of [...SHARED_TABLES, "petroleum_product_omc_mappings"]) {
      expect(sql).toMatch(new RegExp(`ALTER TABLE public\\.${table} ENABLE ROW LEVEL SECURITY`, "i"))
    }
  })

  it("denies all tenant writes on the shared catalogue (SELECT policies and grants only)", () => {
    // Shared tables: exactly one SELECT policy each, no write policies.
    for (const table of SHARED_TABLES) {
      expect(sql).toMatch(new RegExp(`CREATE POLICY "[^"]+"\\s+ON public\\.${table}\\s+FOR SELECT`, "i"))
    }
    // The only INSERT/UPDATE policies in the migration are the tenant-owned
    // OMC mapping policies. (FOR UPDATE also appears inside the atomic RPC
    // as a row lock — policies are counted within CREATE POLICY statements.)
    expect((sql.match(/CREATE POLICY[^;]*?FOR INSERT/g) ?? []).length).toBe(1)
    expect((sql.match(/CREATE POLICY[^;]*?FOR UPDATE/g) ?? []).length).toBe(1)
    expect(sql).toMatch(/petroleum_product_omc_mappings[\s\S]*?FOR INSERT/)
    // Shared tables: REVOKE ALL from anon+authenticated, GRANT SELECT only.
    for (const table of SHARED_TABLES) {
      expect(
        sql
      ).toMatch(new RegExp(`REVOKE ALL ON TABLE public\\.${table} FROM anon, authenticated`, "i"))
      expect(
        sql
      ).toMatch(new RegExp(`GRANT SELECT ON TABLE public\\.${table} TO authenticated`, "i"))
      expect(sql).not.toMatch(
        new RegExp(`GRANT (ALL|INSERT|UPDATE|DELETE)[^\\n]*public\\.${table}`, "i")
      )
    }
  })

  it("keeps official sources immutable so history survives later versions", () => {
    // Sources table has no UPDATE policy and no write grants (only SELECT).
    expect(sql).toMatch(/REVOKE ALL ON TABLE public\.petroleum_reference_sources FROM anon, authenticated/i)
    expect(sql).not.toMatch(/CREATE POLICY "[^"]*"\s+ON public\.petroleum_reference_sources\s+FOR UPDATE/i)
    // Version history linkage exists.
    expect(sql).toMatch(/supersedes_source_id UUID REFERENCES public\.petroleum_reference_sources\(id\)/)
  })

  it("scopes tenant OMC mappings to their business (tenant isolation in RLS)", () => {
    expect(sql).toMatch(/finza_user_can_access_business\(petroleum_product_omc_mappings\.business_id\)/)
    expect(sql).toMatch(/b\.id = petroleum_product_omc_mappings\.business_id\s+AND\s+b\.owner_id = auth\.uid\(\)/)
    expect(sql).toMatch(/bu\.business_id = petroleum_product_omc_mappings\.business_id\s+AND\s+bu\.user_id = auth\.uid\(\)/)
  })

  it("seeds no reference records (catalogue starts empty; no rates)", () => {
    // Function bodies contain operational DML (the atomic RPC), not seed
    // data — no INSERT may execute at migration time itself.
    const sqlWithoutFunctionBodies = sql.replace(
      /CREATE OR REPLACE FUNCTION[\s\S]*?\$\$[\s\S]*?\$\$;/g,
      ""
    )
    expect(sqlWithoutFunctionBodies).not.toMatch(/INSERT\s+INTO\s+public\.petroleum_/i)
    expect(sql).not.toMatch(/rate_percent|_rate\b|rate\s+NUMERIC/i)
  })

  it("uses no floating-point types", () => {
    expect(ddl).not.toMatch(/DOUBLE\s+PRECISION|FLOAT|\bREAL\b/i)
  })

  it("creates no accounting, journal, invoice or tax-liability structures", () => {
    const createdTables = sql.match(/CREATE TABLE IF NOT EXISTS public\.([a-z_]+)/g) ?? []
    expect(createdTables.map((t) => t.replace("CREATE TABLE IF NOT EXISTS public.", ""))).toEqual([
      "petroleum_reference_sources",
      "petroleum_products",
      "petroleum_price_components",
      "petroleum_pricing_windows",
      "petroleum_pricing_window_products",
      "petroleum_product_omc_mappings",
    ])
    expect(sql).not.toMatch(/CREATE TABLE[^;]*(journal|invoice|liabilit)/i)
  })
})
