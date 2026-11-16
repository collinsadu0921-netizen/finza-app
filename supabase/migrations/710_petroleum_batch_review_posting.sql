-- ============================================================================
-- Migration 710: Petroleum batch review, approval & controlled ledger posting
-- ============================================================================
-- Scope: Service/Professional workspace Petroleum Tax module only (Stage 06).
-- Adds a batch-level review workflow (prepare -> approve/reject -> post, plus
-- invalidation and reversal) and a single atomic posting RPC that reuses the
-- existing ledger posting function (post_journal_entry) and accounting-period
-- controls. No new ledger engine, no tax calculation changes, no hardcoded
-- rates, accounts or treatments.
--
-- Reviews are tenant-visible but RPC-writable only (no tenant write policies).
-- Approved snapshots are immutable (guard trigger); posting re-validates the
-- snapshot hash, accounts, periods and duplicates inside one transaction.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.petroleum_batch_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  batch_id UUID NOT NULL REFERENCES public.petroleum_sales_batches(id),
  -- 'original' posts the batch's accounting; 'reversal' posts the negation
  -- of a previously posted original review (correction workflow).
  review_kind TEXT NOT NULL DEFAULT 'original'
    CHECK (review_kind IN ('original', 'reversal')),
  reverses_review_id UUID REFERENCES public.petroleum_batch_reviews(id),
  -- Reviewer-confirmed per-batch arrangement (never inferred automatically).
  accounting_treatment TEXT NOT NULL
    CHECK (accounting_treatment IN ('full_sale', 'adjustment', 'no_entry_required', 'supplier_borne')),
  source_journal_reference TEXT
    CHECK (source_journal_reference IS NULL OR length(BTRIM(source_journal_reference)) BETWEEN 1 AND 200),
  purchase_evidence_reference TEXT
    CHECK (purchase_evidence_reference IS NULL OR length(BTRIM(purchase_evidence_reference)) BETWEEN 1 AND 200),
  reversal_reason TEXT
    CHECK (reversal_reason IS NULL OR length(BTRIM(reversal_reason)) BETWEEN 5 AND 500),
  -- Immutable snapshot of the approved financial inputs + its canonical hash.
  snapshot JSONB NOT NULL
    CHECK (jsonb_typeof(snapshot) = 'object'),
  snapshot_hash TEXT NOT NULL
    CHECK (snapshot_hash ~ '^[0-9a-f]{64}$'),
  status TEXT NOT NULL DEFAULT 'pending_review'
    CHECK (status IN ('pending_review', 'approved', 'rejected', 'posted', 'invalidated', 'reversed')),
  prepared_by UUID NOT NULL REFERENCES auth.users(id),
  prepared_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_by UUID REFERENCES auth.users(id),
  decided_at TIMESTAMPTZ,
  rejection_reason TEXT
    CHECK (rejection_reason IS NULL OR length(BTRIM(rejection_reason)) BETWEEN 3 AND 500),
  journal_entry_id UUID REFERENCES public.journal_entries(id),
  posted_by UUID REFERENCES auth.users(id),
  posted_at TIMESTAMPTZ,
  invalidated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_batch_reviews_reversal_link_check CHECK (
    (review_kind = 'original' AND reverses_review_id IS NULL)
    OR (review_kind = 'reversal' AND reverses_review_id IS NOT NULL AND reversal_reason IS NOT NULL)
  )
);

COMMENT ON TABLE public.petroleum_batch_reviews IS
  'Per-batch petroleum accounting reviews: reviewer-selected treatment, immutable approved snapshot and hash, decision audit trail, and the posted journal link. Writes are RPC-only; approved snapshots are immutable.';

-- At most one posted ORIGINAL review per batch, and at most one posted
-- reversal per original review (duplicate recognition / double reversal).
CREATE UNIQUE INDEX IF NOT EXISTS petroleum_batch_reviews_one_posted_original_uidx
  ON public.petroleum_batch_reviews (batch_id)
  WHERE status = 'posted' AND review_kind = 'original';
CREATE UNIQUE INDEX IF NOT EXISTS petroleum_batch_reviews_one_posted_reversal_uidx
  ON public.petroleum_batch_reviews (reverses_review_id)
  WHERE status = 'posted' AND review_kind = 'reversal';

CREATE INDEX IF NOT EXISTS petroleum_batch_reviews_business_idx
  ON public.petroleum_batch_reviews (business_id, created_at DESC);

ALTER TABLE public.petroleum_batch_reviews ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Petroleum batch review readers" ON public.petroleum_batch_reviews;
CREATE POLICY "Petroleum batch review readers"
  ON public.petroleum_batch_reviews
  FOR SELECT
  USING (public.finza_user_can_access_business(petroleum_batch_reviews.business_id));

REVOKE ALL ON TABLE public.petroleum_batch_reviews FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_batch_reviews TO authenticated;

