-- ============================================================================
-- Migration 707: Petroleum reference data foundation (Service workspace)
-- ============================================================================
-- Scope: Service/Professional workspace Petroleum Tax module only (Stage 02).
-- Creates the petroleum product catalogue, price component definitions, NPA
-- pricing-window references, official reference-source provenance, and
-- tenant-scoped OMC product mappings.
--
-- Design decisions:
-- * The shared Ghana tax schedules (tax_schedules / tax_schedule_lines, 479)
--   and wht_rates (339) are intentionally NOT extended — petroleum reference
--   data must stay independently identifiable and isolated, and shared tax
--   schedule reuse requirements are not yet established (Stage 01 constraint).
-- * No existing measurement-unit infrastructure exists in the schema; the
--   catalogue uses a CHECK-constrained unit column ('litres' | 'kilograms').
--   Litres and kilograms are distinct and are NEVER converted. No conversion
--   factor exists anywhere in this schema by design — conversion requires a
--   documented, approved basis (later stage).
-- * Future quantity/rate columns MUST use NUMERIC (never double precision or
--   real) for financial and statutory amounts. This migration stores no
--   quantities or rates at all.
-- * Official source documents are not managed here. petroleum_reference_sources
--   records provenance only (URL or a reference to an existing stored
--   document). A source record never implies legal approval of a tax rule —
--   approvals belong to Stage 03+.
-- * Catalogue writes (products, components, windows, sources) are
--   platform-administrator-only: no write policies or grants for
--   authenticated/anon — the same deny-all RLS pattern as the founder_* and
--   petroleum_tax_module_settings tables. Writes go through the founder-gated
--   service-role API only.
-- * Pricing-window creation and supersession run inside one atomic
--   PostgreSQL transaction (create_petroleum_pricing_window, service-role
--   EXECUTE only): the old window is superseded and its replacement inserted
--   together or not at all, with row locking to serialize concurrent
--   supersession attempts. No compensating application-level updates.
-- * Nothing here calculates taxes, posts journals, or creates invoices,
--   tax liabilities or rates. No NPA rates are seeded; the catalogue starts
--   empty and is populated only with verified official references.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ----------------------------------------------------------------------------
-- 1) Official reference sources (provenance; immutable history)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_reference_sources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  issuing_authority TEXT NOT NULL
    CHECK (length(BTRIM(issuing_authority)) BETWEEN 2 AND 100),
  document_title TEXT NOT NULL
    CHECK (length(BTRIM(document_title)) BETWEEN 1 AND 300),
  document_reference_number TEXT
    CHECK (document_reference_number IS NULL OR length(BTRIM(document_reference_number)) <= 100),
  source_url TEXT
    CHECK (source_url IS NULL OR (source_url ~ '^https?://' AND length(source_url) <= 500)),
  -- Reference to an existing stored document (storage path), when a file is
  -- retained. No document management happens in this module.
  stored_document_ref TEXT
    CHECK (stored_document_ref IS NULL OR length(BTRIM(stored_document_ref)) BETWEEN 1 AND 500),
  publication_date DATE,
  effective_date DATE,
  -- Present only when an actual file is retained. Never implies approval.
  file_checksum TEXT
    CHECK (file_checksum IS NULL OR file_checksum ~ '^[A-Za-z0-9:._-]{8,128}$'),
  version_label TEXT NOT NULL DEFAULT '1'
    CHECK (length(BTRIM(version_label)) BETWEEN 1 AND 40),
  supersedes_source_id UUID REFERENCES public.petroleum_reference_sources(id),
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE public.petroleum_reference_sources IS
  'Provenance for petroleum reference data (issuing authority, document reference, dates, checksum). Immutable: later versions are new rows linked via supersedes_source_id so history is retained. A source record does NOT imply legal approval of any tax rule.';

