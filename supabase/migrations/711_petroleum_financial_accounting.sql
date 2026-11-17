-- ============================================================================
-- Migration 711: Petroleum Stage 07 — UPPF & dealer financial accounting
-- ============================================================================
-- Scope: Service/Professional Petroleum Tax module only.
--
-- Adds:
--   * tenant-approved, effective-dated financial configurations (accounts,
--     principal/agent and gross/net presentation, evidence requirements);
--   * financial source documents for UPPF contributions/claims/adjustments/
--     settlements and dealer recognition/commission/adjustment/settlements;
--   * intake RPCs that reuse the Stage 04 integration credential, module,
--     checksum, tenant-isolation and idempotency patterns;
--   * a Stage 06 review extension (same review store, maker/checker, immutable
--     snapshot, approval and hardened ledger path) for financial events;
--   * partial settlement / offset tracking and outstanding balances.
--
-- Nothing is posted automatically. No rates, margins, accounts or treatments
-- are hardcoded: every financial event must reference an approved tenant
-- configuration and supporting evidence before it can be reviewed and posted.
-- No separate ledger or posting engine is introduced.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Approved financial configurations (tenant-scoped, effective-dated)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_financial_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'uppf_contribution',
    'uppf_claim',
    'uppf_adjustment',
    'uppf_settlement',
    'dealer_recognition',
    'dealer_commission',
    'dealer_adjustment',
    'dealer_settlement'
  )),
  -- '' for UPPF; a confirmed dealer arrangement for dealer events.
  dealer_arrangement TEXT NOT NULL DEFAULT '' CHECK (dealer_arrangement IN (
    '', 'company_owned', 'dealer_operated', 'commission', 'independent'
  )),
  -- Settlement flow: outbound pays an obligation; inbound receives a claim.
  settlement_direction TEXT NOT NULL DEFAULT ''
    CHECK (settlement_direction IN ('', 'outbound', 'inbound')),
  settlement_type TEXT NOT NULL DEFAULT ''
    CHECK (settlement_type IN ('', 'payment', 'offset', 'adjustment')),
  -- Dealer arrangements only. Never assumed: both values are explicitly
  -- approved by an accounting user for the contract in force.
  principal_agent TEXT CHECK (principal_agent IS NULL OR principal_agent IN ('principal', 'agent')),
  revenue_presentation TEXT CHECK (
    revenue_presentation IS NULL OR revenue_presentation IN ('gross', 'net')
  ),
  -- GL mappings into THIS business's existing chart of accounts. No account
  -- is ever created automatically.
  debit_account_id UUID NOT NULL REFERENCES public.accounts(id),
  credit_account_id UUID NOT NULL REFERENCES public.accounts(id),
  requires_contract_reference BOOLEAN NOT NULL DEFAULT TRUE,
  requires_evidence_reference BOOLEAN NOT NULL DEFAULT TRUE,
  allow_over_settlement BOOLEAN NOT NULL DEFAULT FALSE,
  version INTEGER NOT NULL CHECK (version >= 1),
  effective_start_date DATE NOT NULL,
  effective_end_date DATE NOT NULL CHECK (effective_end_date >= effective_start_date),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'superseded')),
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_by UUID REFERENCES auth.users(id),
  approved_at TIMESTAMPTZ,
  superseded_by_config_id UUID REFERENCES public.petroleum_financial_configs(id)
    DEFERRABLE INITIALLY DEFERRED,
  superseded_at TIMESTAMPTZ,
  CONSTRAINT petroleum_financial_configs_scope_version_key
    UNIQUE (business_id, event_type, dealer_arrangement, settlement_direction, settlement_type, version),
  CONSTRAINT petroleum_financial_configs_accounts_distinct
    CHECK (debit_account_id <> credit_account_id),
  CONSTRAINT petroleum_financial_configs_family_check CHECK (
    (event_type LIKE 'uppf%' AND dealer_arrangement = '')
    OR (event_type LIKE 'dealer%' AND dealer_arrangement <> '')
  ),
  CONSTRAINT petroleum_financial_configs_uppf_treatment_check CHECK (
    event_type NOT LIKE 'uppf%'
    OR (principal_agent IS NULL AND revenue_presentation IS NULL)
  ),
  CONSTRAINT petroleum_financial_configs_dealer_treatment_check CHECK (
    event_type <> 'dealer_recognition'
    OR (principal_agent IS NOT NULL AND revenue_presentation IS NOT NULL)
  ),
  CONSTRAINT petroleum_financial_configs_settlement_scope_check CHECK (
    (event_type IN ('uppf_settlement', 'dealer_settlement')
      AND settlement_direction <> '' AND settlement_type <> '')
    OR (event_type NOT IN ('uppf_settlement', 'dealer_settlement')
      AND settlement_direction = '' AND settlement_type = '')
  ),
  CONSTRAINT petroleum_financial_configs_no_overlap
    EXCLUDE USING GIST (
      business_id WITH =,
      event_type WITH =,
      dealer_arrangement WITH =,
      settlement_direction WITH =,
      settlement_type WITH =,
      daterange(effective_start_date, effective_end_date, '[]') WITH &&
    )
    WHERE (status = 'approved')
);

COMMENT ON TABLE public.petroleum_financial_configs IS
  'Tenant-approved, effective-dated UPPF and dealer accounting configurations. Defines the business-owned debit/credit accounts, contract/revenue presentation and evidence requirements. Maker-checker approval is required; accounts are never created automatically and no journal is posted by this table.';

DROP TRIGGER IF EXISTS petroleum_financial_configs_updated_at
  ON public.petroleum_financial_configs;
CREATE TRIGGER petroleum_financial_configs_updated_at
  BEFORE UPDATE ON public.petroleum_financial_configs
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE INDEX IF NOT EXISTS petroleum_financial_configs_business_idx
  ON public.petroleum_financial_configs (business_id, event_type, effective_start_date DESC);

-- ----------------------------------------------------------------------------
-- 2) Financial source documents (UPPF and dealer)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_financial_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  -- External integrations reuse the Stage 04 credential; manual tenant
  -- documents have no integration and use source_system = 'manual'.
  integration_id UUID REFERENCES public.petroleum_omc_integrations(id),
  source_system TEXT NOT NULL CHECK (source_system ~ '^[a-z0-9][a-z0-9_-]{1,39}$'),
  external_event_id TEXT NOT NULL
    CHECK (length(BTRIM(external_event_id)) BETWEEN 1 AND 128),
  external_version INTEGER NOT NULL CHECK (external_version >= 1),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'uppf_contribution',
    'uppf_claim',
    'uppf_adjustment',
    'uppf_settlement',
    'dealer_recognition',
    'dealer_commission',
    'dealer_adjustment',
    'dealer_settlement'
  )),
  dealer_arrangement TEXT NOT NULL DEFAULT '' CHECK (dealer_arrangement IN (
    '', 'company_owned', 'dealer_operated', 'commission', 'independent'
  )),
  settlement_direction TEXT NOT NULL DEFAULT ''
    CHECK (settlement_direction IN ('', 'outbound', 'inbound')),
  counterparty TEXT NOT NULL CHECK (length(BTRIM(counterparty)) BETWEEN 1 AND 200),
  business_date DATE NOT NULL,
  currency_code TEXT NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  product_id UUID REFERENCES public.petroleum_products(id),
  quantity NUMERIC(18,6) CHECK (quantity IS NULL OR quantity >= 0),
  unit TEXT CHECK (unit IS NULL OR unit IN ('litres', 'kilograms')),
  declared_amount NUMERIC(18,2) NOT NULL,
  contract_reference TEXT
    CHECK (contract_reference IS NULL OR length(BTRIM(contract_reference)) BETWEEN 1 AND 200),
  evidence_reference TEXT
    CHECK (evidence_reference IS NULL OR length(BTRIM(evidence_reference)) BETWEEN 1 AND 200),
  adjustment_reference TEXT
    CHECK (adjustment_reference IS NULL OR length(BTRIM(adjustment_reference)) BETWEEN 1 AND 200),
  -- Settlement or adjustment linkage. A settlement always names the exact
  -- receivable/payable it clears; an adjustment names the document corrected.
  parent_event_id UUID REFERENCES public.petroleum_financial_events(id),
  correction_of_event_id UUID REFERENCES public.petroleum_financial_events(id),
  settlement_type TEXT CHECK (
    settlement_type IS NULL OR settlement_type IN ('payment', 'offset', 'adjustment')
  ),
  status TEXT NOT NULL DEFAULT 'validated' CHECK (status IN (
    'validated', 'posted', 'partially_settled', 'settled', 'reversed', 'cancelled'
  )),
  journal_entry_id UUID REFERENCES public.journal_entries(id),
  posted_at TIMESTAMPTZ,
  recognition_status TEXT CHECK (
    recognition_status IS NULL OR recognition_status IN ('recognized', 'previously_recognized')
  ),
  -- Cumulative amount cleared by POSTED settlement events. Original declared
  -- amounts are never rewritten.
  settled_amount NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (settled_amount >= 0),
  -- Cumulative signed corrections from POSTED adjustment documents. The
  -- original declared amount is never rewritten.
  adjustment_amount NUMERIC(18,2) NOT NULL DEFAULT 0,
  settled_at TIMESTAMPTZ,
  payload_digest TEXT NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  checksum TEXT NOT NULL CHECK (checksum ~ '^[0-9a-f]{16,64}$'),
  received_by UUID REFERENCES auth.users(id),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_financial_events_identity_key
    UNIQUE (business_id, source_system, external_event_id, external_version),
  CONSTRAINT petroleum_financial_events_family_check CHECK (
    (event_type LIKE 'uppf%' AND dealer_arrangement = '')
    OR (event_type LIKE 'dealer%' AND dealer_arrangement <> '')
  ),
  CONSTRAINT petroleum_financial_events_amount_check CHECK (
    (event_type IN ('uppf_adjustment', 'dealer_adjustment') AND declared_amount <> 0)
    OR (event_type NOT IN ('uppf_adjustment', 'dealer_adjustment') AND declared_amount > 0)
  ),
  CONSTRAINT petroleum_financial_events_product_check CHECK (
    (product_id IS NULL AND quantity IS NULL AND unit IS NULL)
    OR (product_id IS NOT NULL AND quantity IS NOT NULL AND unit IS NOT NULL)
  ),
  CONSTRAINT petroleum_financial_events_settlement_check CHECK (
    (event_type IN ('uppf_settlement', 'dealer_settlement')
      AND parent_event_id IS NOT NULL AND settlement_type IS NOT NULL)
    OR (event_type NOT IN ('uppf_settlement', 'dealer_settlement')
      AND parent_event_id IS NULL AND settlement_type IS NULL)
  ),
  CONSTRAINT petroleum_financial_events_direction_check CHECK (
    (event_type IN ('uppf_settlement', 'dealer_settlement') AND settlement_direction <> '')
    OR (event_type NOT IN ('uppf_settlement', 'dealer_settlement') AND settlement_direction = '')
  ),
  CONSTRAINT petroleum_financial_events_adjustment_check CHECK (
    (event_type IN ('uppf_adjustment', 'dealer_adjustment')
      AND correction_of_event_id IS NOT NULL)
    OR (event_type NOT IN ('uppf_adjustment', 'dealer_adjustment')
      AND correction_of_event_id IS NULL)
  ),
  CONSTRAINT petroleum_financial_events_self_reference_check CHECK (
    (parent_event_id IS NULL OR parent_event_id <> id)
    AND (correction_of_event_id IS NULL OR correction_of_event_id <> id)
  )
);

