-- 727_customer_invoice_petroleum_levies.sql
-- Stage 14: customer invoice petroleum levy disclosure.
--
-- Customer invoices may identify a line as a configured petroleum product and
-- persist the statutory levy breakdown calculated by the existing Petroleum
-- Tax engine. In this stage the breakdown is INFORMATIONAL ONLY: the levies
-- are included in the OMC's commercial selling price and are never added to
-- the invoice total, tax_lines, revenue, AR or any statutory payable.
--
-- A separately charged customer levy is not enabled: no approved policy
-- currently establishes that treatment, and creating another statutory
-- payable would risk double counting with the petroleum batch posting. The
-- database therefore accepts only 'included'.

ALTER TABLE public.invoice_items
  ADD COLUMN IF NOT EXISTS petroleum_product_id UUID
    REFERENCES public.petroleum_products(id),
  ADD COLUMN IF NOT EXISTS petroleum_product_code TEXT,
  ADD COLUMN IF NOT EXISTS petroleum_unit TEXT,
  ADD COLUMN IF NOT EXISTS petroleum_quantity NUMERIC(18,6),
  ADD COLUMN IF NOT EXISTS petroleum_transaction_date DATE,
  ADD COLUMN IF NOT EXISTS petroleum_charge_treatment TEXT,
  ADD COLUMN IF NOT EXISTS petroleum_calculation_status TEXT,
  ADD COLUMN IF NOT EXISTS petroleum_levies JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS petroleum_calculated_total NUMERIC(18,2),
  ADD COLUMN IF NOT EXISTS petroleum_payable_levy_total NUMERIC(18,2),
  ADD COLUMN IF NOT EXISTS petroleum_config_fingerprint TEXT,
  ADD COLUMN IF NOT EXISTS petroleum_calculated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS petroleum_calculation_version SMALLINT NOT NULL DEFAULT 1;

ALTER TABLE public.invoice_items
  DROP CONSTRAINT IF EXISTS invoice_items_petroleum_treatment_check;
ALTER TABLE public.invoice_items
  ADD CONSTRAINT invoice_items_petroleum_treatment_check
  CHECK (
    petroleum_charge_treatment IS NULL
    OR petroleum_charge_treatment = 'included'
  );

ALTER TABLE public.invoice_items
  DROP CONSTRAINT IF EXISTS invoice_items_petroleum_scope_check;
ALTER TABLE public.invoice_items
  ADD CONSTRAINT invoice_items_petroleum_scope_check
  CHECK (
    (petroleum_product_id IS NULL AND petroleum_charge_treatment IS NULL)
    OR (petroleum_product_id IS NOT NULL AND petroleum_charge_treatment = 'included')
  );

ALTER TABLE public.invoice_items
  DROP CONSTRAINT IF EXISTS invoice_items_petroleum_payable_check;
ALTER TABLE public.invoice_items
  ADD CONSTRAINT invoice_items_petroleum_payable_check
  CHECK (petroleum_payable_levy_total IS NULL);

ALTER TABLE public.invoice_items
  DROP CONSTRAINT IF EXISTS invoice_items_petroleum_status_check;
ALTER TABLE public.invoice_items
  ADD CONSTRAINT invoice_items_petroleum_status_check
  CHECK (
    petroleum_calculation_status IS NULL
    OR petroleum_calculation_status IN (
      'ready',
      'discrepancy',
      'reconciliation_required',
      'configuration_missing',
      'legal_confirmation_required',
      'invalid_source'
    )
  );

ALTER TABLE public.invoice_items
  DROP CONSTRAINT IF EXISTS invoice_items_petroleum_breakdown_check;
ALTER TABLE public.invoice_items
  ADD CONSTRAINT invoice_items_petroleum_breakdown_check
  CHECK (
    petroleum_product_id IS NOT NULL
    OR (
      petroleum_levies = '[]'::jsonb
      AND petroleum_calculation_status IS NULL
      AND petroleum_calculated_total IS NULL
      AND petroleum_config_fingerprint IS NULL
    )
  );

