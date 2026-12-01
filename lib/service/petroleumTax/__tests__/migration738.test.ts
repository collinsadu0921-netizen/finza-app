/**
 * Stage 16 one-step activation migration.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const sql = readFileSync(
  resolve(process.cwd(), "supabase/migrations/738_petroleum_levy_rate_activation.sql"),
  "utf8"
)

describe("migration 738 levy rate activation", () => {
  it("records previous/new rate, reason, actor and business in an audit table", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_levy_rate_audit/)
    expect(sql).toMatch(/previous_rate NUMERIC\(18,6\)/)
    expect(sql).toMatch(/new_rate NUMERIC\(18,6\)/)
    expect(sql).toMatch(/reason TEXT NOT NULL/)
    expect(sql).toMatch(/performed_by UUID NOT NULL REFERENCES auth\.users/)
    expect(sql).toMatch(/performed_by_email TEXT/)
    expect(sql).toMatch(/business_id UUID NOT NULL REFERENCES public\.businesses/)
  })

  it("keeps the audit business-scoped and read-only to members", () => {
    expect(sql).toMatch(/ENABLE ROW LEVEL SECURITY/)
    expect(sql).toMatch(/finza_user_can_access_business\(business_id\)/)
    expect(sql).toMatch(/REVOKE ALL ON TABLE public\.petroleum_levy_rate_audit/)
    expect(sql).toMatch(/GRANT SELECT ON TABLE public\.petroleum_levy_rate_audit TO authenticated/)
    expect(sql).toMatch(/GRANT ALL ON TABLE public\.petroleum_levy_rate_audit TO service_role/)
  })

  it("allows owner/admin/accountant self-activation without a checker", () => {
    expect(sql).toMatch(/activate_petroleum_levy_rate/)
    expect(sql).toMatch(/v_actor NOT IN \('owner', 'admin', 'accountant'\)/)
    expect(sql).not.toMatch(/PETROLEUM_SELF_APPROVAL_NOT_ALLOWED/)
    expect(sql).toMatch(/status = 'approved'/)
    expect(sql).toMatch(/status = 'superseded'/)
  })

  it("requires a reason and service-role-only execution", () => {
    expect(sql).toMatch(/PETROLEUM_REASON_REQUIRED/)
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.activate_petroleum_levy_rate/)
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.activate_petroleum_levy_rate[\s\S]*TO service_role/
    )
  })
})