COMMENT ON TABLE public.petroleum_financial_events IS
  'Validated UPPF and dealer financial source documents. Idempotency key: business + source system + external document id + version. Records are immutable financial documents; recognition happens only through an approved Stage 06 review, and settlements track cumulative cleared amounts without rewriting originals.';

CREATE INDEX IF NOT EXISTS petroleum_financial_events_business_date_idx
  ON public.petroleum_financial_events (business_id, business_date DESC);
CREATE INDEX IF NOT EXISTS petroleum_financial_events_parent_idx
  ON public.petroleum_financial_events (parent_event_id)
  WHERE parent_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS petroleum_financial_events_correction_idx
  ON public.petroleum_financial_events (correction_of_event_id)
  WHERE correction_of_event_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 3) Review extension: reuse the Stage 06 review store for financial events
-- ----------------------------------------------------------------------------
ALTER TABLE public.petroleum_batch_reviews
  ADD COLUMN IF NOT EXISTS subject_type TEXT NOT NULL DEFAULT 'sales_batch',
  ADD COLUMN IF NOT EXISTS financial_event_id UUID
    REFERENCES public.petroleum_financial_events(id);

ALTER TABLE public.petroleum_batch_reviews
  ALTER COLUMN batch_id DROP NOT NULL;

-- Existing sales-batch reviews keep exactly one subject; financial reviews
-- carry no batch and exactly one financial event.
ALTER TABLE public.petroleum_batch_reviews
  DROP CONSTRAINT IF EXISTS petroleum_batch_reviews_subject_check;
ALTER TABLE public.petroleum_batch_reviews
  ADD CONSTRAINT petroleum_batch_reviews_subject_check CHECK (
    (subject_type = 'sales_batch' AND batch_id IS NOT NULL AND financial_event_id IS NULL)
    OR (subject_type = 'financial_event' AND batch_id IS NULL AND financial_event_id IS NOT NULL)
  );

ALTER TABLE public.petroleum_batch_reviews
  DROP CONSTRAINT IF EXISTS petroleum_batch_reviews_subject_type_check;
ALTER TABLE public.petroleum_batch_reviews
  ADD CONSTRAINT petroleum_batch_reviews_subject_type_check
  CHECK (subject_type IN ('sales_batch', 'financial_event'));

-- The Stage 06 treatment check is extended with the financial event types.
ALTER TABLE public.petroleum_batch_reviews
  DROP CONSTRAINT IF EXISTS petroleum_batch_reviews_accounting_treatment_check;
ALTER TABLE public.petroleum_batch_reviews
  ADD CONSTRAINT petroleum_batch_reviews_accounting_treatment_check CHECK (
    accounting_treatment IN (
      'full_sale', 'adjustment', 'no_entry_required', 'supplier_borne',
      'uppf_contribution', 'uppf_claim', 'uppf_adjustment', 'uppf_settlement',
      'dealer_recognition', 'dealer_commission', 'dealer_adjustment', 'dealer_settlement'
    )
  );

-- At most one posted ORIGINAL financial review per event.
CREATE UNIQUE INDEX IF NOT EXISTS petroleum_batch_reviews_one_posted_financial_uidx
  ON public.petroleum_batch_reviews (financial_event_id)
  WHERE status = 'posted' AND review_kind = 'original' AND subject_type = 'financial_event';

-- Approved financial snapshots are immutable exactly like sales snapshots.
CREATE OR REPLACE FUNCTION public.petroleum_batch_reviews_guard_update()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status IN ('approved', 'posted', 'rejected', 'invalidated', 'reversed') THEN
    IF NEW.business_id IS DISTINCT FROM OLD.business_id
       OR NEW.batch_id IS DISTINCT FROM OLD.batch_id
       OR NEW.financial_event_id IS DISTINCT FROM OLD.financial_event_id
       OR NEW.subject_type IS DISTINCT FROM OLD.subject_type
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

-- Approval must accept both subjects. The sales-batch supersession check is
-- preserved for Stage 06; financial events must still be validated.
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
    RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the business owner or an accountant can approve petroleum reviews';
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

  IF v_review.review_kind = 'original' THEN
    IF v_review.subject_type = 'sales_batch' THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.petroleum_sales_batches b
        WHERE b.id = v_review.batch_id AND b.status = 'accepted'
      ) THEN
        RAISE EXCEPTION 'PETROLEUM_BATCH_SUPERSEDED: the batch has been superseded; this approval is no longer valid';
      END IF;
    ELSE
      IF NOT EXISTS (
        SELECT 1 FROM public.petroleum_financial_events e
        WHERE e.id = v_review.financial_event_id
          AND e.business_id = v_review.business_id
          AND e.status = 'validated'
      ) THEN
        RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: the financial event is no longer awaiting recognition';
      END IF;
    END IF;
  END IF;

  UPDATE public.petroleum_batch_reviews r
    SET status = 'approved', decided_by = p_approved_by, decided_at = NOW()
    WHERE r.id = p_review_id;

  RETURN QUERY SELECT r.id, r.status, r.decided_by, r.decided_at
  FROM public.petroleum_batch_reviews r WHERE r.id = p_review_id;
END;
$$;

-- ----------------------------------------------------------------------------
-- 4) Row level security / grants on the new tables
-- ----------------------------------------------------------------------------
ALTER TABLE public.petroleum_financial_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_financial_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Petroleum financial config readers" ON public.petroleum_financial_configs;
CREATE POLICY "Petroleum financial config readers"
  ON public.petroleum_financial_configs
  FOR SELECT
  USING (public.finza_user_can_access_business(petroleum_financial_configs.business_id));

DROP POLICY IF EXISTS "Petroleum financial event readers" ON public.petroleum_financial_events;
CREATE POLICY "Petroleum financial event readers"
  ON public.petroleum_financial_events
  FOR SELECT
  USING (public.finza_user_can_access_business(petroleum_financial_events.business_id));

REVOKE ALL ON TABLE public.petroleum_financial_configs FROM anon, authenticated;
REVOKE ALL ON TABLE public.petroleum_financial_events FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_financial_configs TO authenticated;
GRANT SELECT ON TABLE public.petroleum_financial_events TO authenticated;
GRANT ALL ON TABLE public.petroleum_financial_configs TO service_role;
GRANT ALL ON TABLE public.petroleum_financial_events TO service_role;

-- ----------------------------------------------------------------------------
-- 5) Internal helpers (no tenant execution)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.finza_petroleum_financial_account_valid(
  p_business_id UUID,
  p_account_id UUID
)
RETURNS VOID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  IF p_account_id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACCOUNT_INVALID: an account is required';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.accounts a
    WHERE a.id = p_account_id
      AND a.business_id = p_business_id
      AND a.deleted_at IS NULL
      AND a.is_postable IS NOT FALSE
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_ACCOUNT_INVALID: account % is not an active, postable account of this business', p_account_id;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.finza_petroleum_financial_config_for(
  p_business_id UUID,
  p_event_type TEXT,
  p_dealer_arrangement TEXT,
  p_settlement_direction TEXT,
  p_settlement_type TEXT,
  p_business_date DATE
)
RETURNS public.petroleum_financial_configs
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_config public.petroleum_financial_configs%ROWTYPE;
BEGIN
  SELECT * INTO v_config
  FROM public.petroleum_financial_configs c
  WHERE c.business_id = p_business_id
    AND c.event_type = p_event_type
    AND c.dealer_arrangement = COALESCE(p_dealer_arrangement, '')
    AND c.settlement_direction = COALESCE(p_settlement_direction, '')
    AND c.settlement_type = COALESCE(p_settlement_type, '')
    AND c.status = 'approved'
    AND p_business_date BETWEEN c.effective_start_date AND c.effective_end_date
  ORDER BY c.version DESC
  LIMIT 1;

  IF v_config.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_POLICY_REQUIRED: no approved financial configuration covers % for this business and date', p_event_type;
  END IF;
  RETURN v_config;
