-- 729_invoice_petroleum_vat_classification_evidence.sql
-- Stage 14 Fix 02: bind invoice petroleum VAT treatment to the tenant-approved,
-- effective-dated classification and record the exact evidence used.
--
-- The invoice path must never infer a statutory VAT treatment from a product
-- name or a client payload. The classification row is selected and persisted
-- server-side. Existing rows are preserved: the new identity/evidence checks
-- are NOT VALID so legacy invoice items are not rewritten.

ALTER TABLE public.invoice_items
  ADD COLUMN IF NOT EXISTS petroleum_vat_classification_id UUID
    REFERENCES public.petroleum_vat_product_classifications(id),
  ADD COLUMN IF NOT EXISTS petroleum_vat_classification_version INTEGER,
  ADD COLUMN IF NOT EXISTS petroleum_vat_legal_reference TEXT,
  ADD COLUMN IF NOT EXISTS petroleum_vat_effective_start DATE,
  ADD COLUMN IF NOT EXISTS petroleum_vat_effective_end DATE;

ALTER TABLE public.invoice_items
  DROP CONSTRAINT IF EXISTS invoice_items_petroleum_vat_treatment_check;
ALTER TABLE public.invoice_items
  ADD CONSTRAINT invoice_items_petroleum_vat_treatment_check
  CHECK (
    (petroleum_product_id IS NULL AND petroleum_vat_treatment IS NULL)
    OR (
      petroleum_product_id IS NOT NULL
      AND petroleum_vat_treatment IN (
        'standard',
        'zero_rated',
        'exempt',
        'out_of_scope',
        'taxable'
      )
    )
  );

COMMENT ON COLUMN public.invoice_items.petroleum_vat_classification_id IS
  'Approved petroleum_vat_product_classifications row used for this invoice line.';
COMMENT ON COLUMN public.invoice_items.petroleum_vat_classification_version IS
  'Version of the approved petroleum VAT classification.';
COMMENT ON COLUMN public.invoice_items.petroleum_vat_legal_reference IS
  'Official/legal reference recorded on the approved classification.';
COMMENT ON COLUMN public.invoice_items.petroleum_vat_effective_start IS
  'Start of the approved classification effective period.';
COMMENT ON COLUMN public.invoice_items.petroleum_vat_effective_end IS
  'End of the approved classification effective period.';

-- One authoritative product identity per line. NOT VALID preserves legacy
-- rows; new inserts/updates must satisfy it.
ALTER TABLE public.invoice_items
  DROP CONSTRAINT IF EXISTS invoice_items_petroleum_vat_identity_check;
ALTER TABLE public.invoice_items
  ADD CONSTRAINT invoice_items_petroleum_vat_identity_check
  CHECK (
    petroleum_product_id IS NULL
    OR (product_service_id IS NULL AND material_id IS NULL)
  ) NOT VALID;

-- If an approved classification is recorded, the complete evidence must be
-- present. Legacy rows with no classification id remain valid.
ALTER TABLE public.invoice_items
  DROP CONSTRAINT IF EXISTS invoice_items_petroleum_vat_evidence_check;
ALTER TABLE public.invoice_items
  ADD CONSTRAINT invoice_items_petroleum_vat_evidence_check
  CHECK (
    petroleum_product_id IS NULL
    OR petroleum_vat_classification_id IS NULL
    OR (
      petroleum_vat_treatment IN ('standard', 'zero_rated', 'exempt', 'out_of_scope')
      AND petroleum_vat_classification_version IS NOT NULL
      AND petroleum_vat_legal_reference IS NOT NULL
      AND petroleum_vat_effective_start IS NOT NULL
      AND petroleum_vat_effective_end IS NOT NULL
      AND petroleum_vat_effective_end >= petroleum_vat_effective_start
    )
  ) NOT VALID;

-- Approved classification evidence on an issued invoice is immutable.
CREATE OR REPLACE FUNCTION public.assert_invoice_petroleum_vat_evidence_only_on_draft()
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

  IF OLD.petroleum_vat_classification_id IS DISTINCT FROM NEW.petroleum_vat_classification_id
     OR OLD.petroleum_vat_classification_version IS DISTINCT FROM NEW.petroleum_vat_classification_version
     OR OLD.petroleum_vat_treatment IS DISTINCT FROM NEW.petroleum_vat_treatment
     OR OLD.petroleum_vat_legal_reference IS DISTINCT FROM NEW.petroleum_vat_legal_reference
     OR OLD.petroleum_vat_effective_start IS DISTINCT FROM NEW.petroleum_vat_effective_start
     OR OLD.petroleum_vat_effective_end IS DISTINCT FROM NEW.petroleum_vat_effective_end
  THEN
    SELECT i.status INTO v_status FROM public.invoices i WHERE i.id = NEW.invoice_id;
    IF v_status IS DISTINCT FROM 'draft' THEN
      RAISE EXCEPTION
        'PETROLEUM_VAT_EVIDENCE_IMMUTABLE: approved VAT classification evidence cannot be changed on a non-draft invoice'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_assert_invoice_petroleum_vat_evidence_only_on_draft ON public.invoice_items;
CREATE TRIGGER trigger_assert_invoice_petroleum_vat_evidence_only_on_draft
  BEFORE UPDATE OF
    petroleum_vat_classification_id,
    petroleum_vat_classification_version,
    petroleum_vat_treatment,
    petroleum_vat_legal_reference,
    petroleum_vat_effective_start,
    petroleum_vat_effective_end
  ON public.invoice_items
  FOR EACH ROW
  EXECUTE FUNCTION public.assert_invoice_petroleum_vat_evidence_only_on_draft();

REVOKE ALL ON FUNCTION public.assert_invoice_petroleum_vat_evidence_only_on_draft() FROM PUBLIC, anon, authenticated;