COMMENT ON COLUMN public.invoice_items.petroleum_charge_treatment IS
  'Only included is enabled in Stage 14: the levy is inside the commercial selling price and is never added to the invoice total. Separate customer charging requires a future approved policy and accounting integration.';
COMMENT ON COLUMN public.invoice_items.petroleum_levies IS
  'Frozen per-levy evidence: component, applicability, approved rule id/version, statutory rate, calculated amount, status, source reference. Informational only.';
COMMENT ON COLUMN public.invoice_items.petroleum_config_fingerprint IS
  'Digest of the approved configuration used when the invoice line was calculated.';
COMMENT ON COLUMN public.invoice_items.petroleum_payable_levy_total IS
  'Reserved for a future verified separate-charge treatment. Must be NULL while only included treatment is enabled.';

CREATE INDEX IF NOT EXISTS invoice_items_petroleum_product_idx
  ON public.invoice_items (petroleum_product_id)
  WHERE petroleum_product_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Finalization guards.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.invoice_petroleum_levies_are_resolved(p_invoice_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT NOT EXISTS (
    SELECT 1
      FROM public.invoice_items ii
     WHERE ii.invoice_id = p_invoice_id
       AND ii.petroleum_product_id IS NOT NULL
       AND (
         COALESCE(ii.petroleum_calculation_status, '') NOT IN ('ready', 'discrepancy')
         OR ii.petroleum_charge_treatment IS DISTINCT FROM 'included'
       )
  );
$$;

CREATE OR REPLACE FUNCTION public.assert_invoice_petroleum_levies_resolved()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  IF NEW.status IN ('sent', 'paid', 'partially_paid')
     AND NOT public.invoice_petroleum_levies_are_resolved(NEW.id)
  THEN
    RAISE EXCEPTION
      'PETROLEUM_LEVY_UNRESOLVED: invoice % has a petroleum levy line that is not verified; keep it in draft until the statutory configuration is resolved',
      NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_assert_invoice_petroleum_levies_resolved ON public.invoices;
CREATE CONSTRAINT TRIGGER trigger_assert_invoice_petroleum_levies_resolved
  AFTER INSERT OR UPDATE OF status ON public.invoices
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.status IN ('sent', 'paid', 'partially_paid'))
  EXECUTE FUNCTION public.assert_invoice_petroleum_levies_resolved();

CREATE OR REPLACE FUNCTION public.assert_invoice_petroleum_line_only_on_draft()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_status TEXT;
BEGIN
  IF NEW.petroleum_product_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT i.status INTO v_status FROM public.invoices i WHERE i.id = NEW.invoice_id;
  IF v_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION
      'PETROLEUM_LINE_REQUIRES_DRAFT: petroleum lines can only be added while invoice % is a draft',
      NEW.invoice_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_assert_invoice_petroleum_line_only_on_draft ON public.invoice_items;
CREATE TRIGGER trigger_assert_invoice_petroleum_line_only_on_draft
  BEFORE INSERT OR UPDATE OF petroleum_product_id ON public.invoice_items
  FOR EACH ROW
  EXECUTE FUNCTION public.assert_invoice_petroleum_line_only_on_draft();

CREATE OR REPLACE FUNCTION public.assert_invoice_journal_petroleum_resolved()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  IF NEW.reference_type = 'invoice'
     AND NEW.reference_id IS NOT NULL
     AND NOT public.invoice_petroleum_levies_are_resolved(NEW.reference_id)
  THEN
    RAISE EXCEPTION
      'PETROLEUM_LEVY_UNRESOLVED: refusing to post a journal for invoice % with an unresolved petroleum levy line',
      NEW.reference_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_assert_invoice_journal_petroleum_resolved ON public.journal_entries;
CREATE TRIGGER trigger_assert_invoice_journal_petroleum_resolved
  BEFORE INSERT ON public.journal_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.assert_invoice_journal_petroleum_resolved();

REVOKE ALL ON FUNCTION public.invoice_petroleum_levies_are_resolved(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_invoice_petroleum_levies_resolved() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_invoice_petroleum_line_only_on_draft() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_invoice_journal_petroleum_resolved() FROM PUBLIC, anon, authenticated;
