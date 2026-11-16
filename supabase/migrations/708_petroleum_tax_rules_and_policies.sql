-- ============================================================================
-- Migration 708: Petroleum tax rules, liability ownership & approval controls
-- ============================================================================
-- Scope: Service/Professional workspace Petroleum Tax module only (Stage 03).
-- Adds effective-dated petroleum tax RULES, legal liability & remittance
-- configurations, and tenant-scoped accounting policies with GL mappings,
-- plus atomic lifecycle RPCs (draft -> pending_review -> approved ->
-- superseded). Configuration only: no calculation engine, no rate seeding,
-- no journals or accounting entries, and no changes to VAT/CIT/WHT engines,
-- invoices, payments or the general ledger.
--
-- Design decisions:
-- * Rules and liability configs are platform-authoritative (Stage 02
--   catalogue pattern: deny-all writes for authenticated/anon, service-role
--   RPCs only). Ordinary signed-in users may read APPROVED and SUPERSEDED
--   records only; drafts and pending reviews stay platform-internal.
-- * Business accounting policies are tenant-scoped and RPC-managed with the
--   583-style actor-role checks inside the database (owner/admin to draft,
--   owner/accountant to approve, maker must differ from checker).
-- * Maker/checker separation is enforced at the database level
--   (approved_by IS DISTINCT FROM created_by/submitted_by). The existing
--   platform-administrator set (founder OR INTERNAL_ANNOUNCEMENT_ADMIN_EMAILS
--   via isInternalOpsAdmin) is reused; when only one administrator exists,
--   approval stays blocked by design.
-- * Unconfirmed legal positions (e.g. Customs Act 1179 operative positions)
--   are recorded as legal_position = 'legal_confirmation_required' and can
--   never be approved (enforced in the approval RPC).
-- * Overlap protection mirrors Stage 02: partial daterange EXCLUDE
--   constraints (btree_gist) per scope; approved base rules for the same
--   component+product cannot overlap, approved overrides of the same
--   underlying rule cannot overlap each other, and approved tenant policies
--   per business+component+product cannot overlap.
-- * Approved records are immutable: the only transitions are the atomic
--   approval/supersession RPCs. Superseded history is retained (no deletes).
-- * Rates and amounts are PostgreSQL NUMERIC only. No rates are seeded.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ----------------------------------------------------------------------------
-- 1) Petroleum tax rules (platform-authoritative, effective-dated)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_tax_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  component_id UUID NOT NULL REFERENCES public.petroleum_price_components(id),
  product_id UUID NOT NULL REFERENCES public.petroleum_products(id),
  source_id UUID NOT NULL REFERENCES public.petroleum_reference_sources(id),
  pricing_window_id UUID REFERENCES public.petroleum_pricing_windows(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  -- 'per_unit_fixed': fixed monetary amount per statutory unit (basis_unit
  -- and fixed_amount required). 'percentage': rate_percent required.
  calculation_basis TEXT NOT NULL
    CHECK (calculation_basis IN ('per_unit_fixed', 'percentage')),
  basis_unit TEXT
    CHECK (basis_unit IS NULL OR basis_unit IN ('litres', 'kilograms')),
  rate_percent NUMERIC(9,6)
    CHECK (rate_percent IS NULL OR (rate_percent > 0 AND rate_percent <= 100)),
  fixed_amount NUMERIC(18,6)
    CHECK (fixed_amount IS NULL OR fixed_amount >= 0),
  -- Explicit, approved percentage basis (Stage 05 never invents one).
  percentage_base TEXT
    CHECK (percentage_base IS NULL OR percentage_base IN ('gross_sales', 'net_sales')),
  -- Approved rounding configuration applied by calculations.
  rounding_scale SMALLINT NOT NULL DEFAULT 2
    CHECK (rounding_scale BETWEEN 0 AND 6),
  rounding_method TEXT NOT NULL DEFAULT 'half_up'
    CHECK (rounding_method IN ('half_up')),
  currency_code TEXT NOT NULL DEFAULT 'GHS'
    CHECK (currency_code ~ '^[A-Z]{3}$'),
  effective_start_date DATE NOT NULL,
  effective_end_date DATE NOT NULL
    CHECK (effective_end_date >= effective_start_date),
  -- Temporary override / suspension of an underlying approved statutory rule.
  -- Deferred FK: the override references an already-approved rule, but the
  -- atomic supersession links forward within one transaction.
  override_of_rule_id UUID
    REFERENCES public.petroleum_tax_rules(id)
    DEFERRABLE INITIALLY DEFERRED,
  override_kind TEXT
    CHECK (override_kind IS NULL OR override_kind IN ('temporary_override', 'suspension')),
  -- Confirmation gates: rules flagged here can never be approved until the
  -- flag is cleared by a corrected draft version.
  legal_confirmation_required BOOLEAN NOT NULL DEFAULT FALSE,
  accounting_review_required BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'pending_review', 'approved', 'superseded')),
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  submitted_by UUID REFERENCES auth.users(id),
  submitted_at TIMESTAMPTZ,
  approved_by UUID REFERENCES auth.users(id),
  approved_at TIMESTAMPTZ,
  superseded_by_rule_id UUID
    REFERENCES public.petroleum_tax_rules(id)
    DEFERRABLE INITIALLY DEFERRED,
  superseded_at TIMESTAMPTZ,
  CONSTRAINT petroleum_tax_rules_scope_version_key UNIQUE (component_id, product_id, version),
  CONSTRAINT petroleum_tax_rules_basis_check CHECK (
    (calculation_basis = 'per_unit_fixed'
       AND basis_unit IS NOT NULL
       AND fixed_amount IS NOT NULL
       AND rate_percent IS NULL
       AND percentage_base IS NULL)
    OR (calculation_basis = 'percentage'
       AND basis_unit IS NULL
       AND rate_percent IS NOT NULL
       AND fixed_amount IS NULL
       AND percentage_base IS NOT NULL)
  ),
  CONSTRAINT petroleum_tax_rules_override_pairing_check CHECK (
    (override_of_rule_id IS NULL AND override_kind IS NULL)
    OR (override_of_rule_id IS NOT NULL AND override_kind IS NOT NULL)
  ),
  -- Approved base rules for the same component+product cannot overlap.
  CONSTRAINT petroleum_tax_rules_no_conflict
    EXCLUDE USING GIST (
      component_id WITH =,
      product_id WITH =,
      daterange(effective_start_date, effective_end_date, '[]') WITH &&
    )
    WHERE (status = 'approved' AND override_of_rule_id IS NULL),
  -- Approved overrides of the same underlying rule cannot overlap each other
  -- (an override legitimately coexists with the rule it overrides).
  CONSTRAINT petroleum_tax_rules_override_no_conflict
    EXCLUDE USING GIST (
      override_of_rule_id WITH =,
      daterange(effective_start_date, effective_end_date, '[]') WITH &&
    )
    WHERE (status = 'approved' AND override_of_rule_id IS NOT NULL)
);

