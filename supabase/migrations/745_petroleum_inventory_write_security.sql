-- 745_petroleum_inventory_write_security.sql
-- Security correction for petroleum financial inventory evidence.
--
-- Root cause:
--   Migration 741 granted INSERT on petroleum_inventory_receipts to the
--   authenticated role and added a writer policy whose WITH CHECK only proved
--   business access plus generic bill/journal/account membership. Any tenant
--   user could therefore insert a posted receipt with an arbitrary
--   acquisition_cost, influencing weighted-average COGS and inventory value.
--
-- Correction:
--   * Remove direct client INSERT rights and the writer policy.
--   * Keep authenticated SELECT for existing review/reporting screens.
--   * Add an append-only write guard that fails closed if client roles ever
--     regain a write privilege through future drift.
--   * Make the two trusted bill-posting triggers SECURITY DEFINER so legitimate
--     Supplier Bill and bill-payment posting continue to write inventory
--     evidence through the existing accounting functions.
--   * Remove direct client execution of the bill posting functions. They remain
--     callable by the trigger owner and service_role for controlled backfills.
--
-- No historical journal, bill, receipt or audit row is changed.

-- ---------------------------------------------------------------------------
-- 1) Table privileges and policies
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS "Petroleum inventory receipt writers"
  ON public.petroleum_inventory_receipts;

REVOKE ALL ON TABLE public.petroleum_inventory_receipts FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_inventory_receipts TO authenticated;
GRANT ALL ON TABLE public.petroleum_inventory_receipts TO service_role;

COMMENT ON TABLE public.petroleum_inventory_receipts IS
  'Financial evidence for petroleum purchased for resale. Append-only: written only by trusted Supplier Bill posting triggers/definer functions. Authenticated clients may read tenant-scoped rows but cannot insert, update or delete. Stores no physical stock or quantity: the external OMC remains the stock system of record.';

-- ---------------------------------------------------------------------------
-- 2) Append-only guard (defence in depth)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.petroleum_inventory_receipts_guard_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $function$
BEGIN
  -- The trusted posting trigger executes as its SECURITY DEFINER owner.
  -- Client roles must never write financial inventory evidence directly.
  IF current_user IN ('anon', 'authenticated') THEN
    RAISE EXCEPTION
      'PETROLEUM_INVENTORY_WRITE_FORBIDDEN: financial inventory receipts are written only by approved Supplier Bill posting'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.petroleum_inventory_receipts_guard_write()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS petroleum_inventory_receipts_guard_write
  ON public.petroleum_inventory_receipts;
CREATE TRIGGER petroleum_inventory_receipts_guard_write
  BEFORE INSERT OR UPDATE OR DELETE ON public.petroleum_inventory_receipts
  FOR EACH ROW
  EXECUTE FUNCTION public.petroleum_inventory_receipts_guard_write();

-- ---------------------------------------------------------------------------
-- 3) Trusted posting boundary
-- ---------------------------------------------------------------------------
-- Trigger functions carry the privilege for the existing accounting posting
-- bodies; direct client calls to those bodies are removed below.
ALTER FUNCTION public.trigger_post_bill() SECURITY DEFINER;
ALTER FUNCTION public.trigger_post_bill() SET search_path = public, pg_catalog;

ALTER FUNCTION public.trigger_post_bill_payment() SECURITY DEFINER;
ALTER FUNCTION public.trigger_post_bill_payment() SET search_path = public, pg_catalog;

REVOKE ALL ON FUNCTION public.post_bill_to_ledger(uuid, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_bill_to_ledger(uuid, text, text, text)
  TO service_role;

REVOKE ALL ON FUNCTION public.post_bill_to_ledger_pkgb_body(uuid, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_bill_to_ledger_pkgb_body(uuid, text, text, text)
  TO service_role;

COMMENT ON FUNCTION public.post_bill_to_ledger(uuid, text, text, text) IS
  'Trusted bill posting entry point. Executed by Supplier Bill triggers (SECURITY DEFINER) or service_role; not directly executable by authenticated clients.';