END;
$$;

/** Canonical, order-independent key for a snapshot's journal lines. */
CREATE OR REPLACE FUNCTION public.finza_petroleum_financial_lines_key(
  p_lines JSONB
)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(
    string_agg(
      line.account_id::text || '|' || ROUND(line.debit, 2)::text || '|' || ROUND(line.credit, 2)::text,
      ',' ORDER BY line.account_id::text, ROUND(line.debit, 2), ROUND(line.credit, 2)
    ),
    ''
  )
  FROM jsonb_to_recordset(COALESCE(p_lines, '[]'::jsonb))
    AS line(account_id UUID, debit NUMERIC, credit NUMERIC);
$$;

/** Expected two-line recognition key for an amount and approved accounts. */
CREATE OR REPLACE FUNCTION public.finza_petroleum_financial_expected_key(
  p_debit_account_id UUID,
  p_credit_account_id UUID,
  p_amount NUMERIC,
  p_previously_recognized BOOLEAN
)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN COALESCE(p_previously_recognized, FALSE) THEN ''
    ELSE (
      SELECT COALESCE(
        string_agg(
          x.account_id::text || '|' || ROUND(x.debit, 2)::text || '|' || ROUND(x.credit, 2)::text,
          ',' ORDER BY x.account_id::text
        ),
        ''
      )
      FROM (
        SELECT p_debit_account_id AS account_id,
               CASE WHEN p_amount >= 0 THEN ROUND(ABS(p_amount), 2) ELSE 0 END AS debit,
               CASE WHEN p_amount >= 0 THEN 0 ELSE ROUND(ABS(p_amount), 2) END AS credit
        UNION ALL
        SELECT p_credit_account_id,
               CASE WHEN p_amount >= 0 THEN 0 ELSE ROUND(ABS(p_amount), 2) END,
               CASE WHEN p_amount >= 0 THEN ROUND(ABS(p_amount), 2) ELSE 0 END
      ) x
    )
  END;
$$;

