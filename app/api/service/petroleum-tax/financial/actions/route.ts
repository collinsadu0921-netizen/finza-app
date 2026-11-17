import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import { getUserRole } from "@/lib/userRoles"
import { logAudit } from "@/lib/auditLog"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import {
  buildFinancialReversalSnapshot,
  buildFinancialSnapshot,
  computeFinancialSnapshotHash,
  financialOutstanding,
  findFinancialConfig,
} from "@/lib/service/petroleumTax/financial/financialEvents"
import { financialErrorResponse } from "@/lib/service/petroleumTax/financial/financialApiHelpers"
import type {
  FinancialConfigRow,
  FinancialEventRow,
  FinancialReviewRow,
} from "@/lib/service/petroleumTax/financial/types"

export const dynamic = "force-dynamic"

/**
 * Stage 07 UPPF/dealer financial workflow actions.
 *
 * POST body: { action: prepare | approve | reject | invalidate | post | reverse, ... }
 *
 * Actor identities always come from the verified server session. The database
 * re-validates the module, actor role, approved configuration, immutable
 * snapshot, settlement limits, period and ledger accounts inside one
 * transaction; nothing here is trusted on its own.
 */

type Row = Record<string, unknown>

async function loadReview(
  supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>,
  reviewId: string
): Promise<FinancialReviewRow | null> {
  const { data } = await supabase
    .from("petroleum_batch_reviews")
    .select("*")
    .eq("id", reviewId)
    .eq("subject_type", "financial_event")
    .maybeSingle()
  return (data as FinancialReviewRow | null) ?? null
}

async function loadEvent(
  client: Awaited<ReturnType<typeof createSupabaseServerClient>> | NonNullable<ReturnType<typeof getSupabaseServiceRoleClient>>,
  businessId: string,
  eventId: string
): Promise<FinancialEventRow | null> {
  const { data } = await (client as any)
    .from("petroleum_financial_events")
    .select("*")
    .eq("business_id", businessId)
    .eq("id", eventId)
    .maybeSingle()
  return (data as FinancialEventRow | null) ?? null
}

