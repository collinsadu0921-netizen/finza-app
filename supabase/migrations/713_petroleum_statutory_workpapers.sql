-- ============================================================================
-- Migration 713: Petroleum Stage 09 — statutory workpapers, reconciliation,
-- filing and payment tracking
-- ============================================================================
-- Scope: Service/Professional Petroleum Tax module.
--
-- This migration adds only the persistence and control layer for statutory
-- workpapers and compliance tracking. Calculations remain in Stage 05, posting
-- remains in Stage 06 and the ledger remains the accounting source of truth.
-- Nothing here posts journals, files a return, pays a tax or calls GRA/NPA.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Approved statutory obligation configuration (tenant-scoped)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_statutory_obligation_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  component_id UUID NOT NULL REFERENCES public.petroleum_price_components(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  reporting_frequency TEXT NOT NULL
    CHECK (reporting_frequency IN ('monthly', 'quarterly', 'annual')),
  -- 'internal_reconciliation' means no verified official return format exists.
  return_type TEXT NOT NULL
    CHECK (return_type IN ('internal_reconciliation', 'statutory_return')),
  filing_authority TEXT NOT NULL
    CHECK (length(BTRIM(filing_authority)) BETWEEN 1 AND 120),
  responsible_entity TEXT NOT NULL
    CHECK (responsible_entity IN ('omc', 'bidec', 'marketer', 'dealer', 'importer', 'other')),
  requires_filing BOOLEAN NOT NULL,
  -- Due date is derived, never hardcoded: period end + month offset, then the
  -- configured day of month (clamped to the month end by the application).
  due_month_offset SMALLINT NOT NULL
    CHECK (due_month_offset BETWEEN 0 AND 12),
  due_day_of_month SMALLINT NOT NULL
    CHECK (due_day_of_month BETWEEN 1 AND 31),
  required_document_codes TEXT[] NOT NULL DEFAULT '{}'::TEXT[],
  official_source_reference TEXT NOT NULL
    CHECK (length(BTRIM(official_source_reference)) BETWEEN 1 AND 300),
  effective_start_date DATE NOT NULL,
  effective_end_date DATE NOT NULL
    CHECK (effective_end_date >= effective_start_date),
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
    REFERENCES public.petroleum_statutory_obligation_configs(id)
    DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT petroleum_statutory_obligation_configs_key
    UNIQUE (business_id, component_id, version),
  CONSTRAINT petroleum_statutory_obligation_configs_no_conflict
    EXCLUDE USING GIST (
      business_id WITH =,
      component_id WITH =,
      daterange(effective_start_date, effective_end_date, '[]') WITH &&
    )
    WHERE (status = 'approved')
);

COMMENT ON TABLE public.petroleum_statutory_obligation_configs IS
  'Tenant-approved, effective-dated statutory obligation configuration: frequency, return type, authority, responsible entity, due-date rule, required documents and official source. No rate, deadline or responsible party is hardcoded.';

CREATE INDEX IF NOT EXISTS petroleum_statutory_obligation_configs_business_idx
  ON public.petroleum_statutory_obligation_configs (business_id, component_id, effective_start_date DESC);

DROP TRIGGER IF EXISTS petroleum_statutory_obligation_configs_updated_at
  ON public.petroleum_statutory_obligation_configs;
CREATE TRIGGER petroleum_statutory_obligation_configs_updated_at
  BEFORE UPDATE ON public.petroleum_statutory_obligation_configs
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ----------------------------------------------------------------------------
-- 2) Versioned statutory workpapers
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_statutory_workpapers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  period_start_date DATE NOT NULL,
  period_end_date DATE NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'incomplete', 'pending_review', 'approved', 'superseded')),
  source_fingerprint TEXT NOT NULL
    CHECK (source_fingerprint ~ '^[0-9a-f]{32,64}$'),
  calculated_total NUMERIC(18,2) NOT NULL DEFAULT 0,
  recognized_total NUMERIC(18,2) NOT NULL DEFAULT 0,
  omc_remittable_total NUMERIC(18,2) NOT NULL DEFAULT 0,
  source_net_total NUMERIC(18,2) NOT NULL DEFAULT 0,
  posted_net_total NUMERIC(18,2) NOT NULL DEFAULT 0,
  reconciliation JSONB NOT NULL CHECK (jsonb_typeof(reconciliation) = 'object'),
  missing_info JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(missing_info) = 'array'),
  snapshot JSONB NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  calculation_hash TEXT NOT NULL,
  prepared_by UUID NOT NULL REFERENCES auth.users(id),
  prepared_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  submitted_by UUID REFERENCES auth.users(id),
  submitted_at TIMESTAMPTZ,
  approved_by UUID REFERENCES auth.users(id),
  approved_at TIMESTAMPTZ,
  supersedes_workpaper_id UUID
    REFERENCES public.petroleum_statutory_workpapers(id)
    DEFERRABLE INITIALLY DEFERRED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_statutory_workpapers_period_check
    CHECK (period_end_date >= period_start_date),
  CONSTRAINT petroleum_statutory_workpapers_key
    UNIQUE (business_id, period_start_date, period_end_date, version)
);

COMMENT ON TABLE public.petroleum_statutory_workpapers IS
  'Versioned, reviewable statutory reconciliation workpapers. They summarize calculated and recognised petroleum components, source batches, posted reviews and journals. No journal, return or payment is created.';

CREATE INDEX IF NOT EXISTS petroleum_statutory_workpapers_period_idx
  ON public.petroleum_statutory_workpapers (business_id, period_start_date DESC, version DESC);

-- ----------------------------------------------------------------------------
-- 3) Workpaper component/product lines
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_statutory_workpaper_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  workpaper_id UUID NOT NULL
    REFERENCES public.petroleum_statutory_workpapers(id) ON DELETE CASCADE,
  component_id UUID NOT NULL REFERENCES public.petroleum_price_components(id),
  component_code TEXT NOT NULL,
  component_name TEXT NOT NULL,
  classification TEXT NOT NULL,
  product_id UUID REFERENCES public.petroleum_products(id),
  product_code TEXT,
  product_name TEXT,
  quantity NUMERIC(18,6) NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  unit TEXT CHECK (unit IS NULL OR unit IN ('litres', 'kilograms')),
  rule_id UUID REFERENCES public.petroleum_tax_rules(id),
  rule_version INTEGER,
  calculation_basis TEXT,
  rate_percent NUMERIC(9,6),
  fixed_amount NUMERIC(18,6),
  percentage_base TEXT,
  rule_effective_start_date DATE,
  rule_effective_end_date DATE,
  source_id UUID REFERENCES public.petroleum_reference_sources(id),
  source_reference TEXT,
  liable_party TEXT,
  collecting_party TEXT,
  remitting_party TEXT,
  payee_authority TEXT,
  tax_point TEXT,
  treatment TEXT NOT NULL CHECK (treatment IN (
    'omc_remittable',
    'bidec_remitted',
    'non_tax_margin',
    'claim_recovery',
    'no_entry_required',
    'blocked'
  )),
  calculated_amount NUMERIC(18,2) NOT NULL DEFAULT 0,
  recognized_liability NUMERIC(18,2) NOT NULL DEFAULT 0,
  source_reported_amount NUMERIC(18,2) NOT NULL DEFAULT 0,
  variance NUMERIC(18,2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN (
    'ready', 'discrepancy', 'blocked', 'no_entry', 'supplier_borne', 'unrecognized'
  )),
  batch_refs JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(batch_refs) = 'array'),
  journal_refs JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(journal_refs) = 'array'),
  issues JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(issues) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE public.petroleum_statutory_workpaper_lines IS
  'Immutable component/product reconciliation lines: quantity, approved rule and effective rate, calculated amount, recognised liability, source batch and journal references, treatment and issues.';

