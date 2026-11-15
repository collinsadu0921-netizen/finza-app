-- ============================================================================
-- Migration 709: OMC financial data ingestion (petroleum tax module)
-- ============================================================================
-- Scope: Service/Professional workspace Petroleum Tax module only (Stage 04).
-- Adds a secure, idempotent, auditable ingestion pathway for OMC daily retail
-- fuel sales summaries. INGESTION AND STAGING ONLY: nothing here calculates
-- petroleum tax, recognises liabilities, creates invoices/journal entries, or
-- touches the general ledger, inventory, VAT/CIT/WHT or accounting periods.
--
-- Design decisions:
-- * Source systems authenticate server-to-server with a per-integration
--   bearer secret. Only its SHA-256 hash is stored (never the raw secret);
--   the secret is shown once at creation. Credentials are revocable and bound
--   to exactly one Finza business — the authorized business is always
--   derived from the credential row, never from the submitted payload.
-- * All financial amounts and quantities are PostgreSQL NUMERIC. The API
--   contract transports decimals as strings; no floating-point equality is
--   used anywhere.
-- * Idempotency key: (business_id, source_system, external_batch_id,
--   external_version). Identical retries return the existing batch; the same
--   identity with a different content checksum is rejected; concurrent
--   submissions are serialised by the unique constraint (the RPC re-reads the
--   winner). Accepted batches are immutable; corrections create new batches
--   that reference the original, which is marked superseded — never
--   overwritten.
-- * The whole batch (header + lines + optional supersession of the original)
--   is inserted in ONE transaction inside ingest_petroleum_sales_batch
--   (SECURITY DEFINER, pinned search_path, service-role EXECUTE only). Any
--   failure rolls back everything: no partial financial lines are ever
--   committed.
-- * Tenants may READ their own batches/lines/rejections (RLS); no direct
--   writes exist for authenticated/anon. Integration credentials and
--   rejection audit rows are service-role only / member-readable respectively.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Source-system integration credentials (hashed bearer secrets)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_omc_integrations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  source_system TEXT NOT NULL
    CHECK (source_system ~ '^[a-z0-9][a-z0-9_-]{1,39}$'),
  label TEXT NOT NULL
    CHECK (length(BTRIM(label)) BETWEEN 1 AND 120),
  -- SHA-256 hex of the bearer secret. The raw secret is never stored.
  secret_hash TEXT NOT NULL UNIQUE
    CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  -- Short non-secret prefix for operator identification in audit tooling.
  key_hint TEXT NOT NULL
    CHECK (length(key_hint) BETWEEN 4 AND 12),
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  revoked_by UUID REFERENCES auth.users(id)
);

COMMENT ON TABLE public.petroleum_omc_integrations IS
  'Per-business OMC source-system credentials. Only SHA-256 secret hashes are stored; secrets are shown once at creation. Revocation is recorded, never deleted. Service-role access only (no tenant policies).';

-- At most one ACTIVE credential per business + source system.
CREATE UNIQUE INDEX IF NOT EXISTS petroleum_omc_integrations_active_uidx
  ON public.petroleum_omc_integrations (business_id, source_system)
  WHERE revoked_at IS NULL;