CREATE INDEX IF NOT EXISTS petroleum_reference_sources_supersedes_idx
  ON public.petroleum_reference_sources (supersedes_source_id)
  WHERE supersedes_source_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 2) Petroleum product catalogue (shared official reference)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL
    CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{1,31}$'),
  name TEXT NOT NULL
    CHECK (length(BTRIM(name)) BETWEEN 1 AND 120),
  -- Official NPA product classification, where verified.
  npa_product_classification TEXT
    CHECK (npa_product_classification IS NULL OR length(BTRIM(npa_product_classification)) BETWEEN 1 AND 120),
  -- Litres and kilograms are DISTINCT units. LPG kilograms are never
  -- interchangeable with litres. No conversion factor exists in this schema.
  unit TEXT NOT NULL
    CHECK (unit IN ('litres', 'kilograms')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  effective_date DATE,
  source_id UUID NOT NULL REFERENCES public.petroleum_reference_sources(id),
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_products_code_key UNIQUE (code)
);

COMMENT ON TABLE public.petroleum_products IS
  'Controlled petroleum product catalogue (petrol, diesel, LPG, kerosene, ...). Shared official reference maintained by the platform administrator; tenants never write it. Absence of a row means the product is not catalogued.';

DROP TRIGGER IF EXISTS petroleum_products_updated_at ON public.petroleum_products;
CREATE TRIGGER petroleum_products_updated_at
  BEFORE UPDATE ON public.petroleum_products
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();

-- ----------------------------------------------------------------------------
-- 3) Petroleum price component definitions (shared official reference)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_price_components (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL
    CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{1,31}$'),
  name TEXT NOT NULL
    CHECK (length(BTRIM(name)) BETWEEN 1 AND 120),
  -- Not every NPA price-build-up component is a tax. GSL and CIT are NOT
  -- per-litre petroleum pricing components and do not belong here.
  classification TEXT NOT NULL
    CHECK (classification IN (
      'statutory_tax',
      'statutory_levy',
      'regulatory_margin',
      'commercial_margin',
      'claim_recovery'
    )),
  description TEXT
    CHECK (description IS NULL OR length(BTRIM(description)) <= 500),
  source_id UUID NOT NULL REFERENCES public.petroleum_reference_sources(id),
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_price_components_code_key UNIQUE (code)
);

COMMENT ON TABLE public.petroleum_price_components IS
  'Petroleum pricing and accounting component definitions (SPT, ESSDRL, Road Fund Levy, Energy Fund Levy, UPPF, BOST, marketer/dealer margins, ... as catalogue candidates). Definitions only — no rates, formulas, liability owners, remitters or GL mappings (later stages).';

DROP TRIGGER IF EXISTS petroleum_price_components_updated_at ON public.petroleum_price_components;
CREATE TRIGGER petroleum_price_components_updated_at
  BEFORE UPDATE ON public.petroleum_price_components
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();

