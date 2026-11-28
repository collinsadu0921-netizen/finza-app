-- 731_invoice_petroleum_issuance_evidence_guard.sql
-- Stage 14 Fix 03 (follow-up to 730): close the remaining petroleum historical
-- evidence gaps at database level.
--
-- 1. A petroleum line may only be inserted while the invoice is still a draft.
-- 2. The full stored petroleum snapshot (identity, date, treatment, calculation
--    status, levy snapshot and totals) is immutable once the invoice leaves
--    draft. 730 protected only the product identity; 729 protected only the VAT
--    classification columns.
-- 3. Issuing an invoice with petroleum lines requires approved, effective and
--    non-stale evidence bound to the invoice business and product. Ordinary
--    invoices have no petroleum lines and are unaffected.
--
-- Existing rows are not rewritten.

-- ---------------------------------------------------------------------------
-- 1. Petroleum lines cannot be added to a non-draft invoice.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assert_invoice_petroleum_line_insert_draft_only()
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
      'PETROLEUM_LINE_INSERT_FORBIDDEN: a petroleum line can only be added to a draft invoice'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_assert_invoice_petroleum_line_insert_draft_only ON public.invoice_items;
CREATE TRIGGER trigger_assert_invoice_petroleum_line_insert_draft_only
  BEFORE INSERT ON public.invoice_items
  FOR EACH ROW
  EXECUTE FUNCTION public.assert_invoice_petroleum_line_insert_draft_only();

-- ---------------------------------------------------------------------------
-- 2. Full petroleum snapshot immutability after draft.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assert_invoice_petroleum_snapshot_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_status TEXT;
BEGIN
  IF OLD.petroleum_product_id IS NULL AND NEW.petroleum_product_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF OLD.petroleum_product_id IS DISTINCT FROM NEW.petroleum_product_id
     OR OLD.petroleum_product_code IS DISTINCT FROM NEW.petroleum_product_code
     OR OLD.petroleum_transaction_date IS DISTINCT FROM NEW.petroleum_transaction_date
     OR OLD.petroleum_quantity IS DISTINCT FROM NEW.petroleum_quantity
     OR OLD.petroleum_unit IS DISTINCT FROM NEW.petroleum_unit
     OR OLD.petroleum_charge_treatment IS DISTINCT FROM NEW.petroleum_charge_treatment
     OR OLD.petroleum_calculation_status IS DISTINCT FROM NEW.petroleum_calculation_status
     OR OLD.petroleum_levies IS DISTINCT FROM NEW.petroleum_levies
     OR OLD.petroleum_calculated_total IS DISTINCT FROM NEW.petroleum_calculated_total
     OR OLD.petroleum_payable_levy_total IS DISTINCT FROM NEW.petroleum_payable_levy_total
     OR OLD.petroleum_config_fingerprint IS DISTINCT FROM NEW.petroleum_config_fingerprint
     OR OLD.petroleum_calculated_at IS DISTINCT FROM NEW.petroleum_calculated_at
     OR OLD.petroleum_calculation_version IS DISTINCT FROM NEW.petroleum_calculation_version
  THEN
    SELECT i.status INTO v_status FROM public.invoices i WHERE i.id = OLD.invoice_id;
    IF v_status IS DISTINCT FROM 'draft' THEN
      RAISE EXCEPTION
        'PETROLEUM_SNAPSHOT_IMMUTABLE: stored petroleum evidence cannot be changed on a non-draft invoice'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_assert_invoice_petroleum_snapshot_immutable ON public.invoice_items;
CREATE TRIGGER trigger_assert_invoice_petroleum_snapshot_immutable
  BEFORE UPDATE OF
    petroleum_product_id,
    petroleum_product_code,
    petroleum_transaction_date,
    petroleum_quantity,
    petroleum_unit,
    petroleum_charge_treatment,
    petroleum_calculation_status,
    petroleum_levies,
    petroleum_calculated_total,
    petroleum_payable_levy_total,
    petroleum_config_fingerprint,
    petroleum_calculated_at,
    petroleum_calculation_version
  ON public.invoice_items
  FOR EACH ROW
  EXECUTE FUNCTION public.assert_invoice_petroleum_snapshot_immutable();

-- 730's identity-only trigger is replaced by the wider snapshot trigger above.
DROP TRIGGER IF EXISTS trigger_assert_invoice_petroleum_identity_immutable ON public.invoice_items;

-- ---------------------------------------------------------------------------
-- 3. Issuance requires resolved, approved and effective petroleum evidence.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assert_invoice_petroleum_evidence_resolved()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_line RECORD;
  v_product RECORD;
  v_classification RECORD;
  v_transaction_date DATE;
