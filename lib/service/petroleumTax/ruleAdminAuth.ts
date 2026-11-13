/**
 * Platform-administrator gate for petroleum tax rule maintenance (Stage 03).
 *
 * Reuses the EXISTING platform-administration mechanism: isInternalOpsAdmin
 * (the Finza founder via FINZA_FOUNDER_USER_ID / app_metadata
 * finza_platform_owner, OR the INTERNAL_ANNOUNCEMENT_ADMIN_EMAILS internal
 * operations allowlist). No new administration framework is introduced.
 *
 * The multi-administrator set is what enables genuine maker/checker
 * separation: the approval RPCs reject self-approval, so a single-administrator
 * environment leaves approvals blocked by design (reported, not worked around).
 */

import { NextResponse } from "next/server"
import type { User } from "@supabase/supabase-js"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import { isInternalOpsAdmin } from "@/lib/internalAnnouncementsAdmin"

export type PetroleumTaxRuleAdminContext =
  | { ok: true; user: User; admin: NonNullable<ReturnType<typeof getSupabaseServiceRoleClient>> }
  | { ok: false; response: NextResponse }

export async function getPetroleumTaxRuleAdminContext(): Promise<PetroleumTaxRuleAdminContext> {
  const supabase = await createSupabaseServerClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (!user) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    }
  }

  if (!isInternalOpsAdmin(user)) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: "Forbidden: only Finza platform administrators can maintain petroleum tax rules",
          code: "PLATFORM_ADMIN_REQUIRED",
        },
        { status: 403 }
      ),
    }
  }

  const admin = getSupabaseServiceRoleClient()
  if (!admin) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Server misconfigured: SUPABASE_SERVICE_ROLE_KEY missing" },
        { status: 500 }
      ),
    }
  }

  return { ok: true, user, admin }
}
