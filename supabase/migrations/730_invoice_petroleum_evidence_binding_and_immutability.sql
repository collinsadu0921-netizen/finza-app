-- 730_invoice_petroleum_evidence_binding_and_immutability.sql
-- Stage 14 Fix 03: bind stored petroleum VAT evidence to the authoritative
-- business/product/classification configuration, and close identity-clear and
-- deletion bypasses on issued invoices.
--
-- Existing rows are preserved. The new CHECK constraints are NOT VALID so
-- historical invoice items are never rewritten; new inserts/updates must
-- satisfy them. The triggers validate new or modified petroleum lines.

-- ---------------------------------------------------------------------------
-- Presence checks for new/modified petroleum lines (legacy rows preserved).
-- ---------------------------------------------------------------------------
ALTER TABLE public.invoice_items
  DROP CONSTRAINT IF EXISTS invoice_items_petroleum_vat_classification_required_check;
ALTER TABLE public.invoice_items
  ADD CONSTRAINT invoice_items_petroleum_vat_classification_required_check
  CHECK (
    petroleum_product_id IS NULL
    OR petroleum_vat_classification_id IS NOT NULL
  ) NOT VALID;

ALTER TABLE public.invoice_items
  DROP CONSTRAINT IF EXISTS invoice_items_petroleum_transaction_date_required_check;
ALTER TABLE public.invoice_items
  ADD CONSTRAINT invoice_items_petroleum_transaction_date_required_check
  CHECK (
    petroleum_product_id IS NULL
    OR petroleum_transaction_date IS NOT NULL
  ) NOT VALID;

-- ---------------------------------------------------------------------------
-- Validate that the stored evidence belongs to this business, product and
-- effective date, and matches the approved classification exactly.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.validate_invoice_petroleum_vat_evidence()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_business_id UUID;
  v_issue_date DATE;
  v_transaction_date DATE;
  v_product RECORD;
  v_mapping_id UUID;
  v_classification RECORD;
BEGIN
  IF NEW.petroleum_product_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT i.business_id, i.issue_date
    INTO v_business_id, v_issue_date
    FROM public.invoices i
   WHERE i.id = NEW.invoice_id;

  IF v_business_id IS NULL THEN
    RAISE EXCEPTION
      'PETROLEUM_INVOICE_NOT_FOUND: petroleum line does not belong to an existing invoice'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM public.petroleum_tax_module_settings s
     WHERE s.business_id = v_business_id
       AND s.enabled = TRUE
  ) THEN
    RAISE EXCEPTION
      'PETROLEUM_MODULE_DISABLED: petroleum lines require an enabled Petroleum Tax module'
      USING ERRCODE = 'check_violation';
  END IF;

  v_transaction_date := COALESCE(NEW.petroleum_transaction_date, v_issue_date);
  IF v_transaction_date IS NULL THEN
    RAISE EXCEPTION
      'PETROLEUM_TRANSACTION_DATE_REQUIRED: a petroleum transaction date is required'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.petroleum_charge_treatment IS DISTINCT FROM 'included' THEN
    RAISE EXCEPTION
      'PETROLEUM_CHARGE_TREATMENT_INVALID: only included petroleum levies are supported'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.petroleum_vat_classification_id IS NULL THEN
    RAISE EXCEPTION
      'PETROLEUM_VAT_EVIDENCE_REQUIRED: an approved VAT classification is required for a petroleum line'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT p.id, p.code, p.is_active
    INTO v_product
    FROM public.petroleum_products p
   WHERE p.id = NEW.petroleum_product_id;

  IF v_product.id IS NULL OR v_product.is_active IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION
      'PETROLEUM_PRODUCT_INACTIVE: the petroleum product is not active'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.petroleum_product_code IS NOT NULL
     AND NEW.petroleum_product_code IS DISTINCT FROM v_product.code THEN
    RAISE EXCEPTION
      'PETROLEUM_PRODUCT_MISMATCH: stored product evidence does not match the authoritative product'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT m.id
    INTO v_mapping_id
    FROM public.petroleum_product_omc_mappings m
   WHERE m.business_id = v_business_id
     AND m.product_id = NEW.petroleum_product_id
     AND m.is_active = TRUE
   LIMIT 1;

  IF v_mapping_id IS NULL THEN
    RAISE EXCEPTION
      'PETROLEUM_PRODUCT_NOT_MAPPED: the petroleum product is not actively mapped for this business'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT c.*
    INTO v_classification
    FROM public.petroleum_vat_product_classifications c
   WHERE c.id = NEW.petroleum_vat_classification_id
     AND c.business_id = v_business_id
     AND c.product_id = NEW.petroleum_product_id
     AND c.status = 'approved'
     AND v_transaction_date BETWEEN c.effective_start_date AND c.effective_end_date
   LIMIT 1;

  IF v_classification.id IS NULL THEN
    RAISE EXCEPTION
      'PETROLEUM_VAT_EVIDENCE_INVALID: the classification does not belong to this business, product and effective date'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.petroleum_vat_classification_version IS DISTINCT FROM v_classification.version
     OR NEW.petroleum_vat_treatment IS DISTINCT FROM v_classification.vat_treatment
     OR NEW.petroleum_vat_legal_reference IS DISTINCT FROM v_classification.legal_reference
     OR NEW.petroleum_vat_effective_start IS DISTINCT FROM v_classification.effective_start_date
     OR NEW.petroleum_vat_effective_end IS DISTINCT FROM v_classification.effective_end_date THEN
    RAISE EXCEPTION
      'PETROLEUM_VAT_EVIDENCE_MISMATCH: stored classification evidence does not match the approved classification'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_validate_invoice_petroleum_vat_evidence ON public.invoice_items;
