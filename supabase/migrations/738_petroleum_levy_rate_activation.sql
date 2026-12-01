-- ---------------------------------------------------------------------------
-- Stage 16: one-step activation for business-managed levy rates.
--
-- Owner/admin/accountant can activate their own proposed rate. Activation
-- supersedes the overlapping approved business rate, records the previous and
-- new rate plus the required reason, and keeps the existing conflict/version
-- protections. Platform/global rates are unaffected.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.petroleum_levy_rate_audit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES public.petroleum_products(id),
  component_id UUID NOT NULL REFERENCES public.petroleum_price_components(id),
  rule_id UUID NOT NULL REFERENCES public.petroleum_tax_rules(id) ON DELETE CASCADE,
  applicability_id UUID NOT NULL
    REFERENCES public.petroleum_product_levy_applicability(id) ON DELETE CASCADE,
  previous_rule_id UUID REFERENCES public.petroleum_tax_rules(id) ON DELETE SET NULL,
  previous_rate NUMERIC(18,6),
  new_rate NUMERIC(18,6) NOT NULL,
  effective_start_date DATE NOT NULL,
  effective_end_date DATE NOT NULL,
  reason TEXT NOT NULL
    CHECK (length(BTRIM(reason)) BETWEEN 3 AND 500),
  performed_by UUID NOT NULL REFERENCES auth.users(id),
  performed_by_email TEXT,
  performed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS petroleum_levy_rate_audit_business_idx
  ON public.petroleum_levy_rate_audit (business_id, performed_at DESC);

ALTER TABLE public.petroleum_levy_rate_audit ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Petroleum levy rate audit business readers"
  ON public.petroleum_levy_rate_audit;
CREATE POLICY "Petroleum levy rate audit business readers"
  ON public.petroleum_levy_rate_audit
  FOR SELECT
  USING (public.finza_user_can_access_business(business_id));

REVOKE ALL ON TABLE public.petroleum_levy_rate_audit FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_levy_rate_audit TO authenticated;
GRANT ALL ON TABLE public.petroleum_levy_rate_audit TO service_role;

