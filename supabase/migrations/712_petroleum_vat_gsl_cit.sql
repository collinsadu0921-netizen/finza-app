-- ============================================================================
-- Migration 712: Petroleum Stage 08 — VAT, GSL & CIT integration
-- ============================================================================
-- Scope: Service/Professional Petroleum Tax module only.
--
-- Adds configuration-driven petroleum VAT classification, explicit source-level
-- input-tax attribution and turnover apportionment, plus GSL workpapers based on
-- verified general-ledger profit. No tax engine, journal posting, return filing
-- or CIT calculator is added here. Existing VAT/NHIL/GETFund and CIT systems
-- remain the source of truth and are reused.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) VAT product classification (tenant-approved, effective-dated)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_vat_product_classifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES public.petroleum_products(id),
  vat_treatment TEXT NOT NULL CHECK (vat_treatment IN (
    'standard', 'zero_rated', 'exempt', 'out_of_scope'
  )),
  legal_reference TEXT NOT NULL
    CHECK (length(BTRIM(legal_reference)) BETWEEN 1 AND 200),
  version INTEGER NOT NULL CHECK (version >= 1),
  effective_start_date DATE NOT NULL,
  effective_end_date DATE NOT NULL CHECK (effective_end_date >= effective_start_date),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'superseded')),
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_by UUID REFERENCES auth.users(id),
  approved_at TIMESTAMPTZ,
  superseded_by_classification_id UUID
    REFERENCES public.petroleum_vat_product_classifications(id)
    DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT petroleum_vat_product_classifications_scope_key
    UNIQUE (business_id, product_id, version),
  CONSTRAINT petroleum_vat_product_classifications_no_overlap
    EXCLUDE USING GIST (
      business_id WITH =,
      product_id WITH =,
      daterange(effective_start_date, effective_end_date, '[]') WITH &&
    )
    WHERE (status = 'approved')
);

COMMENT ON TABLE public.petroleum_vat_product_classifications IS
  'Tenant-approved, effective-dated VAT classification per petroleum product. Classification only: no rate or tax amount is hardcoded. Requires maker-checker approval and an official/legal reference.';

DROP TRIGGER IF EXISTS petroleum_vat_product_classifications_updated_at
  ON public.petroleum_vat_product_classifications;
CREATE TRIGGER petroleum_vat_product_classifications_updated_at
  BEFORE UPDATE ON public.petroleum_vat_product_classifications
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- Per-batch duplicate-recognition control: a batch already invoiced in Finza
-- must not be counted again in the petroleum VAT base.
CREATE TABLE IF NOT EXISTS public.petroleum_vat_supply_overrides (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  batch_id UUID NOT NULL REFERENCES public.petroleum_sales_batches(id) ON DELETE CASCADE,
  already_recognized BOOLEAN NOT NULL DEFAULT FALSE,
  recognized_reference TEXT
    CHECK (recognized_reference IS NULL OR length(BTRIM(recognized_reference)) BETWEEN 1 AND 200),
  evidence_reference TEXT
    CHECK (evidence_reference IS NULL OR length(BTRIM(evidence_reference)) BETWEEN 1 AND 200),
  note TEXT,
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_vat_supply_overrides_batch_key UNIQUE (batch_id),
  CONSTRAINT petroleum_vat_supply_overrides_evidence_check CHECK (
    already_recognized = FALSE
    OR (recognized_reference IS NOT NULL AND evidence_reference IS NOT NULL)
  )
);

COMMENT ON TABLE public.petroleum_vat_supply_overrides IS
  'Reviewer-confirmed per-batch VAT recognition override. Prevents imported OMC batches from duplicating VAT already recognised through Finza invoices/returns.';

DROP TRIGGER IF EXISTS petroleum_vat_supply_overrides_updated_at
  ON public.petroleum_vat_supply_overrides;
CREATE TRIGGER petroleum_vat_supply_overrides_updated_at
  BEFORE UPDATE ON public.petroleum_vat_supply_overrides
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ----------------------------------------------------------------------------
-- 2) Explicit input-tax attribution (no inference from supplier/industry)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_vat_input_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  period_start_date DATE NOT NULL,
  period_end_date DATE NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('bill', 'expense', 'journal', 'other')),
  source_id UUID,
  source_reference TEXT NOT NULL
    CHECK (length(BTRIM(source_reference)) BETWEEN 1 AND 200),
  counterparty TEXT
    CHECK (counterparty IS NULL OR length(BTRIM(counterparty)) BETWEEN 1 AND 200),
  vat_amount NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (vat_amount >= 0),
  nhil_amount NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (nhil_amount >= 0),
  getfund_amount NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (getfund_amount >= 0),
  covid_amount NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (covid_amount >= 0),
  attribution TEXT NOT NULL CHECK (attribution IN ('direct_taxable', 'direct_exempt', 'common')),
  evidence_reference TEXT NOT NULL
    CHECK (length(BTRIM(evidence_reference)) BETWEEN 1 AND 200),
  notes TEXT,
  version INTEGER NOT NULL CHECK (version >= 1),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded')),
  supersedes_allocation_id UUID
    REFERENCES public.petroleum_vat_input_allocations(id)
    DEFERRABLE INITIALLY DEFERRED,
  superseded_by_allocation_id UUID
    REFERENCES public.petroleum_vat_input_allocations(id)
    DEFERRABLE INITIALLY DEFERRED,
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_vat_input_allocations_period_check
    CHECK (period_end_date >= period_start_date),
  CONSTRAINT petroleum_vat_input_allocations_amount_check
    CHECK (vat_amount + nhil_amount + getfund_amount + covid_amount > 0),
  CONSTRAINT petroleum_vat_input_allocations_source_key
    UNIQUE (business_id, period_start_date, period_end_date, source_reference, version)
);

COMMENT ON TABLE public.petroleum_vat_input_allocations IS
  'Explicit source-level input VAT/NHIL/GETFund/COVID attribution. Every record names its source and evidence; nothing is inferred from supplier names, industry or fuel-sales summaries. Historical rows are superseded, never rewritten.';

CREATE INDEX IF NOT EXISTS petroleum_vat_input_allocations_period_idx
  ON public.petroleum_vat_input_allocations (business_id, period_start_date, period_end_date)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS public.petroleum_vat_turnover_bases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  period_start_date DATE NOT NULL,
  period_end_date DATE NOT NULL,
  taxable_turnover NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (taxable_turnover >= 0),
  exempt_turnover NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (exempt_turnover >= 0),
  currency_code TEXT NOT NULL DEFAULT 'GHS' CHECK (currency_code ~ '^[A-Z]{3}$'),
  source_reference TEXT NOT NULL
    CHECK (length(BTRIM(source_reference)) BETWEEN 1 AND 200),
  evidence_reference TEXT NOT NULL
    CHECK (length(BTRIM(evidence_reference)) BETWEEN 1 AND 200),
  version INTEGER NOT NULL CHECK (version >= 1),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded')),
  supersedes_turnover_id UUID
    REFERENCES public.petroleum_vat_turnover_bases(id)
    DEFERRABLE INITIALLY DEFERRED,
  superseded_by_turnover_id UUID
    REFERENCES public.petroleum_vat_turnover_bases(id)
    DEFERRABLE INITIALLY DEFERRED,
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_vat_turnover_bases_period_check
    CHECK (period_end_date >= period_start_date),
  CONSTRAINT petroleum_vat_turnover_bases_key
    UNIQUE (business_id, period_start_date, period_end_date, version)
);

COMMENT ON TABLE public.petroleum_vat_turnover_bases IS
  'Approved monthly taxable/exempt turnover bases used for common input-tax apportionment. Each basis requires a source and evidence reference.';

CREATE TABLE IF NOT EXISTS public.petroleum_vat_apportionment_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  method TEXT NOT NULL DEFAULT 'turnover_ratio' CHECK (method = 'turnover_ratio'),
  rounding_scale SMALLINT NOT NULL DEFAULT 2 CHECK (rounding_scale BETWEEN 0 AND 6),
  rounding_method TEXT NOT NULL DEFAULT 'half_up' CHECK (rounding_method = 'half_up'),
  full_recovery_threshold_percent NUMERIC(7,4)
    CHECK (full_recovery_threshold_percent IS NULL
      OR full_recovery_threshold_percent BETWEEN 0 AND 100),
  no_recovery_threshold_percent NUMERIC(7,4)
    CHECK (no_recovery_threshold_percent IS NULL
      OR no_recovery_threshold_percent BETWEEN 0 AND 100),
  common_input_de_minimis NUMERIC(18,2) NOT NULL DEFAULT 0
    CHECK (common_input_de_minimis >= 0),
  official_source_reference TEXT NOT NULL
    CHECK (length(BTRIM(official_source_reference)) BETWEEN 1 AND 300),
  version INTEGER NOT NULL CHECK (version >= 1),
  effective_start_date DATE NOT NULL,
  effective_end_date DATE NOT NULL CHECK (effective_end_date >= effective_start_date),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'superseded')),
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_by UUID REFERENCES auth.users(id),
  approved_at TIMESTAMPTZ,
  superseded_by_config_id UUID
    REFERENCES public.petroleum_vat_apportionment_configs(id)
    DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT petroleum_vat_apportionment_configs_key
    UNIQUE (business_id, version),
  CONSTRAINT petroleum_vat_apportionment_configs_thresholds_check CHECK (
    full_recovery_threshold_percent IS NULL
    OR no_recovery_threshold_percent IS NULL
    OR full_recovery_threshold_percent >= no_recovery_threshold_percent
  ),
  CONSTRAINT petroleum_vat_apportionment_configs_no_overlap
    EXCLUDE USING GIST (
      business_id WITH =,
      daterange(effective_start_date, effective_end_date, '[]') WITH &&
    )
    WHERE (status = 'approved')
);

COMMENT ON TABLE public.petroleum_vat_apportionment_configs IS
  'Approved, effective-dated apportionment method/threshold/rounding configuration with an official-source reference. No statutory threshold or rate is hardcoded.';

DROP TRIGGER IF EXISTS petroleum_vat_apportionment_configs_updated_at
  ON public.petroleum_vat_apportionment_configs;
CREATE TRIGGER petroleum_vat_apportionment_configs_updated_at
  BEFORE UPDATE ON public.petroleum_vat_apportionment_configs
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ----------------------------------------------------------------------------
-- 3) VAT workpapers (reviewable snapshots; never posted automatically)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_vat_workpapers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  period_start_date DATE NOT NULL,
  period_end_date DATE NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'incomplete', 'approved', 'superseded')),
  config_id UUID NOT NULL REFERENCES public.petroleum_vat_apportionment_configs(id),
  config_version INTEGER NOT NULL,
  taxable_petroleum_supplies NUMERIC(18,2) NOT NULL DEFAULT 0,
  exempt_petroleum_supplies NUMERIC(18,2) NOT NULL DEFAULT 0,
  zero_rated_petroleum_supplies NUMERIC(18,2) NOT NULL DEFAULT 0,
  out_of_scope_petroleum_supplies NUMERIC(18,2) NOT NULL DEFAULT 0,
  already_recognized_supplies NUMERIC(18,2) NOT NULL DEFAULT 0,
  taxable_turnover NUMERIC(18,2) NOT NULL DEFAULT 0,
  exempt_turnover NUMERIC(18,2) NOT NULL DEFAULT 0,
  taxable_ratio_percent NUMERIC(9,4),
  direct_taxable_input_tax NUMERIC(18,2) NOT NULL DEFAULT 0,
  direct_exempt_input_tax NUMERIC(18,2) NOT NULL DEFAULT 0,
  common_input_tax NUMERIC(18,2) NOT NULL DEFAULT 0,
  recoverable_input_tax NUMERIC(18,2) NOT NULL DEFAULT 0,
  non_deductible_input_tax NUMERIC(18,2) NOT NULL DEFAULT 0,
  recoverable_vat NUMERIC(18,2) NOT NULL DEFAULT 0,
  recoverable_nhil NUMERIC(18,2) NOT NULL DEFAULT 0,
  recoverable_getfund NUMERIC(18,2) NOT NULL DEFAULT 0,
  recoverable_covid NUMERIC(18,2) NOT NULL DEFAULT 0,
  non_deductible_vat NUMERIC(18,2) NOT NULL DEFAULT 0,
  non_deductible_nhil NUMERIC(18,2) NOT NULL DEFAULT 0,
  non_deductible_getfund NUMERIC(18,2) NOT NULL DEFAULT 0,
  non_deductible_covid NUMERIC(18,2) NOT NULL DEFAULT 0,
  existing_vat_output_tax NUMERIC(18,2) NOT NULL DEFAULT 0,
  existing_vat_input_tax NUMERIC(18,2) NOT NULL DEFAULT 0,
  unclassified_input_tax NUMERIC(18,2) NOT NULL DEFAULT 0,
  -- Component-level reconciliation to actual input-tax source documents
  -- (bills/expenses). Payments, settlements and reversals are reported in
  -- excluded_input_tax, never treated as recoverable input tax.
  source_input_vat NUMERIC(18,2) NOT NULL DEFAULT 0,
  source_input_nhil NUMERIC(18,2) NOT NULL DEFAULT 0,
  source_input_getfund NUMERIC(18,2) NOT NULL DEFAULT 0,
  source_input_covid NUMERIC(18,2) NOT NULL DEFAULT 0,
  excluded_input_tax NUMERIC(18,2) NOT NULL DEFAULT 0,
  input_difference_vat NUMERIC(18,2) NOT NULL DEFAULT 0,
  input_difference_nhil NUMERIC(18,2) NOT NULL DEFAULT 0,
  input_difference_getfund NUMERIC(18,2) NOT NULL DEFAULT 0,
  input_difference_covid NUMERIC(18,2) NOT NULL DEFAULT 0,
  -- Taxable petroleum supplies may only be approved once the corresponding
  -- output tax is confirmed in the existing VAT ledger with evidence.
  taxable_output_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
  taxable_output_reference TEXT
    CHECK (taxable_output_reference IS NULL
      OR length(BTRIM(taxable_output_reference)) BETWEEN 1 AND 200),
  taxable_output_evidence_reference TEXT
    CHECK (taxable_output_evidence_reference IS NULL
      OR length(BTRIM(taxable_output_evidence_reference)) BETWEEN 1 AND 200),
  taxable_output_confirmed_by UUID REFERENCES auth.users(id),
  taxable_output_confirmed_at TIMESTAMPTZ,
  -- Hash of every Stage 08 and ledger source used to build the workpaper.
  -- Revalidated on approval and return reconciliation so stale figures can
  -- never appear current.
  source_fingerprint TEXT NOT NULL,
  snapshot JSONB NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  missing_info JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(missing_info) = 'array'),
  calculation_hash TEXT NOT NULL,
  prepared_by UUID NOT NULL REFERENCES auth.users(id),
  prepared_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_by UUID REFERENCES auth.users(id),
  approved_at TIMESTAMPTZ,
  supersedes_workpaper_id UUID
    REFERENCES public.petroleum_vat_workpapers(id)
    DEFERRABLE INITIALLY DEFERRED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_vat_workpapers_period_check
    CHECK (period_end_date >= period_start_date),
  CONSTRAINT petroleum_vat_workpapers_output_confirmation_check CHECK (
    taxable_output_confirmed = FALSE
    OR (taxable_output_reference IS NOT NULL
        AND taxable_output_evidence_reference IS NOT NULL)
  ),
  CONSTRAINT petroleum_vat_workpapers_key
    UNIQUE (business_id, period_start_date, period_end_date, version)
);

COMMENT ON TABLE public.petroleum_vat_workpapers IS
  'Period VAT workpaper: separate petroleum taxable/exempt/zero-rated bases, explicit input-tax attribution, statutory-config apportionment and reconciliation to the existing VAT ledger. Reviewable and versioned; never posts journals or files returns.';

CREATE INDEX IF NOT EXISTS petroleum_vat_workpapers_period_idx
  ON public.petroleum_vat_workpapers (business_id, period_start_date DESC, version DESC);