-- ----------------------------------------------------------------------------
-- 2) Accepted sales batches (immutable source data)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_sales_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  integration_id UUID NOT NULL REFERENCES public.petroleum_omc_integrations(id),
  source_system TEXT NOT NULL,
  external_batch_id TEXT NOT NULL
    CHECK (length(BTRIM(external_batch_id)) BETWEEN 1 AND 128),
  external_version INTEGER NOT NULL CHECK (external_version >= 1),
  -- Future feed kinds are accommodated by the constraint; only
  -- daily_sales_summary is accepted by the ingestion RPC in this stage.
  batch_kind TEXT NOT NULL DEFAULT 'daily_sales_summary'
    CHECK (batch_kind IN (
      'daily_sales_summary',
      'supplier_summary',
      'commercial_sales',
      'uppf_settlement',
      'settlement'
    )),
  business_date DATE NOT NULL,
  timezone TEXT NOT NULL
    CHECK (length(BTRIM(timezone)) BETWEEN 1 AND 64),
  currency_code TEXT NOT NULL
    CHECK (currency_code ~ '^[A-Z]{3}$'),
  outlet_ref TEXT
    CHECK (outlet_ref IS NULL OR length(BTRIM(outlet_ref)) BETWEEN 1 AND 120),
  npa_pricing_window_id UUID REFERENCES public.petroleum_pricing_windows(id),
  source_reference TEXT
    CHECK (source_reference IS NULL OR length(BTRIM(source_reference)) BETWEEN 1 AND 200),
  record_count INTEGER NOT NULL CHECK (record_count >= 0),
  -- Declared source checksum (audit) and the independently computed canonical
  -- payload digest (integrity + idempotency content comparison).
  checksum TEXT NOT NULL
    CHECK (checksum ~ '^[0-9a-f]{16,64}$'),
  payload_digest TEXT NOT NULL
    CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  declared_gross NUMERIC(18,2) NOT NULL,
  declared_discounts NUMERIC(18,2) NOT NULL,
  declared_refunds NUMERIC(18,2) NOT NULL,
  declared_net NUMERIC(18,2) NOT NULL,
  declared_cash NUMERIC(18,2) NOT NULL,
  declared_bank NUMERIC(18,2) NOT NULL,
  declared_card NUMERIC(18,2) NOT NULL,
  declared_momo NUMERIC(18,2) NOT NULL,
  -- Source correction linkage: the new batch references the original.
  correction_of_batch_id UUID REFERENCES public.petroleum_sales_batches(id),
  status TEXT NOT NULL DEFAULT 'accepted'
    CHECK (status IN ('accepted', 'superseded')),
  superseded_by_batch_id UUID
    REFERENCES public.petroleum_sales_batches(id)
    DEFERRABLE INITIALLY DEFERRED,
  superseded_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_sales_batches_identity_key
    UNIQUE (business_id, source_system, external_batch_id, external_version),
  CONSTRAINT petroleum_sales_batches_net_arithmetic_check
    CHECK (declared_net = declared_gross - declared_discounts - declared_refunds),
  CONSTRAINT petroleum_sales_batches_payment_channels_check
    CHECK (declared_cash + declared_bank + declared_card + declared_momo = declared_net),
  CONSTRAINT petroleum_sales_batches_correction_self_check
    CHECK (correction_of_batch_id IS NULL OR correction_of_batch_id <> id)
);

COMMENT ON TABLE public.petroleum_sales_batches IS
  'Accepted, immutable OMC sales batch headers (daily retail fuel sales summaries). Idempotency key: business + source system + external batch id + version. Corrections create new batches referencing the superseded original. Staged only - never posted.';

CREATE INDEX IF NOT EXISTS petroleum_sales_batches_business_date_idx
  ON public.petroleum_sales_batches (business_id, business_date DESC);

-- ----------------------------------------------------------------------------
-- 3) Batch financial lines
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_sales_batch_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id UUID NOT NULL REFERENCES public.petroleum_sales_batches(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL CHECK (line_no >= 1),
  product_id UUID NOT NULL REFERENCES public.petroleum_products(id),
  omc_product_code TEXT NOT NULL
    CHECK (length(BTRIM(omc_product_code)) BETWEEN 1 AND 64),
  -- The tenant OMC mapping used to resolve the product (audit trail).
  product_mapping_id UUID NOT NULL REFERENCES public.petroleum_product_omc_mappings(id),
  unit TEXT NOT NULL
    CHECK (unit IN ('litres', 'kilograms')),
  quantity NUMERIC(18,6) NOT NULL CHECK (quantity >= 0),
  gross_sales NUMERIC(18,2) NOT NULL,
  discounts NUMERIC(18,2) NOT NULL,
  refunds NUMERIC(18,2) NOT NULL,
  net_sales NUMERIC(18,2) NOT NULL,
  -- Explicit classification preserves legitimate refunds/corrections instead
  -- of assuming every amount is positive.
  transaction_classification TEXT NOT NULL
    CHECK (transaction_classification IN ('sale', 'refund', 'correction')),
  -- Source-reported petroleum component amounts (definitions only; the
  -- ingestion layer never computes or validates statutory rates).
  component_amounts JSONB
    CHECK (component_amounts IS NULL OR jsonb_typeof(component_amounts) = 'array'),
  CONSTRAINT petroleum_sales_batch_lines_line_key UNIQUE (batch_id, line_no),
  CONSTRAINT petroleum_sales_batch_lines_net_arithmetic_check
    CHECK (net_sales = gross_sales - discounts - refunds),
  CONSTRAINT petroleum_sales_batch_lines_classification_check CHECK (
    (transaction_classification = 'sale' AND net_sales >= 0)
    OR (transaction_classification = 'refund' AND net_sales <= 0)
    OR transaction_classification = 'correction'
  )
);