-- ----------------------------------------------------------------------------
-- 4) NPA pricing-window references (shared official reference)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_pricing_windows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  window_code TEXT NOT NULL
    CHECK (window_code ~ '^[A-Z0-9][A-Z0-9_-]{1,31}$'),
  start_date DATE NOT NULL,
  end_date DATE NOT NULL
    CHECK (end_date >= start_date),
  -- Official publication/reference information (e.g. NPA pricing notice).
  publication_reference TEXT
    CHECK (publication_reference IS NULL OR length(BTRIM(publication_reference)) <= 200),
  notes TEXT
    CHECK (notes IS NULL OR length(BTRIM(notes)) <= 500),
  -- Applicability scope. 'all_products' = the general official window (no
  -- product rows). 'specific_products' = a product-specific official window
  -- (requires applicability rows). A specific window MAY overlap a general
  -- window: for its products it is the applicable exception (specific takes
  -- precedence over general, deterministically).
  applicability TEXT NOT NULL DEFAULT 'all_products'
    CHECK (applicability IN ('all_products', 'specific_products')),
  -- Supersession (authorized replacement of a window by a corrected record).
  -- Set on the OLD record, pointing at its replacement. Superseded windows
  -- are retained (history) but leave the conflict-prevention constraint set.
  -- The FK is deferred: within the atomic supersession transaction the old
  -- window is linked to its replacement before that replacement is inserted;
  -- the reference is verified at COMMIT (still fully enforced).
  superseded_by_window_id UUID,
  superseded_at TIMESTAMPTZ,
  source_id UUID NOT NULL REFERENCES public.petroleum_reference_sources(id),
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_pricing_windows_code_key UNIQUE (window_code),
  CONSTRAINT petroleum_pricing_windows_superseded_by_fkey
    FOREIGN KEY (superseded_by_window_id)
    REFERENCES public.petroleum_pricing_windows(id)
    DEFERRABLE INITIALLY DEFERRED,
  -- Current GENERAL windows may not overlap each other (same btree_gist
  -- daterange pattern as accounting_periods, 132). The normal 1st-15th /
  -- 16th-month-end split is supported but NOT hardcoded: any official date
  -- range is valid. Product-specific windows and superseded records are
  -- excluded from this constraint; same-product conflicts are prevented on
  -- petroleum_pricing_window_products instead.
  CONSTRAINT petroleum_pricing_windows_no_overlap
    EXCLUDE USING GIST (daterange(start_date, end_date, '[]') WITH &&)
    WHERE (applicability = 'all_products' AND superseded_by_window_id IS NULL)
);

COMMENT ON TABLE public.petroleum_pricing_windows IS
  'Official NPA pricing-window references. General (all_products) and product-specific windows are distinguished by applicability; a product-specific window may overlap the general window (it takes precedence for its products). Superseded windows are retained as history. Windows are regulatory references only — selling prices are set independently by the OMC; no prices, rates or price deployment exist here.';

DROP TRIGGER IF EXISTS petroleum_pricing_windows_updated_at ON public.petroleum_pricing_windows;
CREATE TRIGGER petroleum_pricing_windows_updated_at
  BEFORE UPDATE ON public.petroleum_pricing_windows
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();

