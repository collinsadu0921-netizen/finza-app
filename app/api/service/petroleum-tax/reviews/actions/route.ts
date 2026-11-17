import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import { getUserRole } from "@/lib/userRoles"
import { logAudit } from "@/lib/auditLog"
import { isPetroleumTaxModuleEnabled } from "@/lib/service/petroleumTax/moduleAvailability"
import { loadBatchForCalculation } from "@/lib/service/petroleumTax/calculation/loadBatchForCalculation"
import { loadCalculationConfiguration } from "@/lib/service/petroleumTax/calculation/resolveConfiguration"
import {
  prepareOriginalReview,
  prepareReversalReview,
  type ReviewTreatment,
} from "@/lib/service/petroleumTax/calculation/reviewWorkflow"
import type { ReviewSnapshot } from "@/lib/service/petroleumTax/calculation/reviewSnapshot"

export const dynamic = "force-dynamic"

/**
 * Petroleum batch review & controlled posting actions (Stage 06).
 *
 * POST body: { action, business_id, ... } where action is one of
 *   prepare | approve | reject | invalidate | post
 *
 * Actor identities always come from the verified server-side session — never
 * from the request body. Route-level checks (membership, owner/accountant role,
 * module availability) are re-validated inside the database RPCs. Posting
 * re-derives the approved snapshot and rejects any drift before calling the
 * atomic posting RPC (which reuses post_journal_entry and period locks).
 */

const REVIEW_TREATMENTS: ReviewTreatment[] = [
  "full_sale",
  "adjustment",
  "no_entry_required",
  "supplier_borne",
]

function reviewErrorResponse(error: { code?: string; message: string } | null) {
  const prefix = (error?.message ?? "").split(":")[0]
  switch (prefix) {
    case "PETROLEUM_REVIEW_NOT_FOUND":
      return NextResponse.json({ error: error!.message, code: "NOT_FOUND" }, { status: 404 })
    case "PETROLEUM_BATCH_NOT_FOUND":
      return NextResponse.json({ error: error!.message, code: "BATCH_NOT_FOUND" }, { status: 404 })
    case "PETROLEUM_ACTOR_FORBIDDEN":
      return NextResponse.json({ error: error!.message, code: "FORBIDDEN" }, { status: 403 })
    case "PETROLEUM_SELF_APPROVAL_NOT_ALLOWED":
      return NextResponse.json({ error: error!.message, code: "SELF_APPROVAL_NOT_ALLOWED" }, { status: 403 })
    case "PETROLEUM_MODULE_DISABLED":
      return NextResponse.json({ error: error!.message, code: "MODULE_DISABLED" }, { status: 403 })
    case "PETROLEUM_BATCH_SUPERSEDED":
      return NextResponse.json({ error: error!.message, code: "BATCH_SUPERSEDED" }, { status: 409 })
    case "PETROLEUM_APPROVAL_STALE":
      return NextResponse.json({ error: error!.message, code: "APPROVAL_STALE" }, { status: 409 })
    case "PETROLEUM_REVIEW_NOT_APPROVED":
    case "PETROLEUM_REVIEW_STATUS_INVALID":
      return NextResponse.json({ error: error!.message, code: "STATUS_INVALID" }, { status: 409 })
    case "PETROLEUM_PERIOD_LOCKED":
    case "PETROLEUM_PERIOD_NOT_FOUND":
      return NextResponse.json({ error: error!.message, code: prefix }, { status: 409 })
    case "PETROLEUM_REVIEW_IMMUTABLE":
      return NextResponse.json({ error: error!.message, code: "IMMUTABLE" }, { status: 409 })
    case "PETROLEUM_REVIEW_INVALID":
    case "PETROLEUM_ACCOUNT_INVALID":
    case "PETROLEUM_UNBALANCED":
      return NextResponse.json({ error: error!.message, code: prefix }, { status: 422 })
    default:
      if (error?.code === "23505") {
        return NextResponse.json({ error: "Duplicate review/posting", code: "DUPLICATE" }, { status: 409 })
      }
      return NextResponse.json({ error: "Internal error" }, { status: 500 })
  }
}

type Row = Record<string, unknown>

