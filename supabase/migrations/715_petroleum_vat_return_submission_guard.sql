-- ============================================================================
-- Migration 715: Petroleum VAT return submission guard
-- ============================================================================
-- Route-level checks can be lost when the VAT API is reworked on another
-- release line. This trigger enforces the same reconciliation at the database
-- boundary: a VAT return can only move to submitted/paid when the latest
-- petroleum VAT workpaper for the period is approved, current and reconciled.
-- Non-petroleum businesses have no workpaper and are unaffected.
--
-- No VAT figure is recalculated and no ledger entry is written.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.finza_guard_petroleum_vat_return_status()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_reconciliation JSONB;
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NEW.status IN ('submitted', 'paid') THEN
    v_reconciliation := public.get_petroleum_vat_return_reconciliation(
      NEW.business_id,
      NEW.period_start_date,
      NEW.period_end_date,
      NEW.id
    );

    IF COALESCE((v_reconciliation->>'reconciled')::BOOLEAN, FALSE) = FALSE THEN
      RAISE EXCEPTION 'PETROLEUM_VAT_RETURN_NOT_RECONCILED: %',
        (v_reconciliation->'blocking_reasons')::TEXT;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.finza_guard_petroleum_vat_return_status() IS
  'Database boundary guard: petroleum VAT returns cannot be submitted or marked paid until the latest approved workpaper reconciles to the ledger and return.';

REVOKE ALL ON FUNCTION public.finza_guard_petroleum_vat_return_status() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finza_guard_petroleum_vat_return_status() TO service_role;

DROP TRIGGER IF EXISTS finza_guard_petroleum_vat_return_status ON public.vat_returns;
CREATE TRIGGER finza_guard_petroleum_vat_return_status
  AFTER UPDATE OF status ON public.vat_returns
  FOR EACH ROW
  EXECUTE FUNCTION public.finza_guard_petroleum_vat_return_status();