async function loadConfigs(
  client: Awaited<ReturnType<typeof createSupabaseServerClient>> | NonNullable<ReturnType<typeof getSupabaseServiceRoleClient>>,
  businessId: string
): Promise<FinancialConfigRow[]> {
  const { data } = await (client as any)
    .from("petroleum_financial_configs")
    .select("*")
    .eq("business_id", businessId)
    .order("version", { ascending: false })
  return (data as FinancialConfigRow[] | null) ?? []
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const admin = getSupabaseServiceRoleClient()
    if (!admin) {
      return NextResponse.json(
        { error: "Server misconfigured: SUPABASE_SERVICE_ROLE_KEY missing" },
        { status: 500 }
      )
    }

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body.action !== "string") {
      return NextResponse.json({ error: "Missing action" }, { status: 400 })
    }
    const action = body.action

    let review: FinancialReviewRow | null = null
    if (typeof body.review_id === "string" && body.review_id) {
      review = await loadReview(supabase, body.review_id)
      if (!review) {
        return NextResponse.json({ error: "Financial review not found for this business", code: "NOT_FOUND" }, { status: 404 })
      }
    }

    const businessId =
      review?.business_id ??
      (typeof body.business_id === "string" ? body.business_id.trim() : "")
    if (!businessId) {
      return NextResponse.json({ error: "Missing business_id" }, { status: 400 })
    }
    if (body.business_id != null && body.business_id !== businessId) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 })
    }

    const role = await getUserRole(supabase, user.id, businessId)
    if (role !== "owner" && role !== "accountant") {
      return NextResponse.json(
        { error: "Forbidden: financial accounting requires the business owner or an accountant" },
        { status: 403 }
      )
    }
    if (!(await isPetroleumTaxModuleEnabled(supabase, businessId))) {
      return NextResponse.json(
        { error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" },
        { status: 403 }
      )
    }

    if (action === "approve" || action === "reject" || action === "invalidate") {
      if (!review) {
        return NextResponse.json({ error: "Missing review_id" }, { status: 400 })
      }
      if (action === "approve") {
        const { data, error } = await admin.rpc("approve_petroleum_batch_review", {
          p_review_id: review.id,
          p_approved_by: user.id,
        })
        if (error) return financialErrorResponse(error)
        return NextResponse.json({ review: Array.isArray(data) ? data[0] : data })
      }
      if (action === "reject") {
        const reason = typeof body.reason === "string" ? body.reason.trim() : ""
        const { data, error } = await admin.rpc("reject_petroleum_batch_review", {
          p_review_id: review.id,
          p_rejected_by: user.id,
          p_reason: reason,
        })
        if (error) return financialErrorResponse(error)
        return NextResponse.json({ review: Array.isArray(data) ? data[0] : data })
      }
      const { data, error } = await admin.rpc("invalidate_petroleum_batch_review", {
        p_review_id: review.id,
        p_actor: user.id,
      })
      if (error) return financialErrorResponse(error)
      return NextResponse.json({ review: Array.isArray(data) ? data[0] : data })
    }

    if (action === "prepare") {
      const eventId = typeof body.event_id === "string" ? body.event_id.trim() : ""
      if (!eventId) {
        return NextResponse.json({ error: "Missing event_id" }, { status: 400 })
      }
      const event = await loadEvent(supabase, businessId, eventId)
      if (!event) {
        return NextResponse.json({ error: "Financial event not found for this business", code: "NOT_FOUND" }, { status: 404 })
      }
      if (event.status !== "validated") {
        return NextResponse.json(
          { error: `Only validated financial events can be reviewed (status: ${event.status})`, code: "STATUS_INVALID" },
          { status: 409 }
        )
      }
      const previouslyRecognized = body.previously_recognized === true
      const configs = await loadConfigs(supabase, businessId)
      const config = findFinancialConfig(configs, event)
      if (!config) {
        return NextResponse.json(
          {
            error: "No approved financial configuration covers this event type and arrangement on the business date",
            code: "POLICY_REQUIRED",
          },
          { status: 422 }
        )
      }
      if (previouslyRecognized && !event.evidence_reference) {
        return NextResponse.json(
          { error: "Previously recognised amounts require supporting evidence", code: "EVIDENCE_REQUIRED" },
          { status: 422 }
        )
      }

      let parentOutstanding: string | null = null
      if (event.parent_event_id) {
        const parent = await loadEvent(supabase, businessId, event.parent_event_id)
        if (
          !parent ||
          !["posted", "partially_settled"].includes(parent.status) ||
          !parent.journal_entry_id ||
          parent.recognition_status !== "recognized"
        ) {
          return NextResponse.json(
            {
              error: "The original receivable/payable must be recognised and posted before settlement",
              code: "PARENT_NOT_POSTED",
            },
            { status: 409 }
          )
        }
        parentOutstanding = financialOutstanding(parent)
      }

      const snapshot = buildFinancialSnapshot({
        event,
        config,
        previouslyRecognized,
        postingDate: event.business_date,
        parentOutstanding,
      })
      const snapshotHash = computeFinancialSnapshotHash(snapshot)
      const { data, error } = await admin.rpc("prepare_petroleum_financial_review", {
        p_event_id: event.id,
        p_snapshot: snapshot,
        p_snapshot_hash: snapshotHash,
        p_prepared_by: user.id,
      })
      if (error) return financialErrorResponse(error)
      await logAudit({
        businessId,
        userId: user.id,
        actionType: "petroleum_tax.financial_review_prepared",
        entityType: "petroleum_financial_event",
        entityId: event.id,
        newValues: {
          event_type: event.event_type,
          previously_recognized: previouslyRecognized,
          policy_id: config.id,
          policy_version: config.version,
          snapshot_hash: snapshotHash,
        },
        description: "Prepared petroleum financial review",
        request,
      })
      return NextResponse.json(
        { review: Array.isArray(data) ? data[0] : data, snapshot_hash: snapshotHash, snapshot },
        { status: 201 }
      )
    }

    if (action === "post") {
      if (!review) {
        return NextResponse.json({ error: "Missing review_id" }, { status: 400 })
      }
      if (review.status !== "approved") {
        return NextResponse.json(
          { error: "Only approved financial reviews can be posted", code: "STATUS_INVALID" },
          { status: 409 }
        )
      }
      const { data, error } = await admin.rpc("post_petroleum_financial_review", {
        p_review_id: review.id,
        p_posted_by: user.id,
        p_expected_snapshot_hash: review.snapshot_hash,
      })
      if (error) return financialErrorResponse(error)
      const posted = Array.isArray(data) ? data[0] : data
      await logAudit({
        businessId,
        userId: user.id,
        actionType: "petroleum_tax.financial_review_posted",
        entityType: "petroleum_batch_review",
        entityId: review.id,
        newValues: {
          journal_entry_id: posted?.journal_entry_id ?? null,
          review_kind: review.review_kind,
        },
        description: "Posted approved petroleum financial review to the ledger",
        request,
      })
      return NextResponse.json({ posting: posted })
    }

    if (action === "reverse") {
      if (!review) {
        return NextResponse.json({ error: "Missing review_id" }, { status: 400 })
      }
      if (review.status !== "posted" || review.review_kind !== "original") {
        return NextResponse.json(
          { error: "Only a posted original financial review can be reversed", code: "STATUS_INVALID" },
          { status: 409 }
        )
      }
      if (!review.journal_entry_id) {
        return NextResponse.json(
          { error: "This review has no ledger journal to reverse", code: "INVALID_REFERENCE" },
          { status: 422 }
        )
      }
      const reason = typeof body.reason === "string" ? body.reason.trim() : ""
      if (reason.length < 5) {
        return NextResponse.json(
          { error: "A reversal reason (at least 5 characters) is required" },
          { status: 400 }
        )
      }
      const event = review.financial_event_id
        ? await loadEvent(supabase, businessId, review.financial_event_id)
        : null
      if (!event) {
        return NextResponse.json({ error: "Financial event not found", code: "NOT_FOUND" }, { status: 404 })
      }
      const postingDate =
        typeof body.posting_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.posting_date)
          ? body.posting_date
          : new Date().toISOString().slice(0, 10)
      const snapshot = buildFinancialReversalSnapshot({
        originalSnapshot: review.snapshot,
        originalReviewId: review.id,
        event,
        postingDate,
      })
      const snapshotHash = computeFinancialSnapshotHash(snapshot)
      const { data, error } = await admin.rpc("prepare_petroleum_financial_reversal", {
        p_review_id: review.id,
        p_snapshot: snapshot,
        p_snapshot_hash: snapshotHash,
        p_reversal_reason: reason,
        p_prepared_by: user.id,
      })
      if (error) return financialErrorResponse(error)
      await logAudit({
        businessId,
        userId: user.id,
        actionType: "petroleum_tax.financial_reversal_prepared",
        entityType: "petroleum_batch_review",
        entityId: review.id,
        newValues: { reversal_reason: reason, snapshot_hash: snapshotHash },
        description: "Prepared petroleum financial reversal review",
        request,
      })
      return NextResponse.json(
        { review: Array.isArray(data) ? data[0] : data, snapshot_hash: snapshotHash },
        { status: 201 }
      )
    }

    return NextResponse.json({ error: "Unsupported action" }, { status: 400 })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/financial/actions error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