-- ----------------------------------------------------------------------------
-- 6) Financial configuration lifecycle (maker/checker, service-role only)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.upsert_petroleum_financial_config(
  p_config_id UUID DEFAULT NULL,
  p_business_id UUID DEFAULT NULL,
  p_event_type TEXT DEFAULT NULL,
  p_dealer_arrangement TEXT DEFAULT '',
  p_settlement_direction TEXT DEFAULT '',
  p_settlement_type TEXT DEFAULT '',
  p_principal_agent TEXT DEFAULT NULL,
  p_revenue_presentation TEXT DEFAULT NULL,
  p_debit_account_id UUID DEFAULT NULL,
  p_credit_account_id UUID DEFAULT NULL,
  p_requires_contract_reference BOOLEAN DEFAULT TRUE,
  p_requires_evidence_reference BOOLEAN DEFAULT TRUE,
  p_allow_over_settlement BOOLEAN DEFAULT FALSE,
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
  v_actor TEXT;
  v_config public.petroleum_financial_configs%ROWTYPE;
  v_arrangement TEXT := COALESCE(NULLIF(BTRIM(p_dealer_arrangement), ''), '');
  v_direction TEXT := COALESCE(NULLIF(BTRIM(p_settlement_direction), ''), '');
  v_settlement_type TEXT := COALESCE(NULLIF(BTRIM(p_settlement_type), ''), '');
  v_version INTEGER;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: actor is required';
  END IF;

  IF p_config_id IS NULL THEN
    IF p_business_id IS NULL OR p_event_type IS NULL
       OR p_effective_start_date IS NULL OR p_effective_end_date IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_INVALID: business, event type and effective dates are required';
    END IF;
    v_actor := public.petroleum_policy_actor_role(p_business_id, p_actor);
    IF v_actor IS NULL OR v_actor NOT IN ('owner', 'accountant') THEN
      RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the business owner or an accountant can configure financial accounting';
    END IF;
    IF p_effective_end_date < p_effective_start_date THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_INVALID: effective_end_date must not precede effective_start_date';
    END IF;
    IF p_event_type NOT IN (
      'uppf_contribution', 'uppf_claim', 'uppf_adjustment', 'uppf_settlement',
      'dealer_recognition', 'dealer_commission', 'dealer_adjustment', 'dealer_settlement'
    ) THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_INVALID: unsupported event type';
    END IF;
    IF (p_event_type LIKE 'uppf%' AND v_arrangement <> '')
       OR (p_event_type LIKE 'dealer%' AND v_arrangement = '') THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_INVALID: dealer arrangement is required for dealer events and forbidden for UPPF events';
    END IF;
    IF p_event_type IN ('uppf_settlement', 'dealer_settlement') THEN
      IF v_direction = '' OR v_settlement_type = '' THEN
        RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_INVALID: settlement configurations require a direction and settlement type';
      END IF;
    ELSIF v_direction <> '' OR v_settlement_type <> '' THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_INVALID: settlement direction/type are only valid for settlement events';
    END IF;
    IF p_event_type = 'dealer_recognition'
       AND (p_principal_agent IS NULL OR p_revenue_presentation IS NULL) THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_INVALID: dealer recognition requires principal/agent and gross/net presentation';
    END IF;
    IF p_event_type <> 'dealer_recognition'
       AND (p_principal_agent IS NOT NULL OR p_revenue_presentation IS NOT NULL) THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_INVALID: principal/agent and presentation are only valid for dealer recognition';
    END IF;
    PERFORM public.finza_petroleum_financial_account_valid(p_business_id, p_debit_account_id);
    PERFORM public.finza_petroleum_financial_account_valid(p_business_id, p_credit_account_id);
    IF p_debit_account_id = p_credit_account_id THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_INVALID: debit and credit accounts must differ';
    END IF;

    SELECT COALESCE(MAX(c.version), 0) + 1 INTO v_version
    FROM public.petroleum_financial_configs c
    WHERE c.business_id = p_business_id
      AND c.event_type = p_event_type
      AND c.dealer_arrangement = v_arrangement
      AND c.settlement_direction = v_direction
      AND c.settlement_type = v_settlement_type;

    INSERT INTO public.petroleum_financial_configs (
      business_id, event_type, dealer_arrangement, settlement_direction, settlement_type, principal_agent,
      revenue_presentation, debit_account_id, credit_account_id,
      requires_contract_reference, requires_evidence_reference,
      allow_over_settlement, version, effective_start_date, effective_end_date,
      status, created_by
    ) VALUES (
      p_business_id, p_event_type, v_arrangement, v_direction, v_settlement_type, p_principal_agent,
      p_revenue_presentation, p_debit_account_id, p_credit_account_id,
      COALESCE(p_requires_contract_reference, TRUE),
      COALESCE(p_requires_evidence_reference, TRUE),
      COALESCE(p_allow_over_settlement, FALSE),
      v_version, p_effective_start_date, p_effective_end_date,
      'draft', p_actor
    ) RETURNING * INTO v_config;

    RETURN QUERY SELECT v_config.id, v_config.status, v_config.version;
    RETURN;
  END IF;

  SELECT * INTO v_config FROM public.petroleum_financial_configs c
    WHERE c.id = p_config_id FOR UPDATE;
  IF v_config.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_NOT_FOUND: configuration not found';
  END IF;
  IF v_config.status <> 'draft' THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_IMMUTABLE: only draft configurations can be edited';
  END IF;
  v_actor := public.petroleum_policy_actor_role(v_config.business_id, p_actor);
  IF v_actor IS NULL OR v_actor NOT IN ('owner', 'accountant') THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the business owner or an accountant can configure financial accounting';
  END IF;

  PERFORM public.finza_petroleum_financial_account_valid(v_config.business_id, p_debit_account_id);
  PERFORM public.finza_petroleum_financial_account_valid(v_config.business_id, p_credit_account_id);
  IF p_debit_account_id = p_credit_account_id THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_INVALID: debit and credit accounts must differ';
  END IF;
  IF p_effective_end_date < p_effective_start_date THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_INVALID: effective_end_date must not precede effective_start_date';
  END IF;
  IF (v_config.event_type LIKE 'uppf%' AND v_arrangement <> '')
     OR (v_config.event_type LIKE 'dealer%' AND v_arrangement = '') THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_INVALID: dealer arrangement is required for dealer events and forbidden for UPPF events';
  END IF;
  IF v_config.event_type IN ('uppf_settlement', 'dealer_settlement') THEN
    IF v_direction = '' OR v_settlement_type = '' THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_INVALID: settlement configurations require a direction and settlement type';
    END IF;
  ELSIF v_direction <> '' OR v_settlement_type <> '' THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_INVALID: settlement direction/type are only valid for settlement events';
  END IF;
  IF v_config.event_type = 'dealer_recognition'
     AND (p_principal_agent IS NULL OR p_revenue_presentation IS NULL) THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_INVALID: dealer recognition requires principal/agent and gross/net presentation';
  END IF;
  IF v_config.event_type <> 'dealer_recognition'
     AND (p_principal_agent IS NOT NULL OR p_revenue_presentation IS NOT NULL) THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_INVALID: principal/agent and presentation are only valid for dealer recognition';
  END IF;

  UPDATE public.petroleum_financial_configs c
    SET dealer_arrangement = v_arrangement,
        settlement_direction = v_direction,
        settlement_type = v_settlement_type,
        principal_agent = p_principal_agent,
        revenue_presentation = p_revenue_presentation,
        debit_account_id = p_debit_account_id,
        credit_account_id = p_credit_account_id,
        requires_contract_reference = COALESCE(p_requires_contract_reference, TRUE),
        requires_evidence_reference = COALESCE(p_requires_evidence_reference, TRUE),
        allow_over_settlement = COALESCE(p_allow_over_settlement, FALSE),
        effective_start_date = p_effective_start_date,
        effective_end_date = p_effective_end_date
    WHERE c.id = p_config_id
    RETURNING * INTO v_config;

  RETURN QUERY SELECT v_config.id, v_config.status, v_config.version;
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_petroleum_financial_config(
  p_config_id UUID DEFAULT NULL,
  p_approved_by UUID DEFAULT NULL
)
RETURNS TABLE (config_id UUID, status TEXT, version INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_config public.petroleum_financial_configs%ROWTYPE;
  v_actor TEXT;
BEGIN
  IF p_approved_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: approver is required';
  END IF;

  SELECT * INTO v_config FROM public.petroleum_financial_configs c
    WHERE c.id = p_config_id FOR UPDATE;
  IF v_config.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_NOT_FOUND: configuration not found';
  END IF;
  v_actor := public.petroleum_policy_actor_role(v_config.business_id, p_approved_by);
  IF v_actor IS NULL OR v_actor NOT IN ('owner', 'accountant') THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the business owner or an accountant can approve financial accounting';
  END IF;
  IF v_config.status <> 'draft' THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFIG_STATUS_INVALID: only draft configurations can be approved (status: %)', v_config.status;
  END IF;
  IF v_config.created_by = p_approved_by THEN
    RAISE EXCEPTION 'PETROLEUM_SELF_APPROVAL_NOT_ALLOWED: the approver must differ from the preparer';
  END IF;

  PERFORM public.finza_petroleum_financial_account_valid(v_config.business_id, v_config.debit_account_id);
  PERFORM public.finza_petroleum_financial_account_valid(v_config.business_id, v_config.credit_account_id);

  -- Supersede any approved configuration whose effective range overlaps.
  UPDATE public.petroleum_financial_configs c
    SET status = 'superseded',
        superseded_by_config_id = v_config.id,
        superseded_at = NOW()
    WHERE c.business_id = v_config.business_id
      AND c.event_type = v_config.event_type
      AND c.dealer_arrangement = v_config.dealer_arrangement
      AND c.settlement_direction = v_config.settlement_direction
      AND c.settlement_type = v_config.settlement_type
      AND c.status = 'approved'
      AND daterange(c.effective_start_date, c.effective_end_date, '[]')
          && daterange(v_config.effective_start_date, v_config.effective_end_date, '[]');

  UPDATE public.petroleum_financial_configs c
    SET status = 'approved', approved_by = p_approved_by, approved_at = NOW()
    WHERE c.id = p_config_id
    RETURNING * INTO v_config;

  RETURN QUERY SELECT v_config.id, v_config.status, v_config.version;
END;
$$;

REVOKE ALL ON FUNCTION public.finza_petroleum_financial_account_valid(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finza_petroleum_financial_config_for(UUID, TEXT, TEXT, TEXT, TEXT, DATE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finza_petroleum_financial_lines_key(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finza_petroleum_financial_expected_key(UUID, UUID, NUMERIC, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.upsert_petroleum_financial_config(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID, UUID, BOOLEAN, BOOLEAN, BOOLEAN, DATE, DATE, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.approve_petroleum_financial_config(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_petroleum_financial_config(UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID, UUID, BOOLEAN, BOOLEAN, BOOLEAN, DATE, DATE, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.approve_petroleum_financial_config(UUID, UUID) TO service_role;

-- ----------------------------------------------------------------------------
-- 7) Financial source-document intake (Stage 04 patterns, no posting)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.finza_insert_petroleum_financial_event(
  p_business_id UUID,
  p_integration_id UUID,
  p_source_system TEXT,
  p_received_by UUID,
  p_external_event_id TEXT,
  p_external_version INTEGER,
  p_event_type TEXT,
  p_dealer_arrangement TEXT,
  p_settlement_direction TEXT,
  p_counterparty TEXT,
  p_business_date DATE,
  p_currency_code TEXT,
  p_product_id UUID,
  p_quantity NUMERIC,
  p_unit TEXT,
  p_declared_amount NUMERIC,
  p_contract_reference TEXT,
  p_evidence_reference TEXT,
  p_adjustment_reference TEXT,
  p_parent_event_id UUID,
  p_correction_of_event_id UUID,
  p_settlement_type TEXT,
  p_checksum TEXT,
  p_payload_digest TEXT
)
RETURNS TABLE (event_id UUID, status TEXT, is_duplicate BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_existing public.petroleum_financial_events%ROWTYPE;
  v_parent public.petroleum_financial_events%ROWTYPE;
  v_correction public.petroleum_financial_events%ROWTYPE;
  v_arrangement TEXT := COALESCE(NULLIF(BTRIM(p_dealer_arrangement), ''), '');
  v_direction TEXT := COALESCE(NULLIF(BTRIM(p_settlement_direction), ''), '');
  v_id UUID;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.petroleum_tax_module_settings s
    WHERE s.business_id = p_business_id AND s.enabled = TRUE
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_MODULE_DISABLED: the Petroleum Tax module is not enabled for this business';
  END IF;

  IF p_external_event_id IS NULL OR length(BTRIM(p_external_event_id)) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: external_event_id is required (1-128 characters)';
  END IF;
  IF p_external_version IS NULL OR p_external_version < 1 THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: external_version must be an integer >= 1';
  END IF;
  IF p_business_date IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: business_date is required';
  END IF;
  IF p_currency_code IS NULL OR p_currency_code !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: a three-letter uppercase currency code is required';
  END IF;
  IF p_counterparty IS NULL OR length(BTRIM(p_counterparty)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: counterparty is required (1-200 characters)';
  END IF;
  IF p_checksum IS NULL OR p_checksum !~ '^[0-9a-f]{16,64}$' THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: checksum must be 16-64 lowercase hex characters';
  END IF;
  IF p_payload_digest IS NULL OR p_payload_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: payload_digest must be a SHA-256 hex digest';
  END IF;
  IF p_event_type IS NULL OR p_event_type NOT IN (
    'uppf_contribution', 'uppf_claim', 'uppf_adjustment', 'uppf_settlement',
    'dealer_recognition', 'dealer_commission', 'dealer_adjustment', 'dealer_settlement'
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: unsupported financial event type';
  END IF;

  -- Idempotency: exact replay returns the stored event; a changed body with the
  -- same document identity is a conflict (corrections must use a new version).
  SELECT * INTO v_existing FROM public.petroleum_financial_events e
    WHERE e.business_id = p_business_id
      AND e.source_system = p_source_system
      AND e.external_event_id = BTRIM(p_external_event_id)
      AND e.external_version = p_external_version
    FOR UPDATE;
  IF v_existing.id IS NOT NULL THEN
    IF v_existing.payload_digest = p_payload_digest THEN
      RETURN QUERY SELECT v_existing.id, v_existing.status, TRUE;
      RETURN;
    END IF;
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFLICT: document identity % v% was already received with different content; submit a correction event',
      p_external_event_id, p_external_version;
  END IF;

  IF p_declared_amount IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: declared_amount is required';
  END IF;
  IF p_event_type IN ('uppf_adjustment', 'dealer_adjustment') THEN
    IF p_declared_amount = 0 THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: an adjustment amount must not be zero';
    END IF;
  ELSIF p_declared_amount <= 0 THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: declared_amount must be positive';
  END IF;

  IF (p_product_id IS NULL) <> (p_quantity IS NULL) OR (p_product_id IS NULL) <> (p_unit IS NULL) THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: product, quantity and unit must be provided together';
  END IF;

  IF p_event_type IN ('uppf_settlement', 'dealer_settlement') THEN
    IF p_parent_event_id IS NULL OR p_settlement_type IS NULL OR v_direction = '' THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: a settlement requires the original event, settlement type and direction';
    END IF;
    SELECT * INTO v_parent FROM public.petroleum_financial_events e
      WHERE e.id = p_parent_event_id AND e.business_id = p_business_id
      FOR UPDATE;
    IF v_parent.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: the settlement parent event does not belong to this business';
    END IF;
    IF v_parent.event_type NOT IN (
         'uppf_contribution', 'uppf_claim', 'dealer_recognition', 'dealer_commission'
       ) THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: only a recognised contribution, claim, recognition or commission can be settled';
    END IF;
    IF v_parent.status NOT IN ('validated', 'posted', 'partially_settled') THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: the settlement parent is not open for settlement (status: %)', v_parent.status;
    END IF;
    IF v_parent.currency_code <> p_currency_code THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: settlement currency must match the original event';
    END IF;
  ELSE
    IF p_parent_event_id IS NOT NULL OR p_settlement_type IS NOT NULL THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: only settlement events may reference a parent or settlement type';
    END IF;
    IF v_direction <> '' THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: only settlement events may carry a settlement direction';
    END IF;
  END IF;

  IF p_event_type IN ('uppf_adjustment', 'dealer_adjustment') THEN
    IF p_correction_of_event_id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: an adjustment requires the document being corrected';
    END IF;
    SELECT * INTO v_correction FROM public.petroleum_financial_events e
      WHERE e.id = p_correction_of_event_id AND e.business_id = p_business_id
      FOR UPDATE;
    IF v_correction.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: the corrected event does not belong to this business';
    END IF;
    IF v_correction.event_type IN (
         'uppf_settlement', 'dealer_settlement', 'uppf_adjustment', 'dealer_adjustment'
       ) THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: corrections must reference a recognition, claim, contribution or commission event';
    END IF;
    IF v_correction.status NOT IN ('posted', 'partially_settled', 'settled') THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: the corrected event must be recognised before adjustment (status: %)', v_correction.status;
    END IF;
  ELSE
    IF p_correction_of_event_id IS NOT NULL THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: only adjustment events may reference a corrected document';
    END IF;
  END IF;

  IF (p_event_type LIKE 'uppf%' AND v_arrangement <> '')
     OR (p_event_type LIKE 'dealer%' AND v_arrangement = '') THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: dealer arrangement is required for dealer events and forbidden for UPPF events';
  END IF;

  BEGIN
    INSERT INTO public.petroleum_financial_events (
      business_id, integration_id, source_system, external_event_id, external_version,
      event_type, dealer_arrangement, settlement_direction, counterparty, business_date, currency_code,
      product_id, quantity, unit, declared_amount,
      contract_reference, evidence_reference, adjustment_reference,
      parent_event_id, correction_of_event_id, settlement_type,
      status, payload_digest, checksum, received_by
    ) VALUES (
      p_business_id, p_integration_id, p_source_system, BTRIM(p_external_event_id), p_external_version,
      p_event_type, v_arrangement, v_direction, BTRIM(p_counterparty), p_business_date, p_currency_code,
      p_product_id, p_quantity, p_unit, p_declared_amount,
      NULLIF(BTRIM(COALESCE(p_contract_reference, '')), ''),
      NULLIF(BTRIM(COALESCE(p_evidence_reference, '')), ''),
      NULLIF(BTRIM(COALESCE(p_adjustment_reference, '')), ''),
      p_parent_event_id, p_correction_of_event_id, p_settlement_type,
      'validated', p_payload_digest, p_checksum, p_received_by
    ) RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    -- A concurrent identical delivery lost the race; return the stored event.
    SELECT * INTO v_existing FROM public.petroleum_financial_events e
      WHERE e.business_id = p_business_id
        AND e.source_system = p_source_system
        AND e.external_event_id = BTRIM(p_external_event_id)
        AND e.external_version = p_external_version;
    IF v_existing.id IS NOT NULL AND v_existing.payload_digest = p_payload_digest THEN
      RETURN QUERY SELECT v_existing.id, v_existing.status, TRUE;
      RETURN;
    END IF;
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_CONFLICT: document identity % v% was already received with different content',
      p_external_event_id, p_external_version;
  END;

  RETURN QUERY SELECT v_id, 'validated'::text, FALSE;
END;
$$;

CREATE OR REPLACE FUNCTION public.ingest_petroleum_financial_event(
  p_integration_id UUID DEFAULT NULL,
  p_external_event_id TEXT DEFAULT NULL,
  p_external_version INTEGER DEFAULT NULL,
  p_event_type TEXT DEFAULT NULL,
  p_dealer_arrangement TEXT DEFAULT '',
  p_settlement_direction TEXT DEFAULT '',
  p_counterparty TEXT DEFAULT NULL,
  p_business_date DATE DEFAULT NULL,
  p_currency_code TEXT DEFAULT NULL,
  p_product_id UUID DEFAULT NULL,
  p_quantity NUMERIC DEFAULT NULL,
  p_unit TEXT DEFAULT NULL,
  p_declared_amount NUMERIC DEFAULT NULL,
  p_contract_reference TEXT DEFAULT NULL,
  p_evidence_reference TEXT DEFAULT NULL,
  p_adjustment_reference TEXT DEFAULT NULL,
  p_parent_event_id UUID DEFAULT NULL,
  p_correction_of_event_id UUID DEFAULT NULL,
  p_settlement_type TEXT DEFAULT NULL,
  p_checksum TEXT DEFAULT NULL,
  p_payload_digest TEXT DEFAULT NULL
)
RETURNS TABLE (event_id UUID, status TEXT, is_duplicate BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_integration public.petroleum_omc_integrations%ROWTYPE;
BEGIN
  IF p_integration_id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_INTEGRATION_INVALID: integration credentials are required';
  END IF;

  SELECT * INTO v_integration FROM public.petroleum_omc_integrations i
    WHERE i.id = p_integration_id FOR UPDATE;
  IF v_integration.id IS NULL OR v_integration.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'PETROLEUM_INTEGRATION_INVALID: invalid or revoked integration credentials';
  END IF;

  RETURN QUERY SELECT * FROM public.finza_insert_petroleum_financial_event(
    v_integration.business_id, v_integration.id, v_integration.source_system, NULL,
    p_external_event_id, p_external_version, p_event_type, p_dealer_arrangement,
    p_settlement_direction, p_counterparty, p_business_date, p_currency_code, p_product_id, p_quantity, p_unit,
    p_declared_amount, p_contract_reference, p_evidence_reference, p_adjustment_reference,
    p_parent_event_id, p_correction_of_event_id, p_settlement_type,
    p_checksum, p_payload_digest
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.record_petroleum_financial_event(
  p_business_id UUID DEFAULT NULL,
  p_actor UUID DEFAULT NULL,
  p_external_event_id TEXT DEFAULT NULL,
  p_external_version INTEGER DEFAULT 1,
  p_event_type TEXT DEFAULT NULL,
  p_dealer_arrangement TEXT DEFAULT '',
  p_settlement_direction TEXT DEFAULT '',
  p_counterparty TEXT DEFAULT NULL,
  p_business_date DATE DEFAULT NULL,
  p_currency_code TEXT DEFAULT NULL,
  p_product_id UUID DEFAULT NULL,
  p_quantity NUMERIC DEFAULT NULL,
  p_unit TEXT DEFAULT NULL,
  p_declared_amount NUMERIC DEFAULT NULL,
  p_contract_reference TEXT DEFAULT NULL,
  p_evidence_reference TEXT DEFAULT NULL,
  p_adjustment_reference TEXT DEFAULT NULL,
  p_parent_event_id UUID DEFAULT NULL,
  p_correction_of_event_id UUID DEFAULT NULL,
  p_settlement_type TEXT DEFAULT NULL,
  p_checksum TEXT DEFAULT NULL,
  p_payload_digest TEXT DEFAULT NULL
)
RETURNS TABLE (event_id UUID, status TEXT, is_duplicate BOOLEAN)
LANGUAGE plpgsql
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
    RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the business owner or an accountant can record financial documents';
  END IF;

  RETURN QUERY SELECT * FROM public.finza_insert_petroleum_financial_event(
    p_business_id, NULL, 'manual', p_actor,
    p_external_event_id, p_external_version, p_event_type, p_dealer_arrangement,
    p_settlement_direction, p_counterparty, p_business_date, p_currency_code, p_product_id, p_quantity, p_unit,
    p_declared_amount, p_contract_reference, p_evidence_reference, p_adjustment_reference,
    p_parent_event_id, p_correction_of_event_id, p_settlement_type,
    p_checksum, p_payload_digest
  );
END;
$$;

REVOKE ALL ON FUNCTION public.finza_insert_petroleum_financial_event(UUID, UUID, TEXT, UUID, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, DATE, TEXT, UUID, NUMERIC, TEXT, NUMERIC, TEXT, TEXT, TEXT, UUID, UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ingest_petroleum_financial_event(UUID, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, DATE, TEXT, UUID, NUMERIC, TEXT, NUMERIC, TEXT, TEXT, TEXT, UUID, UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_petroleum_financial_event(UUID, UUID, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, DATE, TEXT, UUID, NUMERIC, TEXT, NUMERIC, TEXT, TEXT, TEXT, UUID, UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ingest_petroleum_financial_event(UUID, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, DATE, TEXT, UUID, NUMERIC, TEXT, NUMERIC, TEXT, TEXT, TEXT, UUID, UUID, TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_petroleum_financial_event(UUID, UUID, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, DATE, TEXT, UUID, NUMERIC, TEXT, NUMERIC, TEXT, TEXT, TEXT, UUID, UUID, TEXT, TEXT, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 8) Stage 06 review extension: prepared snapshots for financial events
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.finza_petroleum_financial_negated_key(
  p_lines JSONB
)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(
    string_agg(
      line.account_id::text || '|' || ROUND(line.credit, 2)::text || '|' || ROUND(line.debit, 2)::text,
      ',' ORDER BY line.account_id::text, ROUND(line.credit, 2), ROUND(line.debit, 2)
    ),
    ''
  )
  FROM jsonb_to_recordset(COALESCE(p_lines, '[]'::jsonb))
    AS line(account_id UUID, debit NUMERIC, credit NUMERIC);
$$;

CREATE OR REPLACE FUNCTION public.finza_validate_petroleum_financial_snapshot(
  p_event public.petroleum_financial_events,
  p_config public.petroleum_financial_configs,
  p_snapshot JSONB
)
RETURNS VOID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_previously BOOLEAN;
  v_parent public.petroleum_financial_events%ROWTYPE;
  v_outstanding NUMERIC;
  v_line RECORD;
BEGIN
  IF p_snapshot IS NULL OR jsonb_typeof(p_snapshot) <> 'object' THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: a financial snapshot object is required';
  END IF;
  IF (p_snapshot->>'subject') IS DISTINCT FROM 'financial_event'
     OR (p_snapshot->>'business_id') IS DISTINCT FROM p_event.business_id::text
     OR (p_snapshot->>'event_id') IS DISTINCT FROM p_event.id::text
     OR (p_snapshot->>'event_type') IS DISTINCT FROM p_event.event_type
     OR (p_snapshot->>'dealer_arrangement') IS DISTINCT FROM p_event.dealer_arrangement
     OR (p_snapshot->>'settlement_direction') IS DISTINCT FROM p_event.settlement_direction
     OR (p_snapshot->>'currency_code') IS DISTINCT FROM p_event.currency_code
     OR (p_snapshot->>'business_date') IS DISTINCT FROM p_event.business_date::text THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: the financial snapshot does not match the event';
  END IF;
  IF (p_snapshot->>'policy_id') IS DISTINCT FROM p_config.id::text
     OR (p_snapshot->>'policy_version')::integer IS DISTINCT FROM p_config.version THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_POLICY_STALE: the approved configuration no longer matches the snapshot';
  END IF;
  IF (p_snapshot->>'amount') IS NULL
     OR ROUND((p_snapshot->>'amount')::numeric, 2) <> ROUND(p_event.declared_amount, 2) THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: the snapshot amount does not match the source document';
  END IF;
  IF (p_snapshot->>'contract_reference') IS DISTINCT FROM p_event.contract_reference
     OR (p_snapshot->>'evidence_reference') IS DISTINCT FROM p_event.evidence_reference THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: the snapshot evidence does not match the source document';
  END IF;
  IF p_config.requires_contract_reference AND p_event.contract_reference IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVIDENCE_REQUIRED: the approved configuration requires a contract/rule reference';
  END IF;
  IF p_config.requires_evidence_reference AND p_event.evidence_reference IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVIDENCE_REQUIRED: the approved configuration requires supporting evidence';
  END IF;

  v_previously := COALESCE((p_snapshot->>'previously_recognized')::boolean, FALSE);
  IF v_previously AND p_event.event_type IN (
       'uppf_settlement', 'dealer_settlement', 'uppf_adjustment', 'dealer_adjustment'
     ) THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: settlements and adjustments must post a journal and cannot be marked previously recognised';
  END IF;
  IF v_previously AND p_event.evidence_reference IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVIDENCE_REQUIRED: previously recognised amounts require supporting evidence';
  END IF;
  IF p_snapshot->'lines' IS NULL OR jsonb_typeof(p_snapshot->'lines') <> 'array' THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: snapshot lines must be an array';
  END IF;

  IF v_previously THEN
    IF jsonb_array_length(p_snapshot->'lines') <> 0 THEN
      RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: a previously recognised amount must not propose new journal lines';
    END IF;
  ELSE
    IF public.finza_petroleum_financial_lines_key(p_snapshot->'lines')
       <> public.finza_petroleum_financial_expected_key(
            p_config.debit_account_id, p_config.credit_account_id,
            p_event.declared_amount, FALSE) THEN
      RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: snapshot lines do not match the approved accounts and amount';
    END IF;

    FOR v_line IN
      SELECT * FROM jsonb_to_recordset(p_snapshot->'lines') AS x(account_id UUID, debit NUMERIC, credit NUMERIC)
    LOOP
      IF v_line.account_id IS NULL
         OR COALESCE(v_line.debit, 0) < 0
         OR COALESCE(v_line.credit, 0) < 0
         OR (COALESCE(v_line.debit, 0) = 0 AND COALESCE(v_line.credit, 0) = 0) THEN
        RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: invalid journal line in the financial snapshot';
      END IF;
      PERFORM public.finza_petroleum_financial_account_valid(p_event.business_id, v_line.account_id);
    END LOOP;
  END IF;

  IF p_event.event_type IN ('uppf_settlement', 'dealer_settlement') THEN
    IF (p_snapshot->>'parent_event_id') IS DISTINCT FROM p_event.parent_event_id::text
       OR (p_snapshot->>'settlement_type') IS DISTINCT FROM p_event.settlement_type THEN
      RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: the settlement snapshot does not match the source document';
    END IF;
    SELECT * INTO v_parent FROM public.petroleum_financial_events e
      WHERE e.id = p_event.parent_event_id AND e.business_id = p_event.business_id;
    IF v_parent.id IS NULL
       OR v_parent.status NOT IN ('posted', 'partially_settled')
       OR v_parent.journal_entry_id IS NULL
       OR v_parent.recognition_status IS DISTINCT FROM 'recognized' THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_PARENT_NOT_POSTED: the original receivable/payable must be recognised and posted through this module before settlement';
    END IF;
    v_outstanding := ROUND(v_parent.declared_amount + v_parent.adjustment_amount - v_parent.settled_amount, 2);
    IF (p_snapshot->>'parent_outstanding_before') IS NULL
       OR ROUND((p_snapshot->>'parent_outstanding_before')::numeric, 2) <> v_outstanding THEN
      RAISE EXCEPTION 'PETROLEUM_SETTLEMENT_STALE: the outstanding balance changed; prepare a new settlement review';
    END IF;
    IF ROUND(p_event.declared_amount, 2) > v_outstanding
       AND NOT (p_config.allow_over_settlement AND p_event.adjustment_reference IS NOT NULL) THEN
      RAISE EXCEPTION 'PETROLEUM_SETTLEMENT_EXCEEDS_OUTSTANDING: settlement % exceeds the outstanding balance %',
        p_event.declared_amount, v_outstanding;
    END IF;
  ELSE
    IF (p_snapshot->>'parent_event_id') IS NOT NULL
       OR (p_snapshot->>'settlement_type') IS NOT NULL
       OR (p_snapshot->>'parent_outstanding_before') IS NOT NULL THEN
      RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: only settlement snapshots may carry parent information';
    END IF;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.prepare_petroleum_financial_review(
  p_event_id UUID DEFAULT NULL,
  p_snapshot JSONB DEFAULT NULL,
  p_snapshot_hash TEXT DEFAULT NULL,
  p_prepared_by UUID DEFAULT NULL
)
RETURNS TABLE (
  review_id UUID, business_id UUID, financial_event_id UUID,
  status TEXT, snapshot_hash TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_event public.petroleum_financial_events%ROWTYPE;
  v_config public.petroleum_financial_configs%ROWTYPE;
  v_actor TEXT;
  v_review_id UUID;
BEGIN
  IF p_prepared_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: preparer is required';
  END IF;
  IF p_snapshot_hash IS NULL OR p_snapshot_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: a SHA-256 snapshot hash is required';
  END IF;

  SELECT * INTO v_event FROM public.petroleum_financial_events e
    WHERE e.id = p_event_id FOR UPDATE;
  IF v_event.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_NOT_FOUND: financial event not found';
  END IF;

  v_actor := public.petroleum_policy_actor_role(v_event.business_id, p_prepared_by);
  IF v_actor IS NULL OR v_actor NOT IN ('owner', 'accountant') THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the business owner or an accountant can review financial events';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.petroleum_tax_module_settings s
    WHERE s.business_id = v_event.business_id AND s.enabled = TRUE
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_MODULE_DISABLED: the Petroleum Tax module is not enabled for this business';
  END IF;
  IF v_event.status <> 'validated' THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: only validated financial events can be reviewed (status: %)', v_event.status;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.petroleum_batch_reviews r
    WHERE r.financial_event_id = v_event.id
      AND r.subject_type = 'financial_event'
      AND r.status IN ('pending_review', 'approved', 'posted')
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_ALREADY_REVIEWED: this financial event already has an active or posted review';
  END IF;

  v_config := public.finza_petroleum_financial_config_for(
    v_event.business_id, v_event.event_type, v_event.dealer_arrangement,
    v_event.settlement_direction, v_event.settlement_type, v_event.business_date);

  PERFORM public.finza_validate_petroleum_financial_snapshot(v_event, v_config, p_snapshot);

  INSERT INTO public.petroleum_batch_reviews (
    business_id, batch_id, financial_event_id, subject_type,
    review_kind, reverses_review_id, accounting_treatment,
    source_journal_reference, purchase_evidence_reference,
    snapshot, snapshot_hash, status, prepared_by
  ) VALUES (
    v_event.business_id, NULL, v_event.id, 'financial_event',
    'original', NULL, v_event.event_type,
    v_event.contract_reference, v_event.evidence_reference,
    p_snapshot, p_snapshot_hash, 'pending_review', p_prepared_by
  ) RETURNING id INTO v_review_id;

  RETURN QUERY SELECT r.id, r.business_id, r.financial_event_id, r.status, r.snapshot_hash
  FROM public.petroleum_batch_reviews r WHERE r.id = v_review_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.prepare_petroleum_financial_reversal(
  p_review_id UUID DEFAULT NULL,
  p_snapshot JSONB DEFAULT NULL,
  p_snapshot_hash TEXT DEFAULT NULL,
  p_reversal_reason TEXT DEFAULT NULL,
  p_prepared_by UUID DEFAULT NULL
)
RETURNS TABLE (
  review_id UUID, business_id UUID, financial_event_id UUID,
  status TEXT, snapshot_hash TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_original public.petroleum_batch_reviews%ROWTYPE;
  v_event public.petroleum_financial_events%ROWTYPE;
  v_actor TEXT;
  v_review_id UUID;
BEGIN
  IF p_prepared_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: preparer is required';
  END IF;
  IF p_reversal_reason IS NULL OR length(BTRIM(p_reversal_reason)) < 5 THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: a reversal reason (at least 5 characters) is required';
  END IF;
  IF p_snapshot_hash IS NULL OR p_snapshot_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: a SHA-256 snapshot hash is required';
  END IF;

  SELECT * INTO v_original FROM public.petroleum_batch_reviews r
    WHERE r.id = p_review_id FOR UPDATE;
  IF v_original.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_NOT_FOUND: review not found';
  END IF;
  IF v_original.subject_type <> 'financial_event' OR v_original.status <> 'posted'
     OR v_original.review_kind <> 'original' THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: only a posted original financial review can be reversed';
  END IF;
  IF v_original.journal_entry_id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: this review has no ledger journal to reverse';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.petroleum_batch_reviews r
    WHERE r.reverses_review_id = v_original.id
      AND r.review_kind = 'reversal'
      AND r.status IN ('pending_review', 'approved', 'posted')
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_ALREADY_REVERSED: this financial review already has a reversal in progress or posted';
  END IF;

  SELECT * INTO v_event FROM public.petroleum_financial_events e
    WHERE e.id = v_original.financial_event_id FOR UPDATE;
  IF v_event.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_NOT_FOUND: financial event not found';
  END IF;
  v_actor := public.petroleum_policy_actor_role(v_event.business_id, p_prepared_by);
  IF v_actor IS NULL OR v_actor NOT IN ('owner', 'accountant') THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the business owner or an accountant can reverse financial events';
  END IF;

  -- Active settlements must be reversed before a recognised claim/obligation
  -- can be reversed; this preserves the settlement audit chain.
  IF v_event.event_type IN ('uppf_settlement', 'dealer_settlement') THEN
    IF v_event.status <> 'posted' THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: only a posted settlement can be reversed (status: %)', v_event.status;
    END IF;
  ELSIF v_event.status <> 'posted' OR v_event.settled_amount > 0 OR v_event.adjustment_amount <> 0 THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: a recognised event with settlements or adjustments cannot be reversed; reverse them first (status: %, settled: %, adjusted: %)',
      v_event.status, v_event.settled_amount, v_event.adjustment_amount;
  END IF;

  IF p_snapshot IS NULL OR (p_snapshot->>'subject') IS DISTINCT FROM 'financial_event'
     OR (p_snapshot->>'event_id') IS DISTINCT FROM v_event.id::text
     OR (p_snapshot->>'review_kind') IS DISTINCT FROM 'reversal'
     OR (p_snapshot->>'reverses_review_id') IS DISTINCT FROM v_original.id::text
     OR (p_snapshot->>'policy_id') IS DISTINCT FROM (v_original.snapshot->>'policy_id')
     OR (p_snapshot->>'policy_version')::integer IS DISTINCT FROM (v_original.snapshot->>'policy_version')::integer
     OR (p_snapshot->>'business_date') IS DISTINCT FROM v_event.business_date::text
     OR (p_snapshot->>'amount') IS NULL
     OR ROUND((p_snapshot->>'amount')::numeric, 2) <> ROUND(v_event.declared_amount, 2) THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: the reversal snapshot does not match the original review';
  END IF;
  IF p_snapshot->'posting_date' IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: a reversal posting date is required';
  END IF;
  IF public.finza_petroleum_financial_lines_key(p_snapshot->'lines')
     <> public.finza_petroleum_financial_negated_key(v_original.snapshot->'lines') THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: reversal lines must negate the original journal lines exactly';
  END IF;

  INSERT INTO public.petroleum_batch_reviews (
    business_id, batch_id, financial_event_id, subject_type,
    review_kind, reverses_review_id, accounting_treatment,
    source_journal_reference, purchase_evidence_reference,
    reversal_reason, snapshot, snapshot_hash, status, prepared_by
  ) VALUES (
    v_event.business_id, NULL, v_event.id, 'financial_event',
    'reversal', v_original.id, v_original.accounting_treatment,
    v_original.source_journal_reference, v_original.purchase_evidence_reference,
    BTRIM(p_reversal_reason), p_snapshot, p_snapshot_hash, 'pending_review', p_prepared_by
  ) RETURNING id INTO v_review_id;

  RETURN QUERY SELECT r.id, r.business_id, r.financial_event_id, r.status, r.snapshot_hash
  FROM public.petroleum_batch_reviews r WHERE r.id = v_review_id;
END;
$$;

REVOKE ALL ON FUNCTION public.finza_petroleum_financial_negated_key(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finza_validate_petroleum_financial_snapshot(public.petroleum_financial_events, public.petroleum_financial_configs, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.prepare_petroleum_financial_review(UUID, JSONB, TEXT, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.prepare_petroleum_financial_reversal(UUID, JSONB, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prepare_petroleum_financial_review(UUID, JSONB, TEXT, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.prepare_petroleum_financial_reversal(UUID, JSONB, TEXT, TEXT, UUID) TO service_role;

-- ----------------------------------------------------------------------------
-- 9) Atomic posting of an approved financial review (reuses post_journal_entry)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.post_petroleum_financial_review(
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
  v_review public.petroleum_batch_reviews%ROWTYPE;
  v_original_review public.petroleum_batch_reviews%ROWTYPE;
  v_event public.petroleum_financial_events%ROWTYPE;
  v_parent public.petroleum_financial_events%ROWTYPE;
  v_config public.petroleum_financial_configs%ROWTYPE;
  v_actor TEXT;
  v_lines JSONB;
  v_posting_date DATE;
  v_period RECORD;
  v_journal UUID;
  v_previously BOOLEAN;
  v_outstanding NUMERIC;
  v_reference_type TEXT;
  v_reversed_journal UUID;
  v_settled NUMERIC;
BEGIN
  IF p_review_id IS NULL OR p_posted_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_REQUIRED: review and poster are required';
  END IF;
  IF p_expected_snapshot_hash IS NULL OR p_expected_snapshot_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: the expected snapshot hash is required';
  END IF;

  SELECT * INTO v_review FROM public.petroleum_batch_reviews r
    WHERE r.id = p_review_id FOR UPDATE;
  IF v_review.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_NOT_FOUND: review not found';
  END IF;
  IF v_review.status = 'posted' THEN
    RETURN QUERY SELECT v_review.id, v_review.status, v_review.journal_entry_id,
      v_review.posted_by, v_review.posted_at, TRUE;
    RETURN;
  END IF;
  IF v_review.subject_type <> 'financial_event' THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: this is not a financial event review';
  END IF;

  v_actor := public.petroleum_policy_actor_role(v_review.business_id, p_posted_by);
  IF v_actor IS NULL OR v_actor NOT IN ('owner', 'accountant') THEN
    RAISE EXCEPTION 'PETROLEUM_ACTOR_FORBIDDEN: only the business owner or an accountant can post financial events';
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

  SELECT * INTO v_event FROM public.petroleum_financial_events e
    WHERE e.id = v_review.financial_event_id AND e.business_id = v_review.business_id
    FOR UPDATE;
  IF v_event.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_NOT_FOUND: financial event not found for this business';
  END IF;

  v_lines := COALESCE(v_review.snapshot->'lines', '[]'::jsonb);
  BEGIN
    v_posting_date := (v_review.snapshot->>'posting_date')::date;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: a valid posting date is required';
  END;
  IF v_posting_date IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: a valid posting date is required';
  END IF;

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

  IF v_review.review_kind = 'original' THEN
    IF v_event.status <> 'validated' THEN
      IF v_event.status IN ('posted', 'partially_settled', 'settled') THEN
        RAISE EXCEPTION 'PETROLEUM_FINANCIAL_ALREADY_POSTED: this financial event has already been recognised';
      END IF;
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: the financial event is not awaiting recognition (status: %)', v_event.status;
    END IF;
    IF v_posting_date <> v_event.business_date THEN
      RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: the posting date must equal the source document business date';
    END IF;

    v_config := public.finza_petroleum_financial_config_for(
      v_event.business_id, v_event.event_type, v_event.dealer_arrangement,
      v_event.settlement_direction, v_event.settlement_type, v_event.business_date);
    IF v_config.id::text IS DISTINCT FROM (v_review.snapshot->>'policy_id')
       OR v_config.version IS DISTINCT FROM (v_review.snapshot->>'policy_version')::integer THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_POLICY_STALE: the approved financial configuration has changed; a new review is required';
    END IF;
    PERFORM public.finza_validate_petroleum_financial_snapshot(v_event, v_config, v_review.snapshot);

    v_previously := COALESCE((v_review.snapshot->>'previously_recognized')::boolean, FALSE);
    IF NOT v_previously THEN
      PERFORM set_config('request.jwt.claim.sub', p_posted_by::text, true);
      PERFORM set_config('request.jwt.claim.role', 'service_role', true);
      v_journal := public.post_journal_entry(
        v_event.business_id,
        v_posting_date,
        'Petroleum ' || replace(v_event.event_type, '_', ' ') || ' ' ||
          v_event.external_event_id || ' (event ' || left(v_event.id::text, 8) || ')',
        'petroleum_financial',
        v_event.id,
        v_lines,
        FALSE, NULL, NULL,
        p_posted_by,
        NULL, NULL, NULL,
        NULL,
        'system',
        FALSE,
        NULL
      );
    END IF;

    IF v_event.event_type IN ('uppf_settlement', 'dealer_settlement') THEN
      SELECT * INTO v_parent FROM public.petroleum_financial_events e
        WHERE e.id = v_event.parent_event_id AND e.business_id = v_event.business_id
        FOR UPDATE;
      IF v_parent.id IS NULL
         OR v_parent.status NOT IN ('posted', 'partially_settled')
         OR v_parent.journal_entry_id IS NULL
         OR v_parent.recognition_status IS DISTINCT FROM 'recognized' THEN
        RAISE EXCEPTION 'PETROLEUM_FINANCIAL_PARENT_NOT_POSTED: the original receivable/payable is not open for settlement';
      END IF;
      v_outstanding := ROUND(v_parent.declared_amount + v_parent.adjustment_amount - v_parent.settled_amount, 2);
      IF ROUND(v_event.declared_amount, 2) > v_outstanding
         AND NOT (v_config.allow_over_settlement AND v_event.adjustment_reference IS NOT NULL) THEN
        RAISE EXCEPTION 'PETROLEUM_SETTLEMENT_EXCEEDS_OUTSTANDING: settlement % exceeds the outstanding balance %',
          v_event.declared_amount, v_outstanding;
      END IF;
      v_settled := ROUND(v_parent.settled_amount + v_event.declared_amount, 2);
      UPDATE public.petroleum_financial_events e
        SET settled_amount = v_settled,
            status = CASE WHEN v_settled >= e.declared_amount + e.adjustment_amount THEN 'settled' ELSE 'partially_settled' END,
            settled_at = CASE WHEN v_settled >= e.declared_amount + e.adjustment_amount THEN NOW() ELSE NULL END
        WHERE e.id = v_parent.id;
    END IF;

    UPDATE public.petroleum_financial_events e
      SET status = 'posted',
          journal_entry_id = v_journal,
          posted_at = NOW(),
          recognition_status = CASE WHEN v_previously THEN 'previously_recognized' ELSE 'recognized' END
      WHERE e.id = v_event.id;

    IF v_event.correction_of_event_id IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.petroleum_financial_events e
        WHERE e.id = v_event.correction_of_event_id
          AND e.business_id = v_event.business_id
          AND e.status IN ('posted', 'partially_settled', 'settled')
      ) THEN
        RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: the corrected document is no longer open for adjustment';
      END IF;
      UPDATE public.petroleum_financial_events e
        SET adjustment_amount = e.adjustment_amount + v_event.declared_amount
        WHERE e.id = v_event.correction_of_event_id
          AND e.business_id = v_event.business_id;
    END IF;
  ELSE
    SELECT * INTO v_original_review FROM public.petroleum_batch_reviews r
      WHERE r.id = v_review.reverses_review_id FOR UPDATE;
    IF v_original_review.id IS NULL
       OR v_original_review.status <> 'posted'
       OR v_original_review.subject_type <> 'financial_event'
       OR v_original_review.review_kind <> 'original' THEN
      RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: the original posted financial review no longer exists';
    END IF;
    IF v_original_review.journal_entry_id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: the original review has no ledger journal to reverse';
    END IF;
    IF v_event.event_type IN ('uppf_settlement', 'dealer_settlement') THEN
      IF v_event.status <> 'posted' THEN
        RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: only a posted settlement can be reversed (status: %)', v_event.status;
      END IF;
    ELSIF v_event.status <> 'posted' OR v_event.settled_amount > 0 OR v_event.adjustment_amount <> 0 THEN
      RAISE EXCEPTION 'PETROLEUM_FINANCIAL_EVENT_INVALID: a recognised event with settlements or adjustments cannot be reversed; reverse them first (status: %, settled: %, adjusted: %)',
        v_event.status, v_event.settled_amount, v_event.adjustment_amount;
    END IF;
    IF public.finza_petroleum_financial_lines_key(v_lines)
       <> public.finza_petroleum_financial_negated_key(v_original_review.snapshot->'lines') THEN
      RAISE EXCEPTION 'PETROLEUM_REVIEW_INVALID: reversal lines must negate the original journal lines exactly';
    END IF;

    v_reference_type := 'petroleum_financial_reversal';
    v_reversed_journal := v_original_review.journal_entry_id;
    PERFORM set_config('request.jwt.claim.sub', p_posted_by::text, true);
    PERFORM set_config('request.jwt.claim.role', 'service_role', true);
    v_journal := public.post_journal_entry(
      v_event.business_id,
      v_posting_date,
      'Reversal: petroleum ' || replace(v_event.event_type, '_', ' ') || ' ' ||
        v_event.external_event_id || ' (event ' || left(v_event.id::text, 8) || ')',
      v_reference_type,
      v_event.id,
      v_lines,
      FALSE, NULL, NULL,
      p_posted_by,
      NULL, NULL, NULL,
      NULL,
      'system',
      FALSE,
      v_reversed_journal
    );

    -- Reversing a settlement restores the original receivable/payable balance.
    IF v_event.event_type IN ('uppf_settlement', 'dealer_settlement') THEN
      SELECT * INTO v_parent FROM public.petroleum_financial_events e
        WHERE e.id = v_event.parent_event_id AND e.business_id = v_event.business_id
        FOR UPDATE;
      IF v_parent.id IS NOT NULL THEN
        v_settled := GREATEST(ROUND(v_parent.settled_amount - v_event.declared_amount, 2), 0);
        UPDATE public.petroleum_financial_events e
          SET settled_amount = v_settled,
              status = CASE
                WHEN v_settled >= e.declared_amount + e.adjustment_amount THEN 'settled'
                WHEN v_settled > 0 THEN 'partially_settled'
                ELSE 'posted'
              END,
              settled_at = CASE WHEN v_settled >= e.declared_amount + e.adjustment_amount THEN e.settled_at ELSE NULL END
          WHERE e.id = v_parent.id;
      END IF;
    END IF;

    UPDATE public.petroleum_financial_events e
      SET status = 'reversed'
      WHERE e.id = v_event.id;

    IF v_event.correction_of_event_id IS NOT NULL THEN
      UPDATE public.petroleum_financial_events e
        SET adjustment_amount = e.adjustment_amount - v_event.declared_amount
        WHERE e.id = v_event.correction_of_event_id
          AND e.business_id = v_event.business_id;
    END IF;
  END IF;

  UPDATE public.petroleum_batch_reviews r
    SET status = 'posted',
        journal_entry_id = v_journal,
        posted_by = p_posted_by,
        posted_at = NOW()
    WHERE r.id = p_review_id;

  RETURN QUERY SELECT r.id, r.status, r.journal_entry_id, r.posted_by, r.posted_at, FALSE
  FROM public.petroleum_batch_reviews r WHERE r.id = p_review_id;
END;
$$;

REVOKE ALL ON FUNCTION public.post_petroleum_financial_review(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_petroleum_financial_review(UUID, UUID, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 10) Authoritative post_journal_entry (627 lineage + Stage 06 + Stage 07).
-- The hardened 627 body and the Stage 06 petroleum branch are preserved
-- verbatim; exactly ONE additional financial-event branch is added to the
-- revenue allowlist. Never copy an older ledger body.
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
    ELSIF p_reference_type IN ('petroleum_financial', 'petroleum_financial_reversal') THEN
      -- Financial UPPF/dealer events post only through the internal service-role
      -- review workflow, for a financial event of this business, and only when a
      -- matching approved financial review exists.
      IF COALESCE(auth.role(), '') <> 'service_role' THEN
        RAISE EXCEPTION 'Revenue journal lines for petroleum financial events are allowed only for the internal service-role posting workflow.';
      END IF;
      IF p_posting_source <> 'system' THEN
        RAISE EXCEPTION 'Revenue journal lines for petroleum financial events are allowed only for automated system postings (posting_source = system).';
      END IF;
      IF p_reference_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.petroleum_financial_events e
        WHERE e.id = p_reference_id AND e.business_id = p_business_id
      ) THEN
        RAISE EXCEPTION 'Revenue journal lines for petroleum financial events must reference an existing financial event for this business: %', p_reference_id;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM public.petroleum_batch_reviews r
        WHERE r.financial_event_id = p_reference_id
          AND r.business_id = p_business_id
          AND r.subject_type = 'financial_event'
          AND r.status = 'approved'
          AND r.review_kind = CASE
            WHEN p_reference_type = 'petroleum_financial_reversal' THEN 'reversal'
            ELSE 'original'
          END
      ) THEN
        RAISE EXCEPTION 'Revenue journal lines for petroleum financial events require an approved financial review for this event: %', p_reference_id;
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