-- Product applicability, only where supported by source evidence.
-- Dates and is_current are denormalized from the parent window and kept in
-- sync by trigger so the conflict constraint below cannot be bypassed or
-- drift.
CREATE TABLE IF NOT EXISTS public.petroleum_pricing_window_products (
  window_id UUID NOT NULL REFERENCES public.petroleum_pricing_windows(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES public.petroleum_products(id),
  start_date DATE NOT NULL,
  end_date DATE NOT NULL
    CHECK (end_date >= start_date),
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT petroleum_pricing_window_products_pk PRIMARY KEY (window_id, product_id),
  -- Two CURRENT windows may not claim the same product for overlapping dates.
  -- Windows for different products may overlap freely, and a product-specific
  -- window may overlap the general window (different constraint sets).
  CONSTRAINT petroleum_pricing_window_products_no_conflict
    EXCLUDE USING GIST (
      product_id WITH =,
      daterange(start_date, end_date, '[]') WITH &&
    )
    WHERE (is_current)
);

COMMENT ON TABLE public.petroleum_pricing_window_products IS
  'Product applicability of an NPA pricing window (specific_products windows only). Enforced at the database level: two current windows cannot claim the same product for overlapping dates; superseded windows leave the constraint set.';

-- Keep applicability rows consistent with their parent window and validate
-- every applicability change against it (scope, dates, currency).
CREATE OR REPLACE FUNCTION public.petroleum_pricing_window_products_sync()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  w RECORD;
BEGIN
  SELECT applicability, start_date, end_date, superseded_by_window_id
    INTO w
  FROM public.petroleum_pricing_windows
  WHERE id = NEW.window_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PETROLEUM_WINDOW_NOT_FOUND: pricing window % does not exist', NEW.window_id;
  END IF;

  IF w.applicability <> 'specific_products' THEN
    RAISE EXCEPTION 'PETROLEUM_WINDOW_SCOPE_INVALID: product applicability rows are allowed only on specific_products windows';
  END IF;

  NEW.start_date := w.start_date;
  NEW.end_date := w.end_date;
  NEW.is_current := (w.superseded_by_window_id IS NULL);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS petroleum_pricing_window_products_sync
  ON public.petroleum_pricing_window_products;
CREATE TRIGGER petroleum_pricing_window_products_sync
  BEFORE INSERT OR UPDATE OF window_id, product_id ON public.petroleum_pricing_window_products
  FOR EACH ROW
  EXECUTE FUNCTION public.petroleum_pricing_window_products_sync();

-- When a window is superseded (or reverted), its applicability rows follow.
CREATE OR REPLACE FUNCTION public.petroleum_pricing_window_products_on_supersession()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.superseded_by_window_id IS DISTINCT FROM OLD.superseded_by_window_id THEN
    UPDATE public.petroleum_pricing_window_products
      SET is_current = (NEW.superseded_by_window_id IS NULL)
      WHERE window_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS petroleum_pricing_window_products_on_supersession
  ON public.petroleum_pricing_windows;
CREATE TRIGGER petroleum_pricing_window_products_on_supersession
  AFTER UPDATE OF superseded_by_window_id ON public.petroleum_pricing_windows
  FOR EACH ROW
  EXECUTE FUNCTION public.petroleum_pricing_window_products_on_supersession();

REVOKE ALL ON FUNCTION public.petroleum_pricing_window_products_sync() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.petroleum_pricing_window_products_on_supersession() FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 4b) Atomic pricing-window creation and supersession RPC
--
-- One PostgreSQL transaction: creating the replacement and superseding the
-- old window succeed or fail together. There is no committed intermediate
-- state and no compensating application-level updates. The old window row is
-- locked FOR UPDATE first, so concurrent supersession attempts serialize and
-- exactly one can win; the loser sees PETROLEUM_WINDOW_ALREADY_SUPERSEDED and
-- rolls back. All existing CHECK/UNIQUE/EXCLUDE constraints and triggers
-- apply inside the transaction (never bypassed).
-- Executable by the service role only (founder-gated API path).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_petroleum_pricing_window(
  p_window_code TEXT,
  p_start_date DATE,
  p_end_date DATE,
  p_publication_reference TEXT,
  p_notes TEXT,
  p_source_id UUID,
  p_applicability TEXT DEFAULT 'all_products',
  p_product_ids UUID[] DEFAULT '{}',
  p_supersedes_window_id UUID DEFAULT NULL,
  p_performed_by UUID DEFAULT NULL
)
RETURNS TABLE (
  id UUID,
  window_code TEXT,
  start_date DATE,
  end_date DATE,
  publication_reference TEXT,
  notes TEXT,
  applicability TEXT,
  superseded_by_window_id UUID,
  superseded_at TIMESTAMPTZ,
  superseded_old_window_id UUID,
  source_id UUID,
  product_ids UUID[]
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_products UUID[];
  v_old RECORD;
  v_old_products UUID[];
  v_new_id UUID := gen_random_uuid();
  v_new RECORD;
  v_updated_id UUID;
  v_found_count INTEGER;
BEGIN
  IF p_performed_by IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_WINDOW_PERFORMED_BY_REQUIRED: the platform administrator user is required';
  END IF;

  IF p_start_date IS NULL OR p_end_date IS NULL OR p_end_date < p_start_date THEN
    RAISE EXCEPTION 'PETROLEUM_WINDOW_DATES_INVALID: end_date must be on or after start_date';
  END IF;

  IF p_window_code IS NULL OR p_window_code !~ '^[A-Z0-9][A-Z0-9_-]{1,31}$' THEN
    RAISE EXCEPTION 'PETROLEUM_WINDOW_CODE_INVALID: window_code must be 2-32 uppercase letters, digits, hyphen or underscore';
  END IF;

  IF COALESCE(length(BTRIM(p_publication_reference)), 0) > 200 THEN
    RAISE EXCEPTION 'PETROLEUM_WINDOW_TEXT_INVALID: publication_reference must be at most 200 characters';
  END IF;
  IF COALESCE(length(BTRIM(p_notes)), 0) > 500 THEN
    RAISE EXCEPTION 'PETROLEUM_WINDOW_TEXT_INVALID: notes must be at most 500 characters';
  END IF;

  IF p_applicability NOT IN ('all_products', 'specific_products') THEN
    RAISE EXCEPTION 'PETROLEUM_WINDOW_SCOPE_INVALID: applicability must be all_products or specific_products';
  END IF;

  -- Deduplicate product ids and validate the scope/applicability pairing.
  SELECT COALESCE(ARRAY(SELECT DISTINCT unnest(p_product_ids)), '{}') INTO v_products;
  IF p_applicability = 'specific_products' AND cardinality(v_products) < 1 THEN
    RAISE EXCEPTION 'PETROLEUM_WINDOW_PRODUCTS_INVALID: specific_products windows require at least one product_id';
  END IF;
  IF p_applicability = 'all_products' AND cardinality(v_products) > 0 THEN
    RAISE EXCEPTION 'PETROLEUM_WINDOW_PRODUCTS_INVALID: all_products (general) windows must not declare product_ids';
  END IF;

  -- Provenance first: the source must already be recorded.
  PERFORM 1 FROM public.petroleum_reference_sources src WHERE src.id = p_source_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PETROLEUM_SOURCE_NOT_FOUND: source_id does not reference a recorded official source';
  END IF;

  -- Product applicability must resolve to catalogue products.
  IF cardinality(v_products) > 0 THEN
    SELECT count(*) INTO v_found_count
    FROM public.petroleum_products prod
    WHERE prod.id = ANY (v_products);
    IF v_found_count <> cardinality(v_products) THEN
      RAISE EXCEPTION 'PETROLEUM_PRODUCT_INVALID: one or more product_ids are not in the petroleum catalogue';
    END IF;
  END IF;

  IF p_supersedes_window_id IS NOT NULL THEN
    -- Row lock serializes concurrent supersession attempts on the same window.
    -- (Column references are alias-qualified: RETURNS TABLE output parameter
    -- names would otherwise make them ambiguous in plpgsql.)
    SELECT * INTO v_old
    FROM public.petroleum_pricing_windows w
    WHERE w.id = p_supersedes_window_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'PETROLEUM_WINDOW_NOT_FOUND: supersedes_window_id does not reference a recorded pricing window';
    END IF;

    IF v_old.superseded_by_window_id IS NOT NULL THEN
      RAISE EXCEPTION 'PETROLEUM_WINDOW_ALREADY_SUPERSEDED: the window being superseded has already been superseded';
    END IF;

    -- Supersession must resolve a same-scope conflict: the replacement takes
    -- over the old window's applicability exactly.
    IF v_old.applicability <> p_applicability THEN
      RAISE EXCEPTION 'PETROLEUM_SUPERSESSION_SCOPE_INVALID: a superseding window must have the same applicability scope as the window it replaces';
    END IF;

    IF p_applicability = 'specific_products' THEN
      SELECT COALESCE(
        ARRAY(SELECT link.product_id FROM public.petroleum_pricing_window_products link WHERE link.window_id = v_old.id),
        '{}'
      ) INTO v_old_products;
      IF cardinality(v_old_products) <> cardinality(v_products)
         OR EXISTS (SELECT 1 FROM unnest(v_old_products) AS op(id) WHERE NOT (op.id = ANY (v_products))) THEN
        RAISE EXCEPTION 'PETROLEUM_SUPERSESSION_SCOPE_INVALID: a superseding specific_products window must cover exactly the products of the window it replaces';
      END IF;
    END IF;

    -- Mark the old window superseded. The supersession trigger flips its
    -- applicability rows to non-current. If anything below fails, this
    -- UPDATE rolls back with the whole transaction.
    UPDATE public.petroleum_pricing_windows w
      SET superseded_by_window_id = v_new_id,
          superseded_at = NOW()
      WHERE w.id = v_old.id
        AND w.superseded_by_window_id IS NULL
      RETURNING w.id INTO v_updated_id;

    IF v_updated_id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_WINDOW_ALREADY_SUPERSEDED: the window being superseded has already been superseded';
    END IF;
  END IF;

  INSERT INTO public.petroleum_pricing_windows (
    id, window_code, start_date, end_date, publication_reference, notes,
    applicability, source_id, created_by
  ) VALUES (
    v_new_id,
    p_window_code,
    p_start_date,
    p_end_date,
    NULLIF(BTRIM(COALESCE(p_publication_reference, '')), ''),
    NULLIF(BTRIM(COALESCE(p_notes, '')), ''),
    p_applicability,
    p_source_id,
    p_performed_by
  );

  IF cardinality(v_products) > 0 THEN
    -- The sync trigger normalizes dates and is_current from the new window.
    INSERT INTO public.petroleum_pricing_window_products (window_id, product_id)
    SELECT v_new_id, unnest(v_products);
  END IF;

  SELECT * INTO v_new
  FROM public.petroleum_pricing_windows w
  WHERE w.id = v_new_id;

  RETURN QUERY SELECT
    v_new.id,
    v_new.window_code,
    v_new.start_date,
    v_new.end_date,
    v_new.publication_reference,
    v_new.notes,
    v_new.applicability,
    v_new.superseded_by_window_id,
    v_new.superseded_at,
    p_supersedes_window_id,
    v_new.source_id,
    v_products;
END;
$$;

REVOKE ALL ON FUNCTION public.create_petroleum_pricing_window(TEXT, DATE, DATE, TEXT, TEXT, UUID, TEXT, UUID[], UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_petroleum_pricing_window(TEXT, DATE, DATE, TEXT, TEXT, UUID, TEXT, UUID[], UUID, UUID) TO service_role;

COMMENT ON FUNCTION public.create_petroleum_pricing_window(TEXT, DATE, DATE, TEXT, TEXT, UUID, TEXT, UUID[], UUID, UUID) IS
  'Atomic NPA pricing-window creation and supersession. One transaction: the old window is marked superseded and the replacement inserted together, or nothing happens. Row-locks the old window so concurrent supersession attempts serialize. Service-role only (founder-gated API). Regulatory references only - no prices, rates or calculations.';

-- ----------------------------------------------------------------------------
-- 5) Tenant-scoped OMC product mappings
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_product_omc_mappings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES public.petroleum_products(id),
  -- External OMC system product identifier (tenant-specific).
  omc_product_code TEXT NOT NULL
    CHECK (length(BTRIM(omc_product_code)) BETWEEN 1 AND 64),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_product_omc_mappings_product_key UNIQUE (business_id, product_id),
  CONSTRAINT petroleum_product_omc_mappings_code_key UNIQUE (business_id, omc_product_code)
);

