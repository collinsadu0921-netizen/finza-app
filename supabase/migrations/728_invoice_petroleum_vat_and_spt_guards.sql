-- 728_invoice_petroleum_vat_and_spt_guards.sql
-- Stage 14 Fix 01: petroleum VAT classification evidence and fail-closed SPT
-- accounting guard.
--
-- VAT: Act 1151 (2025), s.35 and First Schedule para 15 exempt supplies of
-- crude oil, petrol, diesel, LPG, kerosene, residual fuel oil and natural
-- petroleum gas. GRA guidance treats VAT-exempt supplies as exempt from NHIL
-- and GETFund as well. The invoice calculation stores the classification used
-- for each petroleum line.
--
-- SPT: Act 879 s.1(2) requires an OMC to charge Special Petroleum Tax on each
-- supply of a scheduled petroleum product. The existing petroleum batch
-- workflow can recognise that liability only through an approved accounting
-- policy and a posted batch review. No customer-invoice SPT posting path or
-- invoice-to-batch linkage exists. Posting the full invoice total to revenue
-- would therefore omit a legally due SPT liability. Until a verified policy
-- and linkage exist, issuance and ledger posting of SPT-bearing petroleum
-- invoices are blocked; drafts remain available.

ALTER TABLE public.invoice_items
  ADD COLUMN IF NOT EXISTS petroleum_vat_treatment TEXT;

ALTER TABLE public.invoice_items
  DROP CONSTRAINT IF EXISTS invoice_items_petroleum_vat_treatment_check;
ALTER TABLE public.invoice_items
  ADD CONSTRAINT invoice_items_petroleum_vat_treatment_check
  CHECK (
    (petroleum_product_id IS NULL AND petroleum_vat_treatment IS NULL)
    OR (
      petroleum_product_id IS NOT NULL
      AND petroleum_vat_treatment IN ('exempt', 'taxable')
    )
  );

COMMENT ON COLUMN public.invoice_items.petroleum_vat_treatment IS
  'Ghana VAT classification applied to the petroleum line. exempt = Act 1151 First Schedule para 15 hydrocarbon product (also NHIL/GETFund exempt). taxable = ordinary VAT rules apply.';

-- ---------------------------------------------------------------------------
-- SPT detection
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.invoice_petroleum_has_due_spt(p_invoice_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.invoice_items ii
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE
          WHEN jsonb_typeof(ii.petroleum_levies) = 'array' THEN ii.petroleum_levies
          ELSE '[]'::jsonb
        END
      ) AS levy
     WHERE ii.invoice_id = p_invoice_id
       AND ii.petroleum_product_id IS NOT NULL
       AND (
         upper(coalesce(levy->>'component_code', '')) = 'SPT'
         OR left(upper(coalesce(levy->>'component_code', '')), 4) = 'SPT_'
         OR upper(coalesce(levy->>'component_code', '')) LIKE '%SPECIAL_PETROLEUM%'
       )
       AND coalesce(levy->>'calculated_amount', '') ~ '^[0-9]+(\.[0-9]+)?$'
       AND (levy->>'calculated_amount')::numeric > 0
  );
$$;

-- ---------------------------------------------------------------------------
-- Fail closed on issuance while SPT accounting is unresolved.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assert_invoice_petroleum_spt_accounting_resolved()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  IF NEW.status IN ('sent', 'paid', 'partially_paid')
     AND public.invoice_petroleum_has_due_spt(NEW.id)
  THEN
    RAISE EXCEPTION
      'PETROLEUM_SPT_ACCOUNTING_UNRESOLVED: invoice % includes Special Petroleum Tax but no verified invoice-side SPT liability posting or approved batch linkage exists; keep the invoice in draft',
      NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_assert_invoice_petroleum_spt_accounting_resolved ON public.invoices;
CREATE CONSTRAINT TRIGGER trigger_assert_invoice_petroleum_spt_accounting_resolved
  AFTER INSERT OR UPDATE OF status ON public.invoices
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.status IN ('sent', 'paid', 'partially_paid'))
  EXECUTE FUNCTION public.assert_invoice_petroleum_spt_accounting_resolved();

CREATE OR REPLACE FUNCTION public.assert_invoice_journal_spt_accounting_resolved()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  IF NEW.reference_type = 'invoice'
     AND NEW.reference_id IS NOT NULL
     AND public.invoice_petroleum_has_due_spt(NEW.reference_id)
  THEN
    RAISE EXCEPTION
      'PETROLEUM_SPT_ACCOUNTING_UNRESOLVED: refusing to post a journal for invoice % with an unresolved Special Petroleum Tax liability',
      NEW.reference_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_assert_invoice_journal_spt_accounting_resolved ON public.journal_entries;
CREATE TRIGGER trigger_assert_invoice_journal_spt_accounting_resolved
  BEFORE INSERT ON public.journal_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.assert_invoice_journal_spt_accounting_resolved();

REVOKE ALL ON FUNCTION public.invoice_petroleum_has_due_spt(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_invoice_petroleum_spt_accounting_resolved() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_invoice_journal_spt_accounting_resolved() FROM PUBLIC, anon, authenticated;
