-- ---------------------------------------------------------------------------
-- Stage 15: business-scoped petroleum levy rates.
--
-- The existing rule/applicability tables were platform-global (no business_id).
-- This migration makes them optionally business-scoped while keeping NULL as
-- the platform baseline:
--   * a business row applies only to that business and overrides the global
--     baseline for the same product/levy/date;
--   * business users can only create/edit/submit/approve their own business's
--     rows (enforced in the RPCs, not just the API/UI);
--   * overlap protection and version numbering are per business scope, so two
--     OMCs can hold different rates for the same product/levy/period.
-- Existing global rows and historical data are untouched.
-- ---------------------------------------------------------------------------

ALTER TABLE public.petroleum_tax_rules
  ADD COLUMN IF NOT EXISTS business_id UUID
    REFERENCES public.businesses(id) ON DELETE CASCADE;

ALTER TABLE public.petroleum_product_levy_applicability
  ADD COLUMN IF NOT EXISTS business_id UUID
    REFERENCES public.businesses(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS petroleum_tax_rules_business_scope_idx
  ON public.petroleum_tax_rules (business_id, product_id, component_id, effective_start_date);
CREATE INDEX IF NOT EXISTS petroleum_product_levy_applicability_business_scope_idx
  ON public.petroleum_product_levy_applicability (business_id, product_id, component_id, effective_start_date);

-- Version numbering is per scope. COALESCE keeps the platform baseline as one
-- scope instead of relying on NULL-distinct uniqueness.
ALTER TABLE public.petroleum_tax_rules
  DROP CONSTRAINT IF EXISTS petroleum_tax_rules_scope_version_key;
CREATE UNIQUE INDEX IF NOT EXISTS petroleum_tax_rules_scope_version_key
  ON public.petroleum_tax_rules (
    COALESCE(business_id, '00000000-0000-0000-0000-000000000000'::uuid),
    component_id,
    product_id,
    version
  );

ALTER TABLE public.petroleum_product_levy_applicability
  DROP CONSTRAINT IF EXISTS petroleum_product_levy_applicability_scope_version_key;
CREATE UNIQUE INDEX IF NOT EXISTS petroleum_product_levy_applicability_scope_version_key
  ON public.petroleum_product_levy_applicability (
    COALESCE(business_id, '00000000-0000-0000-0000-000000000000'::uuid),
    product_id,
    component_id,
    version
  );

-- Approved rates may overlap across scopes, never within one scope.
ALTER TABLE public.petroleum_tax_rules
  DROP CONSTRAINT IF EXISTS petroleum_tax_rules_no_conflict;
ALTER TABLE public.petroleum_tax_rules
  ADD CONSTRAINT petroleum_tax_rules_no_conflict
  EXCLUDE USING GIST (
    (COALESCE(business_id, '00000000-0000-0000-0000-000000000000'::uuid)) WITH =,
    component_id WITH =,
    product_id WITH =,
    daterange(effective_start_date, effective_end_date, '[]') WITH &&
  )
  WHERE (status = 'approved' AND override_of_rule_id IS NULL);

ALTER TABLE public.petroleum_tax_rules
  DROP CONSTRAINT IF EXISTS petroleum_tax_rules_override_no_conflict;
ALTER TABLE public.petroleum_tax_rules
  ADD CONSTRAINT petroleum_tax_rules_override_no_conflict
  EXCLUDE USING GIST (
    (COALESCE(business_id, '00000000-0000-0000-0000-000000000000'::uuid)) WITH =,
    override_of_rule_id WITH =,
    daterange(effective_start_date, effective_end_date, '[]') WITH &&
  )
  WHERE (status = 'approved' AND override_of_rule_id IS NOT NULL);

ALTER TABLE public.petroleum_product_levy_applicability
  DROP CONSTRAINT IF EXISTS petroleum_product_levy_applicability_no_conflict;
ALTER TABLE public.petroleum_product_levy_applicability
  ADD CONSTRAINT petroleum_product_levy_applicability_no_conflict
  EXCLUDE USING GIST (
    (COALESCE(business_id, '00000000-0000-0000-0000-000000000000'::uuid)) WITH =,
    product_id WITH =,
    component_id WITH =,
    daterange(effective_start_date, effective_end_date, '[]') WITH &&
  )
  WHERE (status = 'approved');

-- Cross-tenant reads are denied at the database. Global baseline rows remain
-- readable; a business row is readable only by members of that business.
DROP POLICY IF EXISTS "Petroleum tax rules approved readers"
  ON public.petroleum_tax_rules;
CREATE POLICY "Petroleum tax rules approved readers"
  ON public.petroleum_tax_rules
  FOR SELECT
  USING (
    status IN ('approved', 'superseded')
    AND (
      business_id IS NULL
      OR public.finza_user_can_access_business(business_id)
    )
  );

DROP POLICY IF EXISTS "Petroleum levy applicability approved readers"
  ON public.petroleum_product_levy_applicability;
CREATE POLICY "Petroleum levy applicability approved readers"
  ON public.petroleum_product_levy_applicability
  FOR SELECT
  USING (
    status IN ('approved', 'superseded')
    AND (
      business_id IS NULL
      OR public.finza_user_can_access_business(business_id)
    )
  );

-- The old signatures are replaced so there is no unscoped overload left.
DROP FUNCTION IF EXISTS public.upsert_petroleum_tax_rule_draft(
  UUID, UUID, UUID, UUID, UUID, TEXT, TEXT, NUMERIC, NUMERIC, TEXT,
  SMALLINT, TEXT, TEXT, DATE, DATE, UUID, TEXT, BOOLEAN, BOOLEAN, BOOLEAN,
  UUID
);
DROP FUNCTION IF EXISTS public.approve_petroleum_tax_rule(UUID, UUID, UUID);
DROP FUNCTION IF EXISTS public.upsert_petroleum_levy_applicability(
  UUID, UUID, UUID, UUID, DATE, DATE, TEXT, TEXT, TEXT, BOOLEAN, UUID
);
DROP FUNCTION IF EXISTS public.approve_petroleum_levy_applicability(UUID, UUID, UUID);

-- ---------------------------------------------------------------------------
-- Rule lifecycle, scoped to an optional business.
-- p_business_id NULL = platform baseline (service-role/platform-admin path).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.upsert_petroleum_tax_rule_draft(
  p_rule_id UUID DEFAULT NULL,
  p_component_id UUID DEFAULT NULL,
  p_product_id UUID DEFAULT NULL,
  p_source_id UUID DEFAULT NULL,
  p_pricing_window_id UUID DEFAULT NULL,
  p_calculation_basis TEXT DEFAULT NULL,
  p_basis_unit TEXT DEFAULT NULL,
  p_rate_percent NUMERIC DEFAULT NULL,
  p_fixed_amount NUMERIC DEFAULT NULL,
  p_percentage_base TEXT DEFAULT NULL,
  p_rounding_scale SMALLINT DEFAULT 2,
  p_rounding_method TEXT DEFAULT 'half_up',
  p_currency_code TEXT DEFAULT 'GHS',
  p_effective_start_date DATE DEFAULT NULL,
  p_effective_end_date DATE DEFAULT NULL,
  p_override_of_rule_id UUID DEFAULT NULL,
  p_override_kind TEXT DEFAULT NULL,
  p_legal_confirmation_required BOOLEAN DEFAULT FALSE,
  p_accounting_review_required BOOLEAN DEFAULT FALSE,
  p_submit_for_review BOOLEAN DEFAULT FALSE,
  p_performed_by UUID DEFAULT NULL,
  p_business_id UUID DEFAULT NULL
)
RETURNS TABLE (
  id UUID, business_id UUID, component_id UUID, product_id UUID, source_id UUID,
  pricing_window_id UUID, version INTEGER, calculation_basis TEXT,
  basis_unit TEXT, rate_percent NUMERIC, fixed_amount NUMERIC,
  percentage_base TEXT, rounding_scale SMALLINT, rounding_method TEXT,
  currency_code TEXT, effective_start_date DATE, effective_end_date DATE,
  override_of_rule_id UUID, override_kind TEXT,
  legal_confirmation_required BOOLEAN, accounting_review_required BOOLEAN,
  status TEXT, created_by UUID, submitted_by UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_rule RECORD;
  v_version INTEGER;
  v_underlying RECORD;
  v_actor TEXT;
BEGIN
  IF p_performed_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: user is required';
  END IF;

  IF p_business_id IS NOT NULL THEN
    v_actor := public.petroleum_policy_actor_role(p_business_id, p_performed_by);
    IF v_actor IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the business owner, an admin or an accountant can maintain levy rates';
    END IF;
  END IF;

  IF p_effective_start_date IS NULL OR p_effective_end_date IS NULL
     OR p_effective_end_date < p_effective_start_date THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_DATES_INVALID: effective_end_date must be on or after effective_start_date';
  END IF;

  IF p_calculation_basis NOT IN ('per_unit_fixed', 'percentage') THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_BASIS_INVALID: calculation_basis must be per_unit_fixed or percentage';
  END IF;

  IF p_calculation_basis = 'per_unit_fixed' THEN
    IF p_basis_unit NOT IN ('litres', 'kilograms') OR p_fixed_amount IS NULL OR p_fixed_amount < 0 OR p_rate_percent IS NOT NULL OR p_percentage_base IS NOT NULL THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_BASIS_INVALID: per_unit_fixed requires basis_unit (litres|kilograms) and a non-negative fixed_amount, and no rate_percent or percentage_base';
    END IF;
  ELSE
    IF p_basis_unit IS NOT NULL OR p_rate_percent IS NULL OR p_rate_percent <= 0 OR p_rate_percent > 100 OR p_fixed_amount IS NOT NULL THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_BASIS_INVALID: percentage requires rate_percent (0 < rate <= 100), no basis_unit and no fixed_amount';
    END IF;
    IF p_percentage_base IS NULL OR p_percentage_base NOT IN ('gross_sales', 'net_sales') THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_BASIS_INVALID: percentage rules require an explicit percentage_base (gross_sales|net_sales); no basis is ever assumed';
    END IF;
  END IF;

  IF p_rounding_scale IS NULL OR p_rounding_scale NOT BETWEEN 0 AND 6 THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_ROUNDING_INVALID: rounding_scale must be between 0 and 6';
  END IF;
  IF p_rounding_method IS DISTINCT FROM 'half_up' THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_ROUNDING_INVALID: rounding_method must be half_up (the only supported method)';
  END IF;

  IF p_override_of_rule_id IS NOT NULL THEN
    IF p_override_kind NOT IN ('temporary_override', 'suspension') THEN
      RAISE EXCEPTION 'PETROLEUM_OVERRIDE_INVALID: override_kind must be temporary_override or suspension';
    END IF;
    SELECT * INTO v_underlying FROM public.petroleum_tax_rules r
      WHERE r.id = p_override_of_rule_id FOR UPDATE;
    IF v_underlying.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: override_of_rule_id does not reference a recorded rule';
    END IF;
    IF v_underlying.business_id IS DISTINCT FROM p_business_id THEN
      RAISE EXCEPTION 'PETROLEUM_OVERRIDE_INVALID: the underlying rule is outside this business scope';
    END IF;
    IF v_underlying.status <> 'approved' OR v_underlying.override_of_rule_id IS NOT NULL THEN
      RAISE EXCEPTION 'PETROLEUM_OVERRIDE_INVALID: overrides must reference an approved base statutory rule';
    END IF;
    IF p_effective_start_date < v_underlying.effective_start_date
       OR p_effective_end_date > v_underlying.effective_end_date THEN
      RAISE EXCEPTION 'PETROLEUM_OVERRIDE_INVALID: override period must lie within the underlying rule period';
    END IF;
    IF v_underlying.component_id <> p_component_id OR v_underlying.product_id <> p_product_id THEN
      RAISE EXCEPTION 'PETROLEUM_OVERRIDE_INVALID: override must match the underlying rule component and product';
    END IF;
  ELSIF p_override_kind IS NOT NULL THEN
    RAISE EXCEPTION 'PETROLEUM_OVERRIDE_INVALID: override_kind requires override_of_rule_id';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.petroleum_price_components c WHERE c.id = p_component_id) THEN
    RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: component_id is not in the catalogue';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.petroleum_products pr WHERE pr.id = p_product_id) THEN
    RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: product_id is not in the catalogue';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.petroleum_reference_sources s WHERE s.id = p_source_id) THEN
    RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: source_id does not reference a recorded official source';
  END IF;
  IF p_pricing_window_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.petroleum_pricing_windows w WHERE w.id = p_pricing_window_id) THEN
    RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: pricing_window_id does not reference a recorded window';
  END IF;

  IF p_rule_id IS NULL THEN
    SELECT COALESCE(MAX(r.version), 0) + 1 INTO v_version
    FROM public.petroleum_tax_rules r
    WHERE r.component_id = p_component_id
      AND r.product_id = p_product_id
      AND r.business_id IS NOT DISTINCT FROM p_business_id;

    INSERT INTO public.petroleum_tax_rules (
      business_id, component_id, product_id, source_id, pricing_window_id, version,
      calculation_basis, basis_unit, rate_percent, fixed_amount, percentage_base,
      rounding_scale, rounding_method,
      currency_code, effective_start_date, effective_end_date, override_of_rule_id, override_kind,
      legal_confirmation_required, accounting_review_required, created_by
    ) VALUES (
      p_business_id, p_component_id, p_product_id, p_source_id, p_pricing_window_id, v_version,
      p_calculation_basis, p_basis_unit, p_rate_percent, p_fixed_amount, p_percentage_base,
      p_rounding_scale, p_rounding_method,
      COALESCE(NULLIF(UPPER(BTRIM(p_currency_code)), ''), 'GHS'),
      p_effective_start_date, p_effective_end_date, p_override_of_rule_id, p_override_kind,
      p_legal_confirmation_required, p_accounting_review_required, p_performed_by
    );
  ELSE
    SELECT * INTO v_rule FROM public.petroleum_tax_rules r
      WHERE r.id = p_rule_id FOR UPDATE;
    IF v_rule.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_NOT_FOUND: rule not found';
    END IF;
    IF v_rule.business_id IS DISTINCT FROM p_business_id THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_SCOPE_IMMUTABLE: rule belongs to a different business scope';
    END IF;
    IF v_rule.status <> 'draft' THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_IMMUTABLE: only draft rules can be edited (status: %)', v_rule.status;
    END IF;
    IF v_rule.component_id <> p_component_id OR v_rule.product_id <> p_product_id THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_SCOPE_IMMUTABLE: component and product cannot change; create a new version';
    END IF;

    UPDATE public.petroleum_tax_rules r
      SET source_id = p_source_id,
          pricing_window_id = p_pricing_window_id,
          calculation_basis = p_calculation_basis,
          basis_unit = p_basis_unit,
          rate_percent = p_rate_percent,
          fixed_amount = p_fixed_amount,
          percentage_base = p_percentage_base,
          rounding_scale = p_rounding_scale,
          rounding_method = p_rounding_method,
          currency_code = COALESCE(NULLIF(UPPER(BTRIM(p_currency_code)), ''), 'GHS'),
          effective_start_date = p_effective_start_date,
          effective_end_date = p_effective_end_date,
          override_of_rule_id = p_override_of_rule_id,
          override_kind = p_override_kind,
          legal_confirmation_required = p_legal_confirmation_required,
          accounting_review_required = p_accounting_review_required
      WHERE r.id = p_rule_id;
  END IF;

  IF p_submit_for_review THEN
    UPDATE public.petroleum_tax_rules r
      SET status = 'pending_review',
          submitted_by = p_performed_by,
          submitted_at = NOW()
      WHERE r.id = COALESCE(p_rule_id, (
          SELECT curr.id FROM public.petroleum_tax_rules curr
          WHERE curr.component_id = p_component_id
            AND curr.product_id = p_product_id
            AND curr.business_id IS NOT DISTINCT FROM p_business_id
            AND curr.version = v_version
        ))
        AND r.status = 'draft';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_STATUS_INVALID: only drafts can be submitted for review';
    END IF;
  END IF;

  RETURN QUERY
    SELECT r.id, r.business_id, r.component_id, r.product_id, r.source_id,
           r.pricing_window_id, r.version, r.calculation_basis, r.basis_unit,
           r.rate_percent, r.fixed_amount, r.percentage_base, r.rounding_scale,
           r.rounding_method, r.currency_code, r.effective_start_date,
           r.effective_end_date, r.override_of_rule_id, r.override_kind,
           r.legal_confirmation_required, r.accounting_review_required,
           r.status, r.created_by, r.submitted_by
      FROM public.petroleum_tax_rules r
      WHERE r.id = COALESCE(p_rule_id, (
        SELECT curr.id FROM public.petroleum_tax_rules curr
        WHERE curr.component_id = p_component_id
          AND curr.product_id = p_product_id
          AND curr.business_id IS NOT DISTINCT FROM p_business_id
          AND curr.version = v_version
      ));
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_petroleum_tax_rule(
  p_rule_id UUID DEFAULT NULL,
  p_approved_by UUID DEFAULT NULL,
  p_supersedes_rule_id UUID DEFAULT NULL,
  p_business_id UUID DEFAULT NULL
)
RETURNS TABLE (
  id UUID, business_id UUID, component_id UUID, product_id UUID, version INTEGER,
  status TEXT, approved_by UUID, approved_at TIMESTAMPTZ,
  superseded_rule_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_rule RECORD;
  v_target RECORD;
  v_actor TEXT;
BEGIN
  IF p_approved_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: user is required';
  END IF;

  IF p_business_id IS NOT NULL THEN
    v_actor := public.petroleum_policy_actor_role(p_business_id, p_approved_by);
    IF v_actor IS NULL OR v_actor NOT IN ('owner', 'accountant') THEN
      RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: levy rate approval requires the business owner or an accountant';
    END IF;
  END IF;

  SELECT * INTO v_rule FROM public.petroleum_tax_rules r
    WHERE r.id = p_rule_id FOR UPDATE;

  IF v_rule.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_NOT_FOUND: rule not found';
  END IF;
  IF v_rule.business_id IS DISTINCT FROM p_business_id THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_SCOPE_IMMUTABLE: rule belongs to a different business scope';
  END IF;
  IF v_rule.status <> 'pending_review' THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_STATUS_INVALID: only pending_review rules can be approved (status: %)', v_rule.status;
  END IF;

  IF v_rule.created_by = p_approved_by OR v_rule.submitted_by = p_approved_by THEN
    RAISE EXCEPTION 'PETROLEUM_SELF_APPROVAL_NOT_ALLOWED: the approver must differ from the maker';
  END IF;

  IF v_rule.legal_confirmation_required THEN
    RAISE EXCEPTION 'PETROLEUM_LEGAL_CONFIRMATION_REQUIRED: the rule is flagged for legal confirmation and cannot be approved';
  END IF;
  IF v_rule.accounting_review_required THEN
    RAISE EXCEPTION 'PETROLEUM_ACCOUNTING_REVIEW_REQUIRED: the rule is flagged for accounting review and cannot be approved';
  END IF;

  IF p_supersedes_rule_id IS NOT NULL THEN
    SELECT * INTO v_target FROM public.petroleum_tax_rules r
      WHERE r.id = p_supersedes_rule_id FOR UPDATE;
    IF v_target.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: supersedes_rule_id does not reference a recorded rule';
    END IF;
    IF v_target.business_id IS DISTINCT FROM v_rule.business_id THEN
      RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: superseded rule must share the business scope';
    END IF;
    IF v_target.status <> 'approved' THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_STATUS_INVALID: only approved rules can be superseded (status: %)', v_target.status;
    END IF;
    IF v_target.component_id <> v_rule.component_id OR v_target.product_id <> v_rule.product_id THEN
      RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: superseded rule must share the component and product scope';
    END IF;
    IF (v_target.override_of_rule_id IS NULL) <> (v_rule.override_of_rule_id IS NULL) THEN
      RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: base rules supersede base rules and overrides supersede overrides';
    END IF;

    UPDATE public.petroleum_tax_rules r
      SET status = 'superseded',
          superseded_by_rule_id = v_rule.id,
          superseded_at = NOW()
      WHERE r.id = v_target.id;
  END IF;

  UPDATE public.petroleum_tax_rules r
    SET status = 'approved',
        approved_by = p_approved_by,
        approved_at = NOW()
    WHERE r.id = v_rule.id;

  RETURN QUERY SELECT
    r.id, r.business_id, r.component_id, r.product_id, r.version, r.status,
    r.approved_by, r.approved_at, p_supersedes_rule_id
  FROM public.petroleum_tax_rules r
  WHERE r.id = v_rule.id;
END;
$$;

-- ---------------------------------------------------------------------------
-- Applicability lifecycle, scoped to an optional business.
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
  p_performed_by UUID DEFAULT NULL,
  p_business_id UUID DEFAULT NULL
)
RETURNS TABLE (
  id UUID, business_id UUID, product_id UUID, component_id UUID, source_id UUID,
  version INTEGER, effective_start_date DATE, effective_end_date DATE,
  applicability TEXT, legal_position TEXT, status TEXT,
  created_by UUID, submitted_by UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row RECORD;
  v_version INTEGER;
  v_actor TEXT;
BEGIN
  IF p_performed_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: user is required';
  END IF;

  IF p_business_id IS NOT NULL THEN
    v_actor := public.petroleum_policy_actor_role(p_business_id, p_performed_by);
    IF v_actor IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the business owner, an admin or an accountant can maintain levy rates';
    END IF;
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
      WHERE a.product_id = p_product_id
        AND a.component_id = p_component_id
        AND a.business_id IS NOT DISTINCT FROM p_business_id;

    INSERT INTO public.petroleum_product_levy_applicability (
      business_id, product_id, component_id, source_id, version,
      effective_start_date, effective_end_date, applicability,
      legal_position, notes, created_by
    ) VALUES (
      p_business_id, p_product_id, p_component_id, p_source_id, v_version,
      p_effective_start_date, p_effective_end_date, p_applicability,
      p_legal_position, NULLIF(BTRIM(COALESCE(p_notes, '')), ''), p_performed_by
    );
  ELSE
    SELECT * INTO v_row FROM public.petroleum_product_levy_applicability a
      WHERE a.id = p_applicability_id FOR UPDATE;
    IF v_row.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_APPLICABILITY_NOT_FOUND: applicability record not found';
    END IF;
    IF v_row.business_id IS DISTINCT FROM p_business_id THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_SCOPE_IMMUTABLE: applicability belongs to a different business scope';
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
            AND curr.business_id IS NOT DISTINCT FROM p_business_id
            AND curr.version = v_version
        ))
        AND a.status = 'draft';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_STATUS_INVALID: only drafts can be submitted for review';
    END IF;
  END IF;

  RETURN QUERY
    SELECT a.id, a.business_id, a.product_id, a.component_id, a.source_id, a.version,
           a.effective_start_date, a.effective_end_date, a.applicability,
           a.legal_position, a.status, a.created_by, a.submitted_by
      FROM public.petroleum_product_levy_applicability a
      WHERE a.id = COALESCE(p_applicability_id, (
        SELECT curr.id FROM public.petroleum_product_levy_applicability curr
        WHERE curr.product_id = p_product_id
          AND curr.component_id = p_component_id
          AND curr.business_id IS NOT DISTINCT FROM p_business_id
          AND curr.version = v_version
      ));
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_petroleum_levy_applicability(
  p_applicability_id UUID DEFAULT NULL,
  p_approved_by UUID DEFAULT NULL,
  p_supersedes_applicability_id UUID DEFAULT NULL,
  p_business_id UUID DEFAULT NULL
)
RETURNS TABLE (
  id UUID, business_id UUID, product_id UUID, component_id UUID, version INTEGER,
  status TEXT, approved_by UUID, approved_at TIMESTAMPTZ,
  superseded_applicability_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row RECORD;
  v_target RECORD;
  v_actor TEXT;
BEGIN
  IF p_approved_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: user is required';
  END IF;

  IF p_business_id IS NOT NULL THEN
    v_actor := public.petroleum_policy_actor_role(p_business_id, p_approved_by);
    IF v_actor IS NULL OR v_actor NOT IN ('owner', 'accountant') THEN
      RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: levy rate approval requires the business owner or an accountant';
    END IF;
  END IF;

  SELECT * INTO v_row FROM public.petroleum_product_levy_applicability a
    WHERE a.id = p_applicability_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_APPLICABILITY_NOT_FOUND: applicability record not found';
  END IF;
  IF v_row.business_id IS DISTINCT FROM p_business_id THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_SCOPE_IMMUTABLE: applicability belongs to a different business scope';
  END IF;
  IF v_row.status <> 'pending_review' THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_STATUS_INVALID: only pending_review applicability records can be approved (status: %)', v_row.status;
  END IF;
  IF v_row.created_by = p_approved_by OR v_row.submitted_by = p_approved_by THEN
    RAISE EXCEPTION 'PETROLEUM_SELF_APPROVAL_NOT_ALLOWED: the approver must differ from the maker';
  END IF;

  IF v_row.applicability <> 'unverified' AND v_row.legal_position <> 'confirmed' THEN
    RAISE EXCEPTION 'PETROLEUM_LEGAL_CONFIRMATION_REQUIRED: applicability requires confirmation before approval';
  END IF;

  IF p_supersedes_applicability_id IS NOT NULL THEN
    SELECT * INTO v_target FROM public.petroleum_product_levy_applicability a
      WHERE a.id = p_supersedes_applicability_id FOR UPDATE;
    IF v_target.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: supersedes_applicability_id does not reference a recorded applicability';
    END IF;
    IF v_target.business_id IS DISTINCT FROM v_row.business_id THEN
      RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: superseded applicability must share the business scope';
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
    SELECT a.id, a.business_id, a.product_id, a.component_id, a.version, a.status,
           a.approved_by, a.approved_at, p_supersedes_applicability_id
      FROM public.petroleum_product_levy_applicability a
      WHERE a.id = v_row.id;
END;
$$;

-- ---------------------------------------------------------------------------
-- Rejection is a database-checked action (used to bypass the atomic RPCs).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reject_petroleum_levy_rate(
  p_business_id UUID,
  p_rule_id UUID,
  p_applicability_id UUID,
  p_performed_by UUID,
  p_reason TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_rule RECORD;
  v_app RECORD;
  v_actor TEXT;
  v_note TEXT;
BEGIN
  IF p_business_id IS NULL OR p_performed_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: business and user are required';
  END IF;
  v_actor := public.petroleum_policy_actor_role(p_business_id, p_performed_by);
  IF v_actor IS NULL OR v_actor NOT IN ('owner', 'accountant') THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: levy rate rejection requires the business owner or an accountant';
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
  IF v_rule.status <> 'pending_review' OR v_app.status <> 'pending_review' THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_STATUS_INVALID: only pending rates can be rejected';
  END IF;

  v_note := concat_ws(E'\n', v_app.notes,
    'Rejected by ' || p_performed_by::text ||
    CASE WHEN NULLIF(BTRIM(COALESCE(p_reason, '')), '') IS NOT NULL
         THEN ': ' || BTRIM(p_reason) ELSE '' END);

  UPDATE public.petroleum_tax_rules r
    SET status = 'draft', submitted_by = NULL, submitted_at = NULL
    WHERE r.id = p_rule_id;
  UPDATE public.petroleum_product_levy_applicability a
    SET status = 'draft', submitted_by = NULL, submitted_at = NULL, notes = v_note
    WHERE a.id = p_applicability_id;
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_petroleum_tax_rule_draft(
  UUID, UUID, UUID, UUID, UUID, TEXT, TEXT, NUMERIC, NUMERIC, TEXT,
  SMALLINT, TEXT, TEXT, DATE, DATE, UUID, TEXT, BOOLEAN, BOOLEAN, BOOLEAN,
  UUID, UUID
) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.approve_petroleum_tax_rule(
  UUID, UUID, UUID, UUID
) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.upsert_petroleum_levy_applicability(
  UUID, UUID, UUID, UUID, DATE, DATE, TEXT, TEXT, TEXT, BOOLEAN, UUID, UUID
) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.approve_petroleum_levy_applicability(
  UUID, UUID, UUID, UUID
) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reject_petroleum_levy_rate(
  UUID, UUID, UUID, UUID, TEXT
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.upsert_petroleum_tax_rule_draft(
  UUID, UUID, UUID, UUID, UUID, TEXT, TEXT, NUMERIC, NUMERIC, TEXT,
  SMALLINT, TEXT, TEXT, DATE, DATE, UUID, TEXT, BOOLEAN, BOOLEAN, BOOLEAN,
  UUID, UUID
) TO service_role;
GRANT EXECUTE ON FUNCTION public.approve_petroleum_tax_rule(
  UUID, UUID, UUID, UUID
) TO service_role;
GRANT EXECUTE ON FUNCTION public.upsert_petroleum_levy_applicability(
  UUID, UUID, UUID, UUID, DATE, DATE, TEXT, TEXT, TEXT, BOOLEAN, UUID, UUID
) TO service_role;
GRANT EXECUTE ON FUNCTION public.approve_petroleum_levy_applicability(
  UUID, UUID, UUID, UUID
) TO service_role;
GRANT EXECUTE ON FUNCTION public.reject_petroleum_levy_rate(
  UUID, UUID, UUID, UUID, TEXT
) TO service_role;

COMMENT ON COLUMN public.petroleum_tax_rules.business_id IS
  'NULL = platform baseline rate available to every business; non-null = an OMC-specific rate that overrides the baseline for that business only.';
COMMENT ON COLUMN public.petroleum_product_levy_applicability.business_id IS
  'NULL = platform baseline applicability; non-null = an OMC-specific applicability decision for that business only.';
