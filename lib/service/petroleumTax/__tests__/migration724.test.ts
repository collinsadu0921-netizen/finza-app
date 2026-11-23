/**
 * Stage 11 Fix 01 migration guard. Asserts the applicability register is
 * effective-dated, source-backed, approval-controlled and read-only to clients.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(process.cwd(), "supabase/migrations/724_petroleum_levy_applicability.sql"),
  "utf8"
)

describe("migration 724 petroleum levy applicability", () => {
  it("creates the product x component applicability table", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_product_levy_applicability/)
    expect(sql).toMatch(/product_id UUID NOT NULL REFERENCES public\.petroleum_products/)
    expect(sql).toMatch(/component_id UUID NOT NULL REFERENCES public\.petroleum_price_components/)
    expect(sql).toMatch(/source_id UUID NOT NULL REFERENCES public\.petroleum_reference_sources/)
    expect(sql).toMatch(/applicability IN \('required', 'not_applicable', 'unverified'\)/)
    expect(sql).toMatch(/effective_start_date DATE NOT NULL/)
    expect(sql).toMatch(/effective_end_date DATE NOT NULL/)
  })

  it("prevents overlapping approved applicability", () => {
    expect(sql).toMatch(/EXCLUDE USING GIST/)
    expect(sql).toMatch(/product_id WITH =,/)
    expect(sql).toMatch(/component_id WITH =,/)
    expect(sql).toMatch(/daterange\(effective_start_date, effective_end_date, '\[\]'\) WITH &&/)
    expect(sql).toMatch(/WHERE \(status = 'approved'\)/)
  })

  it("keeps unverified applicability unconfirmed", () => {
    expect(sql).toMatch(/applicability <> 'unverified' OR legal_position = 'legal_confirmation_required'/)
    expect(sql).toMatch(/applicability = 'unverified' OR legal_position = 'confirmed'/)
    expect(sql).toMatch(/unverified applicability must remain legal_confirmation_required/)
  })

  it("is read-only for authenticated users and RPC-writable only", () => {
    expect(sql).toMatch(/ENABLE ROW LEVEL SECURITY/)
    expect(sql).toMatch(/status IN \('approved', 'superseded'\)/)
    expect(sql).toMatch(/REVOKE ALL ON TABLE public\.petroleum_product_levy_applicability/)
    expect(sql).toMatch(/GRANT SELECT ON TABLE public\.petroleum_product_levy_applicability TO authenticated/)
    expect(sql).toMatch(/GRANT ALL ON TABLE public\.petroleum_product_levy_applicability TO service_role/)
    expect((sql.match(/CREATE POLICY[^;]*?FOR (INSERT|UPDATE|DELETE)/g) ?? []).length).toBe(0)
  })

  it("enforces maker/checker and service-role-only RPC execution", () => {
    expect(sql).toMatch(/upsert_petroleum_levy_applicability/)
    expect(sql).toMatch(/approve_petroleum_levy_applicability/)
    expect(sql).toMatch(/PETROLEUM_SELF_APPROVAL_NOT_ALLOWED/)
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.upsert_petroleum_levy_applicability/)
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.approve_petroleum_levy_applicability/)
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.upsert_petroleum_levy_applicability[\s\S]*TO service_role/)
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.approve_petroleum_levy_applicability[\s\S]*TO service_role/)
  })
})