-- Approved/posted records are immutable: the snapshot and the identifying
-- fields cannot change after approval. Only workflow status/journal columns
-- may be updated by the posting RPCs.
CREATE OR REPLACE FUNCTION public.petroleum_batch_reviews_guard_update()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status IN ('approved', 'posted', 'rejected', 'invalidated', 'reversed') THEN
    IF NEW.business_id IS DISTINCT FROM OLD.business_id
       OR NEW.batch_id IS DISTINCT FROM OLD.batch_id
       OR NEW.review_kind IS DISTINCT FROM OLD.review_kind
       OR NEW.reverses_review_id IS DISTINCT FROM OLD.reverses_review_id
       OR NEW.accounting_treatment IS DISTINCT FROM OLD.accounting_treatment
       OR NEW.snapshot IS DISTINCT FROM OLD.snapshot
       OR NEW.snapshot_hash IS DISTINCT FROM OLD.snapshot_hash
       OR NEW.prepared_by IS DISTINCT FROM OLD.prepared_by
       OR NEW.source_journal_reference IS DISTINCT FROM OLD.source_journal_reference
       OR NEW.purchase_evidence_reference IS DISTINCT FROM OLD.purchase_evidence_reference
       OR NEW.reversal_reason IS DISTINCT FROM OLD.reversal_reason THEN
      RAISE EXCEPTION 'PETROLEUM_REVIEW_IMMUTABLE: an approved review snapshot cannot be changed; prepare a new review';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS petroleum_batch_reviews_guard_update
  ON public.petroleum_batch_reviews;
CREATE TRIGGER petroleum_batch_reviews_guard_update
  BEFORE UPDATE ON public.petroleum_batch_reviews
  FOR EACH ROW
  EXECUTE FUNCTION public.petroleum_batch_reviews_guard_update();