COMMENT ON TABLE public.petroleum_tax_rules IS
  'Effective-dated petroleum tax rules (component x product x source x optional NPA window), versioned, with a controlled draft -> pending_review -> approved -> superseded lifecycle. Platform-authoritative: tenants never write statutory rules. No rates are seeded; no calculation happens here.';

DROP TRIGGER IF EXISTS petroleum_tax_rules_updated_at ON public.petroleum_tax_rules;
CREATE TRIGGER petroleum_tax_rules_updated_at
  BEFORE UPDATE ON public.petroleum_tax_rules
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();

-- ----------------------------------------------------------------------------
-- 2) Legal liability & remittance configurations (platform-authoritative)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_tax_liability_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  component_id UUID NOT NULL REFERENCES public.petroleum_price_components(id),
  product_id UUID NOT NULL REFERENCES public.petroleum_products(id),
  source_id UUID NOT NULL REFERENCES public.petroleum_reference_sources(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  effective_start_date DATE NOT NULL,
  effective_end_date DATE NOT NULL
    CHECK (effective_end_date >= effective_start_date),
  -- Parties support both OMC-remits and BIDEC-remits arrangements; neither is
  -- assumed to apply universally.
  liable_party TEXT NOT NULL
    CHECK (liable_party IN ('omc', 'bidec', 'marketer', 'dealer', 'importer', 'other')),
  collecting_party TEXT
    CHECK (collecting_party IS NULL OR collecting_party IN ('omc', 'bidec', 'marketer', 'dealer', 'importer', 'other')),
  remitting_party TEXT
    CHECK (remitting_party IS NULL OR remitting_party IN ('omc', 'bidec', 'marketer', 'dealer', 'importer', 'other')),
  payee_authority TEXT NOT NULL
    CHECK (length(BTRIM(payee_authority)) BETWEEN 1 AND 120),
  tax_point TEXT NOT NULL
    CHECK (tax_point IN ('importation', 'ex_factory', 'first_sale', 'bulk_sale', 'retail_sale', 'other')),
  -- Unconfirmed operative positions (e.g. under Customs Act 1179) stay
  -- 'legal_confirmation_required' and can never be approved.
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
  superseded_by_config_id UUID
    REFERENCES public.petroleum_tax_liability_configs(id)
    DEFERRABLE INITIALLY DEFERRED,
  superseded_at TIMESTAMPTZ,
  CONSTRAINT petroleum_tax_liability_configs_scope_version_key
    UNIQUE (component_id, product_id, version),
  CONSTRAINT petroleum_tax_liability_configs_no_conflict
    EXCLUDE USING GIST (
      component_id WITH =,
      product_id WITH =,
      daterange(effective_start_date, effective_end_date, '[]') WITH &&
    )
    WHERE (status = 'approved')
);

COMMENT ON TABLE public.petroleum_tax_liability_configs IS
  'Effective-dated legal liability and remittance configuration per component x product (liable/collecting/remitting parties, payee authority, tax point, legal position). Supports OMC-remits and BIDEC-remits without assuming either applies universally. Unconfirmed legal positions can never be approved.';

DROP TRIGGER IF EXISTS petroleum_tax_liability_configs_updated_at ON public.petroleum_tax_liability_configs;
CREATE TRIGGER petroleum_tax_liability_configs_updated_at
  BEFORE UPDATE ON public.petroleum_tax_liability_configs
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();