COMMENT ON TABLE public.petroleum_product_omc_mappings IS
  'Tenant-scoped mapping of catalogue petroleum products to external OMC product identifiers. Tenants manage only their own rows; the official catalogue itself is platform-maintained.';

DROP TRIGGER IF EXISTS petroleum_product_omc_mappings_updated_at ON public.petroleum_product_omc_mappings;
CREATE TRIGGER petroleum_product_omc_mappings_updated_at
  BEFORE UPDATE ON public.petroleum_product_omc_mappings
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();

-- ----------------------------------------------------------------------------
-- 6) Row level security
-- ----------------------------------------------------------------------------

-- Shared official catalogue: read-only for signed-in users (same pattern as
-- wht_rates, 339). No write policies: every authenticated/anon write is
-- denied at the database level; platform-administrator writes go through the
-- founder-gated service-role API only.

ALTER TABLE public.petroleum_reference_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_price_components ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_pricing_windows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_pricing_window_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_product_omc_mappings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Petroleum reference sources select" ON public.petroleum_reference_sources;
CREATE POLICY "Petroleum reference sources select"
  ON public.petroleum_reference_sources
  FOR SELECT
  USING (TRUE);

DROP POLICY IF EXISTS "Petroleum products select" ON public.petroleum_products;
CREATE POLICY "Petroleum products select"
  ON public.petroleum_products
  FOR SELECT
  USING (TRUE);