CREATE INDEX IF NOT EXISTS petroleum_statutory_workpaper_lines_workpaper_idx
  ON public.petroleum_statutory_workpaper_lines (workpaper_id, component_code, product_code);

-- ----------------------------------------------------------------------------
-- 4) Filing records (separate from payment state)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_statutory_filings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  workpaper_id UUID NOT NULL
    REFERENCES public.petroleum_statutory_workpapers(id),
  component_id UUID NOT NULL REFERENCES public.petroleum_price_components(id),
  period_start_date DATE NOT NULL,
  period_end_date DATE NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  status TEXT NOT NULL CHECK (status IN (
    'filed', 'amendment_required', 'amended', 'superseded'
  )),
  filed_amount NUMERIC(18,2) NOT NULL CHECK (filed_amount > 0),
  filing_date DATE NOT NULL,
  acknowledgement_reference TEXT NOT NULL
    CHECK (length(BTRIM(acknowledgement_reference)) BETWEEN 1 AND 200),
  filing_authority TEXT NOT NULL
    CHECK (length(BTRIM(filing_authority)) BETWEEN 1 AND 120),
  evidence_reference TEXT NOT NULL
    CHECK (length(BTRIM(evidence_reference)) BETWEEN 1 AND 200),
  notes TEXT CHECK (notes IS NULL OR length(BTRIM(notes)) <= 1000),
  amendment_evidence_reference TEXT
    CHECK (amendment_evidence_reference IS NULL
      OR length(BTRIM(amendment_evidence_reference)) BETWEEN 1 AND 200),
  amendment_of_filing_id UUID
    REFERENCES public.petroleum_statutory_filings(id)
    DEFERRABLE INITIALLY DEFERRED,
  superseded_by_filing_id UUID
    REFERENCES public.petroleum_statutory_filings(id)
    DEFERRABLE INITIALLY DEFERRED,
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_statutory_filings_period_check
    CHECK (period_end_date >= period_start_date),
  CONSTRAINT petroleum_statutory_filings_version_key
    UNIQUE (workpaper_id, component_id, version),
  CONSTRAINT petroleum_statutory_filings_ack_key
    UNIQUE (business_id, component_id, period_start_date, period_end_date, acknowledgement_reference)
);

COMMENT ON TABLE public.petroleum_statutory_filings IS
  'Immutable filing evidence linked to an approved workpaper and component. Filing status is distinct from payment status. Amendments create new versions; filed amounts are never silently overwritten.';

CREATE INDEX IF NOT EXISTS petroleum_statutory_filings_workpaper_idx
  ON public.petroleum_statutory_filings (workpaper_id, component_id, version DESC);

-- ----------------------------------------------------------------------------
-- 5) Payment / credit / adjustment tracking (never a ledger write)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_statutory_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  workpaper_id UUID NOT NULL
    REFERENCES public.petroleum_statutory_workpapers(id),
  filing_id UUID REFERENCES public.petroleum_statutory_filings(id),
  component_id UUID NOT NULL REFERENCES public.petroleum_price_components(id),
  period_start_date DATE NOT NULL,
  period_end_date DATE NOT NULL,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('payment', 'credit', 'adjustment')),
  amount NUMERIC(18,2) NOT NULL CHECK (amount <> 0),
  payment_date DATE NOT NULL,
  reference TEXT NOT NULL
    CHECK (length(BTRIM(reference)) BETWEEN 1 AND 200),
  evidence_reference TEXT NOT NULL
    CHECK (length(BTRIM(evidence_reference)) BETWEEN 1 AND 200),
  -- Links an existing Finza journal; it never creates or changes one.
  journal_entry_id UUID REFERENCES public.journal_entries(id),
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_statutory_payments_period_check
    CHECK (period_end_date >= period_start_date),
  CONSTRAINT petroleum_statutory_payments_sign_check CHECK (
    entry_type = 'adjustment' OR amount > 0
  ),
  CONSTRAINT petroleum_statutory_payments_identity_key
    UNIQUE (business_id, component_id, period_start_date, period_end_date, entry_type, reference)
);

COMMENT ON TABLE public.petroleum_statutory_payments IS
  'Payment, credit and adjustment evidence for statutory obligations. Rows are immutable tracking records; a linked journal_entry_id references an existing Finza payment and never creates a second transaction.';

CREATE INDEX IF NOT EXISTS petroleum_statutory_payments_workpaper_idx
  ON public.petroleum_statutory_payments (workpaper_id, component_id, payment_date DESC);

-- ----------------------------------------------------------------------------
-- 6) RLS and privileges
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'petroleum_statutory_obligation_configs',
    'petroleum_statutory_workpapers',
    'petroleum_statutory_workpaper_lines',
    'petroleum_statutory_filings',
    'petroleum_statutory_payments'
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
-- 7) Historical immutability guards
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.petroleum_statutory_workpaper_guard_update()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status IN ('approved', 'superseded') THEN
    IF NEW.business_id IS DISTINCT FROM OLD.business_id
       OR NEW.period_start_date IS DISTINCT FROM OLD.period_start_date
       OR NEW.period_end_date IS DISTINCT FROM OLD.period_end_date
       OR NEW.version IS DISTINCT FROM OLD.version
       OR NEW.source_fingerprint IS DISTINCT FROM OLD.source_fingerprint
       OR NEW.calculated_total IS DISTINCT FROM OLD.calculated_total
       OR NEW.recognized_total IS DISTINCT FROM OLD.recognized_total
       OR NEW.omc_remittable_total IS DISTINCT FROM OLD.omc_remittable_total
       OR NEW.source_net_total IS DISTINCT FROM OLD.source_net_total
       OR NEW.posted_net_total IS DISTINCT FROM OLD.posted_net_total
       OR NEW.reconciliation IS DISTINCT FROM OLD.reconciliation
       OR NEW.snapshot IS DISTINCT FROM OLD.snapshot
       OR NEW.calculation_hash IS DISTINCT FROM OLD.calculation_hash
       OR NEW.prepared_by IS DISTINCT FROM OLD.prepared_by THEN
      RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_IMMUTABLE: an approved workpaper cannot be changed; build a new version';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS petroleum_statutory_workpaper_guard_update
  ON public.petroleum_statutory_workpapers;
