import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"

/**
 * Cookie-authenticated availability probe for the sidebar.
 *
 * The browser-side Supabase client can race session hydration, which hid the
 * Petroleum Tax nav item. This server route reads the session cookie and the
 * RLS-scoped setting, so nav visibility matches the page's access decision.
 */
export async function GET(request: NextRequest) {
  const businessId = request.nextUrl.searchParams.get("business_id")?.trim()
  if (!businessId) {
    return NextResponse.json({ enabled: false }, { status: 400 })
  }

  const supabase = await createSupabaseServerClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) {
    return NextResponse.json({ enabled: false }, { status: 401 })
  }

  const enabled = await isPetroleumTaxModuleEnabled(supabase, businessId)
  return NextResponse.json(
    { enabled },
    { headers: { "Cache-Control": "no-store" } }
  )
}