DROP POLICY IF EXISTS "Petroleum price components select" ON public.petroleum_price_components;
CREATE POLICY "Petroleum price components select"
  ON public.petroleum_price_components
  FOR SELECT
  USING (TRUE);

DROP POLICY IF EXISTS "Petroleum pricing windows select" ON public.petroleum_pricing_windows;
CREATE POLICY "Petroleum pricing windows select"
  ON public.petroleum_pricing_windows
  FOR SELECT
  USING (TRUE);

DROP POLICY IF EXISTS "Petroleum pricing window products select" ON public.petroleum_pricing_window_products;
CREATE POLICY "Petroleum pricing window products select"
  ON public.petroleum_pricing_window_products
  FOR SELECT
  USING (TRUE);

-- Tenant mappings: members read their own business's rows; owner/admin write.
-- One tenant can never read or alter another tenant's mappings.

DROP POLICY IF EXISTS "Petroleum OMC mapping readers" ON public.petroleum_product_omc_mappings;
CREATE POLICY "Petroleum OMC mapping readers"
  ON public.petroleum_product_omc_mappings
  FOR SELECT
  USING (public.finza_user_can_access_business(petroleum_product_omc_mappings.business_id));

DROP POLICY IF EXISTS "Petroleum OMC mapping owner or admin writes" ON public.petroleum_product_omc_mappings;
CREATE POLICY "Petroleum OMC mapping owner or admin writes"
  ON public.petroleum_product_omc_mappings
  FOR INSERT
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.businesses b
      WHERE b.id = petroleum_product_omc_mappings.business_id
        AND b.owner_id = auth.uid()
    )
    OR EXISTS (
      SELECT 1 FROM public.business_users bu
      WHERE bu.business_id = petroleum_product_omc_mappings.business_id
        AND bu.user_id = auth.uid()
        AND bu.role = 'admin'
    )
  );

