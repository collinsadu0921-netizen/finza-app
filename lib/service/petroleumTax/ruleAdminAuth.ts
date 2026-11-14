/**
 * Platform-administrator gate for petroleum tax rule maintenance (Stage 03).
 *
 * Authorization is petroleum-scoped (Stage 03 security fix): the Finza
 * founder, or an administrator on PETROLEUM_TAX_ADMIN_EMAILS. The internal
 * operations allowlist is intentionally NOT consulted — it grants unrelated
 * internal permissions, and petroleum approvers must hold only the
 * permissions their responsibility requires. No new administration framework:
 * this mirrors the existing founder/env-allowlist infrastructure.
 *
 * The multi-administrator set enables genuine maker/checker separation; the
 * approval RPCs reject self-approval, so a single-administrator environment
 * leaves approvals blocked by design (reported, not worked around).
 */

import { NextResponse } from "next/server"
import type { User } from "@supabase/supabase-js"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import { isPetroleumTaxApprover } from "./petroleumTaxAdmins"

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

  if (!isPetroleumTaxApprover(user)) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error:
            "Forbidden: only Finza platform administrators authorized for the Petroleum Tax module can maintain petroleum tax rules",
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
