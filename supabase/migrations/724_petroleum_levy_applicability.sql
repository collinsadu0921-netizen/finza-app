-- 724_petroleum_levy_applicability.sql
-- Stage 11 Fix 01: authoritative product x levy applicability.
--
-- The calculation engine must know which statutory levies are required for a
-- product on a business date independently of whether an approved rate rule
-- exists. This table records that legal applicability (required, not
-- applicable, or unverified) with effective dates and source evidence.
--
-- It does not store rates, amounts, liability parties or GL mappings. Those
-- remain in petroleum_tax_rules, petroleum_tax_liability_configs and
-- petroleum_tax_business_policies.
--
-- 'unverified' rows are approved only as records of unresolved legal
-- applicability. They keep legal_position = legal_confirmation_required and
-- the engine must block them; they never authorize a rate.

-- Required for the scope/date exclusion constraint below (idempotent; already
-- enabled by 132/707/708 on managed projects).
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE IF NOT EXISTS public.petroleum_product_levy_applicability (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES public.petroleum_products(id),
  component_id UUID NOT NULL REFERENCES public.petroleum_price_components(id),
  source_id UUID NOT NULL REFERENCES public.petroleum_reference_sources(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  effective_start_date DATE NOT NULL,
  effective_end_date DATE NOT NULL
    CHECK (effective_end_date >= effective_start_date),
  applicability TEXT NOT NULL
    CHECK (applicability IN ('required', 'not_applicable', 'unverified')),
  legal_position TEXT NOT NULL DEFAULT 'legal_confirmation_required'
    CHECK (legal_position IN ('confirmed', 'legal_confirmation_required')),
  notes TEXT
    CHECK (notes IS NULL OR length(BTRIM(notes)) <= 500),
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'pending_review', 'approved', 'superseded')),
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  submitted_by UUID REFERENCES auth.users(id),
  submitted_at TIMESTAMPTZ,
  approved_by UUID REFERENCES auth.users(id),
  approved_at TIMESTAMPTZ,
  superseded_by_applicability_id UUID
    REFERENCES public.petroleum_product_levy_applicability(id)
    DEFERRABLE INITIALLY DEFERRED,
  superseded_at TIMESTAMPTZ,
  CONSTRAINT petroleum_product_levy_applicability_scope_version_key
    UNIQUE (product_id, component_id, version),
  CONSTRAINT petroleum_product_levy_applicability_no_conflict
    EXCLUDE USING GIST (
      product_id WITH =,
      component_id WITH =,
      daterange(effective_start_date, effective_end_date, '[]') WITH &&
    )
    WHERE (status = 'approved'),
  CONSTRAINT petroleum_product_levy_applicability_unverified_position_check
    CHECK (applicability <> 'unverified' OR legal_position = 'legal_confirmation_required'),
  CONSTRAINT petroleum_product_levy_applicability_confirmed_position_check
    CHECK (applicability = 'unverified' OR legal_position = 'confirmed')
);

COMMENT ON TABLE public.petroleum_product_levy_applicability IS
  'Effective-dated product x levy applicability. required = an approved rule must resolve; not_applicable = the levy is legally not applicable to this product/date; unverified = legal applicability is unresolved and the calculation must block. Does not store rates or amounts.';

CREATE INDEX IF NOT EXISTS petroleum_product_levy_applicability_product_date_idx
  ON public.petroleum_product_levy_applicability (product_id, effective_start_date, effective_end_date);

DROP TRIGGER IF EXISTS petroleum_product_levy_applicability_updated_at
  ON public.petroleum_product_levy_applicability;
CREATE TRIGGER petroleum_product_levy_applicability_updated_at
  BEFORE UPDATE ON public.petroleum_product_levy_applicability
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();

-- ---------------------------------------------------------------------------
-- RLS: approved/superseded rows are readable; all writes are service-role RPCs.
-- ---------------------------------------------------------------------------
ALTER TABLE public.petroleum_product_levy_applicability ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Petroleum levy applicability approved readers"
  ON public.petroleum_product_levy_applicability;
CREATE POLICY "Petroleum levy applicability approved readers"
  ON public.petroleum_product_levy_applicability
  FOR SELECT
  USING (status IN ('approved', 'superseded'));

REVOKE ALL ON TABLE public.petroleum_product_levy_applicability
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_product_levy_applicability TO authenticated;
GRANT ALL ON TABLE public.petroleum_product_levy_applicability TO service_role;

