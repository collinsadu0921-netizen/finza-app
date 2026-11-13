-- ============================================================================
-- Migration 706: Petroleum Tax module availability (Service workspace)
-- ============================================================================
-- Scope: Service/Professional workspace only.
-- Adds a tenant-scoped availability row for the optional Petroleum Tax module.
-- Absence of a row (the default for every existing business) means disabled,
-- and a row inserted without an explicit enable also stays disabled
-- (enabled defaults to FALSE).
-- Provisioning is platform-administrator-only: the table denies every write
-- from authenticated/anon users (no INSERT/UPDATE policies — the same
-- deny-all RLS pattern as the founder_* tables). Activation and deactivation
-- happen only through the founder-gated service-role API
-- (PUT /api/service/petroleum-tax/config, guarded by isFinzaFounderAccess).
-- Stage 01 foundation only: no tax rates, liability accounts, transactions or
-- ledger entries are introduced, and no existing tax/ledger behaviour changes.
-- Does not change Accounting/Practice or Retail in any way.
-- Numbered 706 (after 705 on main) to preserve migration ordering; the local
-- branch baseline only reached 582, and 583-586 are reserved by main's
-- history (main ships service_manual_journals as 599).
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.petroleum_tax_module_settings (
  business_id UUID PRIMARY KEY REFERENCES public.businesses(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  configured_by UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE public.petroleum_tax_module_settings IS
  'Petroleum Tax module availability per business (Service workspace). Absence of a row means the module is disabled, and a row with enabled=false is also disabled. Activation is platform-administrator-only via the founder-gated service-role API; tenant owners/admins cannot write this table. Enabling the module does NOT authorize petroleum-tax posting; tax configuration is added in later stages.';

COMMENT ON COLUMN public.petroleum_tax_module_settings.enabled IS
  'True only when the module has been explicitly activated for this business by a Finza platform administrator. Defaults to FALSE.';

COMMENT ON COLUMN public.petroleum_tax_module_settings.configured_by IS
  'Platform administrator user that last changed the availability setting.';

DROP TRIGGER IF EXISTS petroleum_tax_module_settings_updated_at
  ON public.petroleum_tax_module_settings;
CREATE TRIGGER petroleum_tax_module_settings_updated_at
  BEFORE UPDATE ON public.petroleum_tax_module_settings
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.petroleum_tax_module_settings ENABLE ROW LEVEL SECURITY;

-- Any business member (owner or business_users) may read their own module
-- state (drives sidebar visibility and the member-facing status API).
DROP POLICY IF EXISTS "Petroleum tax module settings readers" ON public.petroleum_tax_module_settings;
CREATE POLICY "Petroleum tax module settings readers"
  ON public.petroleum_tax_module_settings
  FOR SELECT
  USING (public.finza_user_can_access_business(petroleum_tax_module_settings.business_id));

-- No INSERT/UPDATE/DELETE policies are defined: with RLS enabled, every
-- authenticated and anon write is denied at the database level. Tenant
-- owners/admins cannot activate or deactivate the module themselves.
-- Provisioning is performed only by a Finza platform administrator through
-- the founder-gated service-role API (isFinzaFounderAccess + service role),
-- which bypasses RLS. Business deletion cascades via the foreign key.

REVOKE ALL ON TABLE public.petroleum_tax_module_settings FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_tax_module_settings TO authenticated;
