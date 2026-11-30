/**
 * Stage 15 business-scope migrations. Asserts rates/applicability are scoped
 * per business, cross-tenant reads are blocked, and the invoice guard resolves
 * the business row before the platform baseline.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const scope = readFileSync(
  resolve(process.cwd(), "supabase/migrations/736_petroleum_levy_rate_business_scope.sql"),
  "utf8"
)
const guard = readFileSync(
  resolve(process.cwd(), "supabase/migrations/737_invoice_guard_business_scope.sql"),
  "utf8"
)

describe("migration 736 business-scoped levy rates", () => {
  it("adds a nullable business scope to both registers", () => {
    expect(scope).toMatch(
      /ALTER TABLE public\.petroleum_tax_rules[\s\S]*?ADD COLUMN IF NOT EXISTS business_id UUID/
    )
    expect(scope).toMatch(
      /ALTER TABLE public\.petroleum_product_levy_applicability[\s\S]*?ADD COLUMN IF NOT EXISTS business_id UUID/
    )
    expect(scope).toMatch(/REFERENCES public\.businesses\(id\) ON DELETE CASCADE/)
  })

  it("keeps overlap and version protection per business scope", () => {
    expect(scope).toMatch(
      /\(COALESCE\(business_id, '00000000-0000-0000-0000-000000000000'::uuid\)\)\s+WITH =/
    )
    expect(scope).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS petroleum_tax_rules_scope_version_key/
    )
    expect(scope).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS petroleum_product_levy_applicability_scope_version_key/
    )
  })

  it("blocks cross-tenant reads in RLS", () => {
    expect(scope).toMatch(
      /status IN \('approved', 'superseded'\)[\s\S]*?business_id IS NULL[\s\S]*?finza_user_can_access_business\(business_id\)/
    )
  })

  it("validates the acting business role in the RPCs", () => {
    expect(scope).toMatch(/p_business_id UUID DEFAULT NULL/)
    expect(scope).toMatch(/petroleum_policy_actor_role\(p_business_id, p_performed_by\)/)
    expect(scope).toMatch(/only the business owner, an admin or an accountant can maintain levy rates/)
    expect(scope).toMatch(
      /v_actor IS NULL OR v_actor NOT IN \('owner', 'accountant'\)/
    )
    expect(scope).toMatch(/rule belongs to a different business scope/)
    expect(scope).toMatch(/superseded rule must share the business scope/)
  })

  it("adds a database-checked rejection and service-role-only execution", () => {
    expect(scope).toMatch(/CREATE OR REPLACE FUNCTION public\.reject_petroleum_levy_rate/)
    expect(scope).toMatch(/levy rate rejection requires the business owner or an accountant/)
    expect(scope).toMatch(/REVOKE ALL ON FUNCTION public\.reject_petroleum_levy_rate/)
    expect(scope).toMatch(/GRANT EXECUTE ON FUNCTION public\.reject_petroleum_levy_rate[\s\S]*TO service_role/)
  })
})

describe("migration 737 business-scoped invoice guard", () => {
  it("resolves the business applicability before the platform baseline", () => {
    expect(guard).toMatch(/invoice_petroleum_calculation_is_current/)
    expect(guard).toMatch(/a\.business_id = v_invoice\.business_id/)
    expect(guard).toMatch(/a\.business_id IS NULL[\s\S]*?NOT EXISTS/)
    expect(guard).toMatch(
      /\(a\.business_id = v_invoice\.business_id\) DESC NULLS LAST/
    )
  })

  it("requires stored rule/applicability ids to match the resolved scope", () => {
    expect(guard).toMatch(/r\.business_id = v_invoice\.business_id/)
    expect(guard).toMatch(/br\.business_id = v_invoice\.business_id/)
    expect(guard).toMatch(/ba\.business_id = v_invoice\.business_id/)
  })
})