-- ---------------------------------------------------------------------------
-- Lifecycle RPCs: draft -> pending_review -> approved -> superseded.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.upsert_petroleum_levy_applicability(
  p_applicability_id UUID DEFAULT NULL,
  p_product_id UUID DEFAULT NULL,
  p_component_id UUID DEFAULT NULL,
  p_source_id UUID DEFAULT NULL,
  p_effective_start_date DATE DEFAULT NULL,
  p_effective_end_date DATE DEFAULT NULL,
  p_applicability TEXT DEFAULT NULL,
  p_legal_position TEXT DEFAULT 'legal_confirmation_required',
  p_notes TEXT DEFAULT NULL,
  p_submit_for_review BOOLEAN DEFAULT FALSE,
  p_performed_by UUID DEFAULT NULL
)
RETURNS TABLE (
  id UUID,
  product_id UUID,
  component_id UUID,
  source_id UUID,
  version INTEGER,
  effective_start_date DATE,
  effective_end_date DATE,
  applicability TEXT,
  legal_position TEXT,
  status TEXT,
  created_by UUID,
  submitted_by UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row RECORD;
  v_version INTEGER;
BEGIN
  IF p_performed_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: platform administrator is required';
  END IF;

  IF p_effective_start_date IS NULL OR p_effective_end_date IS NULL
     OR p_effective_end_date < p_effective_start_date THEN
    RAISE EXCEPTION 'PETROLEUM_APPLICABILITY_DATES_INVALID: effective_end_date must be on or after effective_start_date';
  END IF;

  IF p_applicability NOT IN ('required', 'not_applicable', 'unverified') THEN
    RAISE EXCEPTION 'PETROLEUM_APPLICABILITY_INVALID: applicability must be required, not_applicable or unverified';
  END IF;

  IF p_applicability = 'unverified' AND p_legal_position <> 'legal_confirmation_required' THEN
    RAISE EXCEPTION 'PETROLEUM_APPLICABILITY_POSITION_INVALID: unverified applicability must remain legal_confirmation_required';
  END IF;
  IF p_applicability <> 'unverified' AND p_legal_position <> 'confirmed' THEN
    RAISE EXCEPTION 'PETROLEUM_APPLICABILITY_POSITION_INVALID: required/not_applicable applicability must be confirmed';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.petroleum_products pr WHERE pr.id = p_product_id) THEN
    RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: product_id is not in the catalogue';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.petroleum_price_components c WHERE c.id = p_component_id) THEN
    RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: component_id is not in the catalogue';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.petroleum_reference_sources s WHERE s.id = p_source_id) THEN
    RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: source_id does not reference a recorded official source';
  END IF;

  IF p_applicability_id IS NULL THEN
    SELECT COALESCE(MAX(a.version), 0) + 1 INTO v_version
      FROM public.petroleum_product_levy_applicability a
      WHERE a.product_id = p_product_id AND a.component_id = p_component_id;

    INSERT INTO public.petroleum_product_levy_applicability (
      product_id, component_id, source_id, version,
      effective_start_date, effective_end_date, applicability,
      legal_position, notes, created_by
    ) VALUES (
      p_product_id, p_component_id, p_source_id, v_version,
      p_effective_start_date, p_effective_end_date, p_applicability,
      p_legal_position, NULLIF(BTRIM(COALESCE(p_notes, '')), ''), p_performed_by
    );
  ELSE
    SELECT * INTO v_row FROM public.petroleum_product_levy_applicability a
      WHERE a.id = p_applicability_id FOR UPDATE;
    IF v_row.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_APPLICABILITY_NOT_FOUND: applicability record not found';
    END IF;
    IF v_row.status <> 'draft' THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_IMMUTABLE: only draft applicability records can be edited (status: %)', v_row.status;
    END IF;
    IF v_row.product_id <> p_product_id OR v_row.component_id <> p_component_id THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_SCOPE_IMMUTABLE: product and component cannot change; create a new version';
    END IF;

    UPDATE public.petroleum_product_levy_applicability a
      SET source_id = p_source_id,
          effective_start_date = p_effective_start_date,
          effective_end_date = p_effective_end_date,
          applicability = p_applicability,
          legal_position = p_legal_position,
          notes = NULLIF(BTRIM(COALESCE(p_notes, '')), '')
      WHERE a.id = p_applicability_id;
  END IF;

  IF p_submit_for_review THEN
    UPDATE public.petroleum_product_levy_applicability a
      SET status = 'pending_review',
          submitted_by = p_performed_by,
          submitted_at = NOW()
      WHERE a.id = COALESCE(p_applicability_id, (
          SELECT curr.id FROM public.petroleum_product_levy_applicability curr
          WHERE curr.product_id = p_product_id
            AND curr.component_id = p_component_id
            AND curr.version = v_version
        ))
        AND a.status = 'draft';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_STATUS_INVALID: only drafts can be submitted for review';
    END IF;
  END IF;

  RETURN QUERY
    SELECT a.id, a.product_id, a.component_id, a.source_id, a.version,
           a.effective_start_date, a.effective_end_date, a.applicability,
           a.legal_position, a.status, a.created_by, a.submitted_by
      FROM public.petroleum_product_levy_applicability a
      WHERE a.id = COALESCE(p_applicability_id, (
        SELECT curr.id FROM public.petroleum_product_levy_applicability curr
        WHERE curr.product_id = p_product_id
          AND curr.component_id = p_component_id
          AND curr.version = v_version
      ));
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_petroleum_levy_applicability(
  p_applicability_id UUID DEFAULT NULL,
  p_approved_by UUID DEFAULT NULL,
  p_supersedes_applicability_id UUID DEFAULT NULL
)
RETURNS TABLE (
  id UUID,
  product_id UUID,
  component_id UUID,
  version INTEGER,
  status TEXT,
  approved_by UUID,
  approved_at TIMESTAMPTZ,
  superseded_applicability_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row RECORD;
  v_target RECORD;
BEGIN
  IF p_approved_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: platform administrator is required';
  END IF;

  SELECT * INTO v_row FROM public.petroleum_product_levy_applicability a
    WHERE a.id = p_applicability_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_APPLICABILITY_NOT_FOUND: applicability record not found';
  END IF;
  IF v_row.status <> 'pending_review' THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_STATUS_INVALID: only pending_review applicability records can be approved (status: %)', v_row.status;
  END IF;
  IF v_row.created_by = p_approved_by OR v_row.submitted_by = p_approved_by THEN
    RAISE EXCEPTION 'PETROLEUM_SELF_APPROVAL_NOT_ALLOWED: the approver must differ from the maker';
  END IF;

  -- 'unverified' rows are approved as explicit blockers; they retain the
  -- unconfirmed legal position and can never authorize a rate.
  IF v_row.applicability <> 'unverified' AND v_row.legal_position <> 'confirmed' THEN
    RAISE EXCEPTION 'PETROLEUM_LEGAL_CONFIRMATION_REQUIRED: applicability requires confirmation before approval';
  END IF;

  IF p_supersedes_applicability_id IS NOT NULL THEN
    SELECT * INTO v_target FROM public.petroleum_product_levy_applicability a
      WHERE a.id = p_supersedes_applicability_id FOR UPDATE;
    IF v_target.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: supersedes_applicability_id does not reference a recorded applicability';
    END IF;
    IF v_target.status <> 'approved' THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_STATUS_INVALID: only approved applicability records can be superseded (status: %)', v_target.status;
    END IF;
    IF v_target.product_id <> v_row.product_id OR v_target.component_id <> v_row.component_id THEN
      RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: superseded applicability must share product and component';
    END IF;

    UPDATE public.petroleum_product_levy_applicability a
      SET status = 'superseded',
          superseded_by_applicability_id = v_row.id,
          superseded_at = NOW()
      WHERE a.id = v_target.id;
  END IF;

  UPDATE public.petroleum_product_levy_applicability a
    SET status = 'approved',
        approved_by = p_approved_by,
        approved_at = NOW()
    WHERE a.id = v_row.id;

  RETURN QUERY
    SELECT a.id, a.product_id, a.component_id, a.version, a.status,
           a.approved_by, a.approved_at, p_supersedes_applicability_id
      FROM public.petroleum_product_levy_applicability a
      WHERE a.id = v_row.id;
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_petroleum_levy_applicability(
  UUID, UUID, UUID, UUID, DATE, DATE, TEXT, TEXT, TEXT, BOOLEAN, UUID
) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.approve_petroleum_levy_applicability(
  UUID, UUID, UUID
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_petroleum_levy_applicability(
  UUID, UUID, UUID, UUID, DATE, DATE, TEXT, TEXT, TEXT, BOOLEAN, UUID
) TO service_role;
GRANT EXECUTE ON FUNCTION public.approve_petroleum_levy_applicability(
  UUID, UUID, UUID
) TO service_role;
