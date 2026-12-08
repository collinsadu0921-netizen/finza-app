-- 739_supplier_bill_petroleum_vat_classification_evidence.sql
-- Stage 15: bind Supplier Bill petroleum VAT treatment to the tenant-approved,
-- effective-dated classification and record the evidence used.
--
-- The bill tax base must exclude petroleum lines whose approved classification
-- is exempt, zero-rated or out of scope. The treatment is resolved server-side
-- and persisted here for audit. Additive and nullable: existing bill lines and
-- ordinary (non-petroleum) lines are unaffected.

ALTER TABLE public.bill_items
  ADD COLUMN IF NOT EXISTS petroleum_vat_treatment TEXT,
  ADD COLUMN IF NOT EXISTS petroleum_vat_classification_id UUID
    REFERENCES public.petroleum_vat_product_classifications(id),
  ADD COLUMN IF NOT EXISTS petroleum_vat_classification_version INTEGER,
  ADD COLUMN IF NOT EXISTS petroleum_vat_legal_reference TEXT,
  ADD COLUMN IF NOT EXISTS petroleum_vat_effective_start DATE,
  ADD COLUMN IF NOT EXISTS petroleum_vat_effective_end DATE;

ALTER TABLE public.bill_items
  DROP CONSTRAINT IF EXISTS bill_items_petroleum_vat_treatment_check;
ALTER TABLE public.bill_items
  ADD CONSTRAINT bill_items_petroleum_vat_treatment_check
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

-- If an approved classification is recorded, the complete evidence must be
-- present. Legacy rows with no classification id remain valid.
ALTER TABLE public.bill_items
  DROP CONSTRAINT IF EXISTS bill_items_petroleum_vat_evidence_check;
ALTER TABLE public.bill_items
  ADD CONSTRAINT bill_items_petroleum_vat_evidence_check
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

COMMENT ON COLUMN public.bill_items.petroleum_vat_treatment IS
  'Tenant-approved petroleum VAT treatment used to decide whether this line enters the Ghana VAT/NHIL/GETFund base.';
COMMENT ON COLUMN public.bill_items.petroleum_vat_classification_id IS
  'Approved petroleum_vat_product_classifications row used for this bill line.';
COMMENT ON COLUMN public.bill_items.petroleum_vat_classification_version IS
  'Version of the approved petroleum VAT classification.';
COMMENT ON COLUMN public.bill_items.petroleum_vat_legal_reference IS
  'Official/legal reference recorded on the approved classification.';
COMMENT ON COLUMN public.bill_items.petroleum_vat_effective_start IS
  'Start of the approved classification effective period.';
COMMENT ON COLUMN public.bill_items.petroleum_vat_effective_end IS
  'End of the approved classification effective period.';
