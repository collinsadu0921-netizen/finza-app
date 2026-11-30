/**
 * Business authorization for levy-rate APIs.
 *
 * Reuses the existing business membership guard: owner/admin/accountant may
 * view and propose, while approval and rejection require the owner or an
 * accountant. The service-role client is only created after the guard passes,
 * and every caller must still filter/scope by the resolved business id.
 */

import { NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import { requireBusinessRole, type AllowedRole } from "@/lib/auth/requireBusinessRole"

export type LevyRateApiContext = {
  userId: string
  businessId: string
  role: string
  admin: NonNullable<ReturnType<typeof getSupabaseServiceRoleClient>>
}

export async function requireLevyRateApiContext(
  businessId: string | null | undefined,
  options?: { allowedRoles?: AllowedRole[] }
): Promise<LevyRateApiContext | { response: NextResponse }> {
  const supabase = await createSupabaseServerClient()
  const auth = await requireBusinessRole(supabase, businessId?.trim() || undefined, options)
  if (!("userId" in auth)) return { response: auth }

  const admin = getSupabaseServiceRoleClient()
  if (!admin) {
    return {
      response: NextResponse.json(
        { error: "Server misconfigured: SUPABASE_SERVICE_ROLE_KEY missing" },
        { status: 500 }
      ),
    }
  }

  return { ...auth, admin }
}

export function isLevyRateAuthFailure(
  value: LevyRateApiContext | { response: NextResponse }
): value is { response: NextResponse } {
  return "response" in value
}
