-- ============================================================================
-- Migration 586: Petroleum Tax module availability (Service workspace)
-- ============================================================================
-- Scope: Service/Professional workspace only.
-- Adds a tenant-scoped availability row for the optional Petroleum Tax module.
-- Absence of a row (the default for every existing business) means disabled.
-- Stage 01 foundation only: no tax rates, liability accounts, transactions or
-- ledger entries are introduced, and no existing tax/ledger behaviour changes.
-- Does not change Accounting/Practice or Retail in any way.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.petroleum_tax_module_settings (
  business_id UUID PRIMARY KEY REFERENCES public.businesses(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  configured_by UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE public.petroleum_tax_module_settings IS
  'Petroleum Tax module availability per business (Service workspace). Absence of a row means the module is disabled. Enabling the module does NOT authorize petroleum-tax posting; tax configuration is added in later stages.';

COMMENT ON COLUMN public.petroleum_tax_module_settings.enabled IS
  'True only when the module has been explicitly enabled for this business by its owner or an admin.';

COMMENT ON COLUMN public.petroleum_tax_module_settings.configured_by IS
  'User that last changed the availability setting.';

DROP TRIGGER IF EXISTS petroleum_tax_module_settings_updated_at
  ON public.petroleum_tax_module_settings;
CREATE TRIGGER petroleum_tax_module_settings_updated_at
  BEFORE UPDATE ON public.petroleum_tax_module_settings
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.petroleum_tax_module_settings ENABLE ROW LEVEL SECURITY;

-- Any business member (owner or business_users) may read their own module state.
DROP POLICY IF EXISTS "Petroleum tax module settings readers" ON public.petroleum_tax_module_settings;
CREATE POLICY "Petroleum tax module settings readers"
  ON public.petroleum_tax_module_settings
  FOR SELECT
  USING (public.finza_user_can_access_business(petroleum_tax_module_settings.business_id));

-- Only the business owner or an admin member may enable the module for that
-- business. No user can create or change a row for another business.
DROP POLICY IF EXISTS "Petroleum tax module settings admin inserts" ON public.petroleum_tax_module_settings;
CREATE POLICY "Petroleum tax module settings admin inserts"
  ON public.petroleum_tax_module_settings
  FOR INSERT
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.businesses b
      WHERE b.id = petroleum_tax_module_settings.business_id
        AND b.owner_id = auth.uid()
    )
    OR EXISTS (
      SELECT 1 FROM public.business_users bu
      WHERE bu.business_id = petroleum_tax_module_settings.business_id
        AND bu.user_id = auth.uid()
        AND bu.role = 'admin'
    )
  );

DROP POLICY IF EXISTS "Petroleum tax module settings admin updates" ON public.petroleum_tax_module_settings;
CREATE POLICY "Petroleum tax module settings admin updates"
  ON public.petroleum_tax_module_settings
  FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM public.businesses b
      WHERE b.id = petroleum_tax_module_settings.business_id
        AND b.owner_id = auth.uid()
    )
    OR EXISTS (
      SELECT 1 FROM public.business_users bu
      WHERE bu.business_id = petroleum_tax_module_settings.business_id
        AND bu.user_id = auth.uid()
        AND bu.role = 'admin'
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.businesses b
      WHERE b.id = petroleum_tax_module_settings.business_id
        AND b.owner_id = auth.uid()
    )
    OR EXISTS (
      SELECT 1 FROM public.business_users bu
      WHERE bu.business_id = petroleum_tax_module_settings.business_id
        AND bu.user_id = auth.uid()
        AND bu.role = 'admin'
    )
  );

-- No DELETE grant: disabling sets enabled = FALSE so the change is auditable.
-- Business deletion cascades via the foreign key regardless of grants.
REVOKE ALL ON TABLE public.petroleum_tax_module_settings FROM anon;
GRANT SELECT, INSERT, UPDATE ON TABLE public.petroleum_tax_module_settings TO authenticated;