COMMENT ON TABLE public.petroleum_sales_batch_lines IS
  'Immutable staged OMC sales batch lines: product (resolved through the tenant OMC mapping), unit (litres or kilograms - never converted), quantity (NUMERIC 18,6) and declared amounts (NUMERIC 18,2). Source component amounts are stored as declared; nothing is calculated.';

CREATE INDEX IF NOT EXISTS petroleum_sales_batch_lines_batch_idx
  ON public.petroleum_sales_batch_lines (batch_id);

-- ----------------------------------------------------------------------------
-- 4) Rejected submission audit trail (no financial lines stored)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_sales_batch_rejections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  integration_id UUID REFERENCES public.petroleum_omc_integrations(id),
  source_system TEXT NOT NULL,
  external_batch_id TEXT NOT NULL,
  external_version INTEGER NOT NULL,
  business_date DATE,
  payload_checksum TEXT,
  errors JSONB NOT NULL
    CHECK (jsonb_typeof(errors) = 'array'),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE public.petroleum_sales_batch_rejections IS
  'Audit trail of rejected OMC submissions (validation/conflict outcomes). Contains error metadata only - never financial lines. Member-readable for the owning business; service-role writes only.';

CREATE INDEX IF NOT EXISTS petroleum_sales_batch_rejections_business_idx
  ON public.petroleum_sales_batch_rejections (business_id, received_at DESC);

-- ----------------------------------------------------------------------------
-- 5) Row level security
-- ----------------------------------------------------------------------------
ALTER TABLE public.petroleum_omc_integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_sales_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_sales_batch_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_sales_batch_rejections ENABLE ROW LEVEL SECURITY;

-- Credentials: no tenant access at all (service role only).
REVOKE ALL ON TABLE public.petroleum_omc_integrations FROM anon, authenticated;

-- Batches/lines/rejections: business members may read their own; no writes.
DROP POLICY IF EXISTS "Petroleum sales batch readers" ON public.petroleum_sales_batches;
CREATE POLICY "Petroleum sales batch readers"
  ON public.petroleum_sales_batches
  FOR SELECT
  USING (public.finza_user_can_access_business(petroleum_sales_batches.business_id));

DROP POLICY IF EXISTS "Petroleum sales batch line readers" ON public.petroleum_sales_batch_lines;
CREATE POLICY "Petroleum sales batch line readers"
  ON public.petroleum_sales_batch_lines
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.petroleum_sales_batches b
      WHERE b.id = petroleum_sales_batch_lines.batch_id
        AND public.finza_user_can_access_business(b.business_id)
    )
  );

DROP POLICY IF EXISTS "Petroleum sales batch rejection readers" ON public.petroleum_sales_batch_rejections;
CREATE POLICY "Petroleum sales batch rejection readers"
  ON public.petroleum_sales_batch_rejections
  FOR SELECT
  USING (public.finza_user_can_access_business(petroleum_sales_batch_rejections.business_id));

REVOKE ALL ON TABLE public.petroleum_sales_batches FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_sales_batches TO authenticated;

REVOKE ALL ON TABLE public.petroleum_sales_batch_lines FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_sales_batch_lines TO authenticated;

REVOKE ALL ON TABLE public.petroleum_sales_batch_rejections FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_sales_batch_rejections TO authenticated;

