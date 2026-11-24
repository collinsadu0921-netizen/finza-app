-- 725_supplier_bill_petroleum_levies.sql
-- Stage 13: per-line petroleum levy breakdown on Supplier Bills.
--
-- The breakdown is calculation evidence attached to a bill line. It does not
-- create a tax line, a statutory payable or a second ledger entry: the supplier
-- bill total remains the supplier's invoiced amount (levies included or listed
-- separately by the supplier) and the existing post_bill_to_ledger workflow is
-- unchanged.
--
-- Columns are additive. Existing bills and non-petroleum lines keep NULL/[],
-- so every existing read, edit and posting path is unaffected.

ALTER TABLE public.bill_items
  ADD COLUMN IF NOT EXISTS petroleum_product_id UUID
    REFERENCES public.petroleum_products(id),
  ADD COLUMN IF NOT EXISTS petroleum_product_code TEXT,
  ADD COLUMN IF NOT EXISTS petroleum_unit TEXT,
  ADD COLUMN IF NOT EXISTS petroleum_quantity NUMERIC(18,6),
  ADD COLUMN IF NOT EXISTS petroleum_transaction_date DATE,
  ADD COLUMN IF NOT EXISTS petroleum_levy_treatment TEXT,
  ADD COLUMN IF NOT EXISTS petroleum_calculation_status TEXT,
  ADD COLUMN IF NOT EXISTS petroleum_levies JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS petroleum_calculated_total NUMERIC(18,2),
  ADD COLUMN IF NOT EXISTS petroleum_supplier_total NUMERIC(18,2),
  ADD COLUMN IF NOT EXISTS petroleum_difference_total NUMERIC(18,2),
  ADD COLUMN IF NOT EXISTS petroleum_calculated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS petroleum_config_fingerprint TEXT;

ALTER TABLE public.bill_items
  DROP CONSTRAINT IF EXISTS bill_items_petroleum_treatment_check;
ALTER TABLE public.bill_items
  ADD CONSTRAINT bill_items_petroleum_treatment_check
  CHECK (
    petroleum_levy_treatment IS NULL
    OR petroleum_levy_treatment IN ('included', 'separate')
  );

ALTER TABLE public.bill_items
  DROP CONSTRAINT IF EXISTS bill_items_petroleum_status_check;
ALTER TABLE public.bill_items
  ADD CONSTRAINT bill_items_petroleum_status_check
  CHECK (
    petroleum_calculation_status IS NULL
    OR petroleum_calculation_status IN (
      'ready',
      'discrepancy',
      'configuration_missing',
      'legal_confirmation_required',
      'invalid_source'
    )
  );

ALTER TABLE public.bill_items
  DROP CONSTRAINT IF EXISTS bill_items_petroleum_breakdown_check;
ALTER TABLE public.bill_items
  ADD CONSTRAINT bill_items_petroleum_breakdown_check
  CHECK (
    petroleum_product_id IS NOT NULL
    OR (
      petroleum_levies = '[]'::jsonb
      AND petroleum_calculation_status IS NULL
      AND petroleum_levy_treatment IS NULL
    )
  );

COMMENT ON COLUMN public.bill_items.petroleum_product_id IS
  'Petroleum catalogue product for this purchase line. NULL for ordinary bill lines.';
COMMENT ON COLUMN public.bill_items.petroleum_levy_treatment IS
  'included = the supplier price already contains the levies; separate = the supplier lists the levies as additional amounts. Informational for reconciliation only: the breakdown is never added to the bill total.';
COMMENT ON COLUMN public.bill_items.petroleum_levies IS
  'Frozen per-levy calculation evidence: component, applicability, approved rule id/version, statutory rate, calculated amount, supplier-reported amount, difference, status, issues.';
COMMENT ON COLUMN public.bill_items.petroleum_calculation_status IS
  'Calculation status at the time the line was saved. Only ready/discrepancy lines may be opened or posted.';
COMMENT ON COLUMN public.bill_items.petroleum_config_fingerprint IS
  'Digest of the approved rule/applicability configuration used for this line so a later rate change cannot silently rewrite history.';

CREATE INDEX IF NOT EXISTS bill_items_petroleum_product_idx
  ON public.bill_items (petroleum_product_id)
  WHERE petroleum_product_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Posting guard: a bill with an unresolved petroleum levy calculation can stay
-- a draft but must never be opened (and therefore never posted).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assert_bill_petroleum_levies_resolved()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  IF NEW.status IN ('open', 'partially_paid', 'paid', 'overdue')
     AND EXISTS (
       SELECT 1
         FROM public.bill_items bi
        WHERE bi.bill_id = NEW.id
          AND bi.petroleum_product_id IS NOT NULL
          AND COALESCE(bi.petroleum_calculation_status, '') NOT IN ('ready', 'discrepancy')
     )
  THEN
    RAISE EXCEPTION
      'PETROLEUM_LEVY_UNRESOLVED: bill % has a petroleum levy line that is not verified; keep the bill in draft until the statutory configuration is resolved',
      NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_assert_bill_petroleum_levies_resolved ON public.bills;
CREATE TRIGGER trigger_assert_bill_petroleum_levies_resolved
  BEFORE UPDATE OF status ON public.bills
  FOR EACH ROW
  EXECUTE FUNCTION public.assert_bill_petroleum_levies_resolved();

REVOKE ALL ON FUNCTION public.assert_bill_petroleum_levies_resolved() FROM PUBLIC, anon, authenticated;