CREATE OR REPLACE FUNCTION public.activate_petroleum_levy_rate(
  p_business_id UUID,
  p_rule_id UUID,
  p_applicability_id UUID,
  p_performed_by UUID,
  p_reason TEXT
)
RETURNS TABLE (
  id UUID,
  business_id UUID,
  status TEXT,
  approved_by UUID,
  approved_at TIMESTAMPTZ,
  previous_rule_id UUID,
  previous_rate NUMERIC,
  new_rate NUMERIC
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_rule RECORD;
  v_app RECORD;
  v_prev_id UUID;
  v_prev_app RECORD;
  v_actor TEXT;
  v_overlap_count INTEGER;
  v_previous_rate NUMERIC;
  v_new_rate NUMERIC;
  v_reason TEXT := NULLIF(BTRIM(COALESCE(p_reason, '')), '');
BEGIN
  IF p_business_id IS NULL OR p_rule_id IS NULL OR p_applicability_id IS NULL
     OR p_performed_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: business, rate, applicability and user are required';
  END IF;

  IF v_reason IS NULL OR length(v_reason) < 3 THEN
    RAISE EXCEPTION 'PETROLEUM_REASON_REQUIRED: a reason of at least 3 characters is required';
  END IF;
  IF length(v_reason) > 500 THEN
    RAISE EXCEPTION 'PETROLEUM_REASON_INVALID: reason must be at most 500 characters';
  END IF;

  v_actor := public.petroleum_policy_actor_role(p_business_id, p_performed_by);
  IF v_actor IS NULL OR v_actor NOT IN ('owner', 'admin', 'accountant') THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the business owner, an admin or an accountant can activate levy rates';
  END IF;

  SELECT * INTO v_rule FROM public.petroleum_tax_rules r
    WHERE r.id = p_rule_id FOR UPDATE;
  SELECT * INTO v_app FROM public.petroleum_product_levy_applicability a
    WHERE a.id = p_applicability_id FOR UPDATE;

  IF v_rule.id IS NULL OR v_app.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_RATE_NOT_FOUND: rate rule and applicability are required';
  END IF;
  IF v_rule.business_id IS DISTINCT FROM p_business_id
     OR v_app.business_id IS DISTINCT FROM p_business_id THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_SCOPE_IMMUTABLE: rate belongs to a different business scope';
  END IF;
  IF v_rule.product_id <> v_app.product_id OR v_rule.component_id <> v_app.component_id THEN
    RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: rate and applicability must share product and levy';
  END IF;
  IF v_rule.status NOT IN ('draft', 'pending_review') THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_STATUS_INVALID: only draft or pending rates can be activated';
  END IF;
  IF v_app.status NOT IN ('draft', 'pending_review') THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_STATUS_INVALID: only draft or pending applicability can be activated';
  END IF;
  IF v_rule.legal_confirmation_required OR v_rule.accounting_review_required THEN
    RAISE EXCEPTION 'PETROLEUM_LEGAL_CONFIRMATION_REQUIRED: the rate has unresolved confirmations';
  END IF;
  IF v_app.applicability <> 'required' OR v_app.legal_position <> 'confirmed' THEN
    RAISE EXCEPTION 'PETROLEUM_APPLICABILITY_POSITION_INVALID: only a confirmed required rate can be activated';
  END IF;

  -- The new rate must not overlap more than one approved business rate. One
  -- overlap is the rate being replaced and is superseded atomically.
  SELECT count(*) INTO v_overlap_count
    FROM public.petroleum_tax_rules r
   WHERE r.business_id = p_business_id
     AND r.product_id = v_rule.product_id
     AND r.component_id = v_rule.component_id
     AND r.status = 'approved'
     AND r.override_of_rule_id IS NULL
     AND v_rule.override_of_rule_id IS NULL
     AND daterange(r.effective_start_date, r.effective_end_date, '[]')
         && daterange(v_rule.effective_start_date, v_rule.effective_end_date, '[]');

  IF v_overlap_count > 1 THEN
    RAISE EXCEPTION 'PETROLEUM_RATE_CONFLICT: more than one approved rate overlaps this period';
  END IF;

  IF v_overlap_count = 1 THEN
    SELECT r.id, COALESCE(r.fixed_amount, r.rate_percent) INTO v_prev_id, v_previous_rate FROM public.petroleum_tax_rules r
     WHERE r.business_id = p_business_id
       AND r.product_id = v_rule.product_id
       AND r.component_id = v_rule.component_id
       AND r.status = 'approved'
       AND r.override_of_rule_id IS NULL
       AND v_rule.override_of_rule_id IS NULL
       AND daterange(r.effective_start_date, r.effective_end_date, '[]')
           && daterange(v_rule.effective_start_date, v_rule.effective_end_date, '[]')
     LIMIT 1;
    UPDATE public.petroleum_tax_rules r
       SET status = 'superseded',
           superseded_by_rule_id = v_rule.id,
           superseded_at = NOW()
     WHERE r.id = v_prev_id;
  ELSE
    v_previous_rate := NULL;
  END IF;

  SELECT count(*) INTO v_overlap_count
    FROM public.petroleum_product_levy_applicability a
   WHERE a.business_id = p_business_id
     AND a.product_id = v_app.product_id
     AND a.component_id = v_app.component_id
     AND a.status = 'approved'
     AND daterange(a.effective_start_date, a.effective_end_date, '[]')
         && daterange(v_app.effective_start_date, v_app.effective_end_date, '[]');

  IF v_overlap_count > 1 THEN
    RAISE EXCEPTION 'PETROLEUM_RATE_CONFLICT: more than one approved applicability overlaps this period';
  END IF;

  IF v_overlap_count = 1 THEN
    SELECT * INTO v_prev_app FROM public.petroleum_product_levy_applicability a
     WHERE a.business_id = p_business_id
       AND a.product_id = v_app.product_id
       AND a.component_id = v_app.component_id
       AND a.status = 'approved'
       AND daterange(a.effective_start_date, a.effective_end_date, '[]')
           && daterange(v_app.effective_start_date, v_app.effective_end_date, '[]')
     LIMIT 1;

    UPDATE public.petroleum_product_levy_applicability a
       SET status = 'superseded',
           superseded_by_applicability_id = v_app.id,
           superseded_at = NOW()
     WHERE a.id = v_prev_app.id;
  END IF;

  v_new_rate := COALESCE(v_rule.fixed_amount, v_rule.rate_percent);

  UPDATE public.petroleum_tax_rules r
     SET status = 'approved',
         approved_by = p_performed_by,
         approved_at = NOW(),
         submitted_by = COALESCE(r.submitted_by, p_performed_by),
         submitted_at = COALESCE(r.submitted_at, NOW())
   WHERE r.id = v_rule.id;

  UPDATE public.petroleum_product_levy_applicability a
     SET status = 'approved',
         approved_by = p_performed_by,
         approved_at = NOW(),
         submitted_by = COALESCE(a.submitted_by, p_performed_by),
         submitted_at = COALESCE(a.submitted_at, NOW())
   WHERE a.id = v_app.id;

  INSERT INTO public.petroleum_levy_rate_audit (
    business_id, product_id, component_id, rule_id, applicability_id,
    previous_rule_id, previous_rate, new_rate,
    effective_start_date, effective_end_date, reason,
    performed_by, performed_by_email
  )
  SELECT
    p_business_id, v_rule.product_id, v_rule.component_id, v_rule.id, v_app.id,
    v_prev_id, v_previous_rate, v_new_rate,
    v_rule.effective_start_date, v_rule.effective_end_date, v_reason,
    p_performed_by, u.email
  FROM auth.users u
  WHERE u.id = p_performed_by;

  RETURN QUERY
    SELECT r.id, r.business_id, r.status, r.approved_by, r.approved_at,
           v_prev_id, v_previous_rate, v_new_rate
      FROM public.petroleum_tax_rules r
     WHERE r.id = v_rule.id;
END;
$$;

REVOKE ALL ON FUNCTION public.activate_petroleum_levy_rate(
  UUID, UUID, UUID, UUID, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activate_petroleum_levy_rate(
  UUID, UUID, UUID, UUID, TEXT
) TO service_role;

COMMENT ON TABLE public.petroleum_levy_rate_audit IS
  'Business-scoped activation history: previous/new rate, effective period, reason, actor and timestamp. Written only by activate_petroleum_levy_rate.';