-- ----------------------------------------------------------------------------
-- 6) Atomic ingestion RPC (service-role only)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ingest_petroleum_sales_batch(
  p_integration_id UUID DEFAULT NULL,
  p_external_batch_id TEXT DEFAULT NULL,
  p_external_version INTEGER DEFAULT NULL,
  p_batch_kind TEXT DEFAULT 'daily_sales_summary',
  p_business_date DATE DEFAULT NULL,
  p_timezone TEXT DEFAULT NULL,
  p_currency_code TEXT DEFAULT NULL,
  p_outlet_ref TEXT DEFAULT NULL,
  p_npa_pricing_window_id UUID DEFAULT NULL,
  p_source_reference TEXT DEFAULT NULL,
  p_record_count INTEGER DEFAULT NULL,
  p_checksum TEXT DEFAULT NULL,
  p_payload_digest TEXT DEFAULT NULL,
  p_declared_gross NUMERIC DEFAULT NULL,
  p_declared_discounts NUMERIC DEFAULT NULL,
  p_declared_refunds NUMERIC DEFAULT NULL,
  p_declared_net NUMERIC DEFAULT NULL,
  p_declared_cash NUMERIC DEFAULT NULL,
  p_declared_bank NUMERIC DEFAULT NULL,
  p_declared_card NUMERIC DEFAULT NULL,
  p_declared_momo NUMERIC DEFAULT NULL,
  p_lines JSONB DEFAULT NULL,
  p_correction_of_batch_id UUID DEFAULT NULL
)
RETURNS TABLE (
  batch_id UUID,
  business_id UUID,
  source_system TEXT,
  external_batch_id TEXT,
  external_version INTEGER,
  status TEXT,
  is_duplicate BOOLEAN,
  record_count INTEGER,
  declared_net NUMERIC,
  received_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_integration RECORD;
  v_business RECORD;
  v_existing RECORD;
  v_original RECORD;
  v_batch_id UUID;
  v_line JSONB;
  v_mapping RECORD;
  v_product RECORD;
  v_line_no INTEGER := 0;
  v_line_count INTEGER;
  v_gross NUMERIC;
  v_discounts NUMERIC;
  v_refunds NUMERIC;
  v_net NUMERIC;
  v_quantity NUMERIC;
  v_classification TEXT;
  v_component JSONB;
  v_sum_gross NUMERIC := 0;
  v_sum_discounts NUMERIC := 0;
  v_sum_refunds NUMERIC := 0;
  v_sum_net NUMERIC := 0;
  v_inserted INTEGER;
BEGIN
  IF p_integration_id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_INTEGRATION_INVALID: integration is required';
  END IF;

  -- The authorized business ALWAYS comes from the credential row.
  SELECT * INTO v_integration
  FROM public.petroleum_omc_integrations i
  WHERE i.id = p_integration_id
  FOR SHARE;

  IF v_integration.id IS NULL OR v_integration.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'PETROLEUM_INTEGRATION_INVALID: integration is missing or revoked';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.petroleum_tax_module_settings s
    WHERE s.business_id = v_integration.business_id AND s.enabled = TRUE
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_MODULE_DISABLED: the Petroleum Tax module is not enabled for this business';
  END IF;

  SELECT b.id, b.default_currency INTO v_business
  FROM public.businesses b
  WHERE b.id = v_integration.business_id AND b.archived_at IS NULL;

  IF v_business.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_INTEGRATION_INVALID: business not found or archived';
  END IF;

  IF p_batch_kind IS DISTINCT FROM 'daily_sales_summary' THEN
    RAISE EXCEPTION 'PETROLEUM_BATCH_KIND_UNSUPPORTED: only daily_sales_summary is supported in this version';
  END IF;

  IF p_external_batch_id IS NULL OR length(BTRIM(p_external_batch_id)) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'PETROLEUM_BATCH_INVALID: external_batch_id is required (1-128 characters)';
  END IF;
  IF p_external_version IS NULL OR p_external_version < 1 THEN
    RAISE EXCEPTION 'PETROLEUM_BATCH_INVALID: external_version must be >= 1';
  END IF;
  IF p_business_date IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_BATCH_INVALID: business_date is required';
  END IF;
  IF p_timezone IS NULL OR NOT EXISTS (SELECT 1 FROM pg_timezone_names tz WHERE tz.name = p_timezone) THEN
    RAISE EXCEPTION 'PETROLEUM_TIMEZONE_INVALID: timezone must be a valid IANA name';
  END IF;
  IF p_currency_code IS NULL OR upper(BTRIM(p_currency_code)) <> upper(COALESCE(v_business.default_currency, '')) THEN
    RAISE EXCEPTION 'PETROLEUM_CURRENCY_UNSUPPORTED: currency_code must match the business default currency';
  END IF;
  IF p_checksum IS NULL OR p_checksum !~ '^[0-9a-f]{16,64}$' THEN
    RAISE EXCEPTION 'PETROLEUM_BATCH_INVALID: checksum must be 16-64 lowercase hex characters';
  END IF;
  IF p_payload_digest IS NULL OR p_payload_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'PETROLEUM_BATCH_INVALID: the server-computed payload digest is required';
  END IF;
  IF p_record_count IS NULL OR p_record_count < 0 THEN
    RAISE EXCEPTION 'PETROLEUM_BATCH_INVALID: record_count must be >= 0';
  END IF;
  IF p_outlet_ref IS NOT NULL AND length(BTRIM(p_outlet_ref)) NOT BETWEEN 1 AND 120 THEN
    RAISE EXCEPTION 'PETROLEUM_BATCH_INVALID: outlet_ref must be 1-120 characters';
  END IF;
  IF p_source_reference IS NOT NULL AND length(BTRIM(p_source_reference)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'PETROLEUM_BATCH_INVALID: source_reference must be 1-200 characters';
  END IF;

  -- Declared control totals must be internally consistent (exact NUMERIC).
  IF p_declared_gross IS NULL OR p_declared_discounts IS NULL OR p_declared_refunds IS NULL
     OR p_declared_net IS NULL OR p_declared_cash IS NULL OR p_declared_bank IS NULL
     OR p_declared_card IS NULL OR p_declared_momo IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_TOTALS_INVALID: all declared totals are required';
  END IF;
  IF p_declared_net <> p_declared_gross - p_declared_discounts - p_declared_refunds THEN
    RAISE EXCEPTION 'PETROLEUM_TOTALS_INVALID: declared_net must equal gross - discounts - refunds';
  END IF;
  IF p_declared_cash + p_declared_bank + p_declared_card + p_declared_momo <> p_declared_net THEN
    RAISE EXCEPTION 'PETROLEUM_TOTALS_INVALID: payment channel totals must equal declared_net';
  END IF;

  IF p_npa_pricing_window_id IS NOT NULL THEN
    -- Historical accuracy: a window that covered the business date remains
    -- valid for late submissions even after it has been superseded (the
    -- supersession chain documents the correction). Calculation-time
    -- resolution prefers current windows but accepts historical ones.
    IF NOT EXISTS (
      SELECT 1 FROM public.petroleum_pricing_windows w
      WHERE w.id = p_npa_pricing_window_id
        AND p_business_date BETWEEN w.start_date AND w.end_date
    ) THEN
      RAISE EXCEPTION 'PETROLEUM_WINDOW_INVALID: pricing window does not exist or does not cover the business date';
    END IF;
  END IF;

  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' THEN
    RAISE EXCEPTION 'PETROLEUM_BATCH_INVALID: lines must be an array';
  END IF;
  v_line_count := jsonb_array_length(p_lines);
  IF v_line_count < 1 OR v_line_count > 500 THEN
    RAISE EXCEPTION 'PETROLEUM_BATCH_INVALID: lines must contain between 1 and 500 entries';
  END IF;
  IF p_record_count <> v_line_count THEN
    RAISE EXCEPTION 'PETROLEUM_TOTALS_MISMATCH: record_count (%) does not match the submitted line count (%)', p_record_count, v_line_count;
  END IF;

  -- Idempotency: identical retries return the existing result; the same
  -- identity with different content is rejected.
  SELECT * INTO v_existing
  FROM public.petroleum_sales_batches b
  WHERE b.business_id = v_integration.business_id
    AND b.source_system = v_integration.source_system
    AND b.external_batch_id = BTRIM(p_external_batch_id)
    AND b.external_version = p_external_version;

  IF v_existing.id IS NOT NULL THEN
    IF v_existing.payload_digest = p_payload_digest THEN
      RETURN QUERY SELECT v_existing.id, v_existing.business_id, v_existing.source_system,
        v_existing.external_batch_id, v_existing.external_version, v_existing.status,
        TRUE, v_existing.record_count, v_existing.declared_net, v_existing.received_at;
      RETURN;
    END IF;
    RAISE EXCEPTION 'PETROLEUM_BATCH_CONFLICT: the same batch identity was already submitted with different content';
  END IF;

  -- Source corrections must reference an accepted batch of the same
  -- business/source system; the original is superseded atomically below.
  IF p_correction_of_batch_id IS NOT NULL THEN
    SELECT * INTO v_original
    FROM public.petroleum_sales_batches b
    WHERE b.id = p_correction_of_batch_id
      AND b.business_id = v_integration.business_id
      FOR UPDATE;

    IF v_original.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_CORRECTION_INVALID: correction_of_batch_id does not reference a batch of this business';
    END IF;
    IF v_original.status <> 'accepted' THEN
      RAISE EXCEPTION 'PETROLEUM_CORRECTION_INVALID: the referenced batch is already superseded';
    END IF;
    IF v_original.source_system <> v_integration.source_system THEN
      RAISE EXCEPTION 'PETROLEUM_CORRECTION_INVALID: corrections must come from the same source system';
    END IF;
  END IF;

  -- Validate every line against the tenant's active OMC mappings and the
  -- Stage 02 catalogue, accumulating exact NUMERIC control totals.
  FOR v_line IN SELECT value FROM jsonb_array_elements(p_lines)
  LOOP
    v_line_no := v_line_no + 1;

    IF jsonb_typeof(v_line) <> 'object' THEN
      RAISE EXCEPTION 'PETROLEUM_LINE_INVALID: line % is not an object', v_line_no;
    END IF;

    BEGIN
      v_quantity := (v_line->>'quantity')::NUMERIC;
      v_gross := (v_line->>'gross_sales')::NUMERIC;
      v_discounts := (v_line->>'discounts')::NUMERIC;
      v_refunds := (v_line->>'refunds')::NUMERIC;
      v_net := (v_line->>'net_sales')::NUMERIC;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'PETROLEUM_LINE_INVALID: line % has non-decimal quantity or amounts', v_line_no;
    END;

    IF v_quantity IS NULL OR v_quantity < 0 OR v_quantity > 1000000000 THEN
      RAISE EXCEPTION 'PETROLEUM_LINE_INVALID: line % quantity is invalid', v_line_no;
    END IF;
    IF v_gross IS NULL OR v_discounts IS NULL OR v_refunds IS NULL OR v_net IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_LINE_INVALID: line % amounts are required', v_line_no;
    END IF;
    IF v_net <> v_gross - v_discounts - v_refunds THEN
      RAISE EXCEPTION 'PETROLEUM_TOTALS_INVALID: line % net_sales does not equal gross - discounts - refunds', v_line_no;
    END IF;

    v_classification := v_line->>'transaction_classification';
    IF v_classification NOT IN ('sale', 'refund', 'correction') THEN
      RAISE EXCEPTION 'PETROLEUM_LINE_INVALID: line % transaction_classification is not supported', v_line_no;
    END IF;
    IF v_classification = 'sale' AND v_net < 0 THEN
      RAISE EXCEPTION 'PETROLEUM_LINE_INVALID: line % sale lines cannot have negative net sales', v_line_no;
    END IF;
    IF v_classification = 'refund' AND v_net > 0 THEN
      RAISE EXCEPTION 'PETROLEUM_LINE_INVALID: line % refund lines cannot have positive net sales', v_line_no;
    END IF;

    -- Resolve the product through THIS business's active OMC mapping: the
    -- submitted product cannot be injected across tenants.
    SELECT m.id, m.product_id INTO v_mapping
    FROM public.petroleum_product_omc_mappings m
    WHERE m.business_id = v_integration.business_id
      AND m.omc_product_code = BTRIM(COALESCE(v_line->>'omc_product_code', ''))
      AND m.is_active = TRUE;

    IF v_mapping.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_PRODUCT_MAPPING_INVALID: line % has no active OMC product mapping for this business', v_line_no;
    END IF;
    IF v_mapping.product_id::text <> lower(COALESCE(v_line->>'product_id', '')) THEN
      RAISE EXCEPTION 'PETROLEUM_PRODUCT_MAPPING_INVALID: line % product_id does not match its OMC mapping', v_line_no;
    END IF;

    SELECT p.unit INTO v_product FROM public.petroleum_products p WHERE p.id = v_mapping.product_id;
    IF v_product.unit IS DISTINCT FROM (v_line->>'unit') THEN
      RAISE EXCEPTION 'PETROLEUM_UNIT_MISMATCH: line % unit does not match the catalogue product unit (litres and kilograms are not interchangeable)', v_line_no;
    END IF;

    -- Optional source-reported component amounts: shape and catalogue
    -- reference validation only - never a calculation or rate check.
    IF v_line ? 'component_amounts' AND v_line->'component_amounts' IS NOT NULL
       AND jsonb_typeof(v_line->'component_amounts') = 'array' THEN
      FOR v_component IN SELECT value FROM jsonb_array_elements(v_line->'component_amounts')
      LOOP
        IF jsonb_typeof(v_component) <> 'object' THEN
          RAISE EXCEPTION 'PETROLEUM_LINE_INVALID: line % component_amounts entries must be objects', v_line_no;
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM public.petroleum_price_components c
          WHERE c.code = COALESCE(v_component->>'component_code', '')
        ) THEN
          RAISE EXCEPTION 'PETROLEUM_COMPONENT_INVALID: line % references an unknown component code', v_line_no;
        END IF;
        BEGIN
          PERFORM (v_component->>'amount')::NUMERIC;
        EXCEPTION WHEN others THEN
          RAISE EXCEPTION 'PETROLEUM_LINE_INVALID: line % component amount is not decimal', v_line_no;
        END;
      END LOOP;
    END IF;

    v_sum_gross := v_sum_gross + v_gross;
    v_sum_discounts := v_sum_discounts + v_discounts;
    v_sum_refunds := v_sum_refunds + v_refunds;
    v_sum_net := v_sum_net + v_net;
  END LOOP;

  IF v_sum_gross <> p_declared_gross
     OR v_sum_discounts <> p_declared_discounts
     OR v_sum_refunds <> p_declared_refunds
     OR v_sum_net <> p_declared_net THEN
    RAISE EXCEPTION 'PETROLEUM_TOTALS_MISMATCH: declared control totals do not match the submitted lines';
  END IF;

  -- One transaction: header, lines and optional supersession commit together.
  BEGIN
    INSERT INTO public.petroleum_sales_batches (
      business_id, integration_id, source_system, external_batch_id, external_version,
      batch_kind, business_date, timezone, currency_code, outlet_ref,
      npa_pricing_window_id, source_reference, record_count, checksum,
      payload_digest,
      declared_gross, declared_discounts, declared_refunds, declared_net,
      declared_cash, declared_bank, declared_card, declared_momo,
      correction_of_batch_id
    ) VALUES (
      v_integration.business_id, v_integration.id, v_integration.source_system,
      BTRIM(p_external_batch_id), p_external_version,
      p_batch_kind, p_business_date, p_timezone, upper(BTRIM(p_currency_code)),
      NULLIF(BTRIM(COALESCE(p_outlet_ref, '')), ''),
      p_npa_pricing_window_id,
      NULLIF(BTRIM(COALESCE(p_source_reference, '')), ''),
      p_record_count, p_checksum,
      p_payload_digest,
      p_declared_gross, p_declared_discounts, p_declared_refunds, p_declared_net,
      p_declared_cash, p_declared_bank, p_declared_card, p_declared_momo,
      p_correction_of_batch_id
    )
    RETURNING id INTO v_batch_id;
  EXCEPTION WHEN unique_violation THEN
    -- A concurrent submission won the idempotency race: identical content
    -- returns the winner; different content is a conflict.
    SELECT * INTO v_existing
    FROM public.petroleum_sales_batches b
    WHERE b.business_id = v_integration.business_id
      AND b.source_system = v_integration.source_system
      AND b.external_batch_id = BTRIM(p_external_batch_id)
      AND b.external_version = p_external_version;

    IF v_existing.id IS NOT NULL AND v_existing.payload_digest = p_payload_digest THEN
      RETURN QUERY SELECT v_existing.id, v_existing.business_id, v_existing.source_system,
        v_existing.external_batch_id, v_existing.external_version, v_existing.status,
        TRUE, v_existing.record_count, v_existing.declared_net, v_existing.received_at;
      RETURN;
    END IF;
    RAISE EXCEPTION 'PETROLEUM_BATCH_CONFLICT: the same batch identity was already submitted with different content';
  END;

  INSERT INTO public.petroleum_sales_batch_lines (
    batch_id, line_no, product_id, omc_product_code, product_mapping_id, unit,
    quantity, gross_sales, discounts, refunds, net_sales, transaction_classification,
    component_amounts
  )
  SELECT
    v_batch_id,
    ord::INTEGER,
    (line->>'product_id')::UUID,
    BTRIM(line->>'omc_product_code'),
    m.id,
    line->>'unit',
    (line->>'quantity')::NUMERIC,
    (line->>'gross_sales')::NUMERIC,
    (line->>'discounts')::NUMERIC,
    (line->>'refunds')::NUMERIC,
    (line->>'net_sales')::NUMERIC,
    line->>'transaction_classification',
    CASE
      WHEN line ? 'component_amounts' AND jsonb_typeof(line->'component_amounts') = 'array'
        THEN line->'component_amounts'
      ELSE NULL
    END
  FROM jsonb_array_elements(p_lines) WITH ORDINALITY AS t(line, ord)
  JOIN public.petroleum_product_omc_mappings m
    ON m.business_id = v_integration.business_id
   AND m.omc_product_code = BTRIM(line->>'omc_product_code')
   AND m.is_active = TRUE;

  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted <> v_line_count THEN
    RAISE EXCEPTION 'PETROLEUM_LINE_INVALID: not every submitted line could be stored; the batch was rolled back';
  END IF;

  IF p_correction_of_batch_id IS NOT NULL THEN
    UPDATE public.petroleum_sales_batches b
      SET status = 'superseded',
          superseded_by_batch_id = v_batch_id,
          superseded_at = NOW()
      WHERE b.id = p_correction_of_batch_id
        AND b.status = 'accepted';
  END IF;

  RETURN QUERY SELECT b.id, b.business_id, b.source_system, b.external_batch_id,
    b.external_version, b.status, FALSE, b.record_count, b.declared_net, b.received_at
  FROM public.petroleum_sales_batches b
  WHERE b.id = v_batch_id;
END;
$$;

REVOKE ALL ON FUNCTION public.ingest_petroleum_sales_batch(
  UUID, TEXT, INTEGER, TEXT, DATE, TEXT, TEXT, TEXT, UUID, TEXT, INTEGER, TEXT, TEXT,
  NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, JSONB, UUID
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ingest_petroleum_sales_batch(
  UUID, TEXT, INTEGER, TEXT, DATE, TEXT, TEXT, TEXT, UUID, TEXT, INTEGER, TEXT, TEXT,
  NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, JSONB, UUID
) TO service_role;

COMMENT ON FUNCTION public.ingest_petroleum_sales_batch(
  UUID, TEXT, INTEGER, TEXT, DATE, TEXT, TEXT, TEXT, UUID, TEXT, INTEGER, TEXT, TEXT,
  NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, JSONB, UUID
) IS
  'Atomic, idempotent OMC sales-batch ingestion. Derives the business from the credential, validates mappings/units/totals, stores header + lines + optional correction supersession in ONE transaction. Duplicate detection compares the server-computed canonical payload digest. Historical windows remain valid for late submissions. Ingestion only - no tax calculation, liability or journal posting. Service-role only.';
