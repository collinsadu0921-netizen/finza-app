/**
 * Migration content guards for the Stage 03 tax-rule schema.
 *
 * Locks in the reviewed decisions: NUMERIC-only rates (no floats), controlled
 * lifecycle statuses, version uniqueness, scoped overlap exclusions for
 * approved rules, RLS that hides drafts from ordinary users, deferred
 * supersession FKs, service-role-only lifecycle RPCs with maker/checker
 * separation, no rate seeding, and no accounting/journal structures.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "fs"
import { join } from "path"

const MIGRATION_FILE = "708_petroleum_tax_rules_and_policies.sql"
const sql = readFileSync(join(process.cwd(), "supabase", "migrations", MIGRATION_FILE), "utf8")

/** DDL only — comment prose stripped so column-level guards target the schema. */
const ddl = sql
  .split("\n")
  .filter((line) => !line.trim().startsWith("--"))
  .join("\n")

const PLATFORM_TABLES = ["petroleum_tax_rules", "petroleum_tax_liability_configs"] as const

describe(`Migration ${MIGRATION_FILE}`, () => {
  it("creates exactly the three Stage 03 tables and nothing accounting-related", () => {
    const createdTables = (sql.match(/CREATE TABLE IF NOT EXISTS public\.([a-z_]+)/g) ?? []).map(
      (t) => t.replace("CREATE TABLE IF NOT EXISTS public.", "")
    )
    expect(createdTables).toEqual([
      "petroleum_tax_rules",
      "petroleum_tax_liability_configs",
      "petroleum_tax_business_policies",
    ])
    // No journal/invoice/ledger tables (the exact list above already proves
    // no extra accounting tables exist; the liability CONFIG table is allowed).
    for (const table of createdTables) {
      expect(table).not.toMatch(/journal|invoice|ledger/i)
    }
  })

  it("stores rates and amounts as NUMERIC only — no floats", () => {
    expect(sql).toMatch(/rate_percent NUMERIC\(9,6\)/)
    expect(sql).toMatch(/fixed_amount NUMERIC\(18,6\)/)
    expect(ddl).not.toMatch(/DOUBLE\s+PRECISION|FLOAT|\bREAL\b/i)
  })

  it("enforces the calculation-basis pairing and unit distinctness at the column level", () => {
    expect(sql).toMatch(/calculation_basis TEXT NOT NULL\s*\n?\s*CHECK \(calculation_basis IN \('per_unit_fixed', 'percentage'\)\)/)
    expect(sql).toMatch(/basis_unit TEXT\s*\n?\s*CHECK \(basis_unit IS NULL OR basis_unit IN \('litres', 'kilograms'\)\)/)
    expect(sql).toMatch(/petroleum_tax_rules_basis_check/)
    expect(sql).toMatch(/petroleum_tax_rules_override_pairing_check/)
  })

  it("supports the controlled lifecycle with version uniqueness and history", () => {
    for (const table of [...PLATFORM_TABLES, "petroleum_tax_business_policies"]) {
      expect(sql).toMatch(
        new RegExp(`status TEXT NOT NULL DEFAULT '(draft|pending_review)'\\s*\\n?\\s*CHECK \\(status IN \\([^\n]*\\)\\)`, "i")
      )
    }
    expect(sql).toMatch(/petroleum_tax_rules_scope_version_key\s+UNIQUE \(component_id, product_id, version\)/)
    expect(sql).toMatch(
      /petroleum_tax_business_policies_scope_version_key\s+UNIQUE \(business_id, component_id, product_id, version\)/
    )
    // Superseded history is retained; nothing is ever deleted.
    expect(sql).not.toMatch(/FOR DELETE/i)
    expect(sql).not.toMatch(/DELETE FROM public\.petroleum_/i)
  })

  it("rejects conflicting APPROVED rules with scoped exclusions (base rules and overrides)", () => {
    expect(sql).toMatch(
      /EXCLUDE USING GIST \(\s*component_id WITH =,\s*product_id WITH =,\s*daterange\(effective_start_date, effective_end_date, '\[\]'\) WITH &&\s*\)\s*\n?\s*WHERE \(status = 'approved' AND override_of_rule_id IS NULL\)/i
    )
    expect(sql).toMatch(
      /EXCLUDE USING GIST \(\s*override_of_rule_id WITH =,\s*daterange\(effective_start_date, effective_end_date, '\[\]'\) WITH &&\s*\)\s*\n?\s*WHERE \(status = 'approved' AND override_of_rule_id IS NOT NULL\)/i
    )
    expect(sql).toMatch(
      /EXCLUDE USING GIST \(\s*business_id WITH =,\s*component_id WITH =,\s*product_id WITH =,\s*daterange\(effective_start_date, effective_end_date, '\[\]'\) WITH &&\s*\)\s*\n?\s*WHERE \(status = 'approved'\)/i
    )
  })

  it("hides drafts from ordinary users (RLS exposes approved + superseded only)", () => {
    for (const table of PLATFORM_TABLES) {
      expect(sql).toMatch(
        new RegExp(`CREATE POLICY "[^"]+"\\s+ON public\\.${table}\\s+FOR SELECT\\s+USING \\(status IN \\('approved', 'superseded'\\)\\)`, "i")
      )
      expect(sql).toMatch(new RegExp(`REVOKE ALL ON TABLE public\\.${table} FROM anon, authenticated`, "i"))
      expect(sql).toMatch(new RegExp(`GRANT SELECT ON TABLE public\\.${table} TO authenticated`, "i"))
    }
    // Tenant policies: members read their own business's rows (all statuses).
    expect(sql).toMatch(
      /finza_user_can_access_business\(petroleum_tax_business_policies\.business_id\)/
    )
  })

  it("keeps approved records immutable: no tenant write policies anywhere", () => {
    expect((sql.match(/CREATE POLICY[^;]*?FOR INSERT/g) ?? []).length).toBe(0)
    expect((sql.match(/CREATE POLICY[^;]*?FOR UPDATE/g) ?? []).length).toBe(0)
  })

  it("maps GL accounts to the tenant's existing chart of accounts (no auto-creation)", () => {
    expect(sql).toMatch(/liability_account_id UUID REFERENCES public\.accounts\(id\)/)
    expect(sql).toMatch(/clearing_account_id UUID REFERENCES public\.accounts\(id\)/)
    expect(sql).not.toMatch(/INSERT INTO public\.accounts/i)
  })

  it("seeds no rates or rules (empty registry; nothing auto-populated)", () => {
    const sqlWithoutFunctionBodies = sql.replace(
      /CREATE OR REPLACE FUNCTION[\s\S]*?\$\$[\s\S]*?\$\$;/g,
      ""
    )
    expect(sqlWithoutFunctionBodies).not.toMatch(/INSERT\s+INTO\s+public\.petroleum_/i)
  })

  it("defines the lifecycle RPCs as SECURITY DEFINER with safe search paths", () => {
    for (const fn of [
      "upsert_petroleum_tax_rule_draft",
      "approve_petroleum_tax_rule",
      "upsert_petroleum_tax_liability_config",
      "approve_petroleum_tax_liability_config",
      "upsert_petroleum_tax_business_policy",
      "approve_petroleum_tax_business_policy",
      "petroleum_policy_actor_role",
    ]) {
      expect(sql).toMatch(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\(`))
    }
    expect((sql.match(/SECURITY DEFINER/g) ?? []).length).toBe(7)
    expect((sql.match(/SET search_path = public, pg_catalog/g) ?? []).length).toBe(7)
  })

  it("grants lifecycle RPC execution to the service role only", () => {
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.upsert_petroleum_tax_rule_draft\([^)]*\) FROM PUBLIC, anon, authenticated/)
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.approve_petroleum_tax_rule\([^)]*\) FROM PUBLIC, anon, authenticated/)
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.approve_petroleum_tax_rule\([^)]*\) TO service_role/)
    expect(sql).not.toMatch(/GRANT EXECUTE ON FUNCTION public\.(approve|upsert)_petroleum[^)]*\) TO authenticated/)
  })

  it("enforces maker/checker separation and confirmation gates inside the approval RPCs", () => {
    expect(sql).toMatch(/PETROLEUM_SELF_APPROVAL_NOT_ALLOWED/)
    expect(sql).toMatch(/v_rule\.created_by = p_approved_by OR v_rule\.submitted_by = p_approved_by/)
    expect(sql).toMatch(/PETROLEUM_LEGAL_CONFIRMATION_REQUIRED/)
    expect(sql).toMatch(/legal_position <> 'confirmed'/)
    expect(sql).toMatch(/PETROLEUM_ACCOUNTING_REVIEW_REQUIRED/)
  })

  it("locks rows for concurrency control inside the approval RPCs", () => {
    expect((sql.match(/FOR UPDATE/g) ?? []).length).toBeGreaterThanOrEqual(5)
  })

  it("validates GL mappings against the tenant's own chart of accounts inside the RPC", () => {
    expect(sql).toMatch(/PETROLEUM_ACCOUNT_INVALID/)
    expect(sql).toMatch(/a\.business_id = p_business_id/)
  })

  it("supports configurable accounting arrangements on tenant policies (Stage 05 fix)", () => {
    expect(sql).toMatch(/source_sale_recorded BOOLEAN NOT NULL DEFAULT FALSE/)
    expect(sql).toMatch(
      /revenue_treatment TEXT NOT NULL DEFAULT 'full_sale'\s*\n?\s*CHECK \(revenue_treatment IN \('full_sale', 'adjustment_only'\)\)/
    )
    expect(sql).toMatch(
      /sales_amount_basis TEXT NOT NULL DEFAULT 'tax_inclusive'\s*\n?\s*CHECK \(sales_amount_basis IN \('tax_inclusive', 'tax_exclusive'\)\)/
    )
    expect(sql).toMatch(/revenue_account_id UUID REFERENCES public\.accounts\(id\)/)
    expect(sql).toMatch(/adjustment_debit_account_id UUID REFERENCES public\.accounts\(id\)/)
    expect(sql).toMatch(/source_journal_reference TEXT/)
    expect(sql).toMatch(/purchase_evidence_reference TEXT/)
    // Recorded sales require adjustment-only treatment plus a source reference.
    expect(sql).toMatch(/petroleum_tax_business_policies_sale_basis_check/)
    expect(sql).toMatch(/petroleum_tax_business_policies_recorded_reference_check/)
    expect(sql).toMatch(/PETROLEUM_POLICY_BASIS_INVALID/)
    // No account numbers or rates are hardcoded in the migration.
    expect(sql).not.toMatch(/'2250'|'1300'|'4100'/)
  })

  it("uses deferred FKs for forward supersession links (atomic transactions)", () => {
    expect((sql.match(/DEFERRABLE INITIALLY DEFERRED/g) ?? []).length).toBe(4)
  })
})