DROP POLICY IF EXISTS "Petroleum OMC mapping owner or admin updates" ON public.petroleum_product_omc_mappings;
CREATE POLICY "Petroleum OMC mapping owner or admin updates"
  ON public.petroleum_product_omc_mappings
  FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM public.businesses b
      WHERE b.id = petroleum_product_omc_mappings.business_id
        AND b.owner_id = auth.uid()
    )
    OR EXISTS (
      SELECT 1 FROM public.business_users bu
      WHERE bu.business_id = petroleum_product_omc_mappings.business_id
        AND bu.user_id = auth.uid()
        AND bu.role = 'admin'
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.businesses b
      WHERE b.id = petroleum_product_omc_mappings.business_id
        AND b.owner_id = auth.uid()
    )
    OR EXISTS (
      SELECT 1 FROM public.business_users bu
      WHERE bu.business_id = petroleum_product_omc_mappings.business_id
        AND bu.user_id = auth.uid()
        AND bu.role = 'admin'
    )
  );

-- ----------------------------------------------------------------------------
-- 7) Grants
-- ----------------------------------------------------------------------------

REVOKE ALL ON TABLE public.petroleum_reference_sources FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_reference_sources TO authenticated;

REVOKE ALL ON TABLE public.petroleum_products FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_products TO authenticated;

REVOKE ALL ON TABLE public.petroleum_price_components FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_price_components TO authenticated;

REVOKE ALL ON TABLE public.petroleum_pricing_windows FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_pricing_windows TO authenticated;

REVOKE ALL ON TABLE public.petroleum_pricing_window_products FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_pricing_window_products TO authenticated;

REVOKE ALL ON TABLE public.petroleum_product_omc_mappings FROM anon;
GRANT SELECT, INSERT, UPDATE ON TABLE public.petroleum_product_omc_mappings TO authenticated;
