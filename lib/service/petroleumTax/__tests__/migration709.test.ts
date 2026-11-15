/**
 * Migration content guards for Stage 04 OMC ingestion.
 *
 * Locks in: NUMERIC-only financial data, idempotency uniqueness, tenant RLS
 * with no tenant writes, service-role-only atomic RPC, credential hashing,
 * correction linkage, and the absence of any accounting/posting structures.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "fs"
import { join } from "path"

const MIGRATION_FILE = "709_petroleum_omc_ingestion.sql"
const sql = readFileSync(join(process.cwd(), "supabase", "migrations", MIGRATION_FILE), "utf8")

const ddl = sql
  .split("\n")
  .filter((line) => !line.trim().startsWith("--"))
  .join("\n")

describe(`Migration ${MIGRATION_FILE}`, () => {
  it("creates exactly the four ingestion tables and nothing accounting-related", () => {
    const createdTables = (sql.match(/CREATE TABLE IF NOT EXISTS public\.([a-z_]+)/g) ?? []).map(
      (t) => t.replace("CREATE TABLE IF NOT EXISTS public.", "")
    )
    expect(createdTables).toEqual([
      "petroleum_omc_integrations",
      "petroleum_sales_batches",
      "petroleum_sales_batch_lines",
      "petroleum_sales_batch_rejections",
    ])
    expect(sql).not.toMatch(/CREATE TABLE[^;]*(journal|invoice|liabilit|tax_liab)/i)
  })

  it("stores money and quantities as NUMERIC only — no floating point", () => {
    expect(sql).toMatch(/NUMERIC\(18,2\) NOT NULL/)
    expect(sql).toMatch(/quantity NUMERIC\(18,6\) NOT NULL/)
    expect(ddl).not.toMatch(/DOUBLE\s+PRECISION|FLOAT|\bREAL\b/i)
  })

  it("enforces the idempotency identity and correction linkage in the schema", () => {
    expect(sql).toMatch(
      /CONSTRAINT petroleum_sales_batches_identity_key\s+UNIQUE \(business_id, source_system, external_batch_id, external_version\)/
    )
    expect(sql).toMatch(/correction_of_batch_id UUID REFERENCES public\.petroleum_sales_batches\(id\)/)
    expect(sql).toMatch(/superseded_by_batch_id UUID\s*\n?\s*REFERENCES public\.petroleum_sales_batches\(id\)\s*\n?\s*DEFERRABLE INITIALLY DEFERRED/)
    expect(sql).toMatch(/CONSTRAINT petroleum_sales_batches_correction_self_check/)
  })

  it("enforces declared control-total arithmetic at the database level", () => {
    expect(sql).toMatch(
      /CHECK \(declared_net = declared_gross - declared_discounts - declared_refunds\)/
    )
    expect(sql).toMatch(
      /CHECK \(declared_cash \+ declared_bank \+ declared_card \+ declared_momo = declared_net\)/
    )
    expect(sql).toMatch(/CHECK \(net_sales = gross_sales - discounts - refunds\)/)
  })

  it("preserves refunds via explicit transaction classifications (no blanket positivity)", () => {
    expect(sql).toMatch(/transaction_classification IN \('sale', 'refund', 'correction'\)/)
    expect(sql).toMatch(/transaction_classification = 'refund' AND net_sales <= 0/)
    expect(sql).toMatch(/transaction_classification = 'sale' AND net_sales >= 0/)
  })

  it("stores only hashed integration secrets (never raw) and supports revocation", () => {
    expect(sql).toMatch(/secret_hash TEXT NOT NULL UNIQUE/)
    expect(sql).toMatch(/secret_hash ~ '\^\[0-9a-f\]\{64\}\$'/)
    expect(sql).toMatch(/revoked_at TIMESTAMPTZ/)
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS petroleum_omc_integrations_active_uidx[\s\S]*?WHERE revoked_at IS NULL/
    )
  })

  it("verifies payload integrity with a server-computed canonical digest (Stage 05 correction)", () => {
    expect(sql).toMatch(/payload_digest TEXT NOT NULL/)
    expect(sql).toMatch(/payload_digest ~ '\^\[0-9a-f\]\{64\}\$'/)
    expect(sql).toMatch(/p_payload_digest TEXT DEFAULT NULL/)
    // Duplicate detection compares the server-computed digest, not the
    // sender-supplied checksum.
    expect(sql).toMatch(/v_existing\.payload_digest = p_payload_digest/)
    expect(sql).not.toMatch(/v_existing\.checksum = p_checksum/)
  })

  it("accepts legitimately superseded windows for historical business dates (Stage 05 correction)", () => {
    // The window validation no longer requires the window to be current.
    expect(sql).not.toMatch(/w\.superseded_by_window_id IS NULL/)
    expect(sql).toMatch(/p_business_date BETWEEN w\.start_date AND w\.end_date/)
    expect(sql).toMatch(/Historical accuracy/)
  })

  it("enables RLS with tenant-scoped reads and zero tenant writes", () => {
    for (const table of [
      "petroleum_omc_integrations",
      "petroleum_sales_batches",
      "petroleum_sales_batch_lines",
      "petroleum_sales_batch_rejections",
    ]) {
      expect(sql).toMatch(
        new RegExp(`ALTER TABLE public\\.${table} ENABLE ROW LEVEL SECURITY`, "i")
      )
      expect(sql).toMatch(new RegExp(`REVOKE ALL ON TABLE public\\.${table} FROM anon, authenticated`, "i"))
    }
    expect(sql).toMatch(
      /finza_user_can_access_business\(petroleum_sales_batches\.business_id\)/
    )
    expect(sql).toMatch(/finza_user_can_access_business\(petroleum_sales_batch_rejections\.business_id\)/)
    // Credentials have no tenant grants at all.
    expect(sql).not.toMatch(/GRANT [^;]*ON TABLE public\.petroleum_omc_integrations TO authenticated/)
    // No INSERT/UPDATE/DELETE policies anywhere.
    expect((sql.match(/CREATE POLICY[^;]*?FOR INSERT/g) ?? []).length).toBe(0)
    expect((sql.match(/CREATE POLICY[^;]*?FOR UPDATE/g) ?? []).length).toBe(0)
  })

  it("defines the ingestion RPC as an atomic, service-role-only SECURITY DEFINER function", () => {
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.ingest_petroleum_sales_batch\(/)
    expect(sql).toMatch(
      /LANGUAGE plpgsql\s*\n?\s*SECURITY DEFINER\s*\n?\s*SET search_path = public, pg_catalog/
    )
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.ingest_petroleum_sales_batch\([\s\S]*?\) FROM PUBLIC, anon, authenticated/
    )
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.ingest_petroleum_sales_batch\([\s\S]*?\) TO service_role/
    )
    expect(sql).not.toMatch(
      /GRANT EXECUTE ON FUNCTION public\.ingest_petroleum_sales_batch\([\s\S]*?\) TO authenticated/
    )
    // The business is always derived from the credential row.
    expect(sql).toMatch(/v_integration\.business_id/)
    expect(sql).toMatch(/FOR SHARE/)
    // Concurrency-safe duplicate handling re-reads the winner.
    expect(sql).toMatch(/EXCEPTION WHEN unique_violation THEN/)
  })

  it("never computes tax, selects rates or posts anything", () => {
    // DDL only for column/rate checks (prose mentions "calculates").
    expect(ddl).not.toMatch(/rate_percent|tax_amount/i)
    expect(sql).not.toMatch(/INSERT INTO public\.(journal_entries|journal_entry_lines|invoices|bills)/i)
    expect(sql).not.toMatch(/UPDATE public\.(accounts|inventory|products)\b/i)
    // No seed data: the RPC's operational DML is not migration-time seeding.
    const sqlWithoutFunctionBodies = sql.replace(
      /CREATE OR REPLACE FUNCTION[\s\S]*?\$\$[\s\S]*?\$\$;/g,
      ""
    )
    expect(sqlWithoutFunctionBodies).not.toMatch(/INSERT\s+INTO\s+public\.petroleum_(sales|omc)/i)
  })
})