-- ----------------------------------------------------------------------------
-- 3) Business accounting policies (tenant-scoped, GL mappings)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_tax_business_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  component_id UUID NOT NULL REFERENCES public.petroleum_price_components(id),
  product_id UUID NOT NULL REFERENCES public.petroleum_products(id),
  -- Links to an APPROVED official liability configuration where applicable.
  liability_config_id UUID
    REFERENCES public.petroleum_tax_liability_configs(id),
  -- Confirmed remittance responsibility for this business.
  remitting_arrangement TEXT
    CHECK (remitting_arrangement IS NULL OR remitting_arrangement IN ('omc_remits', 'bidec_remits')),
  -- GL mappings into THIS business's existing chart of accounts. No accounts
  -- are ever created automatically.
  liability_account_id UUID REFERENCES public.accounts(id),
  supplier_cost_treatment TEXT
    CHECK (supplier_cost_treatment IS NULL OR supplier_cost_treatment IN
      ('expense', 'inventory_cost', 'capitalise', 'not_applicable')),
  recoverable_classification TEXT
    CHECK (recoverable_classification IS NULL OR recoverable_classification IN
      ('recoverable', 'non_recoverable', 'partially_recoverable', 'not_applicable')),
  clearing_account_id UUID REFERENCES public.accounts(id),
  revenue_cost_treatment TEXT
    CHECK (revenue_cost_treatment IS NULL OR revenue_cost_treatment IN
      ('revenue', 'cost', 'not_applicable')),
  -- Accounting-basis controls (Stage 05 fix): whether the source sale is
  -- already recorded in Finza, the matching revenue treatment, how the source
  -- amounts are stated, and the mappings each arrangement requires. Nothing
  -- here is assumed — every choice comes from the approved tenant policy.
  source_sale_recorded BOOLEAN NOT NULL DEFAULT FALSE,
  revenue_treatment TEXT NOT NULL DEFAULT 'full_sale'
    CHECK (revenue_treatment IN ('full_sale', 'adjustment_only')),
  sales_amount_basis TEXT NOT NULL DEFAULT 'tax_inclusive'
    CHECK (sales_amount_basis IN ('tax_inclusive', 'tax_exclusive')),
  revenue_account_id UUID REFERENCES public.accounts(id),
  adjustment_debit_account_id UUID REFERENCES public.accounts(id),
  source_journal_reference TEXT
    CHECK (source_journal_reference IS NULL OR length(BTRIM(source_journal_reference)) BETWEEN 1 AND 200),
  purchase_evidence_reference TEXT
    CHECK (purchase_evidence_reference IS NULL OR length(BTRIM(purchase_evidence_reference)) BETWEEN 1 AND 200),
  -- Principal-versus-agent / supplier-dealer contract configurations always
  -- require accountant approval before use.
  principal_agent_review_required BOOLEAN NOT NULL DEFAULT TRUE,
  version INTEGER NOT NULL CHECK (version >= 1),
  effective_start_date DATE NOT NULL,
  effective_end_date DATE NOT NULL
    CHECK (effective_end_date >= effective_start_date),
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'approved', 'superseded')),
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_by UUID REFERENCES auth.users(id),
  approved_at TIMESTAMPTZ,
  superseded_by_policy_id UUID
    REFERENCES public.petroleum_tax_business_policies(id)
    DEFERRABLE INITIALLY DEFERRED,
  superseded_at TIMESTAMPTZ,
  CONSTRAINT petroleum_tax_business_policies_scope_version_key
    UNIQUE (business_id, component_id, product_id, version),
  -- A recorded source sale must use adjustment-only treatment, and an
  -- unrecorded sale must use full-sale treatment: mixing them would duplicate
  -- revenue or cash recognition.
  CONSTRAINT petroleum_tax_business_policies_sale_basis_check CHECK (
    (source_sale_recorded = FALSE AND revenue_treatment = 'full_sale')
    OR (source_sale_recorded = TRUE AND revenue_treatment = 'adjustment_only')
  ),
  -- A recorded sale must name its source journal/transaction reference so the
  -- preview can prove the sale exists and avoid duplicate recognition.
  CONSTRAINT petroleum_tax_business_policies_recorded_reference_check CHECK (
    source_sale_recorded = FALSE
    OR (source_journal_reference IS NOT NULL AND length(BTRIM(source_journal_reference)) > 0)
  ),
  CONSTRAINT petroleum_tax_business_policies_no_conflict
    EXCLUDE USING GIST (
      business_id WITH =,
      component_id WITH =,
      product_id WITH =,
      daterange(effective_start_date, effective_end_date, '[]') WITH &&
    )
    WHERE (status = 'approved')
);

COMMENT ON TABLE public.petroleum_tax_business_policies IS
  'Tenant-scoped petroleum accounting policies: remittance arrangement where confirmed, and GL mappings into the business own chart of accounts (liability, supplier-cost/inventory treatment, recoverability, clearing/settlement, revenue/cost). Requires accountant approval (maker must differ from checker). No accounts are created automatically; no journals are posted.';

DROP TRIGGER IF EXISTS petroleum_tax_business_policies_updated_at ON public.petroleum_tax_business_policies;
CREATE TRIGGER petroleum_tax_business_policies_updated_at
  BEFORE UPDATE ON public.petroleum_tax_business_policies
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();

-- ----------------------------------------------------------------------------
-- 4) Row level security
-- ----------------------------------------------------------------------------

ALTER TABLE public.petroleum_tax_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_tax_liability_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_tax_business_policies ENABLE ROW LEVEL SECURITY;

-- Signed-in users see APPROVED configurations and SUPERSEDED history only;
-- drafts and pending reviews are platform-internal (service role reads all).
DROP POLICY IF EXISTS "Petroleum tax rules approved readers" ON public.petroleum_tax_rules;
CREATE POLICY "Petroleum tax rules approved readers"
  ON public.petroleum_tax_rules
  FOR SELECT
  USING (status IN ('approved', 'superseded'));

DROP POLICY IF EXISTS "Petroleum tax liability approved readers" ON public.petroleum_tax_liability_configs;
CREATE POLICY "Petroleum tax liability approved readers"
  ON public.petroleum_tax_liability_configs
  FOR SELECT
  USING (status IN ('approved', 'superseded'));

-- Tenant policies: business members read their own business's policies
-- (all statuses — the business owns its drafts).
DROP POLICY IF EXISTS "Petroleum tax business policy readers" ON public.petroleum_tax_business_policies;
CREATE POLICY "Petroleum tax business policy readers"
  ON public.petroleum_tax_business_policies
  FOR SELECT
  USING (public.finza_user_can_access_business(petroleum_tax_business_policies.business_id));

-- No write policies anywhere: every write flows through the atomic
-- service-role RPCs below, which validate actors, references, dates and
-- conflicts inside one transaction.

REVOKE ALL ON TABLE public.petroleum_tax_rules FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_tax_rules TO authenticated;

REVOKE ALL ON TABLE public.petroleum_tax_liability_configs FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_tax_liability_configs TO authenticated;

REVOKE ALL ON TABLE public.petroleum_tax_business_policies FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_tax_business_policies TO authenticated;

-- ----------------------------------------------------------------------------
-- 5) Shared actor validation (583-style, tenant-scoped)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.petroleum_policy_actor_role(
  p_business_id UUID,
  p_user_id UUID
)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_owner UUID;
  v_role TEXT;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: user is required';
  END IF;

  SELECT b.owner_id INTO v_owner
  FROM public.businesses b
  WHERE b.id = p_business_id AND b.archived_at IS NULL;

  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_BUSINESS_NOT_FOUND: business not found or archived';
  END IF;

  IF v_owner = p_user_id THEN
    RETURN 'owner';
  END IF;

  SELECT bu.role INTO v_role
  FROM public.business_users bu
  WHERE bu.business_id = p_business_id
    AND bu.user_id = p_user_id
    AND bu.role IN ('admin', 'accountant')
  LIMIT 1;

  RETURN v_role; -- 'admin' | 'accountant' | NULL
END;
$$;

