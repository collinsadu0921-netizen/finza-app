/**
 * Petroleum Tax platform approvers (Stage 03 security fix).
 *
 * Finding: the Stage 03 gate reused isInternalOpsAdmin, whose allowlist
 * (INTERNAL_ANNOUNCEMENT_ADMIN_EMAILS) also grants unrelated internal
 * administrative permissions (internal announcements admin, the trial
 * conversion queue, retail invitation internal operations). Authorizing a
 * second petroleum approver through that list would have been unnecessary
 * privilege escalation.
 *
 * Correction: a petroleum-scoped allowlist (PETROLEUM_TAX_ADMIN_EMAILS,
 * same comma-separated env pattern as the existing internal allowlists) plus
 * the existing Finza founder access. No new administration system — only the
 * permissions necessary for petroleum rule responsibilities. Founders keep
 * full platform authority by design.
 */

import type { User } from "@supabase/supabase-js"
import { isFinzaFounderAccess } from "@/lib/founder/isFinzaFounder"

export const PETROLEUM_TAX_ADMIN_EMAILS_ENV = "PETROLEUM_TAX_ADMIN_EMAILS"

const CACHE = { parsed: null as Set<string> | null, raw: "" }

function parseAllowlist(): Set<string> {
  const raw = process.env[PETROLEUM_TAX_ADMIN_EMAILS_ENV]?.trim() ?? ""
  if (CACHE.parsed && CACHE.raw === raw) return CACHE.parsed
  const set = new Set<string>()
  for (const part of raw.split(",")) {
    const email = part.trim().toLowerCase()
    if (email) set.add(email)
  }
  CACHE.parsed = set
  CACHE.raw = raw
  return set
}

export function getPetroleumTaxAdminAllowlist(): Set<string> {
  return parseAllowlist()
}

/** True when the email is on the petroleum-scoped allowlist (case-insensitive). */
export function isPetroleumTaxAdminEmail(email: string | null | undefined): boolean {
  const normalized = (email || "").trim().toLowerCase()
  if (!normalized) return false
  return parseAllowlist().has(normalized)
}

/**
 * Authorized petroleum rule maintainer/approver: the Finza founder or a
 * petroleum-scoped administrator. Deliberately NOT isInternalOpsAdmin —
 * internal-operations staff have no petroleum authority unless explicitly
 * allowlisted here.
 */
export function isPetroleumTaxApprover(user: User | null | undefined): boolean {
  if (!user) return false
  return isPetroleumTaxAdminEmail(user.email) || isFinzaFounderAccess(user)
}
