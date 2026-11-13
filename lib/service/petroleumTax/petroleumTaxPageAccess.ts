/**
 * Server-side route guard for the Petroleum Tax module page.
 *
 * The decision is made here — never on the client — so direct URL access is
 * rejected server-side whenever the module is disabled for the business.
 * The page renders 404 for every non-"available" outcome.
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import type { PracticeClientBooksContext } from "@/lib/practice/resolvePracticeClientBooksContext"
import { isPetroleumTaxModuleEnabled } from "./moduleAvailability"

export type PetroleumTaxPageAccess =
  | { kind: "unavailable" }
  | { kind: "available"; businessId: string }

/**
 * Resolves whether the Petroleum Tax module page may be rendered for the
 * resolved page context. Only an authenticated Service or Practice context
 * whose business has the module enabled is available.
 */
export async function resolvePetroleumTaxPageAccess(opts: {
  supabase: SupabaseClient
  context: PracticeClientBooksContext
  businessId: string | null
}): Promise<PetroleumTaxPageAccess> {
  const { context, businessId } = opts

  if (context.kind !== "service" && context.kind !== "practice") {
    return { kind: "unavailable" }
  }
  if (!businessId) {
    return { kind: "unavailable" }
  }

  const enabled = await isPetroleumTaxModuleEnabled(opts.supabase, businessId)
  if (!enabled) {
    return { kind: "unavailable" }
  }

  return { kind: "available", businessId }
}