-- ----------------------------------------------------------------------------
-- 4) GSL configuration, payments and workpapers
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_gsl_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  levy_code TEXT NOT NULL
    CHECK (levy_code ~ '^[A-Z0-9][A-Z0-9_-]{1,31}$'),
  label TEXT NOT NULL CHECK (length(BTRIM(label)) BETWEEN 1 AND 120),
  -- Act 1095 applies the levy to profit before tax for the categories in its
  -- Schedule. Oil Marketing Companies are Category A; the levy is not an
  -- allowable CIT deduction. The rate itself remains approved configuration.
  basis TEXT NOT NULL DEFAULT 'accounting_profit'
    CHECK (basis = 'accounting_profit'),
  rate_percent NUMERIC(9,4) NOT NULL CHECK (rate_percent > 0 AND rate_percent <= 100),
  category TEXT NOT NULL DEFAULT 'A' CHECK (BTRIM(category) = 'A'),
  frequency TEXT NOT NULL CHECK (frequency IN ('quarterly', 'annual', 'both')),
  rounding_scale SMALLINT NOT NULL DEFAULT 2 CHECK (rounding_scale BETWEEN 0 AND 6),
  rounding_method TEXT NOT NULL DEFAULT 'half_up' CHECK (rounding_method = 'half_up'),
  official_source_reference TEXT NOT NULL
    CHECK (length(BTRIM(official_source_reference)) BETWEEN 1 AND 300),
  cit_deductible BOOLEAN NOT NULL DEFAULT FALSE CHECK (cit_deductible = FALSE),
  version INTEGER NOT NULL CHECK (version >= 1),
  effective_start_date DATE NOT NULL,
  effective_end_date DATE NOT NULL CHECK (effective_end_date >= effective_start_date),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'superseded')),
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_by UUID REFERENCES auth.users(id),
  approved_at TIMESTAMPTZ,
  superseded_by_config_id UUID
    REFERENCES public.petroleum_gsl_configs(id)
    DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT petroleum_gsl_configs_key
    UNIQUE (business_id, levy_code, version),
  CONSTRAINT petroleum_gsl_configs_no_overlap
    EXCLUDE USING GIST (
      business_id WITH =,
      levy_code WITH =,
      daterange(effective_start_date, effective_end_date, '[]') WITH &&
    )
    WHERE (status = 'approved')
);

COMMENT ON TABLE public.petroleum_gsl_configs IS
  'Tenant-approved, effective-dated Growth and Sustainability Levy configuration. Only the verified OMC basis (profit before tax), Category A and non-CIT-deductible treatment are accepted. Rate, frequency, rounding and effective dates remain approved data with an official-source reference; no rate or deadline is hardcoded.';

DROP TRIGGER IF EXISTS petroleum_gsl_configs_updated_at ON public.petroleum_gsl_configs;
CREATE TRIGGER petroleum_gsl_configs_updated_at
  BEFORE UPDATE ON public.petroleum_gsl_configs
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TABLE IF NOT EXISTS public.petroleum_gsl_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  fiscal_year INTEGER NOT NULL CHECK (fiscal_year BETWEEN 2000 AND 2100),
  quarter INTEGER NOT NULL DEFAULT 0 CHECK (quarter BETWEEN 0 AND 4),
  payment_date DATE NOT NULL,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('payment', 'credit')),
  amount NUMERIC(18,2) NOT NULL CHECK (amount > 0),
  reference TEXT NOT NULL CHECK (length(BTRIM(reference)) BETWEEN 1 AND 200),
  evidence_reference TEXT NOT NULL
    CHECK (length(BTRIM(evidence_reference)) BETWEEN 1 AND 200),
  notes TEXT,
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_gsl_payments_reference_key
    UNIQUE (business_id, fiscal_year, quarter, entry_type, reference)
);

COMMENT ON TABLE public.petroleum_gsl_payments IS
  'Recorded GSL payments/credits for workpaper reconciliation. No journal is created and no payment is inferred.';

CREATE TABLE IF NOT EXISTS public.petroleum_gsl_workpapers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  fiscal_year INTEGER NOT NULL CHECK (fiscal_year BETWEEN 2000 AND 2100),
  quarter INTEGER NOT NULL DEFAULT 0 CHECK (quarter BETWEEN 0 AND 4),
  workpaper_kind TEXT NOT NULL CHECK (workpaper_kind IN ('quarterly', 'annual')),
  period_start_date DATE NOT NULL,
  period_end_date DATE NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'incomplete', 'approved', 'superseded')),
  config_id UUID NOT NULL REFERENCES public.petroleum_gsl_configs(id),
  config_version INTEGER NOT NULL,
  basis TEXT NOT NULL,
  rate_percent NUMERIC(9,4) NOT NULL,
  accounting_profit NUMERIC(18,2) NOT NULL DEFAULT 0,
  adjustments JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(adjustments) = 'array'),
  adjustment_total NUMERIC(18,2) NOT NULL DEFAULT 0,
  taxable_basis NUMERIC(18,2) NOT NULL DEFAULT 0,
  calculated_provision NUMERIC(18,2) NOT NULL DEFAULT 0,
  prior_quarterly_provision NUMERIC(18,2) NOT NULL DEFAULT 0,
  payments_credits NUMERIC(18,2) NOT NULL DEFAULT 0,
  outstanding NUMERIC(18,2) NOT NULL DEFAULT 0,
  cit_deductible BOOLEAN NOT NULL DEFAULT FALSE,
  profit_source JSONB NOT NULL CHECK (jsonb_typeof(profit_source) = 'object'),
  snapshot JSONB NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  missing_info JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(missing_info) = 'array'),
  calculation_hash TEXT NOT NULL,
  prepared_by UUID NOT NULL REFERENCES auth.users(id),
  prepared_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_by UUID REFERENCES auth.users(id),
  approved_at TIMESTAMPTZ,
  supersedes_workpaper_id UUID
    REFERENCES public.petroleum_gsl_workpapers(id)
    DEFERRABLE INITIALLY DEFERRED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_gsl_workpapers_period_check
    CHECK (period_end_date >= period_start_date),
  CONSTRAINT petroleum_gsl_workpapers_kind_check CHECK (
    (workpaper_kind = 'annual' AND quarter = 0)
    OR (workpaper_kind = 'quarterly' AND quarter BETWEEN 1 AND 4)
  ),
  CONSTRAINT petroleum_gsl_workpapers_key
    UNIQUE (business_id, fiscal_year, quarter, workpaper_kind, version)
);

COMMENT ON TABLE public.petroleum_gsl_workpapers IS
  'Versioned GSL workpaper: verified GL profit basis, approved adjustments, approved levy configuration, quarterly/annual reconciliation and payments/credits. Reviewable; never posts or files automatically.';

CREATE INDEX IF NOT EXISTS petroleum_gsl_workpapers_year_idx
  ON public.petroleum_gsl_workpapers (business_id, fiscal_year DESC, quarter, version DESC);