async function loadReviewAsMember(
  supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>,
  reviewId: string
): Promise<Row | null> {
  const { data } = await supabase
    .from("petroleum_batch_reviews")
    .select(
      "id, business_id, batch_id, subject_type, review_kind, reverses_review_id, accounting_treatment, source_journal_reference, purchase_evidence_reference, reversal_reason, snapshot, snapshot_hash, status, prepared_by, journal_entry_id, posted_at"
    )
    .eq("id", reviewId)
    .maybeSingle()
  return (data as Row | null) ?? null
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

    // Resolve the business from server-side data: for actions on an existing
    // review, the review row (RLS-scoped) is authoritative; preparation uses
    // the explicit target business and re-checks membership server-side.
    let businessId = typeof body.business_id === "string" ? body.business_id.trim() : ""
    let review: Row | null = null
    if (typeof body.review_id === "string" && body.review_id) {
      review = await loadReviewAsMember(supabase, body.review_id)
      if (!review || review.subject_type !== "sales_batch") {
        return NextResponse.json({ error: "Review not found for this business", code: "NOT_FOUND" }, { status: 404 })
      }
      businessId = review.business_id as string
      if (body.business_id != null && body.business_id !== businessId) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 })
      }
    }
    if (!businessId) {
      return NextResponse.json({ error: "Missing business_id" }, { status: 400 })
    }

    const role = await getUserRole(supabase, user.id, businessId)
    if (!role) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 })
    }
    if (!(await isPetroleumTaxModuleEnabled(supabase, businessId))) {
      return NextResponse.json(
        { error: "Petroleum Tax module is not enabled for this business", code: "MODULE_DISABLED" },
        { status: 403 }
      )
    }

    // Reviewing/posting is an accounting action.
    if (role !== "owner" && role !== "accountant") {
      return NextResponse.json(
        { error: "Forbidden: petroleum batch review and posting require the business owner or an accountant" },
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
        if (error) return reviewErrorResponse(error)
        return NextResponse.json({ review: Array.isArray(data) ? data[0] : data })
      }
      if (action === "reject") {
        const reason = typeof body.reason === "string" ? body.reason.trim() : ""
        const { data, error } = await admin.rpc("reject_petroleum_batch_review", {
          p_review_id: review.id,
          p_rejected_by: user.id,
          p_reason: reason,
        })
        if (error) return reviewErrorResponse(error)
        return NextResponse.json({ review: Array.isArray(data) ? data[0] : data })
      }
      const { data, error } = await admin.rpc("invalidate_petroleum_batch_review", {
        p_review_id: review.id,
        p_actor: user.id,
      })
      if (error) return reviewErrorResponse(error)
      return NextResponse.json({ review: Array.isArray(data) ? data[0] : data })
    }

    if (action === "prepare") {
      const batchId = typeof body.batch_id === "string" ? body.batch_id.trim() : ""
      const treatment = typeof body.accounting_treatment === "string" ? body.accounting_treatment : ""
      if (!batchId || !REVIEW_TREATMENTS.includes(treatment as ReviewTreatment)) {
        return NextResponse.json({ error: "Missing batch_id or invalid accounting treatment" }, { status: 400 })
      }
      const sourceJournalReference =
        typeof body.source_journal_reference === "string" && body.source_journal_reference.trim() !== ""
          ? body.source_journal_reference.trim()
          : null
      const purchaseEvidenceReference =
        typeof body.purchase_evidence_reference === "string" &&
        body.purchase_evidence_reference.trim() !== ""
          ? body.purchase_evidence_reference.trim()
          : null
      const reviewKind = body.review_kind === "reversal" ? "reversal" : "original"

      if (reviewKind === "reversal") {
        const originalReviewId = typeof body.reverses_review_id === "string" ? body.reverses_review_id : ""
        const original = originalReviewId ? await loadReviewAsMember(supabase, originalReviewId) : null
        if (!original || original.business_id !== businessId || original.status !== "posted") {
          return NextResponse.json(
            { error: "The review being reversed must be a posted review of this business", code: "INVALID_REFERENCE" },
            { status: 422 }
          )
        }
        const originalSnapshot = original.snapshot as ReviewSnapshot
        const batch = await loadBatchForCalculation(supabase, businessId, original.batch_id as string)
        if (!batch) {
          return NextResponse.json({ error: "Batch not found", code: "BATCH_NOT_FOUND" }, { status: 404 })
        }
        const reversalReason = typeof body.reversal_reason === "string" ? body.reversal_reason.trim() : ""
        if (reversalReason.length < 5) {
          return NextResponse.json({ error: "A reversal reason (at least 5 characters) is required" }, { status: 400 })
        }
        const prepared = prepareReversalReview({
          originalSnapshot,
          businessId,
          batchId: batch.id,
          batchPayloadDigest: String((batch as unknown as Row).payload_digest ?? originalSnapshot.batch_payload_digest),
          businessDate: batch.business_date,
          currencyCode: batch.currency_code,
          originalReviewId: original.id as string,
          reversalDate: new Date().toISOString().slice(0, 10),
          reversalReason,
        })
        const { data, error } = await admin.rpc("prepare_petroleum_batch_review", {
          p_business_id: businessId,
          p_batch_id: batch.id,
          p_accounting_treatment: prepared.snapshot.accounting_treatment,
          p_source_journal_reference: prepared.snapshot.source_journal_reference,
          p_purchase_evidence_reference: prepared.snapshot.purchase_evidence_reference,
          p_snapshot: prepared.snapshot,
          p_snapshot_hash: prepared.hash,
          p_review_kind: "reversal",
          p_reverses_review_id: original.id,
          p_reversal_reason: reversalReason,
          p_prepared_by: user.id,
        })
        if (error) return reviewErrorResponse(error)
        return NextResponse.json(
          { review: Array.isArray(data) ? data[0] : data, snapshot_hash: prepared.hash },
          { status: 201 }
        )
      }

      const { data: batchRow } = await supabase
        .from("petroleum_sales_batches")
        .select("id, business_id, business_date, currency_code, status, payload_digest")
        .eq("id", batchId)
        .eq("business_id", businessId)
        .maybeSingle()
      if (!batchRow) {
        return NextResponse.json({ error: "Batch not found for this business", code: "BATCH_NOT_FOUND" }, { status: 404 })
      }
      if ((batchRow as Row).status !== "accepted") {
        return NextResponse.json(
          { error: "A superseded batch cannot be reviewed; review its replacement", code: "BATCH_SUPERSEDED" },
          { status: 409 }
        )
      }
      const batch = await loadBatchForCalculation(supabase, businessId, batchId)
      if (!batch) {
        return NextResponse.json({ error: "Batch not found", code: "BATCH_NOT_FOUND" }, { status: 404 })
      }
      const productIds = Array.from(new Set(batch.lines.map((line) => line.product_id)))
      const config = await loadCalculationConfiguration(
        supabase,
        businessId,
        productIds,
        batch.business_date,
        batch.npa_pricing_window_id
      )
      const prepared = prepareOriginalReview({
        batch,
        batchPayloadDigest: String((batchRow as Row).payload_digest),
        config,
        treatment: treatment as ReviewTreatment,
        sourceJournalReference,
        purchaseEvidenceReference,
      })
      if (!prepared.ok) {
        return NextResponse.json(
          { error: prepared.errors.join(" "), code: "REVIEW_INVALID", errors: prepared.errors },
          { status: 422 }
        )
      }
      const { data, error } = await admin.rpc("prepare_petroleum_batch_review", {
        p_business_id: businessId,
        p_batch_id: batch.id,
        p_accounting_treatment: treatment,
        p_source_journal_reference: sourceJournalReference,
        p_purchase_evidence_reference: purchaseEvidenceReference,
        p_snapshot: prepared.prepared.snapshot,
        p_snapshot_hash: prepared.prepared.hash,
        p_review_kind: "original",
        p_reverses_review_id: null,
        p_reversal_reason: null,
        p_prepared_by: user.id,
      })
      if (error) return reviewErrorResponse(error)
      await logAudit({
        businessId,
        userId: user.id,
        actionType: "petroleum_tax.batch_review_prepared",
        entityType: "petroleum_batch_review",
        entityId: (Array.isArray(data) ? data[0]?.review_id : data?.review_id) ?? null,
        newValues: { batch_id: batch.id, accounting_treatment: treatment, snapshot_hash: prepared.prepared.hash },
        description: `Prepared petroleum batch review (${treatment})`,
        request,
      })
      return NextResponse.json(
        {
          review: Array.isArray(data) ? data[0] : data,
          snapshot_hash: prepared.prepared.hash,
          preview: prepared.prepared.preview,
        },
        { status: 201 }
      )
    }

    if (action === "post") {
      if (!review) {
        return NextResponse.json({ error: "Missing review_id" }, { status: 400 })
      }
      if (review.status !== "approved") {
        return NextResponse.json(
          { error: "Only approved reviews can be posted", code: "STATUS_INVALID" },
          { status: 409 }
        )
      }

      // Re-derive the snapshot from the immutable stored inputs and compare.
      const storedSnapshot = review.snapshot as ReviewSnapshot
      let expectedHash: string
      if (review.review_kind === "reversal") {
        const original = await loadReviewAsMember(supabase, review.reverses_review_id as string)
        if (!original) {
          return NextResponse.json({ error: "Original review missing", code: "INVALID_REFERENCE" }, { status: 422 })
        }
        const batch = await loadBatchForCalculation(supabase, businessId, review.batch_id as string)
        if (!batch) {
          return NextResponse.json({ error: "Batch not found", code: "BATCH_NOT_FOUND" }, { status: 404 })
        }
        const prepared = prepareReversalReview({
          originalSnapshot: original.snapshot as ReviewSnapshot,
          businessId,
          batchId: batch.id,
          batchPayloadDigest: storedSnapshot.batch_payload_digest,
          businessDate: batch.business_date,
          currencyCode: batch.currency_code,
          originalReviewId: original.id as string,
          reversalDate: storedSnapshot.posting_date,
          reversalReason: (review.reversal_reason as string) ?? "",
        })
        expectedHash = prepared.hash
      } else {
        const batch = await loadBatchForCalculation(supabase, businessId, review.batch_id as string)
        if (!batch) {
          return NextResponse.json({ error: "Batch not found", code: "BATCH_NOT_FOUND" }, { status: 404 })
        }
        const productIds = Array.from(new Set(batch.lines.map((line) => line.product_id)))
        const config = await loadCalculationConfiguration(
          supabase,
          businessId,
          productIds,
          batch.business_date,
          batch.npa_pricing_window_id
        )
        const prepared = prepareOriginalReview({
          batch,
          batchPayloadDigest: storedSnapshot.batch_payload_digest,
          config,
          treatment: review.accounting_treatment as ReviewTreatment,
          sourceJournalReference: (review.source_journal_reference as string | null) ?? null,
          purchaseEvidenceReference: (review.purchase_evidence_reference as string | null) ?? null,
        })
        if (!prepared.ok) {
          await admin.rpc("invalidate_petroleum_batch_review", { p_review_id: review.id, p_actor: user.id })
          return NextResponse.json(
            { error: "The approved inputs can no longer be reproduced; approval invalidated", code: "APPROVAL_STALE", errors: prepared.errors },
            { status: 409 }
          )
        }
        expectedHash = prepared.prepared.hash
      }

      if (expectedHash !== (review.snapshot_hash as string)) {
        await admin.rpc("invalidate_petroleum_batch_review", { p_review_id: review.id, p_actor: user.id })
        return NextResponse.json(
          { error: "The approved snapshot no longer matches the current inputs; a new review is required", code: "APPROVAL_STALE" },
          { status: 409 }
        )
      }

      const { data, error } = await admin.rpc("post_petroleum_batch_review", {
        p_review_id: review.id,
        p_posted_by: user.id,
        p_expected_snapshot_hash: expectedHash,
      })
      if (error) return reviewErrorResponse(error)
      const posted = Array.isArray(data) ? data[0] : data
      await logAudit({
        businessId,
        userId: user.id,
        actionType: "petroleum_tax.batch_review_posted",
        entityType: "petroleum_batch_review",
        entityId: review.id as string,
        newValues: {
          journal_entry_id: posted?.journal_entry_id ?? null,
          review_kind: review.review_kind,
        },
        description: "Posted approved petroleum batch review to the ledger",
        request,
      })
      return NextResponse.json({ posting: posted })
    }

    return NextResponse.json({ error: "Unsupported action" }, { status: 400 })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/reviews/actions error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