CREATE TRIGGER petroleum_statutory_workpaper_guard_update
  BEFORE UPDATE ON public.petroleum_statutory_workpapers
  FOR EACH ROW EXECUTE FUNCTION public.petroleum_statutory_workpaper_guard_update();

CREATE OR REPLACE FUNCTION public.petroleum_statutory_line_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'PETROLEUM_STATUTORY_LINE_IMMUTABLE: workpaper lines are immutable; build a new workpaper version';
END;
$$;

DROP TRIGGER IF EXISTS petroleum_statutory_line_immutable
  ON public.petroleum_statutory_workpaper_lines;
CREATE TRIGGER petroleum_statutory_line_immutable
  BEFORE UPDATE OR DELETE ON public.petroleum_statutory_workpaper_lines
  FOR EACH ROW EXECUTE FUNCTION public.petroleum_statutory_line_immutable();

CREATE OR REPLACE FUNCTION public.petroleum_statutory_filing_guard_update()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status IN ('filed', 'amendment_required', 'amended', 'superseded') THEN
    IF NEW.business_id IS DISTINCT FROM OLD.business_id
       OR NEW.workpaper_id IS DISTINCT FROM OLD.workpaper_id
       OR NEW.component_id IS DISTINCT FROM OLD.component_id
       OR NEW.period_start_date IS DISTINCT FROM OLD.period_start_date
       OR NEW.period_end_date IS DISTINCT FROM OLD.period_end_date
       OR NEW.version IS DISTINCT FROM OLD.version
       OR NEW.filed_amount IS DISTINCT FROM OLD.filed_amount
       OR NEW.filing_date IS DISTINCT FROM OLD.filing_date
       OR NEW.acknowledgement_reference IS DISTINCT FROM OLD.acknowledgement_reference
       OR NEW.filing_authority IS DISTINCT FROM OLD.filing_authority
       OR NEW.evidence_reference IS DISTINCT FROM OLD.evidence_reference
       OR NEW.amendment_of_filing_id IS DISTINCT FROM OLD.amendment_of_filing_id THEN
      RAISE EXCEPTION 'PETROLEUM_STATUTORY_FILING_IMMUTABLE: filed evidence cannot be overwritten; record an amendment';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS petroleum_statutory_filing_guard_update
  ON public.petroleum_statutory_filings;
CREATE TRIGGER petroleum_statutory_filing_guard_update
  BEFORE UPDATE ON public.petroleum_statutory_filings
  FOR EACH ROW EXECUTE FUNCTION public.petroleum_statutory_filing_guard_update();

CREATE OR REPLACE FUNCTION public.petroleum_statutory_payment_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'PETROLEUM_STATUTORY_PAYMENT_IMMUTABLE: payment evidence is immutable; record a correcting adjustment';
END;
$$;

DROP TRIGGER IF EXISTS petroleum_statutory_payment_immutable
  ON public.petroleum_statutory_payments;
CREATE TRIGGER petroleum_statutory_payment_immutable
  BEFORE UPDATE OR DELETE ON public.petroleum_statutory_payments
  FOR EACH ROW EXECUTE FUNCTION public.petroleum_statutory_payment_immutable();

REVOKE ALL ON FUNCTION public.petroleum_statutory_workpaper_guard_update() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.petroleum_statutory_line_immutable() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.petroleum_statutory_filing_guard_update() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.petroleum_statutory_payment_immutable() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.petroleum_statutory_workpaper_guard_update() TO service_role;
GRANT EXECUTE ON FUNCTION public.petroleum_statutory_line_immutable() TO service_role;
GRANT EXECUTE ON FUNCTION public.petroleum_statutory_filing_guard_update() TO service_role;
GRANT EXECUTE ON FUNCTION public.petroleum_statutory_payment_immutable() TO service_role;

