/**
 * Petroleum-scoped platform approver authorization (Stage 03 security fix).
 *
 * Verifies: the allowlist grants ONLY petroleum responsibilities (no bleed
 * from the internal operations allowlist), the founder remains authorized,
 * tenant roles never qualify, and removal from the list takes effect.
 */

import { afterEach, describe, expect, it } from "@jest/globals"
import type { User } from "@supabase/supabase-js"
import {
  isPetroleumTaxAdminEmail,
  isPetroleumTaxApprover,
} from "../petroleumTaxAdmins"

const originalPetroleum = process.env.PETROLEUM_TAX_ADMIN_EMAILS
const originalInternal = process.env.INTERNAL_ANNOUNCEMENT_ADMIN_EMAILS
const originalFounder = process.env.FINZA_FOUNDER_USER_ID

function user(partial: Partial<User>): User {
  return partial as User
}

afterEach(() => {
  if (originalPetroleum === undefined) delete process.env.PETROLEUM_TAX_ADMIN_EMAILS
  else process.env.PETROLEUM_TAX_ADMIN_EMAILS = originalPetroleum
  if (originalInternal === undefined) delete process.env.INTERNAL_ANNOUNCEMENT_ADMIN_EMAILS
  else process.env.INTERNAL_ANNOUNCEMENT_ADMIN_EMAILS = originalInternal
  if (originalFounder === undefined) delete process.env.FINZA_FOUNDER_USER_ID
  else process.env.FINZA_FOUNDER_USER_ID = originalFounder
})

describe("petroleum tax approver authorization", () => {
  it("authorizes allowlisted petroleum approvers (case-insensitive) and the founder", () => {
    process.env.PETROLEUM_TAX_ADMIN_EMAILS = "approver@example.com, second@example.com"
    process.env.FINZA_FOUNDER_USER_ID = "founder-1"
    expect(isPetroleumTaxApprover(user({ id: "a1", email: "APPROVER@example.com" }))).toBe(true)
    expect(isPetroleumTaxApprover(user({ id: "founder-1", email: "founder@example.com" }))).toBe(true)
    // The founder claim path also works without the env id.
    expect(
      isPetroleumTaxApprover(
        user({ id: "claim-1", email: "anyone@example.com", app_metadata: { finza_platform_owner: true } })
      )
    ).toBe(true)
  })

  it("grants NO petroleum authority from the internal operations allowlist (no privilege escalation)", () => {
    // An internal-operations administrator (announcements / trial conversion
    // queue) is NOT a petroleum approver unless explicitly allowlisted here.
    process.env.INTERNAL_ANNOUNCEMENT_ADMIN_EMAILS = "ops@example.com"
    delete process.env.PETROLEUM_TAX_ADMIN_EMAILS
    delete process.env.FINZA_FOUNDER_USER_ID
    expect(isPetroleumTaxApprover(user({ id: "ops-1", email: "ops@example.com" }))).toBe(false)
    expect(isPetroleumTaxAdminEmail("ops@example.com")).toBe(false)
  })

  it("denies ordinary tenant roles and anonymous callers", () => {
    process.env.PETROLEUM_TAX_ADMIN_EMAILS = "approver@example.com"
    expect(
      isPetroleumTaxApprover(user({ id: "owner-1", email: "owner@example.com", app_metadata: { role: "owner" } }))
    ).toBe(false)
    expect(isPetroleumTaxApprover(user({ id: "admin-1", email: "admin@example.com" }))).toBe(false)
    expect(isPetroleumTaxApprover(null)).toBe(false)
    expect(isPetroleumTaxApprover(user({ id: "no-email" }))).toBe(false)
  })

  it("denies a user after they are removed from the petroleum allowlist", () => {
    process.env.PETROLEUM_TAX_ADMIN_EMAILS = "approver@example.com"
    const approver = user({ id: "a1", email: "approver@example.com" })
    expect(isPetroleumTaxApprover(approver)).toBe(true)
    process.env.PETROLEUM_TAX_ADMIN_EMAILS = ""
    expect(isPetroleumTaxApprover(approver)).toBe(false)
  })
})