CREATE TRIGGER trigger_validate_invoice_petroleum_vat_evidence
  BEFORE INSERT OR UPDATE OF
    petroleum_product_id,
    petroleum_product_code,
    petroleum_transaction_date,
    petroleum_charge_treatment,
    petroleum_vat_classification_id,
    petroleum_vat_classification_version,
    petroleum_vat_treatment,
    petroleum_vat_legal_reference,
    petroleum_vat_effective_start,
    petroleum_vat_effective_end
  ON public.invoice_items
  FOR EACH ROW
  EXECUTE FUNCTION public.validate_invoice_petroleum_vat_evidence();

-- ---------------------------------------------------------------------------
-- Issued petroleum identity cannot be cleared or changed.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assert_invoice_petroleum_identity_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_status TEXT;
BEGIN
  IF OLD.petroleum_product_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.petroleum_product_id IS DISTINCT FROM OLD.petroleum_product_id THEN
    SELECT i.status INTO v_status FROM public.invoices i WHERE i.id = OLD.invoice_id;
    IF v_status IS DISTINCT FROM 'draft' THEN
      RAISE EXCEPTION
        'PETROLEUM_IDENTITY_IMMUTABLE: a petroleum identity cannot be changed or cleared on a non-draft invoice'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_assert_invoice_petroleum_identity_immutable ON public.invoice_items;
CREATE TRIGGER trigger_assert_invoice_petroleum_identity_immutable
  BEFORE UPDATE OF petroleum_product_id
  ON public.invoice_items
  FOR EACH ROW
  EXECUTE FUNCTION public.assert_invoice_petroleum_identity_immutable();

-- ---------------------------------------------------------------------------
-- Issued petroleum lines cannot be deleted directly.
-- If the parent invoice is being deleted (row no longer visible), allow the
-- cascade; the parent-level trigger below blocks issued-invoice deletion.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assert_invoice_petroleum_line_not_deleted()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_status TEXT;
BEGIN
  IF OLD.petroleum_product_id IS NULL THEN
    RETURN OLD;
  END IF;

  SELECT i.status INTO v_status FROM public.invoices i WHERE i.id = OLD.invoice_id;
  IF v_status IS NULL THEN
    RETURN OLD;
  END IF;

  IF v_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION
      'PETROLEUM_LINE_DELETE_FORBIDDEN: a petroleum line cannot be deleted from a non-draft invoice'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trigger_assert_invoice_petroleum_line_not_deleted ON public.invoice_items;
CREATE TRIGGER trigger_assert_invoice_petroleum_line_not_deleted
  BEFORE DELETE ON public.invoice_items
  FOR EACH ROW
  EXECUTE FUNCTION public.assert_invoice_petroleum_line_not_deleted();

-- ---------------------------------------------------------------------------
-- Block deletion of an issued invoice that carries petroleum lines, so a
-- cascade cannot bypass the line-level protection.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assert_invoice_petroleum_delete_allowed()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  IF OLD.status IS DISTINCT FROM 'draft'
     AND EXISTS (
       SELECT 1
         FROM public.invoice_items ii
        WHERE ii.invoice_id = OLD.id
          AND ii.petroleum_product_id IS NOT NULL
     ) THEN
    RAISE EXCEPTION
      'PETROLEUM_INVOICE_DELETE_FORBIDDEN: an issued invoice with petroleum lines cannot be deleted'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trigger_assert_invoice_petroleum_delete_allowed ON public.invoices;
CREATE TRIGGER trigger_assert_invoice_petroleum_delete_allowed
  BEFORE DELETE ON public.invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.assert_invoice_petroleum_delete_allowed();

REVOKE ALL ON FUNCTION public.validate_invoice_petroleum_vat_evidence() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_invoice_petroleum_identity_immutable() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_invoice_petroleum_line_not_deleted() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_invoice_petroleum_delete_allowed() FROM PUBLIC, anon, authenticated;