REVOKE ALL ON FUNCTION public.petroleum_policy_actor_role(UUID, UUID) FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 6) Rule lifecycle RPCs (atomic, service-role only)
-- ----------------------------------------------------------------------------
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
  p_performed_by UUID DEFAULT NULL
)
RETURNS TABLE (
  id UUID, component_id UUID, product_id UUID, source_id UUID,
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
BEGIN
  IF p_performed_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: platform administrator is required';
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
    IF v_underlying.status <> 'approved' OR v_underlying.override_of_rule_id IS NOT NULL THEN
      RAISE EXCEPTION 'PETROLEUM_OVERRIDE_INVALID: overrides must reference an approved base statutory rule';
    END IF;
    -- Overrides must sit inside the underlying rule's effective period.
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

  -- References must resolve to the Stage 02 catalogue.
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
    WHERE r.component_id = p_component_id AND r.product_id = p_product_id;

    INSERT INTO public.petroleum_tax_rules (
      component_id, product_id, source_id, pricing_window_id, version,
      calculation_basis, basis_unit, rate_percent, fixed_amount, percentage_base,
      rounding_scale, rounding_method,
      currency_code, effective_start_date, effective_end_date, override_of_rule_id, override_kind,
      legal_confirmation_required, accounting_review_required, created_by
    ) VALUES (
      p_component_id, p_product_id, p_source_id, p_pricing_window_id, v_version,
      p_calculation_basis, p_basis_unit, p_rate_percent, p_fixed_amount, p_percentage_base,
      p_rounding_scale, p_rounding_method,
      COALESCE(NULLIF(UPPER(BTRIM(p_currency_code)), ''), 'GHS'),
      p_effective_start_date, p_effective_end_date, p_override_of_rule_id, p_override_kind,
      p_legal_confirmation_required, p_accounting_review_required, p_performed_by
    );
  ELSE
    -- Only DRAFT rules are editable; scope (component/product/version) is
    -- immutable. Approved and superseded rules are immutable.
    SELECT * INTO v_rule FROM public.petroleum_tax_rules r
      WHERE r.id = p_rule_id FOR UPDATE;
    IF v_rule.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_NOT_FOUND: rule not found';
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
      WHERE r.id = COALESCE(p_rule_id, (SELECT curr.id FROM public.petroleum_tax_rules curr
          WHERE curr.component_id = p_component_id AND curr.product_id = p_product_id
            AND curr.version = v_version))
        AND r.status = 'draft';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_STATUS_INVALID: only drafts can be submitted for review';
    END IF;
  END IF;

  RETURN QUERY SELECT
    r.id, r.component_id, r.product_id, r.source_id, r.pricing_window_id,
    r.version, r.calculation_basis, r.basis_unit, r.rate_percent, r.fixed_amount,
    r.percentage_base, r.rounding_scale, r.rounding_method,
    r.currency_code, r.effective_start_date, r.effective_end_date,
    r.override_of_rule_id, r.override_kind,
    r.legal_confirmation_required, r.accounting_review_required,
    r.status, r.created_by, r.submitted_by
  FROM public.petroleum_tax_rules r
  WHERE r.id = COALESCE(p_rule_id, (SELECT curr.id FROM public.petroleum_tax_rules curr
      WHERE curr.component_id = p_component_id AND curr.product_id = p_product_id
        AND curr.version = v_version));
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_petroleum_tax_rule(
  p_rule_id UUID DEFAULT NULL,
  p_approved_by UUID DEFAULT NULL,
  p_supersedes_rule_id UUID DEFAULT NULL
)
RETURNS TABLE (
  id UUID, component_id UUID, product_id UUID, version INTEGER,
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
BEGIN
  IF p_approved_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: platform administrator is required';
  END IF;

  SELECT * INTO v_rule FROM public.petroleum_tax_rules r
    WHERE r.id = p_rule_id FOR UPDATE;

  IF v_rule.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_NOT_FOUND: rule not found';
  END IF;
  IF v_rule.status <> 'pending_review' THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_STATUS_INVALID: only pending_review rules can be approved (status: %)', v_rule.status;
  END IF;

  -- Maker/checker separation: the approver must differ from the maker.
  IF v_rule.created_by = p_approved_by OR v_rule.submitted_by = p_approved_by THEN
    RAISE EXCEPTION 'PETROLEUM_SELF_APPROVAL_NOT_ALLOWED: the approver must differ from the maker';
  END IF;

  -- Required confirmations.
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
  -- Overlap conflicts (approved base rules / approved overrides of the same
  -- underlying rule) raise exclusion_violation here and roll back the whole
  -- transaction, including any supersession above.

  RETURN QUERY SELECT
    r.id, r.component_id, r.product_id, r.version, r.status,
    r.approved_by, r.approved_at, p_supersedes_rule_id
  FROM public.petroleum_tax_rules r
  WHERE r.id = v_rule.id;
END;
$$;

-- ----------------------------------------------------------------------------
-- 7) Liability config lifecycle RPCs (atomic, service-role only)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.upsert_petroleum_tax_liability_config(
  p_config_id UUID DEFAULT NULL,
  p_component_id UUID DEFAULT NULL,
  p_product_id UUID DEFAULT NULL,
  p_source_id UUID DEFAULT NULL,
  p_effective_start_date DATE DEFAULT NULL,
  p_effective_end_date DATE DEFAULT NULL,
  p_liable_party TEXT DEFAULT NULL,
  p_collecting_party TEXT DEFAULT NULL,
  p_remitting_party TEXT DEFAULT NULL,
  p_payee_authority TEXT DEFAULT NULL,
  p_tax_point TEXT DEFAULT NULL,
  p_legal_position TEXT DEFAULT 'legal_confirmation_required',
  p_notes TEXT DEFAULT NULL,
  p_submit_for_review BOOLEAN DEFAULT FALSE,
  p_performed_by UUID DEFAULT NULL
)
RETURNS TABLE (
  id UUID, component_id UUID, product_id UUID, source_id UUID, version INTEGER,
  effective_start_date DATE, effective_end_date DATE,
  liable_party TEXT, collecting_party TEXT, remitting_party TEXT,
  payee_authority TEXT, tax_point TEXT, legal_position TEXT,
  status TEXT, created_by UUID, submitted_by UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_config RECORD;
  v_version INTEGER;
BEGIN
  IF p_performed_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: platform administrator is required';
  END IF;

  IF p_effective_start_date IS NULL OR p_effective_end_date IS NULL
     OR p_effective_end_date < p_effective_start_date THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_DATES_INVALID: effective_end_date must be on or after effective_start_date';
  END IF;

  IF p_liable_party NOT IN ('omc', 'bidec', 'marketer', 'dealer', 'importer', 'other') THEN
    RAISE EXCEPTION 'PETROLEUM_PARTY_INVALID: liable_party is not a supported party';
  END IF;
  IF p_collecting_party IS NOT NULL
     AND p_collecting_party NOT IN ('omc', 'bidec', 'marketer', 'dealer', 'importer', 'other') THEN
    RAISE EXCEPTION 'PETROLEUM_PARTY_INVALID: collecting_party is not a supported party';
  END IF;
  IF p_remitting_party IS NOT NULL
     AND p_remitting_party NOT IN ('omc', 'bidec', 'marketer', 'dealer', 'importer', 'other') THEN
    RAISE EXCEPTION 'PETROLEUM_PARTY_INVALID: remitting_party is not a supported party';
  END IF;
  IF p_payee_authority IS NULL OR length(BTRIM(p_payee_authority)) NOT BETWEEN 1 AND 120 THEN
    RAISE EXCEPTION 'PETROLEUM_PARTY_INVALID: payee_authority is required (1-120 characters)';
  END IF;
  IF p_tax_point NOT IN ('importation', 'ex_factory', 'first_sale', 'bulk_sale', 'retail_sale', 'other') THEN
    RAISE EXCEPTION 'PETROLEUM_PARTY_INVALID: tax_point is not supported';
  END IF;
  IF p_legal_position NOT IN ('confirmed', 'legal_confirmation_required') THEN
    RAISE EXCEPTION 'PETROLEUM_PARTY_INVALID: legal_position must be confirmed or legal_confirmation_required';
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

  IF p_config_id IS NULL THEN
    SELECT COALESCE(MAX(c.version), 0) + 1 INTO v_version
    FROM public.petroleum_tax_liability_configs c
    WHERE c.component_id = p_component_id AND c.product_id = p_product_id;

    INSERT INTO public.petroleum_tax_liability_configs (
      component_id, product_id, source_id, version,
      effective_start_date, effective_end_date,
      liable_party, collecting_party, remitting_party, payee_authority,
      tax_point, legal_position, notes, created_by
    ) VALUES (
      p_component_id, p_product_id, p_source_id, v_version,
      p_effective_start_date, p_effective_end_date,
      p_liable_party, p_collecting_party, p_remitting_party, BTRIM(p_payee_authority),
      p_tax_point, p_legal_position, NULLIF(BTRIM(COALESCE(p_notes, '')), ''), p_performed_by
    );
  ELSE
    SELECT * INTO v_config FROM public.petroleum_tax_liability_configs c
      WHERE c.id = p_config_id FOR UPDATE;
    IF v_config.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_CONFIG_NOT_FOUND: liability config not found';
    END IF;
    IF v_config.status <> 'draft' THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_IMMUTABLE: only draft liability configs can be edited (status: %)', v_config.status;
    END IF;
    IF v_config.component_id <> p_component_id OR v_config.product_id <> p_product_id THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_SCOPE_IMMUTABLE: component and product cannot change; create a new version';
    END IF;

    UPDATE public.petroleum_tax_liability_configs c
      SET source_id = p_source_id,
          effective_start_date = p_effective_start_date,
          effective_end_date = p_effective_end_date,
          liable_party = p_liable_party,
          collecting_party = p_collecting_party,
          remitting_party = p_remitting_party,
          payee_authority = BTRIM(p_payee_authority),
          tax_point = p_tax_point,
          legal_position = p_legal_position,
          notes = NULLIF(BTRIM(COALESCE(p_notes, '')), '')
      WHERE c.id = p_config_id;
  END IF;

  IF p_submit_for_review THEN
    UPDATE public.petroleum_tax_liability_configs c
      SET status = 'pending_review',
          submitted_by = p_performed_by,
          submitted_at = NOW()
      WHERE c.id = COALESCE(p_config_id, (SELECT curr.id FROM public.petroleum_tax_liability_configs curr
          WHERE curr.component_id = p_component_id AND curr.product_id = p_product_id
            AND curr.version = v_version))
        AND c.status = 'draft';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_STATUS_INVALID: only drafts can be submitted for review';
    END IF;
  END IF;

  RETURN QUERY SELECT
    c.id, c.component_id, c.product_id, c.source_id, c.version,
    c.effective_start_date, c.effective_end_date,
    c.liable_party, c.collecting_party, c.remitting_party,
    c.payee_authority, c.tax_point, c.legal_position,
    c.status, c.created_by, c.submitted_by
  FROM public.petroleum_tax_liability_configs c
  WHERE c.id = COALESCE(p_config_id, (SELECT curr.id FROM public.petroleum_tax_liability_configs curr
      WHERE curr.component_id = p_component_id AND curr.product_id = p_product_id
        AND curr.version = v_version));
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_petroleum_tax_liability_config(
  p_config_id UUID DEFAULT NULL,
  p_approved_by UUID DEFAULT NULL,
  p_supersedes_config_id UUID DEFAULT NULL
)
RETURNS TABLE (
  id UUID, component_id UUID, product_id UUID, version INTEGER,
  status TEXT, approved_by UUID, approved_at TIMESTAMPTZ,
  superseded_config_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_config RECORD;
  v_target RECORD;
BEGIN
  IF p_approved_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: platform administrator is required';
  END IF;

  SELECT * INTO v_config FROM public.petroleum_tax_liability_configs c
    WHERE c.id = p_config_id FOR UPDATE;

  IF v_config.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_CONFIG_NOT_FOUND: liability config not found';
  END IF;
  IF v_config.status <> 'pending_review' THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_STATUS_INVALID: only pending_review liability configs can be approved (status: %)', v_config.status;
  END IF;

  IF v_config.created_by = p_approved_by OR v_config.submitted_by = p_approved_by THEN
    RAISE EXCEPTION 'PETROLEUM_SELF_APPROVAL_NOT_ALLOWED: the approver must differ from the maker';
  END IF;

  -- Unconfirmed legal positions (e.g. Customs Act 1179) can never be approved.
  IF v_config.legal_position <> 'confirmed' THEN
    RAISE EXCEPTION 'PETROLEUM_LEGAL_CONFIRMATION_REQUIRED: the legal position requires confirmation before approval';
  END IF;

  IF p_supersedes_config_id IS NOT NULL THEN
    SELECT * INTO v_target FROM public.petroleum_tax_liability_configs c
      WHERE c.id = p_supersedes_config_id FOR UPDATE;
    IF v_target.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: supersedes_config_id does not reference a recorded config';
    END IF;
    IF v_target.status <> 'approved' THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_STATUS_INVALID: only approved configs can be superseded (status: %)', v_target.status;
    END IF;
    IF v_target.component_id <> v_config.component_id OR v_target.product_id <> v_config.product_id THEN
      RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: superseded config must share the component and product scope';
    END IF;

    UPDATE public.petroleum_tax_liability_configs c
      SET status = 'superseded',
          superseded_by_config_id = v_config.id,
          superseded_at = NOW()
      WHERE c.id = v_target.id;
  END IF;

  UPDATE public.petroleum_tax_liability_configs c
    SET status = 'approved',
        approved_by = p_approved_by,
        approved_at = NOW()
    WHERE c.id = v_config.id;

  RETURN QUERY SELECT
    c.id, c.component_id, c.product_id, c.version, c.status,
    c.approved_by, c.approved_at, p_supersedes_config_id
  FROM public.petroleum_tax_liability_configs c
  WHERE c.id = v_config.id;
END;
$$;

-- ----------------------------------------------------------------------------
-- 8) Business policy lifecycle RPCs (atomic, tenant-actor validated,
--     service-role only)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.upsert_petroleum_tax_business_policy(
  p_policy_id UUID DEFAULT NULL,
  p_business_id UUID DEFAULT NULL,
  p_component_id UUID DEFAULT NULL,
  p_product_id UUID DEFAULT NULL,
  p_liability_config_id UUID DEFAULT NULL,
  p_remitting_arrangement TEXT DEFAULT NULL,
  p_liability_account_id UUID DEFAULT NULL,
  p_supplier_cost_treatment TEXT DEFAULT NULL,
  p_recoverable_classification TEXT DEFAULT NULL,
  p_clearing_account_id UUID DEFAULT NULL,
  p_revenue_cost_treatment TEXT DEFAULT NULL,
  p_source_sale_recorded BOOLEAN DEFAULT FALSE,
  p_revenue_treatment TEXT DEFAULT 'full_sale',
  p_sales_amount_basis TEXT DEFAULT 'tax_inclusive',
  p_revenue_account_id UUID DEFAULT NULL,
  p_adjustment_debit_account_id UUID DEFAULT NULL,
  p_source_journal_reference TEXT DEFAULT NULL,
  p_purchase_evidence_reference TEXT DEFAULT NULL,
  p_effective_start_date DATE DEFAULT NULL,
  p_effective_end_date DATE DEFAULT NULL,
  p_performed_by UUID DEFAULT NULL
)
RETURNS TABLE (
  id UUID, business_id UUID, component_id UUID, product_id UUID,
  version INTEGER, status TEXT, created_by UUID,
  liability_config_id UUID, remitting_arrangement TEXT,
  liability_account_id UUID, clearing_account_id UUID,
  source_sale_recorded BOOLEAN, revenue_treatment TEXT, sales_amount_basis TEXT,
  revenue_account_id UUID, adjustment_debit_account_id UUID,
  source_journal_reference TEXT, purchase_evidence_reference TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_policy RECORD;
  v_version INTEGER;
  v_actor TEXT;
  v_config RECORD;
BEGIN
  -- Only the business owner or an admin may draft policies (tenant isolation:
  -- the actor must belong to THIS business). NULL (non-member) is rejected.
  v_actor := public.petroleum_policy_actor_role(p_business_id, p_performed_by);
  IF v_actor IS NULL OR v_actor NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the business owner or an admin can maintain petroleum accounting policies';
  END IF;

  IF p_effective_start_date IS NULL OR p_effective_end_date IS NULL
     OR p_effective_end_date < p_effective_start_date THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_DATES_INVALID: effective_end_date must be on or after effective_start_date';
  END IF;

  IF p_remitting_arrangement IS NOT NULL
     AND p_remitting_arrangement NOT IN ('omc_remits', 'bidec_remits') THEN
    RAISE EXCEPTION 'PETROLEUM_PARTY_INVALID: remitting_arrangement must be omc_remits or bidec_remits';
  END IF;
  IF p_supplier_cost_treatment IS NOT NULL
     AND p_supplier_cost_treatment NOT IN ('expense', 'inventory_cost', 'capitalise', 'not_applicable') THEN
    RAISE EXCEPTION 'PETROLEUM_PARTY_INVALID: supplier_cost_treatment is not supported';
  END IF;
  IF p_recoverable_classification IS NOT NULL
     AND p_recoverable_classification NOT IN ('recoverable', 'non_recoverable', 'partially_recoverable', 'not_applicable') THEN
    RAISE EXCEPTION 'PETROLEUM_PARTY_INVALID: recoverable_classification is not supported';
  END IF;
  IF p_revenue_cost_treatment IS NOT NULL
     AND p_revenue_cost_treatment NOT IN ('revenue', 'cost', 'not_applicable') THEN
    RAISE EXCEPTION 'PETROLEUM_PARTY_INVALID: revenue_cost_treatment is not supported';
  END IF;

  -- Accounting-basis controls: recorded sales require adjustment-only
  -- treatment plus a source journal reference; unrecorded sales require the
  -- full-sale treatment. Mixing them would duplicate revenue or cash.
  IF p_source_sale_recorded IS NULL THEN
    p_source_sale_recorded := FALSE;
  END IF;
  IF p_revenue_treatment IS NULL OR p_revenue_treatment NOT IN ('full_sale', 'adjustment_only') THEN
    RAISE EXCEPTION 'PETROLEUM_POLICY_BASIS_INVALID: revenue_treatment must be full_sale or adjustment_only';
  END IF;
  IF (p_source_sale_recorded AND p_revenue_treatment <> 'adjustment_only')
     OR (NOT p_source_sale_recorded AND p_revenue_treatment <> 'full_sale') THEN
    RAISE EXCEPTION 'PETROLEUM_POLICY_BASIS_INVALID: a recorded source sale requires adjustment_only; an unrecorded sale requires full_sale';
  END IF;
  IF p_sales_amount_basis IS NULL OR p_sales_amount_basis NOT IN ('tax_inclusive', 'tax_exclusive') THEN
    RAISE EXCEPTION 'PETROLEUM_POLICY_BASIS_INVALID: sales_amount_basis must be tax_inclusive or tax_exclusive';
  END IF;
  IF p_source_sale_recorded AND (p_source_journal_reference IS NULL OR length(BTRIM(p_source_journal_reference)) = 0) THEN
    RAISE EXCEPTION 'PETROLEUM_POLICY_BASIS_INVALID: a recorded source sale requires a source_journal_reference to prevent duplicate recognition';
  END IF;
  IF p_source_journal_reference IS NOT NULL AND length(BTRIM(p_source_journal_reference)) > 200 THEN
    RAISE EXCEPTION 'PETROLEUM_POLICY_BASIS_INVALID: source_journal_reference must be at most 200 characters';
  END IF;
  IF p_purchase_evidence_reference IS NOT NULL AND length(BTRIM(p_purchase_evidence_reference)) > 200 THEN
    RAISE EXCEPTION 'PETROLEUM_POLICY_BASIS_INVALID: purchase_evidence_reference must be at most 200 characters';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.petroleum_price_components c WHERE c.id = p_component_id) THEN
    RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: component_id is not in the catalogue';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.petroleum_products pr WHERE pr.id = p_product_id) THEN
    RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: product_id is not in the catalogue';
  END IF;

  IF p_liability_config_id IS NOT NULL THEN
    SELECT * INTO v_config FROM public.petroleum_tax_liability_configs c
      WHERE c.id = p_liability_config_id;
    IF v_config.id IS NULL OR v_config.status <> 'approved' THEN
      RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: liability_config_id must reference an approved official liability configuration';
    END IF;
    IF v_config.component_id <> p_component_id OR v_config.product_id <> p_product_id THEN
      RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: liability config must match the policy component and product';
    END IF;
  END IF;

  -- GL mappings must point at THIS business's existing, non-deleted accounts.
  IF p_liability_account_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.accounts a
    WHERE a.id = p_liability_account_id
      AND a.business_id = p_business_id
      AND a.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_ACCOUNT_INVALID: liability_account_id is not an active account in this business chart of accounts';
  END IF;
  IF p_clearing_account_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.accounts a
    WHERE a.id = p_clearing_account_id
      AND a.business_id = p_business_id
      AND a.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_ACCOUNT_INVALID: clearing_account_id is not an active account in this business chart of accounts';
  END IF;
  IF p_revenue_account_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.accounts a
    WHERE a.id = p_revenue_account_id
      AND a.business_id = p_business_id
      AND a.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_ACCOUNT_INVALID: revenue_account_id is not an active account in this business chart of accounts';
  END IF;
  IF p_adjustment_debit_account_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.accounts a
    WHERE a.id = p_adjustment_debit_account_id
      AND a.business_id = p_business_id
      AND a.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_ACCOUNT_INVALID: adjustment_debit_account_id is not an active account in this business chart of accounts';
  END IF;

  IF p_policy_id IS NULL THEN
    SELECT COALESCE(MAX(po.version), 0) + 1 INTO v_version
    FROM public.petroleum_tax_business_policies po
    WHERE po.business_id = p_business_id
      AND po.component_id = p_component_id
      AND po.product_id = p_product_id;

    INSERT INTO public.petroleum_tax_business_policies (
      business_id, component_id, product_id, liability_config_id,
      remitting_arrangement, liability_account_id, supplier_cost_treatment,
      recoverable_classification, clearing_account_id, revenue_cost_treatment,
      source_sale_recorded, revenue_treatment, sales_amount_basis,
      revenue_account_id, adjustment_debit_account_id,
      source_journal_reference, purchase_evidence_reference,
      version, effective_start_date, effective_end_date, created_by
    ) VALUES (
      p_business_id, p_component_id, p_product_id, p_liability_config_id,
      p_remitting_arrangement, p_liability_account_id, p_supplier_cost_treatment,
      p_recoverable_classification, p_clearing_account_id, p_revenue_cost_treatment,
      p_source_sale_recorded, p_revenue_treatment, p_sales_amount_basis,
      p_revenue_account_id, p_adjustment_debit_account_id,
      NULLIF(BTRIM(COALESCE(p_source_journal_reference, '')), ''),
      NULLIF(BTRIM(COALESCE(p_purchase_evidence_reference, '')), ''),
      v_version, p_effective_start_date, p_effective_end_date, p_performed_by
    );
  ELSE
    SELECT * INTO v_policy FROM public.petroleum_tax_business_policies po
      WHERE po.id = p_policy_id AND po.business_id = p_business_id FOR UPDATE;
    IF v_policy.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_POLICY_NOT_FOUND: policy not found for this business';
    END IF;
    IF v_policy.status <> 'draft' THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_IMMUTABLE: only draft policies can be edited (status: %)', v_policy.status;
    END IF;
    IF v_policy.component_id <> p_component_id OR v_policy.product_id <> p_product_id THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_SCOPE_IMMUTABLE: component and product cannot change; create a new version';
    END IF;

    UPDATE public.petroleum_tax_business_policies po
      SET liability_config_id = p_liability_config_id,
          remitting_arrangement = p_remitting_arrangement,
          liability_account_id = p_liability_account_id,
          supplier_cost_treatment = p_supplier_cost_treatment,
          recoverable_classification = p_recoverable_classification,
          clearing_account_id = p_clearing_account_id,
          revenue_cost_treatment = p_revenue_cost_treatment,
          source_sale_recorded = p_source_sale_recorded,
          revenue_treatment = p_revenue_treatment,
          sales_amount_basis = p_sales_amount_basis,
          revenue_account_id = p_revenue_account_id,
          adjustment_debit_account_id = p_adjustment_debit_account_id,
          source_journal_reference = NULLIF(BTRIM(COALESCE(p_source_journal_reference, '')), ''),
          purchase_evidence_reference = NULLIF(BTRIM(COALESCE(p_purchase_evidence_reference, '')), ''),
          effective_start_date = p_effective_start_date,
          effective_end_date = p_effective_end_date
      WHERE po.id = p_policy_id;
  END IF;

  RETURN QUERY SELECT
    po.id, po.business_id, po.component_id, po.product_id,
    po.version, po.status, po.created_by,
    po.liability_config_id, po.remitting_arrangement,
    po.liability_account_id, po.clearing_account_id,
    po.source_sale_recorded, po.revenue_treatment, po.sales_amount_basis,
    po.revenue_account_id, po.adjustment_debit_account_id,
    po.source_journal_reference, po.purchase_evidence_reference
  FROM public.petroleum_tax_business_policies po
  WHERE po.id = COALESCE(p_policy_id, (SELECT curr.id FROM public.petroleum_tax_business_policies curr
      WHERE curr.business_id = p_business_id
        AND curr.component_id = p_component_id
        AND curr.product_id = p_product_id
        AND curr.version = v_version));
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_petroleum_tax_business_policy(
  p_policy_id UUID DEFAULT NULL,
  p_approved_by UUID DEFAULT NULL,
  p_supersedes_policy_id UUID DEFAULT NULL
)
RETURNS TABLE (
  id UUID, business_id UUID, component_id UUID, product_id UUID,
  version INTEGER, status TEXT, approved_by UUID, approved_at TIMESTAMPTZ,
  superseded_policy_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_policy RECORD;
  v_target RECORD;
  v_actor TEXT;
BEGIN
  -- Accountant approval: the approver must be the business owner or an
  -- accountant, and must differ from the policy's maker.
  SELECT * INTO v_policy FROM public.petroleum_tax_business_policies po
    WHERE po.id = p_policy_id FOR UPDATE;

  IF v_policy.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_POLICY_NOT_FOUND: policy not found';
  END IF;

  v_actor := public.petroleum_policy_actor_role(v_policy.business_id, p_approved_by);
  IF v_actor IS NULL OR v_actor NOT IN ('owner', 'accountant') THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: policy approval requires the business owner or an accountant';
  END IF;
  IF v_policy.status <> 'draft' THEN
    RAISE EXCEPTION 'PETROLEUM_RULE_STATUS_INVALID: only draft policies can be approved (status: %)', v_policy.status;
  END IF;
  IF v_policy.created_by = p_approved_by THEN
    RAISE EXCEPTION 'PETROLEUM_SELF_APPROVAL_NOT_ALLOWED: the approver must differ from the maker';
  END IF;
  -- Principal-versus-agent / supplier-dealer contract configurations require
  -- approval by a business accountant specifically (the owner alone is not
  -- sufficient for flagged policies).
  IF v_policy.principal_agent_review_required AND v_actor <> 'accountant' THEN
    RAISE EXCEPTION 'PETROLEUM_ACCOUNTING_REVIEW_REQUIRED: principal-versus-agent and supplier/dealer contract configurations require accountant approval';
  END IF;

  IF p_supersedes_policy_id IS NOT NULL THEN
    SELECT * INTO v_target FROM public.petroleum_tax_business_policies po
      WHERE po.id = p_supersedes_policy_id AND po.business_id = v_policy.business_id FOR UPDATE;
    IF v_target.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: supersedes_policy_id does not reference a policy of this business';
    END IF;
    IF v_target.status <> 'approved' THEN
      RAISE EXCEPTION 'PETROLEUM_RULE_STATUS_INVALID: only approved policies can be superseded (status: %)', v_target.status;
    END IF;
    IF v_target.component_id <> v_policy.component_id OR v_target.product_id <> v_policy.product_id THEN
      RAISE EXCEPTION 'PETROLEUM_REFERENCE_INVALID: superseded policy must share the component and product scope';
    END IF;

    UPDATE public.petroleum_tax_business_policies po
      SET status = 'superseded',
          superseded_by_policy_id = v_policy.id,
          superseded_at = NOW()
      WHERE po.id = v_target.id;
  END IF;

  UPDATE public.petroleum_tax_business_policies po
    SET status = 'approved',
        approved_by = p_approved_by,
        approved_at = NOW()
    WHERE po.id = v_policy.id;

  RETURN QUERY SELECT
    po.id, po.business_id, po.component_id, po.product_id,
    po.version, po.status, po.approved_by, po.approved_at,
    p_supersedes_policy_id
  FROM public.petroleum_tax_business_policies po
  WHERE po.id = v_policy.id;
END;
$$;

-- ----------------------------------------------------------------------------
-- 9) Function privileges: service role only
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.petroleum_policy_actor_role(UUID, UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.upsert_petroleum_tax_rule_draft(UUID, UUID, UUID, UUID, UUID, TEXT, TEXT, NUMERIC, NUMERIC, TEXT, SMALLINT, TEXT, TEXT, DATE, DATE, UUID, TEXT, BOOLEAN, BOOLEAN, BOOLEAN, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.approve_petroleum_tax_rule(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.upsert_petroleum_tax_liability_config(UUID, UUID, UUID, UUID, DATE, DATE, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.approve_petroleum_tax_liability_config(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.upsert_petroleum_tax_business_policy(UUID, UUID, UUID, UUID, UUID, TEXT, UUID, TEXT, TEXT, UUID, TEXT, BOOLEAN, TEXT, TEXT, UUID, UUID, TEXT, TEXT, DATE, DATE, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.approve_petroleum_tax_business_policy(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.upsert_petroleum_tax_rule_draft(UUID, UUID, UUID, UUID, UUID, TEXT, TEXT, NUMERIC, NUMERIC, TEXT, SMALLINT, TEXT, TEXT, DATE, DATE, UUID, TEXT, BOOLEAN, BOOLEAN, BOOLEAN, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.approve_petroleum_tax_rule(UUID, UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.upsert_petroleum_tax_liability_config(UUID, UUID, UUID, UUID, DATE, DATE, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.approve_petroleum_tax_liability_config(UUID, UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.upsert_petroleum_tax_business_policy(UUID, UUID, UUID, UUID, UUID, TEXT, UUID, TEXT, TEXT, UUID, TEXT, BOOLEAN, TEXT, TEXT, UUID, UUID, TEXT, TEXT, DATE, DATE, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.approve_petroleum_tax_business_policy(UUID, UUID, UUID) TO service_role;
