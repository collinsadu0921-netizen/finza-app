import { randomUUID } from "crypto"
import { NextRequest, NextResponse } from "next/server"
import type { SupabaseClient } from "@supabase/supabase-js"
import { getFounderAkwasiAuthContext } from "@/lib/founder/founderAkwasiRouteGuards"
import {
  validatePetroleumPricingWindowInput,
  findPetroleumPricingWindowConflicts,
  type ExistingPetroleumPricingWindow,
} from "@/lib/service/petroleumTax/referenceDataValidation"
import { petroleumAdminWriteErrorResponse } from "@/lib/service/petroleumTax/referenceDataApiHelpers"

/**
 * Platform-administrator maintenance: record an official NPA pricing window.
 *
 * Overlap model (mirrors the database constraints):
 * - windows for DIFFERENT products may overlap freely;
 * - a product-specific window may overlap the general window — it is the
 *   applicable exception for its products (specific takes precedence);
 * - two current windows claiming the SAME product (or two general windows)
 *   for overlapping dates are rejected, at the API and at the database level;
 * - an authorized supersession (`supersedes_window_id`) replaces a current
 *   window with a corrected record: the old window is marked superseded
 *   (retained as history) before the new one is inserted.
 *
 * Windows are regulatory references only. Fuel selling prices are determined
 * independently by the OMC — no prices, rates or price deployment here.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await getFounderAkwasiAuthContext()
    if (!auth.ok) return auth.response
    const { user, admin } = auth

    const body = await request.json().catch(() => null)
    const validated = validatePetroleumPricingWindowInput(body)
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 })
    }
    const input = validated.value

    // The source must already be recorded (provenance first).
    const { data: source } = await admin
      .from("petroleum_reference_sources")
      .select("id")
      .eq("id", input.source_id)
      .maybeSingle()
    if (!source) {
      return NextResponse.json(
        { error: "source_id does not reference a recorded official source", code: "INVALID_REFERENCE" },
        { status: 400 }
      )
    }

    // Product applicability must resolve to catalogue products.
    if (input.product_ids.length > 0) {
      const { data: foundProducts, error: productsError } = await admin
        .from("petroleum_products")
        .select("id")
        .in("id", input.product_ids)
      if (productsError) {
        console.error("POST /api/service/petroleum-tax/admin/pricing-windows error:", productsError)
        return NextResponse.json({ error: "Internal error" }, { status: 500 })
      }
      if ((foundProducts ?? []).length !== input.product_ids.length) {
        return NextResponse.json(
          { error: "One or more product_ids are not in the petroleum catalogue", code: "INVALID_REFERENCE" },
          { status: 400 }
        )
      }
    }

    // Load existing windows (with their applicability) for conflict checking.
    const [windowsRes, linksRes] = await Promise.all([
      admin
        .from("petroleum_pricing_windows")
        .select("id, window_code, applicability, superseded_by_window_id, start_date, end_date"),
      admin.from("petroleum_pricing_window_products").select("window_id, product_id"),
    ])
    if (windowsRes.error || linksRes.error) {
      console.error("POST /api/service/petroleum-tax/admin/pricing-windows error:", windowsRes.error ?? linksRes.error)
      return NextResponse.json({ error: "Internal error" }, { status: 500 })
    }

    const productsByWindow = new Map<string, string[]>()
    for (const link of (linksRes.data ?? []) as Array<{ window_id: string; product_id: string }>) {
      const list = productsByWindow.get(link.window_id) ?? []
      if (!list.includes(link.product_id)) list.push(link.product_id)
      productsByWindow.set(link.window_id, list)
    }

    const existing: ExistingPetroleumPricingWindow[] = (windowsRes.data ?? []).map(
      (w: {
        id: string
        window_code: string
        applicability: string
        superseded_by_window_id: string | null
        start_date: string
        end_date: string
      }) => ({
        id: w.id,
        applicability: w.applicability,
        superseded_by_window_id: w.superseded_by_window_id,
        start_date: w.start_date,
        end_date: w.end_date,
        product_ids: productsByWindow.get(w.id) ?? [],
      })
    )

    // Authorized supersession: replace a current window with a corrected record.
    let replacementWindowId: string | null = null
    let supersededOldWindowId: string | null = null
    if (input.supersedes_window_id) {
      const old = existing.find((w) => w.id === input.supersedes_window_id)
      if (!old) {
        return NextResponse.json(
          { error: "supersedes_window_id does not reference a recorded pricing window", code: "INVALID_REFERENCE" },
          { status: 400 }
        )
      }
      if (old.superseded_by_window_id != null) {
        return NextResponse.json(
          { error: "The window being superseded has already been superseded", code: "ALREADY_SUPERSEDED" },
          { status: 409 }
        )
      }
      // Supersession must resolve a same-scope conflict: the replacement
      // takes over the old window's applicability exactly.
      if (old.applicability !== input.applicability) {
        return NextResponse.json(
          {
            error: "A superseding window must have the same applicability scope as the window it replaces",
            code: "INVALID_SUPERSESSION_SCOPE",
          },
          { status: 400 }
        )
      }
      if (
        input.applicability === "specific_products" &&
        (old.product_ids.length !== input.product_ids.length ||
          old.product_ids.some((id) => !input.product_ids.includes(id)))
      ) {
        return NextResponse.json(
          {
            error: "A superseding specific_products window must cover exactly the products of the window it replaces",
            code: "INVALID_SUPERSESSION_SCOPE",
          },
          { status: 400 }
        )
      }

      replacementWindowId = randomUUID()
      const { data: supersededRow, error: supersedeError } = await admin
        .from("petroleum_pricing_windows")
        .update({
          superseded_by_window_id: replacementWindowId,
          superseded_at: new Date().toISOString(),
        })
        .eq("id", old.id)
        .is("superseded_by_window_id", null)
        .select("id")
        .single()

      if (supersedeError || !supersededRow) {
        console.error("POST /api/service/petroleum-tax/admin/pricing-windows supersede error:", supersedeError)
        return NextResponse.json(
          { error: "The window being superseded has already been superseded", code: "ALREADY_SUPERSEDED" },
          { status: 409 }
        )
      }
      supersededOldWindowId = old.id
      // The trigger flips the old window's applicability rows to non-current.
    }

    // Scope-aware conflict pre-check. The window being superseded is excluded
    // (it is already marked superseded); the database constraints remain the
    // authoritative backstop.
    const conflicts = findPetroleumPricingWindowConflicts(
      {
        start_date: input.start_date,
        end_date: input.end_date,
        applicability: input.applicability,
        product_ids: input.product_ids,
      },
      existing.filter((w) => w.id !== input.supersedes_window_id)
    )
    if (conflicts.length > 0) {
      if (supersededOldWindowId) await revertSupersession(admin, supersededOldWindowId)
      return NextResponse.json(
        {
          error: "Pricing window conflicts with a current window for the same product(s)",
          code: "CONFLICTING_WINDOW",
          conflicting_window_codes: conflicts.map((w) => w.id),
        },
        { status: 409 }
      )
    }

    const insertPayload = {
      window_code: input.window_code,
      start_date: input.start_date,
      end_date: input.end_date,
      publication_reference: input.publication_reference,
      notes: input.notes,
      applicability: input.applicability,
      source_id: input.source_id,
      created_by: user.id,
      ...(replacementWindowId ? { id: replacementWindowId } : {}),
    }

    const { data: window, error } = await admin
      .from("petroleum_pricing_windows")
      .insert(insertPayload)
      .select("id, window_code, start_date, end_date, publication_reference, applicability, superseded_by_window_id, source_id")
      .single()

    if (error || !window) {
      console.error("POST /api/service/petroleum-tax/admin/pricing-windows error:", error)
      if (supersededOldWindowId) await revertSupersession(admin, supersededOldWindowId)
      const mapped = petroleumAdminWriteErrorResponse(error)
      return mapped ?? NextResponse.json({ error: "Internal error" }, { status: 500 })
    }

    if (input.product_ids.length > 0) {
      // Dates and is_current are normalized by the database sync trigger.
      const { error: linkError } = await admin
        .from("petroleum_pricing_window_products")
        .insert(input.product_ids.map((productId) => ({ window_id: window.id, product_id: productId })))
      if (linkError) {
        // Compensating delete keeps the catalogue consistent; the admin can retry.
        console.error("POST /api/service/petroleum-tax/admin/pricing-windows link error:", linkError)
        await admin.from("petroleum_pricing_windows").delete().eq("id", window.id)
        if (supersededOldWindowId) await revertSupersession(admin, supersededOldWindowId)
        return NextResponse.json({ error: "Internal error" }, { status: 500 })
      }
    }

    return NextResponse.json(
      { window: { ...window, product_ids: input.product_ids } },
      { status: 201 }
    )
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/admin/pricing-windows error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}

/** Restores a window to current when a superseding insert fails midway. */
async function revertSupersession(admin: SupabaseClient, windowId: string): Promise<void> {
  try {
    await admin
      .from("petroleum_pricing_windows")
      .update({ superseded_by_window_id: null, superseded_at: null })
      .eq("id", windowId)
  } catch (err) {
    console.error("revertSupersession failed for window", windowId, err)
  }
}