-- ----------------------------------------------------------------------------
-- 8) Obligation configuration lifecycle
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.upsert_petroleum_statutory_obligation_config(
  p_config_id UUID DEFAULT NULL,
  p_business_id UUID DEFAULT NULL,
  p_component_id UUID DEFAULT NULL,
  p_reporting_frequency TEXT DEFAULT NULL,
  p_return_type TEXT DEFAULT NULL,
  p_filing_authority TEXT DEFAULT NULL,
  p_responsible_entity TEXT DEFAULT NULL,
  p_requires_filing BOOLEAN DEFAULT NULL,
  p_due_month_offset SMALLINT DEFAULT NULL,
  p_due_day_of_month SMALLINT DEFAULT NULL,
  p_required_document_codes TEXT[] DEFAULT '{}'::TEXT[],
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
  v_row public.petroleum_statutory_obligation_configs%ROWTYPE;
  v_version INTEGER;
BEGIN
  IF p_config_id IS NULL THEN
    PERFORM public.finza_assert_petroleum_compliance_actor(
      p_business_id, p_actor, 'configure petroleum statutory obligations');
    IF p_component_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.petroleum_price_components c WHERE c.id = p_component_id
    ) THEN
      RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_INVALID: a valid component is required';
    END IF;
    IF p_reporting_frequency NOT IN ('monthly', 'quarterly', 'annual') THEN
      RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_INVALID: unsupported reporting frequency';
    END IF;
    IF p_return_type NOT IN ('internal_reconciliation', 'statutory_return') THEN
      RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_INVALID: unsupported return type';
    END IF;
    IF p_responsible_entity NOT IN ('omc', 'bidec', 'marketer', 'dealer', 'importer', 'other') THEN
      RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_INVALID: unsupported responsible entity';
    END IF;
    IF p_filing_authority IS NULL OR length(BTRIM(p_filing_authority)) NOT BETWEEN 1 AND 120 THEN
      RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_INVALID: a filing authority is required';
    END IF;
    IF p_official_source_reference IS NULL
       OR length(BTRIM(p_official_source_reference)) NOT BETWEEN 1 AND 300 THEN
      RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_INVALID: an official-source reference is required';
    END IF;
    IF p_effective_start_date IS NULL OR p_effective_end_date IS NULL
       OR p_effective_end_date < p_effective_start_date THEN
      RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_INVALID: valid effective dates are required';
    END IF;
    IF p_due_month_offset IS NULL OR p_due_day_of_month IS NULL
       OR p_due_month_offset NOT BETWEEN 0 AND 12
       OR p_due_day_of_month NOT BETWEEN 1 AND 31 THEN
      RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_INVALID: invalid due-date rule';
    END IF;
    IF p_requires_filing IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_INVALID: filing applicability must be configured';
    END IF;

    SELECT COALESCE(MAX(c.version), 0) + 1 INTO v_version
    FROM public.petroleum_statutory_obligation_configs c
    WHERE c.business_id = p_business_id AND c.component_id = p_component_id;

    INSERT INTO public.petroleum_statutory_obligation_configs (
      business_id, component_id, version, reporting_frequency, return_type,
      filing_authority, responsible_entity, requires_filing, due_month_offset,
      due_day_of_month, required_document_codes, official_source_reference,
      effective_start_date, effective_end_date, status, created_by
    ) VALUES (
      p_business_id, p_component_id, v_version, p_reporting_frequency, p_return_type,
      BTRIM(p_filing_authority), p_responsible_entity, p_requires_filing,
      p_due_month_offset, p_due_day_of_month,
      COALESCE(p_required_document_codes, '{}'::TEXT[]),
      BTRIM(p_official_source_reference), p_effective_start_date, p_effective_end_date,
      'draft', p_actor
    ) RETURNING * INTO v_row;

    RETURN QUERY SELECT v_row.id, v_row.status, v_row.version;
    RETURN;
  END IF;

  SELECT * INTO v_row FROM public.petroleum_statutory_obligation_configs c
    WHERE c.id = p_config_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_NOT_FOUND: configuration not found';
  END IF;
  IF v_row.status <> 'draft' THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_IMMUTABLE: only draft configurations can be edited';
  END IF;
  PERFORM public.finza_assert_petroleum_compliance_actor(
    v_row.business_id, p_actor, 'configure petroleum statutory obligations');
  IF p_reporting_frequency NOT IN ('monthly', 'quarterly', 'annual')
     OR p_return_type NOT IN ('internal_reconciliation', 'statutory_return')
     OR p_responsible_entity NOT IN ('omc', 'bidec', 'marketer', 'dealer', 'importer', 'other') THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_INVALID: unsupported configuration value';
  END IF;
  IF p_filing_authority IS NULL OR length(BTRIM(p_filing_authority)) NOT BETWEEN 1 AND 120
     OR p_official_source_reference IS NULL
     OR length(BTRIM(p_official_source_reference)) NOT BETWEEN 1 AND 300 THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_INVALID: authority and official source are required';
  END IF;
  IF p_due_month_offset IS NULL OR p_due_day_of_month IS NULL
     OR p_due_month_offset NOT BETWEEN 0 AND 12
     OR p_due_day_of_month NOT BETWEEN 1 AND 31 THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_INVALID: invalid due-date rule';
  END IF;
  IF p_requires_filing IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_INVALID: filing applicability must be configured';
  END IF;

  UPDATE public.petroleum_statutory_obligation_configs c
    SET reporting_frequency = p_reporting_frequency,
        return_type = p_return_type,
        filing_authority = BTRIM(p_filing_authority),
        responsible_entity = p_responsible_entity,
        requires_filing = p_requires_filing,
        due_month_offset = p_due_month_offset,
        due_day_of_month = p_due_day_of_month,
        required_document_codes = COALESCE(p_required_document_codes, '{}'::TEXT[]),
        official_source_reference = BTRIM(p_official_source_reference),
        effective_start_date = p_effective_start_date,
        effective_end_date = p_effective_end_date
    WHERE c.id = p_config_id
    RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id, v_row.status, v_row.version;
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_petroleum_statutory_obligation_config(
  p_config_id UUID DEFAULT NULL,
  p_approved_by UUID DEFAULT NULL
)
RETURNS TABLE (config_id UUID, status TEXT, version INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row public.petroleum_statutory_obligation_configs%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.petroleum_statutory_obligation_configs c
    WHERE c.id = p_config_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_NOT_FOUND: configuration not found';
  END IF;
  PERFORM public.finza_assert_petroleum_compliance_actor(
    v_row.business_id, p_approved_by, 'approve petroleum statutory obligations');
  IF v_row.status <> 'draft' THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_STATUS_INVALID: only draft configurations can be approved';
  END IF;
  IF v_row.created_by = p_approved_by THEN
    RAISE EXCEPTION 'PETROLEUM_SELF_APPROVAL_NOT_ALLOWED: the approver must differ from the preparer';
  END IF;

  UPDATE public.petroleum_statutory_obligation_configs c
    SET status = 'superseded', superseded_by_config_id = v_row.id
    WHERE c.business_id = v_row.business_id
      AND c.component_id = v_row.component_id
      AND c.status = 'approved'
      AND daterange(c.effective_start_date, c.effective_end_date, '[]')
          && daterange(v_row.effective_start_date, v_row.effective_end_date, '[]')
      AND v_row.effective_start_date <= c.effective_start_date
      AND v_row.effective_end_date >= c.effective_end_date;

  UPDATE public.petroleum_statutory_obligation_configs c
    SET effective_end_date = v_row.effective_start_date - 1,
        superseded_by_config_id = v_row.id
    WHERE c.business_id = v_row.business_id
      AND c.component_id = v_row.component_id
      AND c.status = 'approved'
      AND c.effective_start_date < v_row.effective_start_date
      AND daterange(c.effective_start_date, c.effective_end_date, '[]')
          && daterange(v_row.effective_start_date, v_row.effective_end_date, '[]');

  IF EXISTS (
    SELECT 1 FROM public.petroleum_statutory_obligation_configs c
    WHERE c.business_id = v_row.business_id
      AND c.component_id = v_row.component_id
      AND c.status = 'approved'
      AND c.id <> v_row.id
      AND daterange(c.effective_start_date, c.effective_end_date, '[]')
          && daterange(v_row.effective_start_date, v_row.effective_end_date, '[]')
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_INVALID: the new range overlaps an approved configuration';
  END IF;

  UPDATE public.petroleum_statutory_obligation_configs c
    SET status = 'approved', approved_by = p_approved_by, approved_at = NOW()
    WHERE c.id = p_config_id
    RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id, v_row.status, v_row.version;
END;
$$;

-- ----------------------------------------------------------------------------
-- 9) Workpaper persistence and review lifecycle
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.save_petroleum_statutory_workpaper(
  p_business_id UUID DEFAULT NULL,
  p_period_start_date DATE DEFAULT NULL,
  p_period_end_date DATE DEFAULT NULL,
  p_source_fingerprint TEXT DEFAULT NULL,
  p_calculated_total NUMERIC DEFAULT 0,
  p_recognized_total NUMERIC DEFAULT 0,
  p_omc_remittable_total NUMERIC DEFAULT 0,
  p_source_net_total NUMERIC DEFAULT 0,
  p_posted_net_total NUMERIC DEFAULT 0,
  p_reconciliation JSONB DEFAULT NULL,
  p_missing_info JSONB DEFAULT '[]'::jsonb,
  p_snapshot JSONB DEFAULT NULL,
  p_lines JSONB DEFAULT NULL,
  p_prepared_by UUID DEFAULT NULL
)
RETURNS TABLE (workpaper_id UUID, status TEXT, version INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_prior public.petroleum_statutory_workpapers%ROWTYPE;
  v_row public.petroleum_statutory_workpapers%ROWTYPE;
  v_line JSONB;
  v_version INTEGER;
  v_status TEXT;
BEGIN
  PERFORM public.finza_assert_petroleum_compliance_actor(
    p_business_id, p_prepared_by, 'build a petroleum statutory workpaper');
  IF p_period_start_date IS NULL OR p_period_end_date IS NULL
     OR p_period_end_date < p_period_start_date THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_INVALID: valid period dates are required';
  END IF;
  IF p_source_fingerprint IS NULL OR p_source_fingerprint !~ '^[0-9a-f]{32,64}$' THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_INVALID: a source fingerprint is required';
  END IF;
  IF p_reconciliation IS NULL OR jsonb_typeof(p_reconciliation) <> 'object'
     OR p_snapshot IS NULL OR jsonb_typeof(p_snapshot) <> 'object' THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_INVALID: reconciliation and snapshot objects are required';
  END IF;
  IF p_missing_info IS NULL OR jsonb_typeof(p_missing_info) <> 'array'
     OR p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_INVALID: missing_info and lines must be arrays';
  END IF;

  SELECT * INTO v_prior FROM public.petroleum_statutory_workpapers w
    WHERE w.business_id = p_business_id
      AND w.period_start_date = p_period_start_date
      AND w.period_end_date = p_period_end_date
    ORDER BY w.version DESC LIMIT 1
    FOR UPDATE;
  v_version := COALESCE(v_prior.version, 0) + 1;
  v_status := CASE WHEN jsonb_array_length(p_missing_info) > 0 THEN 'incomplete' ELSE 'draft' END;

  INSERT INTO public.petroleum_statutory_workpapers (
    business_id, period_start_date, period_end_date, version, status,
    source_fingerprint, calculated_total, recognized_total, omc_remittable_total,
    source_net_total, posted_net_total, reconciliation, missing_info,
    snapshot, calculation_hash, prepared_by, supersedes_workpaper_id
  ) VALUES (
    p_business_id, p_period_start_date, p_period_end_date, v_version, v_status,
    p_source_fingerprint, ROUND(COALESCE(p_calculated_total, 0), 2),
    ROUND(COALESCE(p_recognized_total, 0), 2), ROUND(COALESCE(p_omc_remittable_total, 0), 2),
    ROUND(COALESCE(p_source_net_total, 0), 2), ROUND(COALESCE(p_posted_net_total, 0), 2),
    p_reconciliation, p_missing_info, p_snapshot, md5(p_snapshot::text), p_prepared_by,
    CASE WHEN v_prior.status = 'approved' THEN v_prior.id ELSE NULL END
  ) RETURNING * INTO v_row;

  FOR v_line IN SELECT value FROM jsonb_array_elements(p_lines)
  LOOP
    IF (v_line->>'component_id') IS NULL
       OR (v_line->>'component_code') IS NULL
       OR (v_line->>'treatment') NOT IN ('omc_remittable', 'bidec_remitted', 'non_tax_margin', 'claim_recovery', 'no_entry_required', 'blocked')
       OR (v_line->>'status') NOT IN ('ready', 'discrepancy', 'blocked', 'no_entry', 'supplier_borne', 'unrecognized') THEN
      RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_INVALID: invalid workpaper line';
    END IF;

    INSERT INTO public.petroleum_statutory_workpaper_lines (
      business_id, workpaper_id, component_id, component_code, component_name,
      classification, product_id, product_code, product_name, quantity, unit,
      rule_id, rule_version, calculation_basis, rate_percent, fixed_amount,
      percentage_base, rule_effective_start_date, rule_effective_end_date,
      source_id, source_reference, liable_party, collecting_party, remitting_party,
      payee_authority, tax_point, treatment, calculated_amount, recognized_liability,
      source_reported_amount, variance, status, batch_refs, journal_refs, issues
    ) VALUES (
      p_business_id, v_row.id, (v_line->>'component_id')::UUID,
      v_line->>'component_code', COALESCE(v_line->>'component_name', v_line->>'component_code'),
      COALESCE(v_line->>'classification', 'statutory_tax'),
      NULLIF(v_line->>'product_id', '')::UUID,
      NULLIF(v_line->>'product_code', ''),
      NULLIF(v_line->>'product_name', ''),
      ROUND(COALESCE((v_line->>'quantity')::NUMERIC, 0), 6),
      NULLIF(v_line->>'unit', ''),
      NULLIF(v_line->>'rule_id', '')::UUID,
      NULLIF(v_line->>'rule_version', '')::INTEGER,
      NULLIF(v_line->>'calculation_basis', ''),
      NULLIF(v_line->>'rate_percent', '')::NUMERIC,
      NULLIF(v_line->>'fixed_amount', '')::NUMERIC,
      NULLIF(v_line->>'percentage_base', ''),
      NULLIF(v_line->>'rule_effective_start_date', '')::DATE,
      NULLIF(v_line->>'rule_effective_end_date', '')::DATE,
      NULLIF(v_line->>'source_id', '')::UUID,
      NULLIF(v_line->>'source_reference', ''),
      NULLIF(v_line->>'liable_party', ''),
      NULLIF(v_line->>'collecting_party', ''),
      NULLIF(v_line->>'remitting_party', ''),
      NULLIF(v_line->>'payee_authority', ''),
      NULLIF(v_line->>'tax_point', ''),
      v_line->>'treatment',
      ROUND(COALESCE((v_line->>'calculated_amount')::NUMERIC, 0), 2),
      ROUND(COALESCE((v_line->>'recognized_liability')::NUMERIC, 0), 2),
      ROUND(COALESCE((v_line->>'source_reported_amount')::NUMERIC, 0), 2),
      ROUND(COALESCE((v_line->>'variance')::NUMERIC, 0), 2),
      v_line->>'status',
      COALESCE(v_line->'batch_refs', '[]'::jsonb),
      COALESCE(v_line->'journal_refs', '[]'::jsonb),
      COALESCE(v_line->'issues', '[]'::jsonb)
    );
  END LOOP;

  RETURN QUERY SELECT v_row.id, v_row.status, v_row.version;
END;
$$;

CREATE OR REPLACE FUNCTION public.submit_petroleum_statutory_workpaper(
  p_workpaper_id UUID DEFAULT NULL,
  p_actor UUID DEFAULT NULL
)
RETURNS TABLE (workpaper_id UUID, status TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row public.petroleum_statutory_workpapers%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.petroleum_statutory_workpapers w
    WHERE w.id = p_workpaper_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_NOT_FOUND: workpaper not found';
  END IF;
  PERFORM public.finza_assert_petroleum_compliance_actor(
    v_row.business_id, p_actor, 'submit a petroleum statutory workpaper');
  IF v_row.status <> 'draft' THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_STATUS_INVALID: only a complete draft can be submitted for review (status: %)', v_row.status;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.petroleum_statutory_workpapers w
    WHERE w.business_id = v_row.business_id
      AND w.period_start_date = v_row.period_start_date
      AND w.period_end_date = v_row.period_end_date
      AND w.version > v_row.version
      AND w.status <> 'superseded'
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_STATUS_INVALID: a newer workpaper version exists; review the latest version';
  END IF;
  IF v_row.prepared_by <> p_actor THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the preparer can submit this workpaper for review';
  END IF;

  UPDATE public.petroleum_statutory_workpapers w
    SET status = 'pending_review', submitted_by = p_actor, submitted_at = NOW()
    WHERE w.id = p_workpaper_id
    RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id, v_row.status;
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_petroleum_statutory_workpaper(
  p_workpaper_id UUID DEFAULT NULL,
  p_approved_by UUID DEFAULT NULL,
  p_expected_fingerprint TEXT DEFAULT NULL
)
RETURNS TABLE (workpaper_id UUID, status TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row public.petroleum_statutory_workpapers%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.petroleum_statutory_workpapers w
    WHERE w.id = p_workpaper_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_NOT_FOUND: workpaper not found';
  END IF;
  PERFORM public.finza_assert_petroleum_compliance_actor(
    v_row.business_id, p_approved_by, 'approve a petroleum statutory workpaper');
  IF v_row.status <> 'pending_review' THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_STATUS_INVALID: only a workpaper pending review can be approved (status: %)', v_row.status;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.petroleum_statutory_workpapers w
    WHERE w.business_id = v_row.business_id
      AND w.period_start_date = v_row.period_start_date
      AND w.period_end_date = v_row.period_end_date
      AND w.version > v_row.version
      AND w.status <> 'superseded'
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_STATUS_INVALID: a newer workpaper version exists; approve the latest version';
  END IF;
  IF v_row.prepared_by = p_approved_by OR v_row.submitted_by = p_approved_by THEN
    RAISE EXCEPTION 'PETROLEUM_SELF_APPROVAL_NOT_ALLOWED: the approver must differ from the preparer and submitter';
  END IF;
  IF p_expected_fingerprint IS NULL OR p_expected_fingerprint IS DISTINCT FROM v_row.source_fingerprint THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_STALE: source data changed after the workpaper was prepared; rebuild it';
  END IF;

  UPDATE public.petroleum_statutory_workpapers w
    SET status = 'superseded'
    WHERE w.business_id = v_row.business_id
      AND w.period_start_date = v_row.period_start_date
      AND w.period_end_date = v_row.period_end_date
      AND w.status = 'approved'
      AND w.id <> v_row.id;

  UPDATE public.petroleum_statutory_workpapers w
    SET status = 'approved', approved_by = p_approved_by, approved_at = NOW()
    WHERE w.id = p_workpaper_id
    RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id, v_row.status;
END;
$$;

-- ----------------------------------------------------------------------------
-- 10) Filing evidence
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_petroleum_statutory_filing(
  p_workpaper_id UUID DEFAULT NULL,
  p_component_id UUID DEFAULT NULL,
  p_filed_amount NUMERIC DEFAULT NULL,
  p_filing_date DATE DEFAULT NULL,
  p_acknowledgement_reference TEXT DEFAULT NULL,
  p_filing_authority TEXT DEFAULT NULL,
  p_evidence_reference TEXT DEFAULT NULL,
  p_notes TEXT DEFAULT NULL,
  p_expected_fingerprint TEXT DEFAULT NULL,
  p_actor UUID DEFAULT NULL
)
RETURNS TABLE (filing_id UUID, status TEXT, version INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_workpaper public.petroleum_statutory_workpapers%ROWTYPE;
  v_recognized NUMERIC(18,2);
  v_config public.petroleum_statutory_obligation_configs%ROWTYPE;
  v_existing public.petroleum_statutory_filings%ROWTYPE;
  v_row public.petroleum_statutory_filings%ROWTYPE;
  v_version INTEGER;
BEGIN
  SELECT * INTO v_workpaper FROM public.petroleum_statutory_workpapers w
    WHERE w.id = p_workpaper_id FOR UPDATE;
  IF v_workpaper.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_NOT_FOUND: workpaper not found';
  END IF;
  PERFORM public.finza_assert_petroleum_compliance_actor(
    v_workpaper.business_id, p_actor, 'record a petroleum statutory filing');
  IF v_workpaper.status <> 'approved' THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_STATUS_INVALID: filing requires an approved workpaper';
  END IF;
  IF p_expected_fingerprint IS NULL
     OR p_expected_fingerprint IS DISTINCT FROM v_workpaper.source_fingerprint THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_STALE: the workpaper source changed after approval; rebuild and re-approve it before filing';
  END IF;
  IF p_component_id IS NULL OR p_filed_amount IS NULL OR p_filed_amount <= 0
     OR p_filing_date IS NULL
     OR p_acknowledgement_reference IS NULL
     OR length(BTRIM(p_acknowledgement_reference)) NOT BETWEEN 1 AND 200
     OR p_evidence_reference IS NULL
     OR length(BTRIM(p_evidence_reference)) NOT BETWEEN 1 AND 200
     OR p_filing_authority IS NULL
     OR length(BTRIM(p_filing_authority)) NOT BETWEEN 1 AND 120 THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_FILING_INVALID: amount, date, acknowledgement, authority and evidence are required';
  END IF;

  SELECT COALESCE(SUM(l.recognized_liability), 0) INTO v_recognized
  FROM public.petroleum_statutory_workpaper_lines l
  WHERE l.workpaper_id = v_workpaper.id
    AND l.component_id = p_component_id
    AND l.treatment = 'omc_remittable';
  IF v_recognized <= 0 THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_FILING_INVALID: this component has no OMC-remittable recognised liability in the workpaper';
  END IF;
  IF ABS(v_recognized - p_filed_amount) > 0.01 THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_FILING_AMOUNT_MISMATCH: filed amount % differs from the approved recognised liability %', p_filed_amount, v_recognized;
  END IF;

  SELECT * INTO v_config FROM public.petroleum_statutory_obligation_configs c
    WHERE c.business_id = v_workpaper.business_id
      AND c.component_id = p_component_id
      AND c.status = 'approved'
      AND c.requires_filing = TRUE
      AND v_workpaper.period_start_date >= c.effective_start_date
      AND v_workpaper.period_end_date <= c.effective_end_date
    ORDER BY c.version DESC LIMIT 1;
  IF v_config.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_CONFIG_REQUIRED: no approved filing obligation covers this component and period';
  END IF;
  IF v_config.responsible_entity <> 'omc' THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_FILING_INVALID: the approved obligation is not an OMC filing responsibility';
  END IF;

  SELECT * INTO v_existing FROM public.petroleum_statutory_filings f
    WHERE f.business_id = v_workpaper.business_id
      AND f.component_id = p_component_id
      AND f.period_start_date = v_workpaper.period_start_date
      AND f.period_end_date = v_workpaper.period_end_date
      AND f.acknowledgement_reference = BTRIM(p_acknowledgement_reference);
  IF v_existing.id IS NOT NULL THEN
    RETURN QUERY SELECT v_existing.id, v_existing.status, v_existing.version;
    RETURN;
  END IF;

  SELECT COALESCE(MAX(f.version), 0) + 1 INTO v_version
  FROM public.petroleum_statutory_filings f
  WHERE f.workpaper_id = v_workpaper.id AND f.component_id = p_component_id;
  IF v_version <> 1 THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_FILING_INVALID: use the amendment action for an existing filing';
  END IF;

  INSERT INTO public.petroleum_statutory_filings (
    business_id, workpaper_id, component_id, period_start_date, period_end_date,
    version, status, filed_amount, filing_date, acknowledgement_reference,
    filing_authority, evidence_reference, notes, created_by
  ) VALUES (
    v_workpaper.business_id, v_workpaper.id, p_component_id,
    v_workpaper.period_start_date, v_workpaper.period_end_date,
    1, 'filed', ROUND(p_filed_amount, 2), p_filing_date,
    BTRIM(p_acknowledgement_reference), BTRIM(p_filing_authority),
    BTRIM(p_evidence_reference), NULLIF(BTRIM(COALESCE(p_notes, '')), ''), p_actor
  ) RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id, v_row.status, v_row.version;
END;
$$;

CREATE OR REPLACE FUNCTION public.amend_petroleum_statutory_filing(
  p_filing_id UUID DEFAULT NULL,
  p_filed_amount NUMERIC DEFAULT NULL,
  p_filing_date DATE DEFAULT NULL,
  p_acknowledgement_reference TEXT DEFAULT NULL,
  p_filing_authority TEXT DEFAULT NULL,
  p_evidence_reference TEXT DEFAULT NULL,
  p_notes TEXT DEFAULT NULL,
  p_expected_fingerprint TEXT DEFAULT NULL,
  p_actor UUID DEFAULT NULL
)
RETURNS TABLE (filing_id UUID, status TEXT, version INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_old public.petroleum_statutory_filings%ROWTYPE;
  v_workpaper public.petroleum_statutory_workpapers%ROWTYPE;
  v_recognized NUMERIC(18,2);
  v_row public.petroleum_statutory_filings%ROWTYPE;
  v_version INTEGER;
BEGIN
  SELECT * INTO v_old FROM public.petroleum_statutory_filings f
    WHERE f.id = p_filing_id FOR UPDATE;
  IF v_old.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_FILING_NOT_FOUND: filing not found';
  END IF;
  PERFORM public.finza_assert_petroleum_compliance_actor(
    v_old.business_id, p_actor, 'amend a petroleum statutory filing');
  IF v_old.status NOT IN ('filed', 'amendment_required') THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_FILING_STATUS_INVALID: only a filed/amendment-required record can be amended';
  END IF;
  IF p_filed_amount IS NULL OR p_filed_amount <= 0
     OR p_filing_date IS NULL
     OR p_acknowledgement_reference IS NULL
     OR length(BTRIM(p_acknowledgement_reference)) NOT BETWEEN 1 AND 200
     OR p_evidence_reference IS NULL
     OR length(BTRIM(p_evidence_reference)) NOT BETWEEN 1 AND 200
     OR p_filing_authority IS NULL
     OR length(BTRIM(p_filing_authority)) NOT BETWEEN 1 AND 120 THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_FILING_INVALID: amount, date, acknowledgement, authority and evidence are required';
  END IF;

  SELECT * INTO v_workpaper FROM public.petroleum_statutory_workpapers w
    WHERE w.id = v_old.workpaper_id;
  IF v_workpaper.status <> 'approved' THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_STATUS_INVALID: the linked workpaper is not approved';
  END IF;
  IF p_expected_fingerprint IS NULL
     OR p_expected_fingerprint IS DISTINCT FROM v_workpaper.source_fingerprint THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_STALE: the workpaper source changed after approval; rebuild and re-approve it before amending the filing';
  END IF;

  SELECT COALESCE(SUM(l.recognized_liability), 0) INTO v_recognized
  FROM public.petroleum_statutory_workpaper_lines l
  WHERE l.workpaper_id = v_old.workpaper_id
    AND l.component_id = v_old.component_id
    AND l.treatment = 'omc_remittable';
  IF ABS(v_recognized - p_filed_amount) > 0.01 THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_FILING_AMOUNT_MISMATCH: amended amount % differs from the approved recognised liability %', p_filed_amount, v_recognized;
  END IF;

  SELECT COALESCE(MAX(f.version), 0) + 1 INTO v_version
  FROM public.petroleum_statutory_filings f
  WHERE f.workpaper_id = v_old.workpaper_id AND f.component_id = v_old.component_id;

  INSERT INTO public.petroleum_statutory_filings (
    business_id, workpaper_id, component_id, period_start_date, period_end_date,
    version, status, filed_amount, filing_date, acknowledgement_reference,
    filing_authority, evidence_reference, notes, amendment_of_filing_id, created_by
  ) VALUES (
    v_old.business_id, v_old.workpaper_id, v_old.component_id,
    v_old.period_start_date, v_old.period_end_date,
    v_version, 'filed', ROUND(p_filed_amount, 2), p_filing_date,
    BTRIM(p_acknowledgement_reference), BTRIM(p_filing_authority),
    BTRIM(p_evidence_reference), NULLIF(BTRIM(COALESCE(p_notes, '')), ''),
    v_old.id, p_actor
  ) RETURNING * INTO v_row;

  UPDATE public.petroleum_statutory_filings f
    SET status = 'amended', superseded_by_filing_id = v_row.id
    WHERE f.id = v_old.id;

  RETURN QUERY SELECT v_row.id, v_row.status, v_row.version;
END;
$$;

CREATE OR REPLACE FUNCTION public.mark_petroleum_statutory_amendment_required(
  p_filing_id UUID DEFAULT NULL,
  p_evidence_reference TEXT DEFAULT NULL,
  p_notes TEXT DEFAULT NULL,
  p_actor UUID DEFAULT NULL
)
RETURNS TABLE (filing_id UUID, status TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_row public.petroleum_statutory_filings%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.petroleum_statutory_filings f
    WHERE f.id = p_filing_id FOR UPDATE;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_FILING_NOT_FOUND: filing not found';
  END IF;
  PERFORM public.finza_assert_petroleum_compliance_actor(
    v_row.business_id, p_actor, 'mark a petroleum statutory filing for amendment');
  IF v_row.status <> 'filed' THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_FILING_STATUS_INVALID: only a filed record can be marked for amendment';
  END IF;
  IF p_evidence_reference IS NULL OR length(BTRIM(p_evidence_reference)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_FILING_INVALID: evidence is required';
  END IF;

  UPDATE public.petroleum_statutory_filings f
    SET status = 'amendment_required',
        amendment_evidence_reference = BTRIM(p_evidence_reference),
        notes = COALESCE(NULLIF(BTRIM(COALESCE(p_notes, '')), ''), f.notes)
    WHERE f.id = p_filing_id
    RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id, v_row.status;
END;
$$;

-- ----------------------------------------------------------------------------
-- 11) Payment / credit / adjustment evidence
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_petroleum_statutory_payment(
  p_workpaper_id UUID DEFAULT NULL,
  p_filing_id UUID DEFAULT NULL,
  p_component_id UUID DEFAULT NULL,
  p_entry_type TEXT DEFAULT NULL,
  p_amount NUMERIC DEFAULT NULL,
  p_payment_date DATE DEFAULT NULL,
  p_reference TEXT DEFAULT NULL,
  p_evidence_reference TEXT DEFAULT NULL,
  p_journal_entry_id UUID DEFAULT NULL,
  p_actor UUID DEFAULT NULL
)
RETURNS TABLE (payment_id UUID, entry_type TEXT, amount NUMERIC)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_workpaper public.petroleum_statutory_workpapers%ROWTYPE;
  v_filing public.petroleum_statutory_filings%ROWTYPE;
  v_existing public.petroleum_statutory_payments%ROWTYPE;
  v_row public.petroleum_statutory_payments%ROWTYPE;
BEGIN
  SELECT * INTO v_workpaper FROM public.petroleum_statutory_workpapers w
    WHERE w.id = p_workpaper_id FOR UPDATE;
  IF v_workpaper.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_NOT_FOUND: workpaper not found';
  END IF;
  PERFORM public.finza_assert_petroleum_compliance_actor(
    v_workpaper.business_id, p_actor, 'record petroleum statutory payment evidence');
  IF v_workpaper.status <> 'approved' THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_WORKPAPER_STATUS_INVALID: payment evidence requires an approved workpaper';
  END IF;
  IF p_entry_type NOT IN ('payment', 'credit', 'adjustment') THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_PAYMENT_INVALID: unsupported entry type';
  END IF;
  IF p_amount IS NULL OR p_amount = 0 OR (p_entry_type <> 'adjustment' AND p_amount <= 0) THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_PAYMENT_INVALID: a non-zero amount is required';
  END IF;
  IF p_payment_date IS NULL OR p_component_id IS NULL
     OR p_reference IS NULL OR length(BTRIM(p_reference)) NOT BETWEEN 1 AND 200
     OR p_evidence_reference IS NULL OR length(BTRIM(p_evidence_reference)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_PAYMENT_INVALID: date, component, reference and evidence are required';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.petroleum_statutory_workpaper_lines l
    WHERE l.workpaper_id = v_workpaper.id
      AND l.component_id = p_component_id
      AND l.treatment = 'omc_remittable'
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_STATUTORY_PAYMENT_INVALID: this component has no OMC-remittable liability in the workpaper';
  END IF;

  IF p_filing_id IS NOT NULL THEN
    SELECT * INTO v_filing FROM public.petroleum_statutory_filings f
      WHERE f.id = p_filing_id AND f.business_id = v_workpaper.business_id;
    IF v_filing.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_STATUTORY_PAYMENT_INVALID: filing not found for this business';
    END IF;
    IF v_filing.workpaper_id <> v_workpaper.id
       OR v_filing.component_id <> p_component_id
       OR v_filing.period_start_date <> v_workpaper.period_start_date
       OR v_filing.period_end_date <> v_workpaper.period_end_date THEN
      RAISE EXCEPTION 'PETROLEUM_STATUTORY_PAYMENT_INVALID: the filing does not belong to this workpaper/component/period';
    END IF;
  END IF;

  IF p_journal_entry_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.journal_entries je
      WHERE je.id = p_journal_entry_id AND je.business_id = v_workpaper.business_id
    ) THEN
      RAISE EXCEPTION 'PETROLEUM_STATUTORY_PAYMENT_INVALID: the linked journal does not belong to this business';
    END IF;
  END IF;

  SELECT * INTO v_existing FROM public.petroleum_statutory_payments p
    WHERE p.business_id = v_workpaper.business_id
      AND p.component_id = p_component_id
      AND p.period_start_date = v_workpaper.period_start_date
      AND p.period_end_date = v_workpaper.period_end_date
      AND p.entry_type = p_entry_type
      AND p.reference = BTRIM(p_reference);
  IF v_existing.id IS NOT NULL THEN
    RETURN QUERY SELECT v_existing.id, v_existing.entry_type, v_existing.amount;
    RETURN;
  END IF;

  INSERT INTO public.petroleum_statutory_payments (
    business_id, workpaper_id, filing_id, component_id, period_start_date,
    period_end_date, entry_type, amount, payment_date, reference,
    evidence_reference, journal_entry_id, created_by
  ) VALUES (
    v_workpaper.business_id, v_workpaper.id, p_filing_id, p_component_id,
    v_workpaper.period_start_date, v_workpaper.period_end_date,
    p_entry_type, ROUND(p_amount, 2), p_payment_date, BTRIM(p_reference),
    BTRIM(p_evidence_reference), p_journal_entry_id, p_actor
  ) RETURNING * INTO v_row;

  RETURN QUERY SELECT v_row.id, v_row.entry_type, v_row.amount;
END;
$$;

-- ----------------------------------------------------------------------------
-- 12) Function privileges
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.upsert_petroleum_statutory_obligation_config(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, SMALLINT, SMALLINT, TEXT[], TEXT, DATE, DATE, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.approve_petroleum_statutory_obligation_config(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.save_petroleum_statutory_workpaper(UUID, DATE, DATE, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, JSONB, JSONB, JSONB, JSONB, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.submit_petroleum_statutory_workpaper(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.approve_petroleum_statutory_workpaper(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_petroleum_statutory_filing(UUID, UUID, NUMERIC, DATE, TEXT, TEXT, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.amend_petroleum_statutory_filing(UUID, NUMERIC, DATE, TEXT, TEXT, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mark_petroleum_statutory_amendment_required(UUID, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_petroleum_statutory_payment(UUID, UUID, UUID, TEXT, NUMERIC, DATE, TEXT, TEXT, UUID, UUID) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.upsert_petroleum_statutory_obligation_config(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, SMALLINT, SMALLINT, TEXT[], TEXT, DATE, DATE, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.approve_petroleum_statutory_obligation_config(UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.save_petroleum_statutory_workpaper(UUID, DATE, DATE, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, JSONB, JSONB, JSONB, JSONB, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.submit_petroleum_statutory_workpaper(UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.approve_petroleum_statutory_workpaper(UUID, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_petroleum_statutory_filing(UUID, UUID, NUMERIC, DATE, TEXT, TEXT, TEXT, TEXT, TEXT, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.amend_petroleum_statutory_filing(UUID, NUMERIC, DATE, TEXT, TEXT, TEXT, TEXT, TEXT, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_petroleum_statutory_amendment_required(UUID, TEXT, TEXT, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_petroleum_statutory_payment(UUID, UUID, UUID, TEXT, NUMERIC, DATE, TEXT, TEXT, UUID, UUID) TO service_role;