REVOKE ALL ON FUNCTION public.petroleum_batch_reviews_guard_update() FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- Prepare a review (owner or accountant of the business).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.prepare_petroleum_batch_review(
  p_business_id UUID DEFAULT NULL,
  p_batch_id UUID DEFAULT NULL,
  p_accounting_treatment TEXT DEFAULT NULL,
  p_source_journal_reference TEXT DEFAULT NULL,
  p_purchase_evidence_reference TEXT DEFAULT NULL,
  p_snapshot JSONB DEFAULT NULL,
  p_snapshot_hash TEXT DEFAULT NULL,
  p_review_kind TEXT DEFAULT 'original',
  p_reverses_review_id UUID DEFAULT NULL,
  p_reversal_reason TEXT DEFAULT NULL,
  p_prepared_by UUID DEFAULT NULL
)
RETURNS TABLE (
  review_id UUID, business_id UUID, batch_id UUID, review_kind TEXT,
  accounting_treatment TEXT, status TEXT, snapshot_hash TEXT, prepared_by UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_actor TEXT;
  v_batch RECORD;
  v_target RECORD;
  v_review_id UUID;
BEGIN
  v_actor := public.petroleum_policy_actor_role(p_business_id, p_prepared_by);
  IF v_actor IS NULL OR v_actor NOT IN ('owner', 'accountant') THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the business owner or an accountant can review petroleum batches';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.petroleum_tax_module_settings s
    WHERE s.business_id = p_business_id AND s.enabled = TRUE
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_MODULE_DISABLED: the Petroleum Tax module is not enabled for this business';
  END IF;

  SELECT * INTO v_batch FROM public.petroleum_sales_batches b
    WHERE b.id = p_batch_id AND b.business_id = p_business_id;
  IF v_batch.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_BATCH_NOT_FOUND: batch not found for this business';
  END IF;

  IF p_review_kind NOT IN ('original', 'reversal') THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: review_kind must be original or reversal';
  END IF;

  IF p_accounting_treatment NOT IN ('full_sale', 'adjustment', 'no_entry_required', 'supplier_borne') THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: unsupported accounting treatment';
  END IF;

  IF p_accounting_treatment = 'adjustment'
     AND (p_source_journal_reference IS NULL OR length(BTRIM(p_source_journal_reference)) = 0) THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: adjustment treatment requires the original journal/accounting reference';
  END IF;
  IF p_accounting_treatment = 'supplier_borne'
     AND (p_purchase_evidence_reference IS NULL OR length(BTRIM(p_purchase_evidence_reference)) = 0) THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: supplier-borne treatment requires purchase evidence before any supplier-cost recognition';
  END IF;

  IF p_snapshot IS NULL OR jsonb_typeof(p_snapshot) <> 'object' THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: an approved-input snapshot object is required';
  END IF;
  IF p_snapshot_hash IS NULL OR p_snapshot_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: a canonical SHA-256 snapshot hash is required';
  END IF;
  IF (p_snapshot->>'business_id') IS DISTINCT FROM p_business_id::TEXT
     OR (p_snapshot->>'batch_id') IS DISTINCT FROM p_batch_id::TEXT THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: the snapshot does not match the reviewed business and batch';
  END IF;
  IF (p_snapshot->>'has_omc_remittable') = 'true'
     AND p_accounting_treatment IN ('no_entry_required', 'supplier_borne')
     AND (p_source_journal_reference IS NULL OR length(BTRIM(p_source_journal_reference)) = 0) THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: % treatment for a batch with OMC-remittable components requires an accounting reference', p_accounting_treatment;
  END IF;
  IF p_accounting_treatment = 'supplier_borne'
     AND (p_snapshot->>'has_omc_remittable') = 'true' THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: supplier-borne treatment conflicts with OMC-remittable components in this batch';
  END IF;

  IF p_review_kind = 'original' THEN
    IF v_batch.status <> 'accepted' THEN
      RAISE EXCEPTION 'PETROLEUM_BATCH_SUPERSEDED: a superseded batch cannot be reviewed for posting; review its replacement';
    END IF;
  ELSE
    IF p_reverses_review_id IS NULL OR p_reversal_reason IS NULL
       OR length(BTRIM(p_reversal_reason)) < 5 THEN
      RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: a reversal requires the original review and a reason';
    END IF;
    SELECT * INTO v_target FROM public.petroleum_batch_reviews r
      WHERE r.id = p_reverses_review_id AND r.business_id = p_business_id AND r.status = 'posted'
      FOR UPDATE;
    IF v_target.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: the review being reversed is not posted';
    END IF;
    IF v_target.review_kind = 'reversal' THEN
      RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: a reversal cannot itself be reversed';
    END IF;
  END IF;

  INSERT INTO public.petroleum_batch_reviews (
    business_id, batch_id, review_kind, reverses_review_id,
    accounting_treatment, source_journal_reference, purchase_evidence_reference,
    reversal_reason, snapshot, snapshot_hash, status, prepared_by
  ) VALUES (
    p_business_id, p_batch_id, p_review_kind, p_reverses_review_id,
    p_accounting_treatment, NULLIF(BTRIM(COALESCE(p_source_journal_reference, '')), ''),
    NULLIF(BTRIM(COALESCE(p_purchase_evidence_reference, '')), ''),
    NULLIF(BTRIM(COALESCE(p_reversal_reason, '')), ''),
    p_snapshot, p_snapshot_hash, 'pending_review', p_prepared_by
  )
  RETURNING id INTO v_review_id;

  RETURN QUERY SELECT r.id, r.business_id, r.batch_id, r.review_kind,
    r.accounting_treatment, r.status, r.snapshot_hash, r.prepared_by
  FROM public.petroleum_batch_reviews r WHERE r.id = v_review_id;
END;
$$;

-- ----------------------------------------------------------------------------
-- Approve / reject a pending review (distinct checker required).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.approve_petroleum_batch_review(
  p_review_id UUID DEFAULT NULL,
  p_approved_by UUID DEFAULT NULL
)
RETURNS TABLE (review_id UUID, status TEXT, decided_by UUID, decided_at TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_review RECORD;
  v_actor TEXT;
BEGIN
  IF p_approved_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: reviewer is required';
  END IF;

  SELECT * INTO v_review FROM public.petroleum_batch_reviews r
    WHERE r.id = p_review_id FOR UPDATE;
  IF v_review.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_NOT_FOUND: review not found';
  END IF;

  v_actor := public.petroleum_policy_actor_role(v_review.business_id, p_approved_by);
  IF v_actor IS NULL OR v_actor NOT IN ('owner', 'accountant') THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the business owner or an accountant can approve petroleum batches';
  END IF;
  IF v_review.status <> 'pending_review' THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_STATUS_INVALID: only pending reviews can be approved (status: %)', v_review.status;
  END IF;
  IF v_review.prepared_by = p_approved_by THEN
    RAISE EXCEPTION 'PETROLEUM_SELF_APPROVAL_NOT_ALLOWED: the approver must differ from the preparer';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.petroleum_tax_module_settings s
    WHERE s.business_id = v_review.business_id AND s.enabled = TRUE
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_MODULE_DISABLED: the Petroleum Tax module is not enabled for this business';
  END IF;
  IF v_review.review_kind = 'original'
     AND NOT EXISTS (
       SELECT 1 FROM public.petroleum_sales_batches b
       WHERE b.id = v_review.batch_id AND b.status = 'accepted'
     ) THEN
    RAISE EXCEPTION 'PETROLEUM_BATCH_SUPERSEDED: the batch has been superseded; this approval is no longer valid';
  END IF;

  UPDATE public.petroleum_batch_reviews r
    SET status = 'approved', decided_by = p_approved_by, decided_at = NOW()
    WHERE r.id = p_review_id;

  RETURN QUERY SELECT r.id, r.status, r.decided_by, r.decided_at
  FROM public.petroleum_batch_reviews r WHERE r.id = p_review_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.reject_petroleum_batch_review(
  p_review_id UUID DEFAULT NULL,
  p_rejected_by UUID DEFAULT NULL,
  p_reason TEXT DEFAULT NULL
)
RETURNS TABLE (review_id UUID, status TEXT, decided_by UUID, decided_at TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_review RECORD;
  v_actor TEXT;
BEGIN
  IF p_rejected_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: reviewer is required';
  END IF;
  IF p_reason IS NULL OR length(BTRIM(p_reason)) < 3 OR length(BTRIM(p_reason)) > 500 THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: a rejection reason (3-500 characters) is required';
  END IF;

  SELECT * INTO v_review FROM public.petroleum_batch_reviews r
    WHERE r.id = p_review_id FOR UPDATE;
  IF v_review.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_NOT_FOUND: review not found';
  END IF;
  v_actor := public.petroleum_policy_actor_role(v_review.business_id, p_rejected_by);
  IF v_actor IS NULL OR v_actor NOT IN ('owner', 'accountant') THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the business owner or an accountant can reject petroleum batches';
  END IF;
  IF v_review.status <> 'pending_review' THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_STATUS_INVALID: only pending reviews can be rejected (status: %)', v_review.status;
  END IF;

  UPDATE public.petroleum_batch_reviews r
    SET status = 'rejected', decided_by = p_rejected_by, decided_at = NOW(),
        rejection_reason = BTRIM(p_reason)
    WHERE r.id = p_review_id;

  RETURN QUERY SELECT r.id, r.status, r.decided_by, r.decided_at
  FROM public.petroleum_batch_reviews r WHERE r.id = p_review_id;
END;
$$;

-- ----------------------------------------------------------------------------
-- Invalidate an approval whose inputs changed (drift or supersession).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.invalidate_petroleum_batch_review(
  p_review_id UUID DEFAULT NULL,
  p_actor UUID DEFAULT NULL
)
RETURNS TABLE (review_id UUID, status TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_review RECORD;
  v_actor TEXT;
BEGIN
  SELECT * INTO v_review FROM public.petroleum_batch_reviews r
    WHERE r.id = p_review_id FOR UPDATE;
  IF v_review.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_NOT_FOUND: review not found';
  END IF;
  IF p_actor IS NOT NULL THEN
    v_actor := public.petroleum_policy_actor_role(v_review.business_id, p_actor);
    IF v_actor IS NULL OR v_actor NOT IN ('owner', 'accountant') THEN
      RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the business owner or an accountant can invalidate a review';
    END IF;
  END IF;
  IF v_review.status NOT IN ('approved') THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_STATUS_INVALID: only approved reviews can be invalidated (status: %)', v_review.status;
  END IF;

  UPDATE public.petroleum_batch_reviews r
    SET status = 'invalidated', invalidated_at = NOW()
    WHERE r.id = p_review_id;

  RETURN QUERY SELECT r.id, r.status FROM public.petroleum_batch_reviews r WHERE r.id = p_review_id;
END;
$$;

-- ----------------------------------------------------------------------------
-- Post an approved review (atomic; reuses post_journal_entry).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.post_petroleum_batch_review(
  p_review_id UUID DEFAULT NULL,
  p_posted_by UUID DEFAULT NULL,
  p_expected_snapshot_hash TEXT DEFAULT NULL
)
RETURNS TABLE (
  review_id UUID, status TEXT, journal_entry_id UUID,
  posted_by UUID, posted_at TIMESTAMPTZ, is_duplicate BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_review RECORD;
  v_batch RECORD;
  v_actor TEXT;
  v_period RECORD;
  v_line JSONB;
  v_entries JSONB;
  v_total_debit NUMERIC := 0;
  v_total_credit NUMERIC := 0;
  v_journal_id UUID;
  v_posting_date DATE;
  v_reference_type TEXT;
  v_reversed_journal_id UUID;
BEGIN
  IF p_posted_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: poster is required';
  END IF;
  IF p_expected_snapshot_hash IS NULL OR p_expected_snapshot_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: the expected snapshot hash is required';
  END IF;

  SELECT * INTO v_review FROM public.petroleum_batch_reviews r
    WHERE r.id = p_review_id FOR UPDATE;
  IF v_review.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_NOT_FOUND: review not found';
  END IF;

  -- Idempotent: an already posted review returns its journal.
  IF v_review.status = 'posted' THEN
    RETURN QUERY SELECT v_review.id, v_review.status, v_review.journal_entry_id,
      v_review.posted_by, v_review.posted_at, TRUE;
    RETURN;
  END IF;

  v_actor := public.petroleum_policy_actor_role(v_review.business_id, p_posted_by);
  IF v_actor IS NULL OR v_actor NOT IN ('owner', 'accountant') THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the business owner or an accountant can post petroleum batches';
  END IF;

  IF v_review.status <> 'approved' THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_NOT_APPROVED: only approved reviews can be posted (status: %)', v_review.status;
  END IF;
  IF v_review.snapshot_hash <> p_expected_snapshot_hash THEN
    RAISE EXCEPTION 'PETROLEUM_APPROVAL_STALE: the approved snapshot no longer matches the posting payload; a new review is required';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.petroleum_tax_module_settings s
    WHERE s.business_id = v_review.business_id AND s.enabled = TRUE
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_MODULE_DISABLED: the Petroleum Tax module is not enabled for this business';
  END IF;

  SELECT * INTO v_batch FROM public.petroleum_sales_batches b
    WHERE b.id = v_review.batch_id AND b.business_id = v_review.business_id;
  IF v_batch.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_BATCH_NOT_FOUND: batch not found for this business';
  END IF;
  IF v_review.review_kind = 'original' AND v_batch.status <> 'accepted' THEN
    RAISE EXCEPTION 'PETROLEUM_BATCH_SUPERSEDED: the batch has been superseded; its approval is no longer valid';
  END IF;

  v_posting_date := COALESCE((v_review.snapshot->>'posting_date')::DATE, v_batch.business_date);

  -- Accounting period must exist and be open inside the posting transaction.
  SELECT * INTO v_period FROM public.accounting_periods ap
    WHERE ap.business_id = v_review.business_id
      AND v_posting_date BETWEEN ap.period_start AND ap.period_end
    ORDER BY ap.period_start DESC
    LIMIT 1;
  IF v_period.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_PERIOD_NOT_FOUND: no accounting period covers %', v_posting_date;
  END IF;
  IF v_period.status IS DISTINCT FROM 'open' THEN
    RAISE EXCEPTION 'PETROLEUM_PERIOD_LOCKED: accounting period % is %', v_period.id, v_period.status;
  END IF;

  v_entries := COALESCE(v_review.snapshot->'lines', '[]'::jsonb);
  IF jsonb_typeof(v_entries) <> 'array' THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: snapshot lines must be an array';
  END IF;

  IF v_review.accounting_treatment IN ('no_entry_required', 'supplier_borne') THEN
    IF jsonb_array_length(v_entries) <> 0 THEN
      RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: no-entry/supplier-borne reviews must not carry journal lines';
    END IF;
  ELSE
    IF jsonb_array_length(v_entries) < 2 THEN
      RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: a posting requires at least two journal lines';
    END IF;

    FOR v_line IN SELECT value FROM jsonb_array_elements(v_entries)
    LOOP
      IF (v_line->>'account_id') IS NULL THEN
        RAISE EXCEPTION 'PETROLEUM_ACCOUNT_INVALID: every journal line requires account_id';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM public.accounts a
        WHERE a.id = (v_line->>'account_id')::UUID
          AND a.business_id = v_review.business_id
          AND a.deleted_at IS NULL
      ) THEN
        RAISE EXCEPTION 'PETROLEUM_ACCOUNT_INVALID: account % is not an active account of this business', (v_line->>'account_id');
      END IF;
      v_total_debit := v_total_debit + COALESCE((v_line->>'debit')::NUMERIC, 0);
      v_total_credit := v_total_credit + COALESCE((v_line->>'credit')::NUMERIC, 0);
    END LOOP;

    IF v_total_debit <> v_total_credit THEN
      RAISE EXCEPTION 'PETROLEUM_UNBALANCED: debits (%) must equal credits (%) exactly', v_total_debit, v_total_credit;
    END IF;
  END IF;

  IF v_review.review_kind = 'reversal' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.petroleum_batch_reviews r
      WHERE r.id = v_review.reverses_review_id AND r.status IN ('posted', 'reversed')
    ) THEN
      RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: the original posted review no longer exists';
    END IF;
    SELECT r.journal_entry_id INTO v_reversed_journal_id
    FROM public.petroleum_batch_reviews r
    WHERE r.id = v_review.reverses_review_id;
    IF v_reversed_journal_id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: the original review has no ledger journal to reverse';
    END IF;
    v_reference_type := 'petroleum_batch_reversal';
  ELSE
    v_reference_type := 'petroleum_batch';
  END IF;

  IF v_review.accounting_treatment NOT IN ('no_entry_required', 'supplier_borne') THEN
    -- The hardened post_journal_entry authorizes against auth.uid(); the
    -- server-verified poster becomes the current actor for this transaction.
    -- The service-role context is also required by the petroleum revenue
    -- branch, so the shared ledger RPC cannot be used to bypass this workflow.
    PERFORM set_config('request.jwt.claim.sub', p_posted_by::text, true);
    PERFORM set_config('request.jwt.claim.role', 'service_role', true);
    v_journal_id := public.post_journal_entry(
      v_review.business_id,
      v_posting_date,
      'Petroleum batch ' || v_batch.external_batch_id || ' v' || v_batch.external_version ||
        ' - ' || replace(v_review.accounting_treatment, '_', ' ') || ' (review ' || left(v_review.id::text, 8) || ')',
      v_reference_type,
      v_review.batch_id,
      v_entries,
      FALSE, NULL, NULL,
      p_posted_by,
      NULL, NULL, NULL,
      NULL,
      'system',
      FALSE,
      v_reversed_journal_id
    );
  END IF;

  UPDATE public.petroleum_batch_reviews r
    SET status = 'posted',
        journal_entry_id = v_journal_id,
        posted_by = p_posted_by,
        posted_at = NOW()
    WHERE r.id = p_review_id;

  IF v_review.review_kind = 'reversal' THEN
    UPDATE public.petroleum_batch_reviews r
      SET status = 'reversed'
      WHERE r.id = v_review.reverses_review_id;
  END IF;

  RETURN QUERY SELECT r.id, r.status, r.journal_entry_id, r.posted_by, r.posted_at, FALSE
  FROM public.petroleum_batch_reviews r WHERE r.id = p_review_id;
END;
$$;

-- ----------------------------------------------------------------------------
-- Privileges: service role only (founder/tenant routes gate the actors).
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.prepare_petroleum_batch_review(UUID, UUID, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, UUID, TEXT, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.approve_petroleum_batch_review(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reject_petroleum_batch_review(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.invalidate_petroleum_batch_review(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.post_petroleum_batch_review(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.prepare_petroleum_batch_review(UUID, UUID, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, UUID, TEXT, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.approve_petroleum_batch_review(UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.reject_petroleum_batch_review(UUID, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.invalidate_petroleum_batch_review(UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.post_petroleum_batch_review(UUID, UUID, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- Revenue-guard extension in the AUTHORITATIVE post_journal_entry (627 lineage).
-- The latest hardened body from origin/main migration 627 is preserved
-- verbatim (search_path, direct-write authorization, actor-identity checks,
-- tenant line-account isolation, balance/period/revenue guards) with exactly
-- ONE petroleum branch added to the revenue allowlist. Never copy an older
-- ledger body.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.post_journal_entry(p_business_id uuid, p_date date, p_description text, p_reference_type text, p_reference_id uuid, p_lines jsonb, p_is_adjustment boolean DEFAULT false, p_adjustment_reason text DEFAULT NULL::text, p_adjustment_ref text DEFAULT NULL::text, p_created_by uuid DEFAULT NULL::uuid, p_entry_type text DEFAULT NULL::text, p_backfill_reason text DEFAULT NULL::text, p_backfill_actor text DEFAULT NULL::text, p_posted_by_accountant_id uuid DEFAULT NULL::uuid, p_posting_source text DEFAULT NULL::text, p_is_revenue_correction boolean DEFAULT false, p_reverses_entry_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  journal_id UUID;
  line JSONB;
  total_debit NUMERIC := 0;
  total_credit NUMERIC := 0;
  account_id UUID;
  system_accountant_id UUID;
  revenue_account_id UUID;
  has_revenue_line BOOLEAN := FALSE;
  invoice_status TEXT;
  v_scale INT := 2;
  v_currency TEXT;
  v_timezone TEXT;
  v_normalized_date DATE;
  v_period_id UUID;
  v_accounting_start_date DATE;
BEGIN
  -- Direct (non-trigger, non-service-role) calls must be authenticated and
  -- authorized. A NULL auth.uid() no longer skips this check, so anonymous
  -- callers are rejected even from a privileged database session.
  IF COALESCE(auth.role(), '') <> 'service_role'
     AND pg_trigger_depth() = 0 THEN
    -- A direct database session with no application JWT is a trusted
    -- migration/job context (the same trust boundary used by the table guard).
    IF COALESCE(auth.role(), '') = ''
       AND auth.uid() IS NULL
       AND session_user IN ('postgres', 'supabase_admin') THEN
      NULL;
    ELSE
      PERFORM public.finza_assert_direct_journal_write_authorized(p_business_id);

      -- Direct callers cannot spoof the actor identity. Internal service-role
      -- and trigger-driven callers are not subject to these parameter checks.
      IF p_created_by IS NOT NULL AND p_created_by <> auth.uid() THEN
        RAISE EXCEPTION 'LEDGER_POSTING_ACTOR_FORBIDDEN: p_created_by must match the authenticated user for direct posting'
          USING ERRCODE = '42501';
      END IF;
      IF p_posted_by_accountant_id IS NOT NULL
         AND p_posted_by_accountant_id <> auth.uid() THEN
        RAISE EXCEPTION 'LEDGER_POSTING_ACTOR_FORBIDDEN: p_posted_by_accountant_id must match the authenticated user for direct posting'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  -- Tenant isolation: every line account must belong to the posting business.
  FOR line IN SELECT * FROM jsonb_array_elements(p_lines)
  LOOP
    account_id := NULLIF(line->>'account_id', '')::UUID;
    IF account_id IS NULL OR NOT EXISTS (
      SELECT 1
      FROM public.accounts a
      WHERE a.id = account_id
        AND a.business_id = p_business_id
        AND a.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION 'LEDGER_POSTING_ACCOUNT_INVALID: account % does not belong to business %',
        account_id, p_business_id
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  IF p_posting_source IS NULL THEN
    RAISE EXCEPTION 'posting_source is required and must be explicitly set to ''system'' or ''accountant''';
  END IF;
  IF p_posting_source NOT IN ('system', 'accountant') THEN
    RAISE EXCEPTION 'posting_source must be ''system'' or ''accountant''. Found: %', p_posting_source;
  END IF;

  -- Scoped: only enforce adjustment-specific rules when entry IS an adjustment
  -- or a reversal (both use is_adjustment for period rules). Allow reference_type
  -- 'adjustment' (standalone) or 'reversal' (references original JE).
  IF p_is_adjustment = TRUE THEN
    IF p_adjustment_reason IS NULL OR TRIM(p_adjustment_reason) = '' THEN
      RAISE EXCEPTION 'Adjustment entries require a non-empty adjustment_reason';
    END IF;
    IF p_reference_type NOT IN ('adjustment', 'reversal') THEN
      RAISE EXCEPTION 'Adjustment/reversal entries must have reference_type = ''adjustment'' or ''reversal''. Found: %', p_reference_type;
    END IF;
    IF p_reference_type = 'reversal' THEN
      IF p_reference_id IS NULL THEN
        RAISE EXCEPTION 'Reversal entries must have reference_id = original journal entry id.';
      END IF;
    ELSIF p_reference_type = 'adjustment' THEN
      IF p_reference_id IS NOT NULL AND COALESCE(p_is_revenue_correction, FALSE) = FALSE THEN
        RAISE EXCEPTION 'Adjustment entries must have reference_id = NULL unless explicitly a revenue correction (is_revenue_correction = true).';
      END IF;
    END IF;
  ELSE
    IF p_adjustment_reason IS NOT NULL OR p_adjustment_ref IS NOT NULL THEN
      RAISE EXCEPTION 'Non-adjustment entries cannot have adjustment_reason or adjustment_ref';
    END IF;
  END IF;

  IF p_entry_type = 'backfill' THEN
    IF p_backfill_reason IS NULL OR TRIM(p_backfill_reason) = '' THEN
      RAISE EXCEPTION 'Backfill entries require a non-empty backfill_reason';
    END IF;
    IF p_backfill_actor IS NULL OR TRIM(p_backfill_actor) = '' THEN
      RAISE EXCEPTION 'Backfill entries require a non-empty backfill_actor';
    END IF;
  END IF;

  revenue_account_id := get_account_by_code(p_business_id, '4000');
  IF revenue_account_id IS NOT NULL THEN
    FOR line IN SELECT * FROM jsonb_array_elements(p_lines)
    LOOP
      IF (line->>'account_id')::UUID = revenue_account_id THEN
        has_revenue_line := TRUE;
        EXIT;
      END IF;
    END LOOP;
  END IF;

  IF has_revenue_line THEN
    IF p_reference_type = 'payment' THEN
      RAISE EXCEPTION 'Revenue is recognized only on invoice issuance. Payments cannot post revenue.';
    END IF;
    IF p_reference_type = 'invoice' THEN
      IF p_reference_id IS NULL THEN
        RAISE EXCEPTION 'Revenue journal entries must reference an issued invoice (reference_id required).';
      END IF;
      SELECT status INTO invoice_status FROM invoices WHERE id = p_reference_id AND business_id = p_business_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Revenue journal entries must reference an issued invoice. Invoice not found: %', p_reference_id;
      END IF;
      IF invoice_status = 'draft' THEN
        RAISE EXCEPTION 'Draft invoices cannot post revenue. Issue the invoice first.';
      END IF;
    ELSIF p_reference_type = 'credit_note' THEN
      IF p_reference_id IS NULL THEN
        RAISE EXCEPTION 'Revenue journal entries for credit notes must reference the credit note (reference_id required).';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM credit_notes
        WHERE id = p_reference_id
          AND business_id = p_business_id
          AND status = 'applied'
          AND deleted_at IS NULL
      ) THEN
        RAISE EXCEPTION 'Revenue journal lines for credit_note must reference an applied credit note. Credit note not found or not applied: %', p_reference_id;
      END IF;
    ELSIF p_reference_type = 'reversal' THEN
      -- Reversals can contain revenue lines (reversing original entry); no extra validation
      NULL;
    ELSIF p_reference_type IN ('adjustment', 'reconciliation') THEN
      IF COALESCE(p_is_revenue_correction, FALSE) = FALSE THEN
        RAISE EXCEPTION 'Reconciliation/adjustment entries cannot post revenue unless explicitly flagged as revenue correction (is_revenue_correction = true).';
      END IF;
      IF p_reference_id IS NULL THEN
        RAISE EXCEPTION 'Revenue correction entries must reference an issued invoice (reference_id required).';
      END IF;
      SELECT status INTO invoice_status FROM invoices WHERE id = p_reference_id AND business_id = p_business_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Revenue correction must reference an issued invoice. Invoice not found: %', p_reference_id;
      END IF;
      IF invoice_status = 'draft' THEN
        RAISE EXCEPTION 'Revenue correction must reference an issued invoice. Draft invoice: %', p_reference_id;
      END IF;
    ELSIF p_reference_type = 'sale' THEN
      IF p_posting_source <> 'system' THEN
        RAISE EXCEPTION 'Revenue journal lines for reference_type = sale are allowed only for automated system postings (posting_source = system).';
      END IF;
      IF p_reference_id IS NULL THEN
        RAISE EXCEPTION 'Revenue journal entries for retail POS sales must reference the sale (reference_id required).';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM sales
        WHERE id = p_reference_id
          AND business_id = p_business_id
      ) THEN
        RAISE EXCEPTION 'Revenue journal lines for sale must reference an existing sale for this business. Sale not found: %', p_reference_id;
      END IF;
    ELSIF p_reference_type IN ('petroleum_batch', 'petroleum_batch_reversal') THEN
      -- Petroleum batches post revenue only through the internal, service-role
      -- controlled review workflow. Direct authenticated/accountant ledger
      -- callers cannot label entries as petroleum postings, even when an
      -- approved review exists.
      IF COALESCE(auth.role(), '') <> 'service_role' THEN
        RAISE EXCEPTION 'Revenue journal lines for petroleum batches are allowed only for the internal service-role posting workflow.';
      END IF;
      IF p_posting_source <> 'system' THEN
        RAISE EXCEPTION 'Revenue journal lines for petroleum batches are allowed only for automated system postings (posting_source = system).';
      END IF;
      IF p_reference_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.petroleum_sales_batches b
        WHERE b.id = p_reference_id AND b.business_id = p_business_id
      ) THEN
        RAISE EXCEPTION 'Revenue journal lines for petroleum batches must reference an existing petroleum batch for this business: %', p_reference_id;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM public.petroleum_batch_reviews r
        WHERE r.batch_id = p_reference_id
          AND r.business_id = p_business_id
          AND r.status = 'approved'
          AND r.review_kind = CASE
            WHEN p_reference_type = 'petroleum_batch_reversal' THEN 'reversal'
            ELSE 'original'
          END
      ) THEN
        RAISE EXCEPTION 'Revenue journal lines for petroleum batches require an approved petroleum batch review for this batch: %', p_reference_id;
      END IF;
    ELSE
      RAISE EXCEPTION 'Revenue journal lines are only allowed for invoice issuance (reference_type = invoice), credit notes (reference_type = credit_note), reversals (reference_type = reversal), retail POS (reference_type = sale), or explicitly flagged revenue corrections (reference_type = adjustment/reconciliation, is_revenue_correction = true).';
    END IF;
  END IF;

  SELECT COALESCE(default_currency, 'USD')
  INTO v_currency
  FROM businesses
  WHERE id = p_business_id;
  v_scale := get_currency_scale(v_currency);

  SELECT timezone, accounting_start_date INTO v_timezone, v_accounting_start_date
  FROM businesses
  WHERE id = p_business_id;
  v_normalized_date := (p_date::timestamp AT TIME ZONE COALESCE(v_timezone, 'UTC'))::date;

  FOR line IN SELECT * FROM jsonb_array_elements(p_lines)
  LOOP
    total_debit := total_debit +
      ROUND(COALESCE((line->>'debit')::NUMERIC, 0), v_scale);
    total_credit := total_credit +
      ROUND(COALESCE((line->>'credit')::NUMERIC, 0), v_scale);
  END LOOP;
  IF ABS(total_debit - total_credit) > 0.01 THEN
    RAISE EXCEPTION 'Journal entry must balance. Debit: %, Credit: %', total_debit, total_credit;
  END IF;

  IF p_posting_source = 'system' AND p_posted_by_accountant_id IS NULL THEN
    SELECT owner_id INTO system_accountant_id FROM businesses WHERE id = p_business_id;
    IF system_accountant_id IS NULL THEN
      RAISE EXCEPTION 'Cannot post journal entry: Business owner not found for business %. System accountant required for automatic posting.', p_business_id;
    END IF;
  END IF;

  IF v_accounting_start_date IS NOT NULL AND v_normalized_date < v_accounting_start_date THEN
    IF COALESCE(TRIM(p_entry_type), '') NOT IN ('opening_balance', 'backfill') THEN
      RAISE EXCEPTION 'Posting date precedes accounting adoption date. Use opening balance or backfill.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  SELECT id INTO v_period_id
  FROM accounting_periods
  WHERE business_id = p_business_id
    AND v_normalized_date >= period_start
    AND v_normalized_date <= period_end
  ORDER BY period_start DESC
  LIMIT 1;
  IF v_period_id IS NULL THEN
    RAISE EXCEPTION 'No accounting period found for business % and date %. Posting is not allowed.', p_business_id, v_normalized_date
      USING ERRCODE = 'P0001';
  END IF;

  PERFORM assert_accounting_period_is_open(p_business_id, v_normalized_date, p_is_adjustment);

  INSERT INTO journal_entries (
    business_id,
    date,
    description,
    reference_type,
    reference_id,
    created_by,
    is_adjustment,
    adjustment_reason,
    adjustment_ref,
    entry_type,
    backfill_reason,
    backfill_actor,
    posted_by_accountant_id,
    posting_source,
    period_id,
    reverses_entry_id
  )
  VALUES (
    p_business_id,
    v_normalized_date,
    p_description,
    p_reference_type,
    p_reference_id,
    COALESCE(p_created_by, system_accountant_id, p_posted_by_accountant_id),
    p_is_adjustment,
    p_adjustment_reason,
    p_adjustment_ref,
    p_entry_type,
    p_backfill_reason,
    p_backfill_actor,
    COALESCE(p_posted_by_accountant_id, system_accountant_id),
    p_posting_source,
    v_period_id,
    p_reverses_entry_id
  )
  RETURNING id INTO journal_id;

  INSERT INTO journal_entry_lines (
    journal_entry_id,
    account_id,
    debit,
    credit,
    description
  )
  SELECT
    journal_id,
    (jl->>'account_id')::UUID,
    ROUND(COALESCE((jl->>'debit')::NUMERIC, 0)::NUMERIC, v_scale),
    ROUND(COALESCE((jl->>'credit')::NUMERIC, 0)::NUMERIC, v_scale),
    jl->>'description'
  FROM jsonb_array_elements(p_lines) AS jl;

  RETURN journal_id;
END;
$function$;

