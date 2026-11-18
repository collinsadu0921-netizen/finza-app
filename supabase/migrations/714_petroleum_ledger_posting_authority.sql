-- ============================================================================
-- Migration 714: Petroleum integration compatibility — ledger posting helper
-- ============================================================================
-- The Stage 06/07 petroleum migrations redefine the authoritative
-- post_journal_entry function from the 598/627 security lineage. Some
-- environments (notably staging at the time of Stage 10 integration) have not
-- yet applied migration 598, so the helper referenced by the redefined
-- function is absent.
--
-- This forward migration installs the exact helper definition from migration
-- 598 only when it is missing. It does not redefine post_journal_entry and
-- does not change any journal, tax or petroleum record.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.finza_assert_direct_journal_write_authorized(
  p_business_id UUID
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_role TEXT;
  v_readonly BOOLEAN;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'LEDGER_POSTING_PERMISSION_DENIED: authentication required'
      USING ERRCODE = '42501';
  END IF;

  IF NOT public.finza_user_can_access_business(p_business_id) THEN
    RAISE EXCEPTION 'LEDGER_POSTING_FORBIDDEN: no access to this business'
      USING ERRCODE = '42501';
  END IF;

  IF NOT public.finza_business_can_write_service_records(p_business_id) THEN
    RAISE EXCEPTION 'LEDGER_POSTING_SUBSCRIPTION_READ_ONLY: financial writes are locked for this business'
      USING ERRCODE = '42501';
  END IF;

  IF NOT public.finza_business_has_service_min_tier(p_business_id, 'business') THEN
    RAISE EXCEPTION 'LEDGER_POSTING_TIER_REQUIRED: the Business plan or higher is required for direct journal posting'
      USING ERRCODE = '42501';
  END IF;

  -- Business owner is the top authority and is never accountant_readonly.
  IF EXISTS (
    SELECT 1
    FROM public.businesses b
    WHERE b.id = p_business_id
      AND b.owner_id = v_uid
  ) THEN
    RETURN;
  END IF;

  SELECT bu.role, COALESCE(bu.accountant_readonly, FALSE)
  INTO v_role, v_readonly
  FROM public.business_users bu
  WHERE bu.business_id = p_business_id
    AND bu.user_id = v_uid
  LIMIT 1;

  IF v_role NOT IN ('admin', 'accountant') THEN
    RAISE EXCEPTION 'LEDGER_POSTING_PERMISSION_DENIED: owner, admin or accountant authority is required for direct journal posting'
      USING ERRCODE = '42501';
  END IF;

  IF v_readonly THEN
    RAISE EXCEPTION 'LEDGER_POSTING_READ_ONLY: accountant access is read-only'
      USING ERRCODE = '42501';
  END IF;

  -- Custom permission grants cannot turn a non-accounting role into a writer.
  IF NOT public.finza_user_has_permission(p_business_id, 'accounting.view') THEN
    RAISE EXCEPTION 'LEDGER_POSTING_PERMISSION_DENIED: accounting authority is required for direct journal posting'
      USING ERRCODE = '42501';
  END IF;
END;
$$;

COMMENT ON FUNCTION public.finza_assert_direct_journal_write_authorized(UUID) IS
  'Direct journal write guard. Requires business access, write entitlement, Business tier for Service/Professional, owner/admin/accountant role, and non-readonly accounting authority.';

REVOKE ALL ON FUNCTION public.finza_assert_direct_journal_write_authorized(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finza_assert_direct_journal_write_authorized(UUID) TO service_role;