-- ----------------------------------------------------------------------------
-- 5) Row level security and privileges
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'petroleum_vat_product_classifications',
    'petroleum_vat_supply_overrides',
    'petroleum_vat_input_allocations',
    'petroleum_vat_turnover_bases',
    'petroleum_vat_apportionment_configs',
    'petroleum_vat_workpapers',
    'petroleum_gsl_configs',
    'petroleum_gsl_payments',
    'petroleum_gsl_workpapers'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS "%s readers" ON public.%I', t, t);
    EXECUTE format(
      'CREATE POLICY "%s readers" ON public.%I FOR SELECT USING (public.finza_user_can_access_business(%I.business_id))',
      t, t, t
    );
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated', t);
    EXECUTE format('GRANT SELECT ON TABLE public.%I TO authenticated', t);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', t);
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- 6) Shared compliance actor guard and VAT configuration lifecycle
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.finza_assert_petroleum_compliance_actor(
  p_business_id UUID,
  p_actor UUID,
  p_action TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_actor TEXT;
BEGIN
  IF p_business_id IS NULL OR p_actor IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: business and actor are required';
  END IF;
  v_actor := public.petroleum_policy_actor_role(p_business_id, p_actor);
  IF v_actor IS NULL OR v_actor NOT IN ('owner', 'accountant') THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the business owner or an accountant can %', p_action;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.petroleum_tax_module_settings s
    WHERE s.business_id = p_business_id AND s.enabled = TRUE
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_MODULE_DISABLED: the Petroleum Tax module is not enabled for this business';
  END IF;
  RETURN v_actor;
END;
$$;

CREATE OR REPLACE FUNCTION public.upsert_petroleum_vat_product_classification(
  p_classification_id UUID DEFAULT NULL,
  p_business_id UUID DEFAULT NULL,
  p_product_id UUID DEFAULT NULL,
  p_vat_treatment TEXT DEFAULT NULL,
  p_legal_reference TEXT DEFAULT NULL,
  p_effective_start_date DATE DEFAULT NULL,
  p_effective_end_date DATE DEFAULT NULL,
  p_actor UUID DEFAULT NULL
)
RETURNS TABLE (classification_id UUID, status TEXT, version INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row public.petroleum_vat_product_classifications%ROWTYPE;
  v_version INTEGER;
BEGIN
  IF p_classification_id IS NULL THEN
    PERFORM public.finza_assert_petroleum_compliance_actor(
      p_business_id, p_actor, 'configure petroleum VAT classification');
    IF p_product_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.petroleum_products p
      WHERE p.id = p_product_id
    ) THEN
      RAISE EXCEPTION 'PETROLEUM_VAT_CLASSIFICATION_INVALID: product does not belong to this business';
    END IF;
    IF p_vat_treatment NOT IN ('standard', 'zero_rated', 'exempt', 'out_of_scope') THEN
      RAISE EXCEPTION 'PETROLEUM_VAT_CLASSIFICATION_INVALID: unsupported VAT treatment';
    END IF;
    IF p_legal_reference IS NULL OR length(BTRIM(p_legal_reference)) NOT BETWEEN 1 AND 200 THEN
      RAISE EXCEPTION 'PETROLEUM_VAT_CLASSIFICATION_INVALID: an official/legal reference is required';
    END IF;
    IF p_effective_start_date IS NULL OR p_effective_end_date IS NULL
       OR p_effective_end_date < p_effective_start_date THEN
      RAISE EXCEPTION 'PETROLEUM_VAT_CLASSIFICATION_INVALID: valid effective dates are required';
    END IF;

    SELECT COALESCE(MAX(c.version), 0) + 1 INTO v_version
    FROM public.petroleum_vat_product_classifications c
    WHERE c.business_id = p_business_id AND c.product_id = p_product_id;

    INSERT INTO public.petroleum_vat_product_classifications (
      business_id, product_id, vat_treatment, legal_reference, version,
      effective_start_date, effective_end_date, status, created_by
    ) VALUES (
      p_business_id, p_product_id, p_vat_treatment, BTRIM(p_legal_reference), v_version,
      p_effective_start_date, p_effective_end_date, 'draft', p_actor
    ) RETURNING * INTO v_row;

    RETURN QUERY SELECT v_row.id, v_row.status, v_row.version;
    RETURN;
  END IF;

  SELECT * INTO v_row FROM public.petroleum_vat_product_classifications c
    WHERE c.id = p_classification_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_CLASSIFICATION_INVALID: classification not found';
  END IF;
  IF v_row.status <> 'draft' THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_CLASSIFICATION_IMMUTABLE: only draft classifications can be edited';
  END IF;
  PERFORM public.finza_assert_petroleum_compliance_actor(
    v_row.business_id, p_actor, 'configure petroleum VAT classification');
  IF p_vat_treatment NOT IN ('standard', 'zero_rated', 'exempt', 'out_of_scope') THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_CLASSIFICATION_INVALID: unsupported VAT treatment';
  END IF;
  IF p_effective_end_date < p_effective_start_date THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_CLASSIFICATION_INVALID: effective_end_date must not precede effective_start_date';
  END IF;

  UPDATE public.petroleum_vat_product_classifications c
    SET vat_treatment = p_vat_treatment,
        legal_reference = BTRIM(p_legal_reference),
        effective_start_date = p_effective_start_date,
        effective_end_date = p_effective_end_date
    WHERE c.id = p_classification_id
    RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id, v_row.status, v_row.version;
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_petroleum_vat_product_classification(
  p_classification_id UUID DEFAULT NULL,
  p_approved_by UUID DEFAULT NULL
)
RETURNS TABLE (classification_id UUID, status TEXT, version INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row public.petroleum_vat_product_classifications%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.petroleum_vat_product_classifications c
    WHERE c.id = p_classification_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_CLASSIFICATION_INVALID: classification not found';
  END IF;
  PERFORM public.finza_assert_petroleum_compliance_actor(
    v_row.business_id, p_approved_by, 'approve petroleum VAT classification');
  IF v_row.status <> 'draft' THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_CLASSIFICATION_STATUS_INVALID: only draft classifications can be approved';
  END IF;
  IF v_row.created_by = p_approved_by THEN
    RAISE EXCEPTION 'PETROLEUM_SELF_APPROVAL_NOT_ALLOWED: the approver must differ from the preparer';
  END IF;

  UPDATE public.petroleum_vat_product_classifications c
    SET status = 'superseded',
        superseded_by_classification_id = v_row.id
    WHERE c.business_id = v_row.business_id
      AND c.product_id = v_row.product_id
      AND c.status = 'approved'
      AND daterange(c.effective_start_date, c.effective_end_date, '[]')
          && daterange(v_row.effective_start_date, v_row.effective_end_date, '[]')
      AND v_row.effective_start_date <= c.effective_start_date
      AND v_row.effective_end_date >= c.effective_end_date;

  UPDATE public.petroleum_vat_product_classifications c
    SET effective_end_date = v_row.effective_start_date - 1,
        superseded_by_classification_id = v_row.id
    WHERE c.business_id = v_row.business_id
      AND c.product_id = v_row.product_id
      AND c.status = 'approved'
      AND c.effective_start_date < v_row.effective_start_date
      AND daterange(c.effective_start_date, c.effective_end_date, '[]')
          && daterange(v_row.effective_start_date, v_row.effective_end_date, '[]');

  IF EXISTS (
    SELECT 1 FROM public.petroleum_vat_product_classifications c
    WHERE c.business_id = v_row.business_id
      AND c.product_id = v_row.product_id
      AND c.status = 'approved'
      AND c.id <> v_row.id
      AND daterange(c.effective_start_date, c.effective_end_date, '[]')
          && daterange(v_row.effective_start_date, v_row.effective_end_date, '[]')
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_CLASSIFICATION_INVALID: the new range partially overlaps an earlier approved rule; use a forward-dated range or cover the earlier rule completely';
  END IF;

  UPDATE public.petroleum_vat_product_classifications c
    SET status = 'approved', approved_by = p_approved_by, approved_at = NOW()
    WHERE c.id = p_classification_id
    RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id, v_row.status, v_row.version;
END;
$$;

CREATE OR REPLACE FUNCTION public.upsert_petroleum_vat_supply_override(
  p_business_id UUID DEFAULT NULL,
  p_batch_id UUID DEFAULT NULL,
  p_already_recognized BOOLEAN DEFAULT FALSE,
  p_recognized_reference TEXT DEFAULT NULL,
  p_evidence_reference TEXT DEFAULT NULL,
  p_note TEXT DEFAULT NULL,
  p_actor UUID DEFAULT NULL
)
RETURNS TABLE (override_id UUID, already_recognized BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row public.petroleum_vat_supply_overrides%ROWTYPE;
BEGIN
  PERFORM public.finza_assert_petroleum_compliance_actor(
    p_business_id, p_actor, 'classify petroleum VAT supply recognition');
  IF NOT EXISTS (
    SELECT 1 FROM public.petroleum_sales_batches b
    WHERE b.id = p_batch_id AND b.business_id = p_business_id
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_SUPPLY_INVALID: batch does not belong to this business';
  END IF;
  IF p_already_recognized AND (
    p_recognized_reference IS NULL OR length(BTRIM(p_recognized_reference)) = 0
    OR p_evidence_reference IS NULL OR length(BTRIM(p_evidence_reference)) = 0
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_SUPPLY_INVALID: an already-recognised batch requires the source reference and evidence';
  END IF;

  INSERT INTO public.petroleum_vat_supply_overrides (
    business_id, batch_id, already_recognized, recognized_reference,
    evidence_reference, note, created_by
  ) VALUES (
    p_business_id, p_batch_id, COALESCE(p_already_recognized, FALSE),
    NULLIF(BTRIM(COALESCE(p_recognized_reference, '')), ''),
    NULLIF(BTRIM(COALESCE(p_evidence_reference, '')), ''),
    NULLIF(BTRIM(COALESCE(p_note, '')), ''), p_actor
  )
  ON CONFLICT (batch_id) DO UPDATE SET
    already_recognized = EXCLUDED.already_recognized,
    recognized_reference = EXCLUDED.recognized_reference,
    evidence_reference = EXCLUDED.evidence_reference,
    note = EXCLUDED.note,
    updated_at = NOW()
  RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id, v_row.already_recognized;
END;
$$;

CREATE OR REPLACE FUNCTION public.upsert_petroleum_vat_input_allocation(
  p_business_id UUID DEFAULT NULL,
  p_period_start_date DATE DEFAULT NULL,
  p_period_end_date DATE DEFAULT NULL,
  p_source_type TEXT DEFAULT NULL,
  p_source_id UUID DEFAULT NULL,
  p_source_reference TEXT DEFAULT NULL,
  p_counterparty TEXT DEFAULT NULL,
  p_vat_amount NUMERIC DEFAULT 0,
  p_nhil_amount NUMERIC DEFAULT 0,
  p_getfund_amount NUMERIC DEFAULT 0,
  p_covid_amount NUMERIC DEFAULT 0,
  p_attribution TEXT DEFAULT NULL,
  p_evidence_reference TEXT DEFAULT NULL,
  p_notes TEXT DEFAULT NULL,
  p_actor UUID DEFAULT NULL
)
RETURNS TABLE (allocation_id UUID, version INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_prior public.petroleum_vat_input_allocations%ROWTYPE;
  v_row public.petroleum_vat_input_allocations%ROWTYPE;
  v_version INTEGER;
BEGIN
  PERFORM public.finza_assert_petroleum_compliance_actor(
    p_business_id, p_actor, 'classify input VAT');
  IF p_period_start_date IS NULL OR p_period_end_date IS NULL
     OR p_period_end_date < p_period_start_date THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_ALLOCATION_INVALID: valid period dates are required';
  END IF;
  IF p_source_type NOT IN ('bill', 'expense', 'journal', 'other') THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_ALLOCATION_INVALID: unsupported source type';
  END IF;
  IF p_source_reference IS NULL OR length(BTRIM(p_source_reference)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_ALLOCATION_INVALID: source reference is required';
  END IF;
  IF p_attribution NOT IN ('direct_taxable', 'direct_exempt', 'common') THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_ALLOCATION_INVALID: attribution must be direct_taxable, direct_exempt or common';
  END IF;
  IF p_evidence_reference IS NULL OR length(BTRIM(p_evidence_reference)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_ALLOCATION_INVALID: evidence reference is required';
  END IF;
  IF COALESCE(p_vat_amount,0) < 0 OR COALESCE(p_nhil_amount,0) < 0
     OR COALESCE(p_getfund_amount,0) < 0 OR COALESCE(p_covid_amount,0) < 0 THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_ALLOCATION_INVALID: tax amounts cannot be negative';
  END IF;
  IF COALESCE(p_vat_amount,0) + COALESCE(p_nhil_amount,0)
     + COALESCE(p_getfund_amount,0) + COALESCE(p_covid_amount,0) <= 0 THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_ALLOCATION_INVALID: at least one tax amount must be positive';
  END IF;

  IF p_source_id IS NOT NULL THEN
    IF p_source_type = 'bill' AND NOT EXISTS (
      SELECT 1 FROM public.bills b WHERE b.id = p_source_id AND b.business_id = p_business_id
    ) THEN
      RAISE EXCEPTION 'PETROLEUM_VAT_ALLOCATION_INVALID: supplier bill does not belong to this business';
    ELSIF p_source_type = 'expense' AND NOT EXISTS (
      SELECT 1 FROM public.expenses e WHERE e.id = p_source_id AND e.business_id = p_business_id
    ) THEN
      RAISE EXCEPTION 'PETROLEUM_VAT_ALLOCATION_INVALID: expense does not belong to this business';
    ELSIF p_source_type = 'journal' AND NOT EXISTS (
      SELECT 1 FROM public.journal_entries j WHERE j.id = p_source_id AND j.business_id = p_business_id
    ) THEN
      RAISE EXCEPTION 'PETROLEUM_VAT_ALLOCATION_INVALID: journal entry does not belong to this business';
    END IF;
  END IF;

  SELECT * INTO v_prior FROM public.petroleum_vat_input_allocations a
    WHERE a.business_id = p_business_id
      AND a.period_start_date = p_period_start_date
      AND a.period_end_date = p_period_end_date
      AND a.source_reference = BTRIM(p_source_reference)
      AND a.status = 'active'
    ORDER BY a.version DESC
    LIMIT 1
    FOR UPDATE;

  v_version := COALESCE(v_prior.version, 0) + 1;

  INSERT INTO public.petroleum_vat_input_allocations (
    business_id, period_start_date, period_end_date, source_type, source_id,
    source_reference, counterparty, vat_amount, nhil_amount, getfund_amount,
    covid_amount, attribution, evidence_reference, notes, version, status,
    supersedes_allocation_id, created_by
  ) VALUES (
    p_business_id, p_period_start_date, p_period_end_date, p_source_type, p_source_id,
    BTRIM(p_source_reference), NULLIF(BTRIM(COALESCE(p_counterparty, '')), ''),
    COALESCE(p_vat_amount,0), COALESCE(p_nhil_amount,0), COALESCE(p_getfund_amount,0),
    COALESCE(p_covid_amount,0), p_attribution, BTRIM(p_evidence_reference),
    NULLIF(BTRIM(COALESCE(p_notes, '')), ''), v_version, 'active',
    v_prior.id, p_actor
  ) RETURNING * INTO v_row;

  IF v_prior.id IS NOT NULL THEN
    UPDATE public.petroleum_vat_input_allocations a
      SET status = 'superseded', superseded_by_allocation_id = v_row.id
      WHERE a.id = v_prior.id;
  END IF;

  RETURN QUERY SELECT v_row.id, v_row.version;
END;
$$;

CREATE OR REPLACE FUNCTION public.upsert_petroleum_vat_turnover_base(
  p_business_id UUID DEFAULT NULL,
  p_period_start_date DATE DEFAULT NULL,
  p_period_end_date DATE DEFAULT NULL,
  p_taxable_turnover NUMERIC DEFAULT 0,
  p_exempt_turnover NUMERIC DEFAULT 0,
  p_currency_code TEXT DEFAULT 'GHS',
  p_source_reference TEXT DEFAULT NULL,
  p_evidence_reference TEXT DEFAULT NULL,
  p_actor UUID DEFAULT NULL
)
RETURNS TABLE (turnover_id UUID, version INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_prior public.petroleum_vat_turnover_bases%ROWTYPE;
  v_row public.petroleum_vat_turnover_bases%ROWTYPE;
  v_version INTEGER;
BEGIN
  PERFORM public.finza_assert_petroleum_compliance_actor(
    p_business_id, p_actor, 'record approved VAT turnover bases');
  IF p_period_start_date IS NULL OR p_period_end_date IS NULL
     OR p_period_end_date < p_period_start_date THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_TURNOVER_INVALID: valid period dates are required';
  END IF;
  IF COALESCE(p_taxable_turnover,0) < 0 OR COALESCE(p_exempt_turnover,0) < 0 THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_TURNOVER_INVALID: turnover cannot be negative';
  END IF;
  IF p_source_reference IS NULL OR length(BTRIM(p_source_reference)) NOT BETWEEN 1 AND 200
     OR p_evidence_reference IS NULL OR length(BTRIM(p_evidence_reference)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_TURNOVER_INVALID: source and evidence references are required';
  END IF;

  SELECT * INTO v_prior FROM public.petroleum_vat_turnover_bases t
    WHERE t.business_id = p_business_id
      AND t.period_start_date = p_period_start_date
      AND t.period_end_date = p_period_end_date
      AND t.status = 'active'
    ORDER BY t.version DESC
    LIMIT 1
    FOR UPDATE;

  v_version := COALESCE(v_prior.version, 0) + 1;
  INSERT INTO public.petroleum_vat_turnover_bases (
    business_id, period_start_date, period_end_date, taxable_turnover,
    exempt_turnover, currency_code, source_reference, evidence_reference,
    version, status, supersedes_turnover_id, created_by
  ) VALUES (
    p_business_id, p_period_start_date, p_period_end_date, COALESCE(p_taxable_turnover,0),
    COALESCE(p_exempt_turnover,0), upper(COALESCE(p_currency_code,'GHS')),
    BTRIM(p_source_reference), BTRIM(p_evidence_reference), v_version, 'active',
    v_prior.id, p_actor
  ) RETURNING * INTO v_row;

  IF v_prior.id IS NOT NULL THEN
    UPDATE public.petroleum_vat_turnover_bases t
      SET status = 'superseded', superseded_by_turnover_id = v_row.id
      WHERE t.id = v_prior.id;
  END IF;

  RETURN QUERY SELECT v_row.id, v_row.version;
END;
$$;

CREATE OR REPLACE FUNCTION public.upsert_petroleum_vat_apportionment_config(
  p_config_id UUID DEFAULT NULL,
  p_business_id UUID DEFAULT NULL,
  p_rounding_scale SMALLINT DEFAULT 2,
  p_full_recovery_threshold_percent NUMERIC DEFAULT NULL,
  p_no_recovery_threshold_percent NUMERIC DEFAULT NULL,
  p_common_input_de_minimis NUMERIC DEFAULT 0,
  p_official_source_reference TEXT DEFAULT NULL,
  p_effective_start_date DATE DEFAULT NULL,
  p_effective_end_date DATE DEFAULT NULL,
  p_actor UUID DEFAULT NULL
)
RETURNS TABLE (config_id UUID, status TEXT, version INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row public.petroleum_vat_apportionment_configs%ROWTYPE;
  v_version INTEGER;
BEGIN
  IF p_config_id IS NULL THEN
    PERFORM public.finza_assert_petroleum_compliance_actor(
      p_business_id, p_actor, 'configure VAT input apportionment');
    IF p_official_source_reference IS NULL
       OR length(BTRIM(p_official_source_reference)) NOT BETWEEN 1 AND 300 THEN
      RAISE EXCEPTION 'PETROLEUM_VAT_APPORTIONMENT_INVALID: an official-source reference is required';
    END IF;
    IF p_effective_start_date IS NULL OR p_effective_end_date IS NULL
       OR p_effective_end_date < p_effective_start_date THEN
      RAISE EXCEPTION 'PETROLEUM_VAT_APPORTIONMENT_INVALID: valid effective dates are required';
    END IF;
    IF p_rounding_scale NOT BETWEEN 0 AND 6 THEN
      RAISE EXCEPTION 'PETROLEUM_VAT_APPORTIONMENT_INVALID: rounding scale must be 0-6';
    END IF;
    IF p_full_recovery_threshold_percent IS NOT NULL AND p_no_recovery_threshold_percent IS NOT NULL
       AND p_full_recovery_threshold_percent < p_no_recovery_threshold_percent THEN
      RAISE EXCEPTION 'PETROLEUM_VAT_APPORTIONMENT_INVALID: full-recovery threshold must not be below no-recovery threshold';
    END IF;
    IF COALESCE(p_common_input_de_minimis,0) < 0 THEN
      RAISE EXCEPTION 'PETROLEUM_VAT_APPORTIONMENT_INVALID: de-minimis amount cannot be negative';
    END IF;

    SELECT COALESCE(MAX(c.version), 0) + 1 INTO v_version
    FROM public.petroleum_vat_apportionment_configs c
    WHERE c.business_id = p_business_id;

    INSERT INTO public.petroleum_vat_apportionment_configs (
      business_id, rounding_scale, full_recovery_threshold_percent,
      no_recovery_threshold_percent, common_input_de_minimis,
      official_source_reference, version, effective_start_date,
      effective_end_date, status, created_by
    ) VALUES (
      p_business_id, p_rounding_scale, p_full_recovery_threshold_percent,
      p_no_recovery_threshold_percent, COALESCE(p_common_input_de_minimis,0),
      BTRIM(p_official_source_reference), v_version, p_effective_start_date,
      p_effective_end_date, 'draft', p_actor
    ) RETURNING * INTO v_row;

    RETURN QUERY SELECT v_row.id, v_row.status, v_row.version;
    RETURN;
  END IF;

  SELECT * INTO v_row FROM public.petroleum_vat_apportionment_configs c
    WHERE c.id = p_config_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_APPORTIONMENT_INVALID: configuration not found';
  END IF;
  IF v_row.status <> 'draft' THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_APPORTIONMENT_IMMUTABLE: only draft configurations can be edited';
  END IF;
  PERFORM public.finza_assert_petroleum_compliance_actor(
    v_row.business_id, p_actor, 'configure VAT input apportionment');

  UPDATE public.petroleum_vat_apportionment_configs c
    SET rounding_scale = p_rounding_scale,
        full_recovery_threshold_percent = p_full_recovery_threshold_percent,
        no_recovery_threshold_percent = p_no_recovery_threshold_percent,
        common_input_de_minimis = COALESCE(p_common_input_de_minimis,0),
        official_source_reference = BTRIM(p_official_source_reference),
        effective_start_date = p_effective_start_date,
        effective_end_date = p_effective_end_date
    WHERE c.id = p_config_id
    RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id, v_row.status, v_row.version;
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_petroleum_vat_apportionment_config(
  p_config_id UUID DEFAULT NULL,
  p_approved_by UUID DEFAULT NULL
)
RETURNS TABLE (config_id UUID, status TEXT, version INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row public.petroleum_vat_apportionment_configs%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.petroleum_vat_apportionment_configs c
    WHERE c.id = p_config_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_APPORTIONMENT_INVALID: configuration not found';
  END IF;
  PERFORM public.finza_assert_petroleum_compliance_actor(
    v_row.business_id, p_approved_by, 'approve VAT input apportionment');
  IF v_row.status <> 'draft' THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_APPORTIONMENT_STATUS_INVALID: only draft configurations can be approved';
  END IF;
  IF v_row.created_by = p_approved_by THEN
    RAISE EXCEPTION 'PETROLEUM_SELF_APPROVAL_NOT_ALLOWED: the approver must differ from the preparer';
  END IF;

  UPDATE public.petroleum_vat_apportionment_configs c
    SET status = 'superseded', superseded_by_config_id = v_row.id
    WHERE c.business_id = v_row.business_id
      AND c.status = 'approved'
      AND daterange(c.effective_start_date, c.effective_end_date, '[]')
          && daterange(v_row.effective_start_date, v_row.effective_end_date, '[]')
      AND v_row.effective_start_date <= c.effective_start_date
      AND v_row.effective_end_date >= c.effective_end_date;

  UPDATE public.petroleum_vat_apportionment_configs c
    SET effective_end_date = v_row.effective_start_date - 1,
        superseded_by_config_id = v_row.id
    WHERE c.business_id = v_row.business_id
      AND c.status = 'approved'
      AND c.effective_start_date < v_row.effective_start_date
      AND daterange(c.effective_start_date, c.effective_end_date, '[]')
          && daterange(v_row.effective_start_date, v_row.effective_end_date, '[]');

  IF EXISTS (
    SELECT 1 FROM public.petroleum_vat_apportionment_configs c
    WHERE c.business_id = v_row.business_id
      AND c.status = 'approved'
      AND c.id <> v_row.id
      AND daterange(c.effective_start_date, c.effective_end_date, '[]')
          && daterange(v_row.effective_start_date, v_row.effective_end_date, '[]')
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_APPORTIONMENT_INVALID: the new range partially overlaps an earlier approved configuration';
  END IF;

  UPDATE public.petroleum_vat_apportionment_configs c
    SET status = 'approved', approved_by = p_approved_by, approved_at = NOW()
    WHERE c.id = p_config_id
    RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id, v_row.status, v_row.version;
END;
$$;

REVOKE ALL ON FUNCTION public.finza_assert_petroleum_compliance_actor(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.upsert_petroleum_vat_product_classification(UUID, UUID, UUID, TEXT, TEXT, DATE, DATE, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.approve_petroleum_vat_product_classification(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.upsert_petroleum_vat_supply_override(UUID, UUID, BOOLEAN, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.upsert_petroleum_vat_input_allocation(UUID, DATE, DATE, TEXT, UUID, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.upsert_petroleum_vat_turnover_base(UUID, DATE, DATE, NUMERIC, NUMERIC, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.upsert_petroleum_vat_apportionment_config(UUID, UUID, SMALLINT, NUMERIC, NUMERIC, NUMERIC, TEXT, DATE, DATE, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.approve_petroleum_vat_apportionment_config(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_petroleum_vat_product_classification(UUID, UUID, UUID, TEXT, TEXT, DATE, DATE, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.approve_petroleum_vat_product_classification(UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.upsert_petroleum_vat_supply_override(UUID, UUID, BOOLEAN, TEXT, TEXT, TEXT, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.upsert_petroleum_vat_input_allocation(UUID, DATE, DATE, TEXT, UUID, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC, TEXT, TEXT, TEXT, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.upsert_petroleum_vat_turnover_base(UUID, DATE, DATE, NUMERIC, NUMERIC, TEXT, TEXT, TEXT, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.upsert_petroleum_vat_apportionment_config(UUID, UUID, SMALLINT, NUMERIC, NUMERIC, NUMERIC, TEXT, DATE, DATE, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.approve_petroleum_vat_apportionment_config(UUID, UUID) TO service_role;


-- ----------------------------------------------------------------------------
-- 6b) Deterministic source fingerprint
-- ----------------------------------------------------------------------------
-- Covers both Stage 08 source rows and the existing ledger figures the
-- workpaper reads. Approval and return reconciliation recompute it, so source
-- changes outside the Stage 08 tables cannot leave stale figures current.
CREATE OR REPLACE FUNCTION public.finza_petroleum_vat_source_fingerprint(
  p_business_id UUID,
  p_period_start_date DATE,
  p_period_end_date DATE
)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_config JSONB;
  v_turnover JSONB;
  v_classifications JSONB;
  v_overrides JSONB;
  v_allocations JSONB;
  v_sales JSONB;
  v_ledger JSONB;
BEGIN
  SELECT to_jsonb(c) - 'created_at' - 'updated_at' - 'approved_at'
  INTO v_config
  FROM public.petroleum_vat_apportionment_configs c
  WHERE c.business_id = p_business_id
    AND c.status = 'approved'
    AND p_period_start_date >= c.effective_start_date
    AND p_period_end_date <= c.effective_end_date
  ORDER BY c.version DESC LIMIT 1;

  SELECT to_jsonb(t) - 'created_at'
  INTO v_turnover
  FROM public.petroleum_vat_turnover_bases t
  WHERE t.business_id = p_business_id
    AND t.period_start_date = p_period_start_date
    AND t.period_end_date = p_period_end_date
    AND t.status = 'active'
  ORDER BY t.version DESC LIMIT 1;

  SELECT COALESCE(jsonb_agg(to_jsonb(c) - 'created_at' - 'updated_at' - 'approved_at'
                            ORDER BY c.id), '[]'::jsonb)
  INTO v_classifications
  FROM public.petroleum_vat_product_classifications c
  WHERE c.business_id = p_business_id
    AND c.status = 'approved'
    AND c.product_id IN (
      SELECT l.product_id
      FROM public.petroleum_sales_batch_lines l
      JOIN public.petroleum_sales_batches b ON b.id = l.batch_id
      WHERE b.business_id = p_business_id
        AND b.status = 'accepted'
        AND b.business_date BETWEEN p_period_start_date AND p_period_end_date
    )
    AND c.effective_start_date <= p_period_end_date
    AND c.effective_end_date >= p_period_start_date;

  SELECT COALESCE(jsonb_agg(to_jsonb(o) - 'created_at' - 'updated_at'
                            ORDER BY o.batch_id), '[]'::jsonb)
  INTO v_overrides
  FROM public.petroleum_vat_supply_overrides o
  JOIN public.petroleum_sales_batches b ON b.id = o.batch_id
  WHERE o.business_id = p_business_id
    AND b.business_date BETWEEN p_period_start_date AND p_period_end_date;

  SELECT COALESCE(jsonb_agg(to_jsonb(a) - 'created_at' ORDER BY a.id), '[]'::jsonb)
  INTO v_allocations
  FROM public.petroleum_vat_input_allocations a
  WHERE a.business_id = p_business_id
    AND a.period_start_date = p_period_start_date
    AND a.period_end_date = p_period_end_date
    AND a.status = 'active';

  SELECT jsonb_build_object(
    'line_count', COUNT(l.id),
    'net_sales', COALESCE(SUM(l.net_sales), 0),
    'line_digest', md5(COALESCE(string_agg(
      l.id::text || ':' || l.product_id::text || ':' || l.net_sales::text,
      '|' ORDER BY l.id), ''))
  )
  INTO v_sales
  FROM public.petroleum_sales_batch_lines l
  JOIN public.petroleum_sales_batches b ON b.id = l.batch_id
  WHERE b.business_id = p_business_id
    AND b.status = 'accepted'
    AND b.business_date BETWEEN p_period_start_date AND p_period_end_date;

  SELECT jsonb_build_object(
    'output_tax', COALESCE(SUM(jl.credit), 0),
    'all_input_debits', COALESCE(SUM(jl.debit), 0),
    'source_input_debits', COALESCE(SUM(
      CASE WHEN je.reference_type IN ('bill', 'expense') THEN jl.debit ELSE 0 END
    ), 0)
  )
  INTO v_ledger
  FROM public.journal_entry_lines jl
  JOIN public.journal_entries je ON je.id = jl.journal_entry_id
  JOIN public.accounts a ON a.id = jl.account_id
  JOIN public.chart_of_accounts_control_map m
    ON m.business_id = p_business_id AND m.account_code = a.code
  WHERE je.business_id = p_business_id
    AND je.date BETWEEN p_period_start_date AND p_period_end_date
    AND m.control_key IN ('VAT_PAYABLE', 'NHIL_PAYABLE', 'GETFUND_PAYABLE', 'COVID_PAYABLE');

  RETURN md5(jsonb_build_object(
    'config', v_config,
    'turnover', v_turnover,
    'classifications', v_classifications,
    'overrides', v_overrides,
    'allocations', v_allocations,
    'sales', v_sales,
    'ledger', v_ledger
  )::text);
END;
$$;

REVOKE ALL ON FUNCTION public.finza_petroleum_vat_source_fingerprint(UUID, DATE, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finza_petroleum_vat_source_fingerprint(UUID, DATE, DATE) TO service_role;


-- ----------------------------------------------------------------------------
-- 7) VAT workpaper builder and approval (no posting)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.build_petroleum_vat_workpaper(
  p_business_id UUID DEFAULT NULL,
  p_period_start_date DATE DEFAULT NULL,
  p_period_end_date DATE DEFAULT NULL,
  p_prepared_by UUID DEFAULT NULL
)
RETURNS TABLE (workpaper_id UUID, status TEXT, version INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_config public.petroleum_vat_apportionment_configs%ROWTYPE;
  v_turnover public.petroleum_vat_turnover_bases%ROWTYPE;
  v_prior public.petroleum_vat_workpapers%ROWTYPE;
  v_workpaper public.petroleum_vat_workpapers%ROWTYPE;
  v_version INTEGER;
  v_taxable_petroleum NUMERIC(18,2) := 0;
  v_exempt_petroleum NUMERIC(18,2) := 0;
  v_zero_petroleum NUMERIC(18,2) := 0;
  v_out_of_scope_petroleum NUMERIC(18,2) := 0;
  v_already_recognized NUMERIC(18,2) := 0;
  v_missing_classifications INTEGER := 0;
  v_existing_output_tax NUMERIC(18,2) := 0;
  v_existing_input_tax NUMERIC(18,2) := 0;
  v_tax_control_codes TEXT[];
  v_source_vat NUMERIC(18,2) := 0;
  v_source_nhil NUMERIC(18,2) := 0;
  v_source_getfund NUMERIC(18,2) := 0;
  v_source_covid NUMERIC(18,2) := 0;
  v_ledger_debit_vat NUMERIC(18,2) := 0;
  v_ledger_debit_nhil NUMERIC(18,2) := 0;
  v_ledger_debit_getfund NUMERIC(18,2) := 0;
  v_ledger_debit_covid NUMERIC(18,2) := 0;
  v_diff_vat NUMERIC(18,2) := 0;
  v_diff_nhil NUMERIC(18,2) := 0;
  v_diff_getfund NUMERIC(18,2) := 0;
  v_diff_covid NUMERIC(18,2) := 0;
  v_covid_applicable BOOLEAN := FALSE;
  v_excluded_input_tax NUMERIC(18,2) := 0;
  v_fingerprint TEXT;
  v_total_allocated NUMERIC(18,2) := 0;
  v_direct_taxable NUMERIC(18,2) := 0;
  v_direct_exempt NUMERIC(18,2) := 0;
  v_common NUMERIC(18,2) := 0;
  v_direct_taxable_vat NUMERIC(18,2) := 0;
  v_direct_taxable_nhil NUMERIC(18,2) := 0;
  v_direct_taxable_getfund NUMERIC(18,2) := 0;
  v_direct_taxable_covid NUMERIC(18,2) := 0;
  v_direct_exempt_vat NUMERIC(18,2) := 0;
  v_direct_exempt_nhil NUMERIC(18,2) := 0;
  v_direct_exempt_getfund NUMERIC(18,2) := 0;
  v_direct_exempt_covid NUMERIC(18,2) := 0;
  v_common_vat NUMERIC(18,2) := 0;
  v_common_nhil NUMERIC(18,2) := 0;
  v_common_getfund NUMERIC(18,2) := 0;
  v_common_covid NUMERIC(18,2) := 0;
  v_factor NUMERIC(9,6);
  v_recoverable_common NUMERIC(18,2) := 0;
  v_recoverable_vat NUMERIC(18,2) := 0;
  v_recoverable_nhil NUMERIC(18,2) := 0;
  v_recoverable_getfund NUMERIC(18,2) := 0;
  v_recoverable_covid NUMERIC(18,2) := 0;
  v_non_deductible NUMERIC(18,2) := 0;
  v_ratio NUMERIC(9,4);
  v_unclassified NUMERIC(18,2) := 0;
  v_missing JSONB := '[]'::jsonb;
  v_warnings JSONB := '[]'::jsonb;
  v_locked_periods JSONB := '[]'::jsonb;
  v_snapshot JSONB;
  v_status TEXT;
BEGIN
  PERFORM public.finza_assert_petroleum_compliance_actor(
    p_business_id, p_prepared_by, 'build a petroleum VAT workpaper');
  IF p_period_start_date IS NULL OR p_period_end_date IS NULL
     OR p_period_end_date < p_period_start_date THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_WORKPAPER_INVALID: valid period dates are required';
  END IF;

  SELECT * INTO v_config FROM public.petroleum_vat_apportionment_configs c
    WHERE c.business_id = p_business_id
      AND c.status = 'approved'
      AND p_period_start_date >= c.effective_start_date
      AND p_period_end_date <= c.effective_end_date
    ORDER BY c.version DESC LIMIT 1;
  IF v_config.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_APPORTIONMENT_REQUIRED: no approved apportionment configuration covers this period';
  END IF;

  SELECT * INTO v_turnover FROM public.petroleum_vat_turnover_bases t
    WHERE t.business_id = p_business_id
      AND t.period_start_date = p_period_start_date
      AND t.period_end_date = p_period_end_date
      AND t.status = 'active'
    ORDER BY t.version DESC LIMIT 1;
  IF v_turnover.id IS NULL THEN
    v_missing := v_missing || to_jsonb('Approved taxable/exempt turnover base is missing for this period.'::text);
  END IF;

  SELECT
    COALESCE(SUM(CASE WHEN pc.vat_treatment = 'standard'
      AND COALESCE(o.already_recognized, FALSE) = FALSE THEN l.net_sales ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN pc.vat_treatment = 'exempt'
      AND COALESCE(o.already_recognized, FALSE) = FALSE THEN l.net_sales ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN pc.vat_treatment = 'zero_rated'
      AND COALESCE(o.already_recognized, FALSE) = FALSE THEN l.net_sales ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN pc.vat_treatment = 'out_of_scope'
      AND COALESCE(o.already_recognized, FALSE) = FALSE THEN l.net_sales ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN COALESCE(o.already_recognized, FALSE) THEN l.net_sales ELSE 0 END), 0),
    COUNT(*) FILTER (WHERE pc.id IS NULL AND COALESCE(o.already_recognized, FALSE) = FALSE)
  INTO v_taxable_petroleum, v_exempt_petroleum, v_zero_petroleum,
       v_out_of_scope_petroleum, v_already_recognized, v_missing_classifications
  FROM public.petroleum_sales_batch_lines l
  JOIN public.petroleum_sales_batches b ON b.id = l.batch_id
  LEFT JOIN LATERAL (
    SELECT c.* FROM public.petroleum_vat_product_classifications c
    WHERE c.business_id = p_business_id
      AND c.product_id = l.product_id
      AND c.status = 'approved'
      AND b.business_date BETWEEN c.effective_start_date AND c.effective_end_date
    ORDER BY c.version DESC LIMIT 1
  ) pc ON TRUE
  LEFT JOIN public.petroleum_vat_supply_overrides o ON o.batch_id = b.id
  WHERE b.business_id = p_business_id
    AND b.status = 'accepted'
    AND b.business_date BETWEEN p_period_start_date AND p_period_end_date;

  IF v_missing_classifications > 0 THEN
    v_missing := v_missing || to_jsonb(format(
      '%s petroleum sales line(s) have no approved VAT product classification for their business date.',
      v_missing_classifications));
  END IF;
  IF v_taxable_petroleum > 0 THEN
    v_warnings := v_warnings || to_jsonb(
      'Taxable petroleum supplies are reported as a base only. Confirm that the corresponding output tax is already recognised in the existing VAT ledger (with a source and evidence reference) before approval; this workpaper never calculates or posts output VAT.'::text);
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'period_start', ap.period_start,
           'period_end', ap.period_end,
           'status', ap.status
         ) ORDER BY ap.period_start), '[]'::jsonb)
  INTO v_locked_periods
  FROM public.accounting_periods ap
  WHERE ap.business_id = p_business_id
    AND ap.period_start <= p_period_end_date
    AND ap.period_end >= p_period_start_date
    AND ap.status <> 'open';

  IF jsonb_array_length(v_locked_periods) > 0 THEN
    v_warnings := v_warnings || to_jsonb(
      'One or more accounting periods in this range are not open. The workpaper reads posted ledger data only and does not modify or post into those periods.'::text);
  END IF;

  SELECT array_agg(m.account_code)
  INTO v_tax_control_codes
  FROM public.chart_of_accounts_control_map m
  WHERE m.business_id = p_business_id
    AND m.control_key IN ('VAT_PAYABLE', 'NHIL_PAYABLE', 'GETFUND_PAYABLE', 'COVID_PAYABLE');

  IF v_tax_control_codes IS NULL OR cardinality(v_tax_control_codes) = 0 THEN
    v_missing := v_missing || to_jsonb(
      'VAT/NHIL/GETFund/COVID control-account mappings are missing; the existing VAT ledger cannot be reconciled.'::text);
  ELSE
    SELECT
      COALESCE(SUM(jl.credit), 0),
      COALESCE(SUM(CASE WHEN m.control_key = 'VAT_PAYABLE' THEN jl.debit ELSE 0 END), 0),
      COALESCE(SUM(CASE WHEN m.control_key = 'NHIL_PAYABLE' THEN jl.debit ELSE 0 END), 0),
      COALESCE(SUM(CASE WHEN m.control_key = 'GETFUND_PAYABLE' THEN jl.debit ELSE 0 END), 0),
      COALESCE(SUM(CASE WHEN m.control_key = 'COVID_PAYABLE' THEN jl.debit ELSE 0 END), 0)
    INTO v_existing_output_tax, v_ledger_debit_vat, v_ledger_debit_nhil,
         v_ledger_debit_getfund, v_ledger_debit_covid
    FROM public.journal_entry_lines jl
    JOIN public.journal_entries je ON je.id = jl.journal_entry_id
    JOIN public.accounts a ON a.id = jl.account_id
    JOIN public.chart_of_accounts_control_map m
      ON m.business_id = p_business_id AND m.account_code = a.code
    WHERE je.business_id = p_business_id
      AND je.date BETWEEN p_period_start_date AND p_period_end_date
      AND m.control_key IN ('VAT_PAYABLE', 'NHIL_PAYABLE', 'GETFUND_PAYABLE', 'COVID_PAYABLE');

    v_existing_input_tax := v_ledger_debit_vat + v_ledger_debit_nhil
      + v_ledger_debit_getfund + v_ledger_debit_covid;

    -- Eligible input-tax debits come only from actual source documents
    -- (supplier bills and expenses). Payments, settlements, reversals and
    -- unrelated journals are excluded and reported separately.
    SELECT
      COALESCE(SUM(CASE WHEN m.control_key = 'VAT_PAYABLE' THEN jl.debit ELSE 0 END), 0),
      COALESCE(SUM(CASE WHEN m.control_key = 'NHIL_PAYABLE' THEN jl.debit ELSE 0 END), 0),
      COALESCE(SUM(CASE WHEN m.control_key = 'GETFUND_PAYABLE' THEN jl.debit ELSE 0 END), 0),
      COALESCE(SUM(CASE WHEN m.control_key = 'COVID_PAYABLE' THEN jl.debit ELSE 0 END), 0)
    INTO v_source_vat, v_source_nhil, v_source_getfund, v_source_covid
    FROM public.journal_entry_lines jl
    JOIN public.journal_entries je ON je.id = jl.journal_entry_id
    JOIN public.accounts a ON a.id = jl.account_id
    JOIN public.chart_of_accounts_control_map m
      ON m.business_id = p_business_id AND m.account_code = a.code
    WHERE je.business_id = p_business_id
      AND je.date BETWEEN p_period_start_date AND p_period_end_date
      AND je.reference_type IN ('bill', 'expense')
      AND m.control_key IN ('VAT_PAYABLE', 'NHIL_PAYABLE', 'GETFUND_PAYABLE', 'COVID_PAYABLE');

    -- Reuse the existing ledger extractor's statutory COVID window rather than
    -- duplicating an effective date in Stage 08.
    SELECT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(public.extract_tax_return_from_ledger(
        p_business_id, p_period_start_date, p_period_end_date)) AS e
      WHERE e->>'tax_code' = 'COVID'
    ) INTO v_covid_applicable;
    IF NOT v_covid_applicable THEN
      v_source_covid := 0;
    END IF;

    v_excluded_input_tax := ROUND(v_existing_input_tax
      - (v_source_vat + v_source_nhil + v_source_getfund + v_source_covid), 2);
  END IF;

  SELECT
    COALESCE(SUM(a.vat_amount + a.nhil_amount + a.getfund_amount + a.covid_amount), 0),
    COALESCE(SUM(CASE WHEN a.attribution = 'direct_taxable'
      THEN a.vat_amount + a.nhil_amount + a.getfund_amount + a.covid_amount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN a.attribution = 'direct_exempt'
      THEN a.vat_amount + a.nhil_amount + a.getfund_amount + a.covid_amount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN a.attribution = 'common'
      THEN a.vat_amount + a.nhil_amount + a.getfund_amount + a.covid_amount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN a.attribution = 'direct_taxable' THEN a.vat_amount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN a.attribution = 'direct_taxable' THEN a.nhil_amount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN a.attribution = 'direct_taxable' THEN a.getfund_amount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN a.attribution = 'direct_taxable' THEN a.covid_amount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN a.attribution = 'direct_exempt' THEN a.vat_amount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN a.attribution = 'direct_exempt' THEN a.nhil_amount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN a.attribution = 'direct_exempt' THEN a.getfund_amount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN a.attribution = 'direct_exempt' THEN a.covid_amount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN a.attribution = 'common' THEN a.vat_amount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN a.attribution = 'common' THEN a.nhil_amount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN a.attribution = 'common' THEN a.getfund_amount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN a.attribution = 'common' THEN a.covid_amount ELSE 0 END), 0)
  INTO v_total_allocated, v_direct_taxable, v_direct_exempt, v_common,
       v_direct_taxable_vat, v_direct_taxable_nhil, v_direct_taxable_getfund, v_direct_taxable_covid,
       v_direct_exempt_vat, v_direct_exempt_nhil, v_direct_exempt_getfund, v_direct_exempt_covid,
       v_common_vat, v_common_nhil, v_common_getfund, v_common_covid
  FROM public.petroleum_vat_input_allocations a
  WHERE a.business_id = p_business_id
    AND a.period_start_date = p_period_start_date
    AND a.period_end_date = p_period_end_date
    AND a.status = 'active';

  v_diff_vat := ROUND(
    (v_direct_taxable_vat + v_direct_exempt_vat + v_common_vat) - v_source_vat, 2);
  v_diff_nhil := ROUND(
    (v_direct_taxable_nhil + v_direct_exempt_nhil + v_common_nhil) - v_source_nhil, 2);
  v_diff_getfund := ROUND(
    (v_direct_taxable_getfund + v_direct_exempt_getfund + v_common_getfund) - v_source_getfund, 2);
  v_diff_covid := ROUND(
    (v_direct_taxable_covid + v_direct_exempt_covid + v_common_covid) - v_source_covid, 2);

  IF ABS(v_diff_vat) > 0.01 THEN
    v_missing := v_missing || to_jsonb(format(
      'Input VAT differs by %s from the eligible bill/expense source debits; classify every eligible input VAT source before approval.',
      v_diff_vat));
  END IF;
  IF ABS(v_diff_nhil) > 0.01 THEN
    v_missing := v_missing || to_jsonb(format(
      'Input NHIL differs by %s from the eligible bill/expense source debits; classify every eligible input NHIL source before approval.',
      v_diff_nhil));
  END IF;
  IF ABS(v_diff_getfund) > 0.01 THEN
    v_missing := v_missing || to_jsonb(format(
      'Input GETFund differs by %s from the eligible bill/expense source debits; classify every eligible input GETFund source before approval.',
      v_diff_getfund));
  END IF;
  IF NOT v_covid_applicable AND (
       v_direct_taxable_covid + v_direct_exempt_covid + v_common_covid) > 0 THEN
    v_missing := v_missing || to_jsonb(
      'COVID levy input tax is not applicable to this period but an allocation records it.'::text);
  ELSIF v_covid_applicable AND ABS(v_diff_covid) > 0.01 THEN
    v_missing := v_missing || to_jsonb(format(
      'Input COVID levy differs by %s from the eligible bill/expense source debits; classify every eligible source before approval.',
      v_diff_covid));
  END IF;

  v_unclassified := ROUND(
    (v_source_vat + v_source_nhil + v_source_getfund + v_source_covid) - v_total_allocated, 2);

  IF v_turnover.id IS NOT NULL
     AND (v_turnover.taxable_turnover + v_turnover.exempt_turnover) > 0 THEN
    v_ratio := ROUND(v_turnover.taxable_turnover
      / (v_turnover.taxable_turnover + v_turnover.exempt_turnover) * 100, 4);
  ELSIF v_turnover.id IS NOT NULL THEN
    v_missing := v_missing || to_jsonb(
      'Taxable and exempt turnover are both zero; the common input-tax apportionment ratio cannot be determined.'::text);
  END IF;

  IF v_ratio IS NULL THEN
    v_factor := 0;
  ELSIF v_config.full_recovery_threshold_percent IS NOT NULL
        AND v_ratio > v_config.full_recovery_threshold_percent THEN
    v_factor := 1;
  ELSIF v_config.no_recovery_threshold_percent IS NOT NULL
        AND v_ratio < v_config.no_recovery_threshold_percent THEN
    v_factor := 0;
  ELSIF v_common <= v_config.common_input_de_minimis THEN
    v_factor := 1;
  ELSE
    v_factor := v_ratio / 100;
  END IF;

  v_recoverable_common := ROUND(v_common * v_factor, v_config.rounding_scale);
  v_recoverable_vat := ROUND(v_common_vat * v_factor, v_config.rounding_scale);
  v_recoverable_nhil := ROUND(v_common_nhil * v_factor, v_config.rounding_scale);
  v_recoverable_getfund := ROUND(v_common_getfund * v_factor, v_config.rounding_scale);
  v_recoverable_covid := ROUND(v_common_covid * v_factor, v_config.rounding_scale);
  v_non_deductible := ROUND(v_direct_exempt + v_common - v_recoverable_common, 2);

  SELECT * INTO v_prior FROM public.petroleum_vat_workpapers w
    WHERE w.business_id = p_business_id
      AND w.period_start_date = p_period_start_date
      AND w.period_end_date = p_period_end_date
    ORDER BY w.version DESC LIMIT 1
    FOR UPDATE;
  v_version := COALESCE(v_prior.version, 0) + 1;
  v_status := CASE WHEN jsonb_array_length(v_missing) > 0 THEN 'incomplete' ELSE 'draft' END;
  v_fingerprint := public.finza_petroleum_vat_source_fingerprint(
    p_business_id, p_period_start_date, p_period_end_date);

  v_snapshot := jsonb_build_object(
    'schema_version', 1,
    'business_id', p_business_id,
    'period_start_date', p_period_start_date,
    'period_end_date', p_period_end_date,
    'config_id', v_config.id,
    'config_version', v_config.version,
    'config', jsonb_build_object(
      'rounding_scale', v_config.rounding_scale,
      'full_recovery_threshold_percent', v_config.full_recovery_threshold_percent,
      'no_recovery_threshold_percent', v_config.no_recovery_threshold_percent,
      'common_input_de_minimis', v_config.common_input_de_minimis,
      'official_source_reference', v_config.official_source_reference
    ),
    'turnover', CASE WHEN v_turnover.id IS NULL THEN NULL ELSE jsonb_build_object(
      'turnover_id', v_turnover.id,
      'version', v_turnover.version,
      'taxable_turnover', v_turnover.taxable_turnover,
      'exempt_turnover', v_turnover.exempt_turnover,
      'source_reference', v_turnover.source_reference,
      'evidence_reference', v_turnover.evidence_reference
    ) END,
    'supplies', jsonb_build_object(
      'taxable', v_taxable_petroleum,
      'exempt', v_exempt_petroleum,
      'zero_rated', v_zero_petroleum,
      'out_of_scope', v_out_of_scope_petroleum,
      'already_recognized', v_already_recognized
    ),
    'input_tax', jsonb_build_object(
      'direct_taxable', v_direct_taxable,
      'direct_exempt', v_direct_exempt,
      'common', v_common,
      'recoverable_common', v_recoverable_common,
      'recoverable_total', v_direct_taxable + v_recoverable_common,
      'non_deductible_total', v_non_deductible,
      'unclassified', v_unclassified,
      'source_components', jsonb_build_object(
        'vat', v_source_vat,
        'nhil', v_source_nhil,
        'getfund', v_source_getfund,
        'covid', v_source_covid
      ),
      'component_differences', jsonb_build_object(
        'vat', v_diff_vat,
        'nhil', v_diff_nhil,
        'getfund', v_diff_getfund,
        'covid', v_diff_covid
      ),
      'excluded_debits', v_excluded_input_tax,
      'covid_applicable', v_covid_applicable
    ),
    'existing_vat_ledger', jsonb_build_object(
      'output_tax', v_existing_output_tax,
      'input_tax', v_existing_input_tax,
      'input_debits', jsonb_build_object(
        'vat', v_ledger_debit_vat,
        'nhil', v_ledger_debit_nhil,
        'getfund', v_ledger_debit_getfund,
        'covid', v_ledger_debit_covid
      )
    ),
    'taxable_output', jsonb_build_object(
      'confirmed', FALSE,
      'existing_output_tax', v_existing_output_tax
    ),
    'source_fingerprint', v_fingerprint,
    'ratio_percent', v_ratio,
    'recovery_factor', v_factor,
    'missing_info', v_missing,
    'warnings', v_warnings,
    'locked_periods', v_locked_periods
  );

  INSERT INTO public.petroleum_vat_workpapers (
    business_id, period_start_date, period_end_date, version, status,
    config_id, config_version,
    taxable_petroleum_supplies, exempt_petroleum_supplies,
    zero_rated_petroleum_supplies, out_of_scope_petroleum_supplies,
    already_recognized_supplies,
    taxable_turnover, exempt_turnover, taxable_ratio_percent,
    direct_taxable_input_tax, direct_exempt_input_tax, common_input_tax,
    recoverable_input_tax, non_deductible_input_tax,
    recoverable_vat, recoverable_nhil, recoverable_getfund, recoverable_covid,
    non_deductible_vat, non_deductible_nhil, non_deductible_getfund, non_deductible_covid,
    existing_vat_output_tax, existing_vat_input_tax, unclassified_input_tax,
    source_input_vat, source_input_nhil, source_input_getfund, source_input_covid,
    excluded_input_tax,
    input_difference_vat, input_difference_nhil,
    input_difference_getfund, input_difference_covid,
    source_fingerprint,
    snapshot, missing_info, calculation_hash, prepared_by, supersedes_workpaper_id
  ) VALUES (
    p_business_id, p_period_start_date, p_period_end_date, v_version, v_status,
    v_config.id, v_config.version,
    v_taxable_petroleum, v_exempt_petroleum, v_zero_petroleum, v_out_of_scope_petroleum,
    v_already_recognized,
    COALESCE(v_turnover.taxable_turnover, 0), COALESCE(v_turnover.exempt_turnover, 0), v_ratio,
    v_direct_taxable, v_direct_exempt, v_common,
    v_direct_taxable + v_recoverable_common, v_non_deductible,
    v_direct_taxable_vat + v_recoverable_vat, v_direct_taxable_nhil + v_recoverable_nhil,
    v_direct_taxable_getfund + v_recoverable_getfund, v_direct_taxable_covid + v_recoverable_covid,
    v_direct_exempt_vat + v_common_vat - v_recoverable_vat,
    v_direct_exempt_nhil + v_common_nhil - v_recoverable_nhil,
    v_direct_exempt_getfund + v_common_getfund - v_recoverable_getfund,
    v_direct_exempt_covid + v_common_covid - v_recoverable_covid,
    v_existing_output_tax, v_existing_input_tax, v_unclassified,
    v_source_vat, v_source_nhil, v_source_getfund, v_source_covid,
    v_excluded_input_tax,
    v_diff_vat, v_diff_nhil, v_diff_getfund, v_diff_covid,
    v_fingerprint,
    v_snapshot, v_missing, md5(v_snapshot::text), p_prepared_by,
    CASE WHEN v_prior.status = 'approved' THEN v_prior.id ELSE NULL END
  ) RETURNING * INTO v_workpaper;

  RETURN QUERY SELECT v_workpaper.id, v_workpaper.status, v_workpaper.version;
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_petroleum_vat_workpaper(
  p_workpaper_id UUID DEFAULT NULL,
  p_approved_by UUID DEFAULT NULL
)
RETURNS TABLE (workpaper_id UUID, status TEXT, version INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row public.petroleum_vat_workpapers%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.petroleum_vat_workpapers w
    WHERE w.id = p_workpaper_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_WORKPAPER_NOT_FOUND: workpaper not found';
  END IF;
  PERFORM public.finza_assert_petroleum_compliance_actor(
    v_row.business_id, p_approved_by, 'approve a petroleum VAT workpaper');
  IF v_row.status <> 'draft' THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_WORKPAPER_STATUS_INVALID: only a complete draft workpaper can be approved (status: %)', v_row.status;
  END IF;
  IF v_row.prepared_by = p_approved_by THEN
    RAISE EXCEPTION 'PETROLEUM_SELF_APPROVAL_NOT_ALLOWED: the approver must differ from the preparer';
  END IF;

  IF v_row.source_fingerprint IS NULL
     OR v_row.source_fingerprint <> public.finza_petroleum_vat_source_fingerprint(
          v_row.business_id, v_row.period_start_date, v_row.period_end_date) THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_WORKPAPER_STALE: underlying VAT source data or ledger figures changed; rebuild the workpaper';
  END IF;

  IF v_row.taxable_petroleum_supplies > 0 THEN
    IF v_row.existing_vat_output_tax <= 0 THEN
      RAISE EXCEPTION 'PETROLEUM_VAT_OUTPUT_UNRECOGNIZED: taxable petroleum supplies exist but no output tax is recorded in the existing VAT ledger for this period; post/recognise the output VAT through the existing Finza process first';
    END IF;
    IF v_row.taxable_output_confirmed = FALSE THEN
      RAISE EXCEPTION 'PETROLEUM_VAT_OUTPUT_CONFIRMATION_REQUIRED: confirm the existing output tax with a source and evidence reference before approval';
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.petroleum_vat_apportionment_configs c
    WHERE c.id = v_row.config_id AND c.status = 'approved'
      AND c.version = v_row.config_version
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_WORKPAPER_STALE: the approved apportionment configuration is no longer current; rebuild the workpaper';
  END IF;

  UPDATE public.petroleum_vat_workpapers w
    SET status = 'superseded'
    WHERE w.business_id = v_row.business_id
      AND w.period_start_date = v_row.period_start_date
      AND w.period_end_date = v_row.period_end_date
      AND w.status = 'approved'
      AND w.id <> v_row.id;

  UPDATE public.petroleum_vat_workpapers w
    SET status = 'approved', approved_by = p_approved_by, approved_at = NOW()
    WHERE w.id = p_workpaper_id
    RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id, v_row.status, v_row.version;
END;
$$;

CREATE OR REPLACE FUNCTION public.confirm_petroleum_vat_output_tax(
  p_workpaper_id UUID DEFAULT NULL,
  p_recognized_reference TEXT DEFAULT NULL,
  p_evidence_reference TEXT DEFAULT NULL,
  p_confirmed_by UUID DEFAULT NULL
)
RETURNS TABLE (workpaper_id UUID, status TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row public.petroleum_vat_workpapers%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.petroleum_vat_workpapers w
    WHERE w.id = p_workpaper_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_WORKPAPER_NOT_FOUND: workpaper not found';
  END IF;
  PERFORM public.finza_assert_petroleum_compliance_actor(
    v_row.business_id, p_confirmed_by, 'confirm petroleum VAT output tax');
  IF v_row.status <> 'draft' THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_WORKPAPER_STATUS_INVALID: output tax can only be confirmed on a draft workpaper (status: %)', v_row.status;
  END IF;
  IF v_row.taxable_petroleum_supplies <= 0 THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_OUTPUT_CONFIRMATION_NOT_REQUIRED: this workpaper has no taxable petroleum supplies';
  END IF;
  IF v_row.existing_vat_output_tax <= 0 THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_OUTPUT_UNRECOGNIZED: no output tax is recorded in the existing VAT ledger for this period; recognise it through the existing Finza invoice/VAT process first';
  END IF;
  IF p_recognized_reference IS NULL OR length(BTRIM(p_recognized_reference)) NOT BETWEEN 1 AND 200
     OR p_evidence_reference IS NULL OR length(BTRIM(p_evidence_reference)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_OUTPUT_CONFIRMATION_REQUIRED: a source reference and evidence reference are required';
  END IF;
  IF v_row.source_fingerprint IS NULL
     OR v_row.source_fingerprint <> public.finza_petroleum_vat_source_fingerprint(
          v_row.business_id, v_row.period_start_date, v_row.period_end_date) THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_WORKPAPER_STALE: underlying VAT source data or ledger figures changed; rebuild the workpaper before confirming output tax';
  END IF;

  UPDATE public.petroleum_vat_workpapers w
    SET taxable_output_confirmed = TRUE,
        taxable_output_reference = BTRIM(p_recognized_reference),
        taxable_output_evidence_reference = BTRIM(p_evidence_reference),
        taxable_output_confirmed_by = p_confirmed_by,
        taxable_output_confirmed_at = NOW(),
        snapshot = jsonb_set(
          w.snapshot,
          '{taxable_output}',
          jsonb_build_object(
            'confirmed', TRUE,
            'reference', BTRIM(p_recognized_reference),
            'evidence_reference', BTRIM(p_evidence_reference),
            'confirmed_by', p_confirmed_by,
            'confirmed_at', NOW(),
            'existing_output_tax', w.existing_vat_output_tax
          ),
          TRUE)
    WHERE w.id = p_workpaper_id
    RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id, v_row.status;
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_petroleum_vat_output_tax(UUID, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_petroleum_vat_output_tax(UUID, TEXT, TEXT, UUID) TO service_role;
REVOKE ALL ON FUNCTION public.build_petroleum_vat_workpaper(UUID, DATE, DATE, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.approve_petroleum_vat_workpaper(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.build_petroleum_vat_workpaper(UUID, DATE, DATE, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.approve_petroleum_vat_workpaper(UUID, UUID) TO service_role;


-- ----------------------------------------------------------------------------
-- 8) GSL configuration and payments
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.upsert_petroleum_gsl_config(
  p_config_id UUID DEFAULT NULL,
  p_business_id UUID DEFAULT NULL,
  p_levy_code TEXT DEFAULT NULL,
  p_label TEXT DEFAULT NULL,
  p_basis TEXT DEFAULT NULL,
  p_rate_percent NUMERIC DEFAULT NULL,
  p_category TEXT DEFAULT NULL,
  p_frequency TEXT DEFAULT NULL,
  p_rounding_scale SMALLINT DEFAULT 2,
  p_official_source_reference TEXT DEFAULT NULL,
  p_cit_deductible BOOLEAN DEFAULT FALSE,
  p_effective_start_date DATE DEFAULT NULL,
  p_effective_end_date DATE DEFAULT NULL,
  p_actor UUID DEFAULT NULL
)
RETURNS TABLE (config_id UUID, status TEXT, version INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row public.petroleum_gsl_configs%ROWTYPE;
  v_version INTEGER;
BEGIN
  IF p_config_id IS NULL THEN
    PERFORM public.finza_assert_petroleum_compliance_actor(
      p_business_id, p_actor, 'configure the Growth and Sustainability Levy');
    IF p_levy_code IS NULL OR p_levy_code !~ '^[A-Z0-9][A-Z0-9_-]{1,31}$' THEN
      RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_INVALID: a valid levy code is required';
    END IF;
    IF p_basis IS DISTINCT FROM 'accounting_profit' THEN
      RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_INVALID: the Growth and Sustainability Levy applies to profit before tax for an OMC; only the accounting_profit basis is supported';
    END IF;
    IF p_category IS NULL OR BTRIM(p_category) <> 'A' THEN
      RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_INVALID: Oil Marketing Companies fall under Category A; other categories are not supported';
    END IF;
    IF COALESCE(p_cit_deductible, FALSE) = TRUE THEN
      RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_INVALID: the Growth and Sustainability Levy is not an allowable CIT deduction';
    END IF;
    IF p_rate_percent IS NULL OR p_rate_percent <= 0 OR p_rate_percent > 100 THEN
      RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_INVALID: an approved rate is required';
    END IF;
    IF p_frequency NOT IN ('quarterly', 'annual', 'both') THEN
      RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_INVALID: frequency must be quarterly, annual or both';
    END IF;
    IF p_official_source_reference IS NULL
       OR length(BTRIM(p_official_source_reference)) NOT BETWEEN 1 AND 300 THEN
      RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_INVALID: an official-source reference is required';
    END IF;
    IF p_effective_start_date IS NULL OR p_effective_end_date IS NULL
       OR p_effective_end_date < p_effective_start_date THEN
      RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_INVALID: valid effective dates are required';
    END IF;
    IF p_rounding_scale NOT BETWEEN 0 AND 6 THEN
      RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_INVALID: rounding scale must be 0-6';
    END IF;

    SELECT COALESCE(MAX(c.version), 0) + 1 INTO v_version
    FROM public.petroleum_gsl_configs c
    WHERE c.business_id = p_business_id AND c.levy_code = p_levy_code;

    INSERT INTO public.petroleum_gsl_configs (
      business_id, levy_code, label, basis, rate_percent, category, frequency,
      rounding_scale, official_source_reference, cit_deductible, version,
      effective_start_date, effective_end_date, status, created_by
    ) VALUES (
      p_business_id, p_levy_code, BTRIM(p_label), p_basis, p_rate_percent,
      BTRIM(p_category), p_frequency, p_rounding_scale,
      BTRIM(p_official_source_reference), COALESCE(p_cit_deductible, FALSE),
      v_version, p_effective_start_date, p_effective_end_date, 'draft', p_actor
    ) RETURNING * INTO v_row;

    RETURN QUERY SELECT v_row.id, v_row.status, v_row.version;
    RETURN;
  END IF;

  SELECT * INTO v_row FROM public.petroleum_gsl_configs c
    WHERE c.id = p_config_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_NOT_FOUND: configuration not found';
  END IF;
  IF v_row.status <> 'draft' THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_IMMUTABLE: only draft configurations can be edited';
  END IF;
  PERFORM public.finza_assert_petroleum_compliance_actor(
    v_row.business_id, p_actor, 'configure the Growth and Sustainability Levy');
  IF p_basis IS DISTINCT FROM 'accounting_profit' THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_INVALID: the Growth and Sustainability Levy applies to profit before tax for an OMC; only the accounting_profit basis is supported';
  END IF;
  IF p_category IS NULL OR BTRIM(p_category) <> 'A' THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_INVALID: Oil Marketing Companies fall under Category A; other categories are not supported';
  END IF;
  IF COALESCE(p_cit_deductible, FALSE) = TRUE THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_INVALID: the Growth and Sustainability Levy is not an allowable CIT deduction';
  END IF;

  UPDATE public.petroleum_gsl_configs c
    SET label = BTRIM(p_label),
        basis = p_basis,
        rate_percent = p_rate_percent,
        category = BTRIM(p_category),
        frequency = p_frequency,
        rounding_scale = p_rounding_scale,
        official_source_reference = BTRIM(p_official_source_reference),
        cit_deductible = COALESCE(p_cit_deductible, FALSE),
        effective_start_date = p_effective_start_date,
        effective_end_date = p_effective_end_date
    WHERE c.id = p_config_id
    RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id, v_row.status, v_row.version;
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_petroleum_gsl_config(
  p_config_id UUID DEFAULT NULL,
  p_approved_by UUID DEFAULT NULL
)
RETURNS TABLE (config_id UUID, status TEXT, version INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row public.petroleum_gsl_configs%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.petroleum_gsl_configs c
    WHERE c.id = p_config_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_NOT_FOUND: configuration not found';
  END IF;
  PERFORM public.finza_assert_petroleum_compliance_actor(
    v_row.business_id, p_approved_by, 'approve the Growth and Sustainability Levy configuration');
  IF v_row.status <> 'draft' THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_STATUS_INVALID: only draft configurations can be approved';
  END IF;
  IF v_row.created_by = p_approved_by THEN
    RAISE EXCEPTION 'PETROLEUM_SELF_APPROVAL_NOT_ALLOWED: the approver must differ from the preparer';
  END IF;

  UPDATE public.petroleum_gsl_configs c
    SET status = 'superseded', superseded_by_config_id = v_row.id
    WHERE c.business_id = v_row.business_id
      AND c.levy_code = v_row.levy_code
      AND c.status = 'approved'
      AND daterange(c.effective_start_date, c.effective_end_date, '[]')
          && daterange(v_row.effective_start_date, v_row.effective_end_date, '[]')
      AND v_row.effective_start_date <= c.effective_start_date
      AND v_row.effective_end_date >= c.effective_end_date;

  UPDATE public.petroleum_gsl_configs c
    SET effective_end_date = v_row.effective_start_date - 1,
        superseded_by_config_id = v_row.id
    WHERE c.business_id = v_row.business_id
      AND c.levy_code = v_row.levy_code
      AND c.status = 'approved'
      AND c.effective_start_date < v_row.effective_start_date
      AND daterange(c.effective_start_date, c.effective_end_date, '[]')
          && daterange(v_row.effective_start_date, v_row.effective_end_date, '[]');

  IF EXISTS (
    SELECT 1 FROM public.petroleum_gsl_configs c
    WHERE c.business_id = v_row.business_id
      AND c.levy_code = v_row.levy_code
      AND c.status = 'approved'
      AND c.id <> v_row.id
      AND daterange(c.effective_start_date, c.effective_end_date, '[]')
          && daterange(v_row.effective_start_date, v_row.effective_end_date, '[]')
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_INVALID: the new range partially overlaps an earlier approved configuration';
  END IF;

  UPDATE public.petroleum_gsl_configs c
    SET status = 'approved', approved_by = p_approved_by, approved_at = NOW()
    WHERE c.id = p_config_id
    RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id, v_row.status, v_row.version;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_petroleum_gsl_payment(
  p_business_id UUID DEFAULT NULL,
  p_fiscal_year INTEGER DEFAULT NULL,
  p_quarter INTEGER DEFAULT 0,
  p_payment_date DATE DEFAULT NULL,
  p_entry_type TEXT DEFAULT NULL,
  p_amount NUMERIC DEFAULT NULL,
  p_reference TEXT DEFAULT NULL,
  p_evidence_reference TEXT DEFAULT NULL,
  p_notes TEXT DEFAULT NULL,
  p_actor UUID DEFAULT NULL
)
RETURNS TABLE (payment_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row public.petroleum_gsl_payments%ROWTYPE;
BEGIN
  PERFORM public.finza_assert_petroleum_compliance_actor(
    p_business_id, p_actor, 'record GSL payments/credits');
  IF p_fiscal_year IS NULL OR p_fiscal_year NOT BETWEEN 2000 AND 2100 THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_PAYMENT_INVALID: a valid fiscal year is required';
  END IF;
  IF p_quarter IS NULL OR p_quarter NOT BETWEEN 0 AND 4 THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_PAYMENT_INVALID: quarter must be 0 (annual) or 1-4';
  END IF;
  IF p_entry_type NOT IN ('payment', 'credit') THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_PAYMENT_INVALID: entry type must be payment or credit';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_PAYMENT_INVALID: amount must be positive';
  END IF;
  IF p_reference IS NULL OR length(BTRIM(p_reference)) NOT BETWEEN 1 AND 200
     OR p_evidence_reference IS NULL OR length(BTRIM(p_evidence_reference)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_PAYMENT_INVALID: reference and evidence are required';
  END IF;

  INSERT INTO public.petroleum_gsl_payments (
    business_id, fiscal_year, quarter, payment_date, entry_type, amount,
    reference, evidence_reference, notes, created_by
  ) VALUES (
    p_business_id, p_fiscal_year, p_quarter, p_payment_date, p_entry_type, p_amount,
    BTRIM(p_reference), BTRIM(p_evidence_reference),
    NULLIF(BTRIM(COALESCE(p_notes, '')), ''), p_actor
  ) RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'PETROLEUM_GSL_PAYMENT_DUPLICATE: this payment/credit reference already exists';
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_petroleum_gsl_config(UUID, UUID, TEXT, TEXT, TEXT, NUMERIC, TEXT, TEXT, SMALLINT, TEXT, BOOLEAN, DATE, DATE, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.approve_petroleum_gsl_config(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_petroleum_gsl_payment(UUID, INTEGER, INTEGER, DATE, TEXT, NUMERIC, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_petroleum_gsl_config(UUID, UUID, TEXT, TEXT, TEXT, NUMERIC, TEXT, TEXT, SMALLINT, TEXT, BOOLEAN, DATE, DATE, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.approve_petroleum_gsl_config(UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_petroleum_gsl_payment(UUID, INTEGER, INTEGER, DATE, TEXT, NUMERIC, TEXT, TEXT, TEXT, UUID) TO service_role;


-- ----------------------------------------------------------------------------
-- 9) GSL workpapers (verified GL profit basis; quarterly and annual)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.build_petroleum_gsl_workpaper(
  p_business_id UUID DEFAULT NULL,
  p_fiscal_year INTEGER DEFAULT NULL,
  p_quarter INTEGER DEFAULT 0,
  p_accounting_profit NUMERIC DEFAULT NULL,
  p_profit_source JSONB DEFAULT NULL,
  p_adjustments JSONB DEFAULT '[]'::jsonb,
  p_prepared_by UUID DEFAULT NULL
)
RETURNS TABLE (workpaper_id UUID, status TEXT, version INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_config public.petroleum_gsl_configs%ROWTYPE;
  v_prior_workpaper public.petroleum_gsl_workpapers%ROWTYPE;
  v_row public.petroleum_gsl_workpapers%ROWTYPE;
  v_kind TEXT;
  v_period_start DATE;
  v_period_end DATE;
  v_adjustment_total NUMERIC(18,2) := 0;
  v_adjustment RECORD;
  v_adjustment_amount NUMERIC(18,2);
  v_adjustment_label TEXT;
  v_adjustment_evidence TEXT;
  v_taxable_basis NUMERIC(18,2);
  v_provision NUMERIC(18,2);
  v_prior_quarterly NUMERIC(18,2) := 0;
  v_quarter_count INTEGER := 0;
  v_payments NUMERIC(18,2) := 0;
  v_outstanding NUMERIC(18,2);
  v_missing JSONB := '[]'::jsonb;
  v_warnings JSONB := '[]'::jsonb;
  v_locked_periods JSONB := '[]'::jsonb;
  v_snapshot JSONB;
  v_version INTEGER;
  v_status TEXT;
BEGIN
  PERFORM public.finza_assert_petroleum_compliance_actor(
    p_business_id, p_prepared_by, 'build a GSL workpaper');
  IF p_fiscal_year IS NULL OR p_fiscal_year NOT BETWEEN 2000 AND 2100 THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_WORKPAPER_INVALID: a valid fiscal year is required';
  END IF;
  IF p_quarter IS NULL OR p_quarter NOT BETWEEN 0 AND 4 THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_WORKPAPER_INVALID: quarter must be 0 (annual) or 1-4';
  END IF;
  IF p_accounting_profit IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_WORKPAPER_INVALID: the verified accounting profit is required';
  END IF;
  IF p_profit_source IS NULL OR jsonb_typeof(p_profit_source) <> 'object'
     OR COALESCE(BTRIM(p_profit_source->>'source_reference'), '') = '' THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_WORKPAPER_INVALID: the profit basis must name its verified source';
  END IF;

  v_kind := CASE WHEN p_quarter = 0 THEN 'annual' ELSE 'quarterly' END;
  IF v_kind = 'annual' THEN
    v_period_start := make_date(p_fiscal_year, 1, 1);
    v_period_end := make_date(p_fiscal_year, 12, 31);
  ELSE
    v_period_start := make_date(p_fiscal_year, (p_quarter - 1) * 3 + 1, 1);
    v_period_end := (date_trunc('month', v_period_start) + interval '3 months - 1 day')::date;
  END IF;

  SELECT * INTO v_config FROM public.petroleum_gsl_configs c
    WHERE c.business_id = p_business_id
      AND c.status = 'approved'
      AND v_period_start >= c.effective_start_date
      AND v_period_end <= c.effective_end_date
      AND (c.frequency = v_kind OR c.frequency = 'both')
    ORDER BY c.version DESC LIMIT 1;
  IF v_config.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_REQUIRED: no approved GSL configuration covers this period and frequency';
  END IF;

  IF p_adjustments IS NULL OR jsonb_typeof(p_adjustments) <> 'array' THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_WORKPAPER_INVALID: adjustments must be an array';
  END IF;
  FOR v_adjustment IN SELECT value FROM jsonb_array_elements(p_adjustments)
  LOOP
    v_adjustment_amount := (v_adjustment.value->>'amount')::numeric;
    IF v_adjustment_amount IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_GSL_WORKPAPER_INVALID: every adjustment requires an amount';
    END IF;
    IF v_adjustment_amount = 0 THEN
      CONTINUE;
    END IF;
    v_adjustment_label := BTRIM(COALESCE(v_adjustment.value->>'label', ''));
    v_adjustment_evidence := BTRIM(COALESCE(v_adjustment.value->>'evidence_reference', ''));
    IF v_adjustment_label = '' OR v_adjustment_evidence = '' THEN
      v_missing := v_missing || to_jsonb(format(
        'Adjustment %s is missing a label or supporting evidence and has not been included.',
        COALESCE(NULLIF(v_adjustment_label, ''), '(unlabelled)')));
      CONTINUE;
    END IF;
    v_adjustment_total := v_adjustment_total + v_adjustment_amount;
  END LOOP;

  IF v_kind = 'annual' THEN
    IF v_config.frequency = 'both' THEN
      SELECT COALESCE(SUM(w.calculated_provision), 0), COUNT(*)
      INTO v_prior_quarterly, v_quarter_count
      FROM public.petroleum_gsl_workpapers w
      WHERE w.business_id = p_business_id
        AND w.fiscal_year = p_fiscal_year
        AND w.workpaper_kind = 'quarterly'
        AND w.status = 'approved';
      IF v_quarter_count < 4 THEN
        v_missing := v_missing || to_jsonb(format(
          'Annual true-up requires four approved quarterly workpapers; only %s are approved.',
          v_quarter_count));
      END IF;
    END IF;
  END IF;

  SELECT COALESCE(SUM(CASE WHEN p.entry_type = 'payment' THEN p.amount ELSE -p.amount END), 0)
  INTO v_payments
  FROM public.petroleum_gsl_payments p
  WHERE p.business_id = p_business_id
    AND p.fiscal_year = p_fiscal_year
    AND (v_kind = 'annual' OR p.quarter IN (0, p_quarter));

  v_taxable_basis := ROUND(p_accounting_profit + v_adjustment_total, 2);
  v_provision := ROUND(GREATEST(v_taxable_basis, 0) * v_config.rate_percent / 100,
    v_config.rounding_scale);
  v_outstanding := ROUND(v_provision - v_prior_quarterly - v_payments, 2);

  IF v_config.basis <> 'accounting_profit'
     OR BTRIM(v_config.category) <> 'A'
     OR v_config.cit_deductible = TRUE THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_CONFIG_INVALID: the approved configuration is not a supported OMC Growth and Sustainability Levy basis';
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'period_start', ap.period_start,
           'period_end', ap.period_end,
           'status', ap.status
         ) ORDER BY ap.period_start), '[]'::jsonb)
  INTO v_locked_periods
  FROM public.accounting_periods ap
  WHERE ap.business_id = p_business_id
    AND ap.period_start <= v_period_end
    AND ap.period_end >= v_period_start
    AND ap.status <> 'open';

  IF jsonb_array_length(v_locked_periods) > 0 THEN
    v_warnings := v_warnings || to_jsonb(
      'One or more accounting periods in this range are not open. The GSL workpaper reads verified posted profit and does not modify or post into those periods.'::text);
  END IF;

  SELECT * INTO v_prior_workpaper FROM public.petroleum_gsl_workpapers w
    WHERE w.business_id = p_business_id
      AND w.fiscal_year = p_fiscal_year
      AND w.quarter = p_quarter
      AND w.workpaper_kind = v_kind
    ORDER BY w.version DESC LIMIT 1
    FOR UPDATE;
  v_version := COALESCE(v_prior_workpaper.version, 0) + 1;
  v_status := CASE WHEN jsonb_array_length(v_missing) > 0 THEN 'incomplete' ELSE 'draft' END;

  v_snapshot := jsonb_build_object(
    'schema_version', 1,
    'business_id', p_business_id,
    'fiscal_year', p_fiscal_year,
    'quarter', p_quarter,
    'workpaper_kind', v_kind,
    'period_start_date', v_period_start,
    'period_end_date', v_period_end,
    'config_id', v_config.id,
    'config_version', v_config.version,
    'levy_code', v_config.levy_code,
    'basis', v_config.basis,
    'rate_percent', v_config.rate_percent,
    'category', v_config.category,
    'cit_deductible', v_config.cit_deductible,
    'official_source_reference', v_config.official_source_reference,
    'accounting_profit', p_accounting_profit,
    'profit_source', p_profit_source,
    'adjustments', p_adjustments,
    'adjustment_total', v_adjustment_total,
    'taxable_basis', v_taxable_basis,
    'calculated_provision', v_provision,
    'prior_quarterly_provision', v_prior_quarterly,
    'approved_quarter_count', v_quarter_count,
    'payments_credits', v_payments,
    'outstanding', v_outstanding,
    'missing_info', v_missing,
    'warnings', v_warnings,
    'locked_periods', v_locked_periods
  );

  INSERT INTO public.petroleum_gsl_workpapers (
    business_id, fiscal_year, quarter, workpaper_kind, period_start_date,
    period_end_date, version, status, config_id, config_version, basis,
    rate_percent, accounting_profit, adjustments, adjustment_total,
    taxable_basis, calculated_provision, prior_quarterly_provision,
    payments_credits, outstanding, cit_deductible, profit_source, snapshot,
    missing_info, calculation_hash, prepared_by, supersedes_workpaper_id
  ) VALUES (
    p_business_id, p_fiscal_year, p_quarter, v_kind, v_period_start,
    v_period_end, v_version, v_status, v_config.id, v_config.version,
    v_config.basis, v_config.rate_percent, p_accounting_profit, p_adjustments,
    v_adjustment_total, v_taxable_basis, v_provision, v_prior_quarterly,
    v_payments, v_outstanding, v_config.cit_deductible, p_profit_source,
    v_snapshot, v_missing, md5(v_snapshot::text), p_prepared_by,
    CASE WHEN v_prior_workpaper.status = 'approved' THEN v_prior_workpaper.id ELSE NULL END
  ) RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id, v_row.status, v_row.version;
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_petroleum_gsl_workpaper(
  p_workpaper_id UUID DEFAULT NULL,
  p_approved_by UUID DEFAULT NULL
)
RETURNS TABLE (workpaper_id UUID, status TEXT, version INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row public.petroleum_gsl_workpapers%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.petroleum_gsl_workpapers w
    WHERE w.id = p_workpaper_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_WORKPAPER_NOT_FOUND: workpaper not found';
  END IF;
  PERFORM public.finza_assert_petroleum_compliance_actor(
    v_row.business_id, p_approved_by, 'approve a GSL workpaper');
  IF v_row.status <> 'draft' THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_WORKPAPER_STATUS_INVALID: only a complete draft workpaper can be approved (status: %)', v_row.status;
  END IF;
  IF v_row.prepared_by = p_approved_by THEN
    RAISE EXCEPTION 'PETROLEUM_SELF_APPROVAL_NOT_ALLOWED: the approver must differ from the preparer';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.petroleum_gsl_payments p
    WHERE p.business_id = v_row.business_id
      AND p.fiscal_year = v_row.fiscal_year
      AND (v_row.workpaper_kind = 'annual' OR p.quarter IN (0, v_row.quarter))
      AND p.created_at > v_row.prepared_at
  ) OR NOT EXISTS (
    SELECT 1 FROM public.petroleum_gsl_configs c
    WHERE c.id = v_row.config_id AND c.status = 'approved'
      AND c.version = v_row.config_version
  ) OR EXISTS (
    SELECT 1 FROM public.petroleum_gsl_workpapers w
    WHERE w.business_id = v_row.business_id
      AND w.fiscal_year = v_row.fiscal_year
      AND w.workpaper_kind = 'quarterly'
      AND w.status = 'approved'
      AND w.approved_at > v_row.prepared_at
      AND v_row.workpaper_kind = 'annual'
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_GSL_WORKPAPER_STALE: underlying payments, configuration or quarterly workpapers changed; rebuild the workpaper';
  END IF;

  UPDATE public.petroleum_gsl_workpapers w
    SET status = 'superseded'
    WHERE w.business_id = v_row.business_id
      AND w.fiscal_year = v_row.fiscal_year
      AND w.quarter = v_row.quarter
      AND w.workpaper_kind = v_row.workpaper_kind
      AND w.status = 'approved'
      AND w.id <> v_row.id;

  UPDATE public.petroleum_gsl_workpapers w
    SET status = 'approved', approved_by = p_approved_by, approved_at = NOW()
    WHERE w.id = p_workpaper_id
    RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id, v_row.status, v_row.version;
END;
$$;

REVOKE ALL ON FUNCTION public.build_petroleum_gsl_workpaper(UUID, INTEGER, INTEGER, NUMERIC, JSONB, JSONB, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.approve_petroleum_gsl_workpaper(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.build_petroleum_gsl_workpaper(UUID, INTEGER, INTEGER, NUMERIC, JSONB, JSONB, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.approve_petroleum_gsl_workpaper(UUID, UUID) TO service_role;

-- ----------------------------------------------------------------------------
-- 10) CIT integration view (read-only; existing CIT remains authoritative)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_petroleum_cit_integration(
  p_business_id UUID DEFAULT NULL,
  p_fiscal_year INTEGER DEFAULT NULL,
  p_actor UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_start DATE;
  v_end DATE;
  v_existing_cit NUMERIC(18,2) := 0;
  v_cit_rows JSONB := '[]'::jsonb;
  v_cit_adjustments NUMERIC(18,2) := 0;
  v_gsl_addback NUMERIC(18,2) := 0;
  v_gsl_total NUMERIC(18,2) := 0;
  v_has_annual BOOLEAN := FALSE;
  v_petroleum_revenue NUMERIC(18,2) := 0;
  v_petroleum_expense NUMERIC(18,2) := 0;
  v_unposted_batches INTEGER := 0;
  v_unposted_events INTEGER := 0;
BEGIN
  PERFORM public.finza_assert_petroleum_compliance_actor(
    p_business_id, p_actor, 'view the petroleum CIT integration');
  IF p_fiscal_year IS NULL OR p_fiscal_year NOT BETWEEN 2000 AND 2100 THEN
    RAISE EXCEPTION 'PETROLEUM_CIT_INVALID: a valid fiscal year is required';
  END IF;
  v_start := make_date(p_fiscal_year, 1, 1);
  v_end := make_date(p_fiscal_year, 12, 31);

  SELECT COALESCE(SUM(p.cit_amount), 0),
         COALESCE(jsonb_agg(jsonb_build_object(
           'id', p.id,
           'provision_type', p.provision_type,
           'period_label', p.period_label,
           'fiscal_year', p.fiscal_year,
           'quarter', p.quarter,
           'period_start', p.period_start,
           'period_end', p.period_end,
           'chargeable_income', p.chargeable_income,
           'cit_amount', p.cit_amount,
           'status', p.status
         ) ORDER BY p.created_at DESC), '[]'::jsonb)
  INTO v_existing_cit, v_cit_rows
  FROM public.cit_provisions p
  WHERE p.business_id = p_business_id
    AND (
      (p.period_start IS NOT NULL
        AND p.period_start >= v_start AND p.period_start <= v_end)
      OR (p.period_start IS NULL AND (
        p.fiscal_year = p_fiscal_year
        OR (p.fiscal_year IS NULL
            AND p.period_label LIKE '%' || p_fiscal_year::text || '%')
      ))
    );

  SELECT COALESCE(SUM(CASE WHEN a.adjustment_type = 'add_back' THEN a.amount ELSE -a.amount END), 0)
  INTO v_cit_adjustments
  FROM public.cit_adjustments a
  JOIN public.cit_provisions p ON p.id = a.provision_id
  WHERE p.business_id = p_business_id
    AND (
      (p.period_start IS NOT NULL
        AND p.period_start >= v_start AND p.period_start <= v_end)
      OR (p.period_start IS NULL AND (
        p.fiscal_year = p_fiscal_year
        OR (p.fiscal_year IS NULL
            AND p.period_label LIKE '%' || p_fiscal_year::text || '%')
      ))
    );

  SELECT EXISTS (
    SELECT 1 FROM public.petroleum_gsl_workpapers w
    WHERE w.business_id = p_business_id
      AND w.fiscal_year = p_fiscal_year
      AND w.workpaper_kind = 'annual'
      AND w.status = 'approved'
  ) INTO v_has_annual;

  SELECT COALESCE(SUM(w.calculated_provision), 0),
         COALESCE(SUM(CASE WHEN w.cit_deductible = FALSE THEN w.calculated_provision ELSE 0 END), 0)
  INTO v_gsl_total, v_gsl_addback
  FROM public.petroleum_gsl_workpapers w
  WHERE w.business_id = p_business_id
    AND w.fiscal_year = p_fiscal_year
    AND w.status = 'approved'
    AND w.workpaper_kind = CASE WHEN v_has_annual THEN 'annual' ELSE 'quarterly' END;

  SELECT
    COALESCE(SUM(CASE WHEN a.type IN ('income', 'revenue') THEN jl.credit - jl.debit ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN a.type = 'expense' THEN jl.debit - jl.credit ELSE 0 END), 0)
  INTO v_petroleum_revenue, v_petroleum_expense
  FROM public.journal_entry_lines jl
  JOIN public.journal_entries je ON je.id = jl.journal_entry_id
  JOIN public.accounts a ON a.id = jl.account_id
  WHERE je.business_id = p_business_id
    AND je.date BETWEEN v_start AND v_end
    AND je.reference_type IN (
      'petroleum_batch', 'petroleum_batch_reversal',
      'petroleum_financial', 'petroleum_financial_reversal'
    );

  SELECT count(*) INTO v_unposted_batches
  FROM public.petroleum_sales_batches b
  WHERE b.business_id = p_business_id
    AND b.business_date BETWEEN v_start AND v_end
    AND b.status = 'accepted'
    AND NOT EXISTS (
      SELECT 1 FROM public.petroleum_batch_reviews r
      WHERE r.batch_id = b.id AND r.review_kind = 'original' AND r.status = 'posted'
    );

  SELECT count(*) INTO v_unposted_events
  FROM public.petroleum_financial_events e
  WHERE e.business_id = p_business_id
    AND e.business_date BETWEEN v_start AND v_end
    AND e.status = 'validated';

  RETURN jsonb_build_object(
    'fiscal_year', p_fiscal_year,
    'period_start_date', v_start,
    'period_end_date', v_end,
    'existing_cit', jsonb_build_object(
      'provision_total', v_existing_cit,
      'adjustments_total', v_cit_adjustments,
      'provisions', v_cit_rows
    ),
    'gsl', jsonb_build_object(
      'total_provision', v_gsl_total,
      'suggested_cit_add_back', v_gsl_addback,
      'annual_workpaper_used', v_has_annual
    ),
    'petroleum_posted', jsonb_build_object(
      'revenue', v_petroleum_revenue,
      'expense', v_petroleum_expense
    ),
    'posting_completeness', jsonb_build_object(
      'unposted_batches', v_unposted_batches,
      'unposted_financial_events', v_unposted_events,
      'fully_posted', v_unposted_batches = 0 AND v_unposted_events = 0
    ),
    'provisional', v_unposted_batches > 0 OR v_unposted_events > 0
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_petroleum_cit_integration(UUID, INTEGER, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_petroleum_cit_integration(UUID, INTEGER, UUID) TO service_role;


-- ----------------------------------------------------------------------------
-- 10b) VAT workpaper-to-return reconciliation (read-only)
-- ----------------------------------------------------------------------------
-- Uses the existing vat_returns.input_adjustment mechanism. The required
-- adjustment is the difference between the approved workpaper's recoverable
-- input tax and the return's ledger-derived input tax, so non-deductible input
-- and excluded payment/reversal debits are removed explicitly rather than
-- silently changing the return engine.
CREATE OR REPLACE FUNCTION public.get_petroleum_vat_return_reconciliation(
  p_business_id UUID DEFAULT NULL,
  p_period_start_date DATE DEFAULT NULL,
  p_period_end_date DATE DEFAULT NULL,
  p_vat_return_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_workpaper public.petroleum_vat_workpapers%ROWTYPE;
  v_return public.vat_returns%ROWTYPE;
  v_fingerprint TEXT;
  v_stale BOOLEAN := FALSE;
  v_base_input NUMERIC(18,2) := 0;
  v_required_input_adjustment NUMERIC(18,2) := 0;
  v_input_difference NUMERIC(18,2) := 0;
  v_adjustment_difference NUMERIC(18,2) := 0;
  v_ledger JSONB := '[]'::jsonb;
  v_ledger_input NUMERIC(18,2) := 0;
  v_ledger_output NUMERIC(18,2) := 0;
  v_return_output_base NUMERIC(18,2) := 0;
  v_return_output_difference NUMERIC(18,2) := 0;
  v_output_base NUMERIC(18,2) := 0;
  v_output_difference NUMERIC(18,2) := 0;
  v_output_recognized BOOLEAN := FALSE;
  v_reasons JSONB := '[]'::jsonb;
BEGIN
  IF p_business_id IS NULL OR p_period_start_date IS NULL OR p_period_end_date IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_RECONCILIATION_INVALID: business and period are required';
  END IF;

  SELECT * INTO v_workpaper FROM public.petroleum_vat_workpapers w
    WHERE w.business_id = p_business_id
      AND w.period_start_date = p_period_start_date
      AND w.period_end_date = p_period_end_date
    ORDER BY w.version DESC LIMIT 1;

  IF p_vat_return_id IS NOT NULL THEN
    SELECT * INTO v_return FROM public.vat_returns r
      WHERE r.id = p_vat_return_id
        AND r.business_id = p_business_id
        AND r.deleted_at IS NULL;
  ELSE
    SELECT * INTO v_return FROM public.vat_returns r
      WHERE r.business_id = p_business_id
        AND r.period_start_date = p_period_start_date
        AND r.period_end_date = p_period_end_date
        AND r.deleted_at IS NULL
      ORDER BY r.created_at DESC LIMIT 1;
  END IF;

  IF v_workpaper.id IS NULL THEN
    RETURN jsonb_build_object(
      'business_id', p_business_id,
      'period_start_date', p_period_start_date,
      'period_end_date', p_period_end_date,
      'workpaper', NULL,
      'vat_return', CASE WHEN v_return.id IS NULL THEN NULL ELSE jsonb_build_object(
        'id', v_return.id,
        'status', v_return.status,
        'input_adjustment', v_return.input_adjustment,
        'total_input_tax', v_return.total_input_tax,
        'total_output_tax', v_return.total_output_tax
      ) END,
      'differences', jsonb_build_object(
        'required_input_adjustment', 0,
        'input_adjustment_difference', 0,
        'input_tax_difference', 0,
        'output_tax_difference', 0,
        'return_output_difference', 0
      ),
      'output_recognized', TRUE,
      'reconciled', TRUE,
      'blocking_reasons', '[]'::jsonb
    );
  END IF;

  v_fingerprint := public.finza_petroleum_vat_source_fingerprint(
    v_workpaper.business_id, v_workpaper.period_start_date, v_workpaper.period_end_date);
  v_stale := v_workpaper.source_fingerprint IS DISTINCT FROM v_fingerprint;

  IF v_workpaper.status <> 'approved' THEN
    v_reasons := v_reasons || to_jsonb(format(
      'The latest petroleum VAT workpaper (v%s) is %s; only an approved workpaper can be reconciled.',
      v_workpaper.version, v_workpaper.status));
  END IF;
  IF v_stale THEN
    v_reasons := v_reasons || to_jsonb(
      'Underlying VAT source data or ledger figures changed after the workpaper was prepared; rebuild and re-approve it.'::text);
  END IF;

  v_output_recognized := v_workpaper.taxable_petroleum_supplies <= 0
    OR (v_workpaper.taxable_output_confirmed = TRUE
        AND v_workpaper.existing_vat_output_tax > 0);
  IF NOT v_output_recognized THEN
    v_reasons := v_reasons || to_jsonb(
      'Taxable petroleum supplies exist but the corresponding output tax has not been confirmed in the existing VAT ledger with source and evidence references.'::text);
  END IF;

  IF v_return.id IS NULL THEN
    v_reasons := v_reasons || to_jsonb(
      'No VAT return exists for this period; create the return before reconciling.'::text);
  ELSE
    -- Reconcile to the current ledger, not to a stored total whose inclusion of
    -- input_adjustment differs between Finza VAT calculation versions. The
    -- ledger extractor is the same source used to calculate the return.
    v_ledger := public.extract_tax_return_from_ledger(
      v_workpaper.business_id, v_workpaper.period_start_date, v_workpaper.period_end_date);
    SELECT
      COALESCE(SUM(COALESCE((entry->>'period_debits')::NUMERIC, 0)), 0),
      COALESCE(SUM(COALESCE((entry->>'period_credits')::NUMERIC, 0)), 0)
    INTO v_ledger_input, v_ledger_output
    FROM jsonb_array_elements(v_ledger) AS entry;

    v_base_input := ROUND(v_ledger_input, 2);
    v_required_input_adjustment := ROUND(
      COALESCE(v_workpaper.recoverable_input_tax, 0) - v_base_input, 2);
    v_input_difference := ROUND(
      v_base_input + COALESCE(v_return.input_adjustment, 0) - COALESCE(v_workpaper.recoverable_input_tax, 0), 2);
    v_adjustment_difference := ROUND(
      COALESCE(v_return.input_adjustment, 0) - v_required_input_adjustment, 2);

    IF ABS(v_adjustment_difference) > 0.01 THEN
      v_reasons := v_reasons || to_jsonb(format(
        'The VAT return input adjustment is %s but %s is required to reconcile to the approved workpaper (recorded minus required: %s).',
        COALESCE(v_return.input_adjustment, 0), v_required_input_adjustment, v_adjustment_difference));
    END IF;
    IF ABS(v_input_difference) > 0.01 THEN
      v_reasons := v_reasons || to_jsonb(format(
        'VAT return adjusted input tax differs from the approved workpaper by %s after adjustment.',
        v_input_difference));
    END IF;

    v_output_base := ROUND(v_ledger_output, 2);
    v_output_difference := ROUND(
      v_output_base - COALESCE(v_workpaper.existing_vat_output_tax, 0), 2);
    IF ABS(v_output_difference) > 0.01 THEN
      v_reasons := v_reasons || to_jsonb(format(
        'Current ledger output tax differs from the existing ledger figure recorded by the workpaper by %s.',
        v_output_difference));
    END IF;

    v_return_output_base := ROUND(
      COALESCE(v_return.total_output_tax, 0) - COALESCE(v_return.output_adjustment, 0), 2);
    v_return_output_difference := ROUND(v_return_output_base - v_output_base, 2);
    IF ABS(v_return_output_difference) > 0.01 THEN
      v_reasons := v_reasons || to_jsonb(format(
        'The VAT return output tax is stale against the current ledger by %s; recalculate the return before submission.',
        v_return_output_difference));
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'business_id', p_business_id,
    'period_start_date', p_period_start_date,
    'period_end_date', p_period_end_date,
    'workpaper', jsonb_build_object(
      'id', v_workpaper.id,
      'version', v_workpaper.version,
      'status', v_workpaper.status,
      'stale', v_stale,
      'source_fingerprint', v_workpaper.source_fingerprint,
      'recoverable_input_tax', v_workpaper.recoverable_input_tax,
      'non_deductible_input_tax', v_workpaper.non_deductible_input_tax,
      'existing_vat_output_tax', v_workpaper.existing_vat_output_tax,
      'taxable_petroleum_supplies', v_workpaper.taxable_petroleum_supplies,
      'taxable_output_confirmed', v_workpaper.taxable_output_confirmed,
      'taxable_output_reference', v_workpaper.taxable_output_reference,
      'taxable_output_evidence_reference', v_workpaper.taxable_output_evidence_reference
    ),
    'vat_return', CASE WHEN v_return.id IS NULL THEN NULL ELSE jsonb_build_object(
      'id', v_return.id,
      'status', v_return.status,
      'input_adjustment', COALESCE(v_return.input_adjustment, 0),
      'total_input_tax', COALESCE(v_return.total_input_tax, 0),
      'ledger_input_tax', v_base_input,
      'ledger_output_tax', v_output_base,
      'total_output_tax', COALESCE(v_return.total_output_tax, 0),
      'output_adjustment', COALESCE(v_return.output_adjustment, 0),
      'net_vat_payable', COALESCE(v_return.net_vat_payable, 0),
      'net_vat_refund', COALESCE(v_return.net_vat_refund, 0)
    ) END,
    'differences', jsonb_build_object(
      'required_input_adjustment', v_required_input_adjustment,
      'input_adjustment_difference', v_adjustment_difference,
      'input_tax_difference', v_input_difference,
      'output_tax_difference', v_output_difference,
      'return_output_difference', v_return_output_difference
    ),
    'output_recognized', v_output_recognized,
    'reconciled', jsonb_array_length(v_reasons) = 0,
    'blocking_reasons', v_reasons
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.assert_petroleum_vat_return_reconciled(
  p_vat_return_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_return public.vat_returns%ROWTYPE;
  v_reconciliation JSONB;
BEGIN
  SELECT * INTO v_return FROM public.vat_returns r
    WHERE r.id = p_vat_return_id AND r.deleted_at IS NULL;
  IF v_return.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_RETURN_NOT_FOUND: VAT return not found';
  END IF;

  v_reconciliation := public.get_petroleum_vat_return_reconciliation(
    v_return.business_id, v_return.period_start_date, v_return.period_end_date, v_return.id);

  IF COALESCE((v_reconciliation->>'reconciled')::boolean, FALSE) = FALSE THEN
    RAISE EXCEPTION 'PETROLEUM_VAT_RETURN_NOT_RECONCILED: %',
      (v_reconciliation->'blocking_reasons')::text;
  END IF;

  RETURN v_reconciliation;
END;
$$;

REVOKE ALL ON FUNCTION public.get_petroleum_vat_return_reconciliation(UUID, DATE, DATE, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_petroleum_vat_return_reconciled(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_petroleum_vat_return_reconciliation(UUID, DATE, DATE, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.assert_petroleum_vat_return_reconciled(UUID) TO service_role;


-- ----------------------------------------------------------------------------
-- 11) Source changes invalidate approved workpapers
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.finza_invalidate_vat_workpapers_period()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  UPDATE public.petroleum_vat_workpapers w
  SET status = 'incomplete',
      missing_info = w.missing_info || to_jsonb(
        'Underlying VAT source data changed after approval; rebuild and re-approve the workpaper.'::text)
  WHERE w.business_id = NEW.business_id
    AND w.period_start_date = NEW.period_start_date
    AND w.period_end_date = NEW.period_end_date
    AND w.status = 'approved';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.finza_invalidate_vat_workpapers_override()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  UPDATE public.petroleum_vat_workpapers w
  SET status = 'incomplete',
      missing_info = w.missing_info || to_jsonb(
        'A supply-recognition override changed after approval; rebuild and re-approve the workpaper.'::text)
  FROM public.petroleum_sales_batches b
  WHERE b.id = NEW.batch_id
    AND w.business_id = NEW.business_id
    AND b.business_date BETWEEN w.period_start_date AND w.period_end_date
    AND w.status = 'approved';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.finza_invalidate_vat_workpapers_classification()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  UPDATE public.petroleum_vat_workpapers w
  SET status = 'incomplete',
      missing_info = w.missing_info || to_jsonb(
        'A VAT classification changed for a product sold in this period; rebuild and re-approve the workpaper.'::text)
  WHERE w.business_id = NEW.business_id
    AND w.status = 'approved'
    AND w.period_start_date <= NEW.effective_end_date
    AND w.period_end_date >= NEW.effective_start_date
    AND EXISTS (
      SELECT 1
      FROM public.petroleum_sales_batch_lines l
      JOIN public.petroleum_sales_batches b ON b.id = l.batch_id
      WHERE b.business_id = NEW.business_id
        AND l.product_id = NEW.product_id
        AND b.business_date BETWEEN w.period_start_date AND w.period_end_date
    );
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.finza_invalidate_vat_workpapers_config()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  UPDATE public.petroleum_vat_workpapers w
  SET status = 'incomplete',
      missing_info = w.missing_info || to_jsonb(
        'The apportionment configuration used by this workpaper changed after approval; rebuild and re-approve it.'::text)
  WHERE w.business_id = NEW.business_id
    AND w.status = 'approved'
    AND w.config_id = NEW.id;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.finza_invalidate_gsl_workpapers_payment()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  UPDATE public.petroleum_gsl_workpapers w
  SET status = 'incomplete',
      missing_info = w.missing_info || to_jsonb(
        'GSL payments/credits changed after approval; rebuild and re-approve the workpaper.'::text)
  WHERE w.business_id = NEW.business_id
    AND w.fiscal_year = NEW.fiscal_year
    AND (w.workpaper_kind = 'annual' OR NEW.quarter = 0 OR NEW.quarter = w.quarter)
    AND w.status = 'approved';
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.finza_invalidate_gsl_workpapers_config()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  UPDATE public.petroleum_gsl_workpapers w
  SET status = 'incomplete',
      missing_info = w.missing_info || to_jsonb(
        'The approved GSL configuration changed after approval; rebuild and re-approve the workpaper.'::text)
  WHERE w.business_id = NEW.business_id
    AND w.status = 'approved'
    AND w.config_id = NEW.id;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.finza_invalidate_annual_gsl_on_quarter_approval()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  IF NEW.status = 'approved' AND NEW.workpaper_kind = 'quarterly'
     AND OLD.status IS DISTINCT FROM 'approved' THEN
    UPDATE public.petroleum_gsl_workpapers w
    SET status = 'incomplete',
        missing_info = w.missing_info || to_jsonb(
          'A quarterly GSL workpaper was approved after this annual true-up; rebuild the annual workpaper.'::text)
    WHERE w.business_id = NEW.business_id
      AND w.fiscal_year = NEW.fiscal_year
      AND w.workpaper_kind = 'annual'
      AND w.status = 'approved';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS finza_invalidate_vat_workpapers_allocations ON public.petroleum_vat_input_allocations;
CREATE TRIGGER finza_invalidate_vat_workpapers_allocations
  AFTER INSERT OR UPDATE ON public.petroleum_vat_input_allocations
  FOR EACH ROW EXECUTE FUNCTION public.finza_invalidate_vat_workpapers_period();

DROP TRIGGER IF EXISTS finza_invalidate_vat_workpapers_turnover ON public.petroleum_vat_turnover_bases;
CREATE TRIGGER finza_invalidate_vat_workpapers_turnover
  AFTER INSERT OR UPDATE ON public.petroleum_vat_turnover_bases
  FOR EACH ROW EXECUTE FUNCTION public.finza_invalidate_vat_workpapers_period();

DROP TRIGGER IF EXISTS finza_invalidate_vat_workpapers_override ON public.petroleum_vat_supply_overrides;
CREATE TRIGGER finza_invalidate_vat_workpapers_override
  AFTER INSERT OR UPDATE ON public.petroleum_vat_supply_overrides
  FOR EACH ROW EXECUTE FUNCTION public.finza_invalidate_vat_workpapers_override();

DROP TRIGGER IF EXISTS finza_invalidate_vat_workpapers_classification ON public.petroleum_vat_product_classifications;
CREATE TRIGGER finza_invalidate_vat_workpapers_classification
  AFTER INSERT OR UPDATE ON public.petroleum_vat_product_classifications
  FOR EACH ROW EXECUTE FUNCTION public.finza_invalidate_vat_workpapers_classification();

DROP TRIGGER IF EXISTS finza_invalidate_vat_workpapers_config ON public.petroleum_vat_apportionment_configs;
CREATE TRIGGER finza_invalidate_vat_workpapers_config
  AFTER INSERT OR UPDATE ON public.petroleum_vat_apportionment_configs
  FOR EACH ROW EXECUTE FUNCTION public.finza_invalidate_vat_workpapers_config();

DROP TRIGGER IF EXISTS finza_invalidate_gsl_workpapers_payment ON public.petroleum_gsl_payments;
CREATE TRIGGER finza_invalidate_gsl_workpapers_payment
  AFTER INSERT OR UPDATE ON public.petroleum_gsl_payments
  FOR EACH ROW EXECUTE FUNCTION public.finza_invalidate_gsl_workpapers_payment();

DROP TRIGGER IF EXISTS finza_invalidate_gsl_workpapers_config ON public.petroleum_gsl_configs;
CREATE TRIGGER finza_invalidate_gsl_workpapers_config
  AFTER INSERT OR UPDATE ON public.petroleum_gsl_configs
  FOR EACH ROW EXECUTE FUNCTION public.finza_invalidate_gsl_workpapers_config();

DROP TRIGGER IF EXISTS finza_invalidate_annual_gsl_on_quarter_approval ON public.petroleum_gsl_workpapers;
CREATE TRIGGER finza_invalidate_annual_gsl_on_quarter_approval
  AFTER UPDATE ON public.petroleum_gsl_workpapers
  FOR EACH ROW EXECUTE FUNCTION public.finza_invalidate_annual_gsl_on_quarter_approval();

REVOKE ALL ON FUNCTION public.finza_invalidate_vat_workpapers_period() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finza_invalidate_vat_workpapers_override() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finza_invalidate_vat_workpapers_classification() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finza_invalidate_vat_workpapers_config() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finza_invalidate_gsl_workpapers_payment() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finza_invalidate_gsl_workpapers_config() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finza_invalidate_annual_gsl_on_quarter_approval() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finza_invalidate_vat_workpapers_period() TO service_role;
GRANT EXECUTE ON FUNCTION public.finza_invalidate_vat_workpapers_override() TO service_role;
GRANT EXECUTE ON FUNCTION public.finza_invalidate_vat_workpapers_classification() TO service_role;
GRANT EXECUTE ON FUNCTION public.finza_invalidate_vat_workpapers_config() TO service_role;
GRANT EXECUTE ON FUNCTION public.finza_invalidate_gsl_workpapers_payment() TO service_role;
GRANT EXECUTE ON FUNCTION public.finza_invalidate_gsl_workpapers_config() TO service_role;
GRANT EXECUTE ON FUNCTION public.finza_invalidate_annual_gsl_on_quarter_approval() TO service_role;
