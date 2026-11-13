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
  source_id UUID NOT NULL REFERENCES public.petroleum_reference_sources(id),
  created_by UUID NOT NULL REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_pricing_windows_code_key UNIQUE (window_code),
  -- Official windows may not overlap (same pattern as accounting_periods, 132).
  -- The normal 1st-15th / 16th-month-end split is supported but NOT hardcoded:
  -- any official date range is valid, including exceptional windows, as long
  -- as it does not overlap an existing one.
  CONSTRAINT petroleum_pricing_windows_no_overlap
    EXCLUDE USING GIST (daterange(start_date, end_date, '[]') WITH &&)
);

COMMENT ON TABLE public.petroleum_pricing_windows IS
  'Official NPA pricing-window references. Historical windows are retained; a later window never overwrites an earlier one. Definitions only — no prices, rates or price deployment.';

DROP TRIGGER IF EXISTS petroleum_pricing_windows_updated_at ON public.petroleum_pricing_windows;
CREATE TRIGGER petroleum_pricing_windows_updated_at
  BEFORE UPDATE ON public.petroleum_pricing_windows
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();

-- Product applicability, only where supported by source evidence.
CREATE TABLE IF NOT EXISTS public.petroleum_pricing_window_products (
  window_id UUID NOT NULL REFERENCES public.petroleum_pricing_windows(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES public.petroleum_products(id),
  CONSTRAINT petroleum_pricing_window_products_pk PRIMARY KEY (window_id, product_id)
);

COMMENT ON TABLE public.petroleum_pricing_window_products IS
  'Product applicability of an NPA pricing window, recorded only where the official source supports it.';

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