BEGIN
  IF NEW.status NOT IN ('sent', 'paid', 'partially_paid') THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.invoice_items ii
     WHERE ii.invoice_id = NEW.id
       AND ii.petroleum_product_id IS NOT NULL
  ) THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.petroleum_tax_module_settings s
     WHERE s.business_id = NEW.business_id
       AND s.enabled = TRUE
  ) THEN
    RAISE EXCEPTION
      'PETROLEUM_MODULE_DISABLED: petroleum lines require an enabled Petroleum Tax module'
      USING ERRCODE = 'check_violation';
  END IF;

  FOR v_line IN
    SELECT * FROM public.invoice_items ii
     WHERE ii.invoice_id = NEW.id
       AND ii.petroleum_product_id IS NOT NULL
  LOOP
    IF v_line.product_service_id IS NOT NULL OR v_line.material_id IS NOT NULL THEN
      RAISE EXCEPTION
        'PETROLEUM_IDENTITY_CONFLICT: a petroleum line cannot also carry an ordinary product, service or material identity'
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_line.petroleum_charge_treatment IS DISTINCT FROM 'included' THEN
      RAISE EXCEPTION
        'PETROLEUM_LEVY_UNRESOLVED: a petroleum line has an unsupported charge treatment'
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_line.petroleum_calculation_status NOT IN ('ready', 'discrepancy') THEN
      RAISE EXCEPTION
        'PETROLEUM_LEVY_UNRESOLVED: a petroleum levy line is not verified'
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_line.petroleum_vat_classification_id IS NULL THEN
      RAISE EXCEPTION
        'PETROLEUM_VAT_CLASSIFICATION_UNRESOLVED: a petroleum line has no approved VAT classification'
        USING ERRCODE = 'check_violation';
    END IF;

    v_transaction_date := COALESCE(v_line.petroleum_transaction_date, NEW.issue_date);
    IF v_transaction_date IS NULL THEN
      RAISE EXCEPTION
        'PETROLEUM_VAT_EVIDENCE_STALE: a petroleum line has no valid transaction date'
        USING ERRCODE = 'check_violation';
    END IF;

    SELECT p.id, p.code, p.is_active
      INTO v_product
      FROM public.petroleum_products p
     WHERE p.id = v_line.petroleum_product_id;

    IF v_product.id IS NULL OR v_product.is_active IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION
        'PETROLEUM_PRODUCT_INACTIVE: a petroleum product on this invoice is no longer active'
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_line.petroleum_product_code IS NOT NULL
       AND v_line.petroleum_product_code IS DISTINCT FROM v_product.code THEN
      RAISE EXCEPTION
        'PETROLEUM_VAT_EVIDENCE_STALE: stored product evidence does not match the authoritative product'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.petroleum_product_omc_mappings m
       WHERE m.business_id = NEW.business_id
         AND m.product_id = v_line.petroleum_product_id
         AND m.is_active = TRUE
    ) THEN
      RAISE EXCEPTION
        'PETROLEUM_PRODUCT_NOT_MAPPED: a petroleum product on this invoice is not actively mapped for this business'
        USING ERRCODE = 'check_violation';
    END IF;

    SELECT c.*
      INTO v_classification
      FROM public.petroleum_vat_product_classifications c
     WHERE c.id = v_line.petroleum_vat_classification_id
       AND c.business_id = NEW.business_id
       AND c.product_id = v_line.petroleum_product_id
       AND c.status = 'approved'
       AND v_transaction_date BETWEEN c.effective_start_date AND c.effective_end_date;

    IF v_classification.id IS NULL THEN
      RAISE EXCEPTION
        'PETROLEUM_VAT_EVIDENCE_STALE: the stored classification is not an approved, effective classification for this business and product'
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_line.petroleum_vat_classification_version IS DISTINCT FROM v_classification.version
       OR v_line.petroleum_vat_treatment IS DISTINCT FROM v_classification.vat_treatment
       OR v_line.petroleum_vat_legal_reference IS DISTINCT FROM v_classification.legal_reference
       OR v_line.petroleum_vat_effective_start IS DISTINCT FROM v_classification.effective_start_date
       OR v_line.petroleum_vat_effective_end IS DISTINCT FROM v_classification.effective_end_date THEN
      RAISE EXCEPTION
        'PETROLEUM_VAT_EVIDENCE_STALE: stored classification evidence does not match the approved classification'
        USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_assert_invoice_petroleum_evidence_resolved ON public.invoices;
CREATE CONSTRAINT TRIGGER trigger_assert_invoice_petroleum_evidence_resolved
  AFTER INSERT OR UPDATE OF status ON public.invoices
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.status IN ('sent', 'paid', 'partially_paid'))
  EXECUTE FUNCTION public.assert_invoice_petroleum_evidence_resolved();

REVOKE ALL ON FUNCTION public.assert_invoice_petroleum_line_insert_draft_only() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_invoice_petroleum_snapshot_immutable() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_invoice_petroleum_evidence_resolved() FROM PUBLIC, anon, authenticated;
