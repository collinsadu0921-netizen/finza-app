-- 742_petroleum_fuel_movements.sql
-- Stage 02: external fuel movement evidence and matching.
--
-- Operational fuel movements (receipts, sales, returns, adjustments, reversals
-- and corrections) are received from authenticated OMC software and stored as
-- immutable evidence. Receipts are matched to Stage 01 financial inventory
-- receipts using the supplier bill number + product + quantity. Sales and other
-- operational movements are evidence only.
--
-- Nothing here posts a journal, releases inventory value, calculates COGS,
-- creates an invoice or changes a Supplier Bill. Finza remains the financial
-- system; the external OMC remains the physical stock system.

-- ---------------------------------------------------------------------------
-- 1) Movement evidence
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_fuel_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  integration_id UUID REFERENCES public.petroleum_omc_integrations(id),
  source_system TEXT NOT NULL
    CHECK (source_system ~ '^[a-z0-9][a-z0-9_-]{1,39}$'),
  external_movement_id TEXT NOT NULL
    CHECK (length(BTRIM(external_movement_id)) BETWEEN 1 AND 128),
  external_version INTEGER NOT NULL CHECK (external_version >= 1),
  movement_type TEXT NOT NULL CHECK (movement_type IN (
    'receipt', 'sale', 'return', 'adjustment', 'reversal', 'correction'
  )),
  product_id UUID NOT NULL REFERENCES public.petroleum_products(id),
  omc_product_code TEXT NOT NULL
    CHECK (length(BTRIM(omc_product_code)) BETWEEN 1 AND 64),
  quantity NUMERIC(18,6) NOT NULL,
  unit TEXT NOT NULL CHECK (unit = 'litres'),
  business_date DATE NOT NULL,
  source_reference TEXT
    CHECK (source_reference IS NULL OR length(BTRIM(source_reference)) BETWEEN 1 AND 200),
  supplier_bill_number TEXT
    CHECK (supplier_bill_number IS NULL OR length(BTRIM(supplier_bill_number)) BETWEEN 1 AND 200),
  supplier_line_reference TEXT
    CHECK (supplier_line_reference IS NULL OR length(BTRIM(supplier_line_reference)) BETWEEN 1 AND 200),
  sales_batch_reference TEXT
    CHECK (sales_batch_reference IS NULL OR length(BTRIM(sales_batch_reference)) BETWEEN 1 AND 200),
  parent_movement_id UUID REFERENCES public.petroleum_fuel_movements(id),
  correction_of_movement_id UUID REFERENCES public.petroleum_fuel_movements(id),
  superseded_by_movement_id UUID REFERENCES public.petroleum_fuel_movements(id),
  reversed_by_movement_id UUID REFERENCES public.petroleum_fuel_movements(id),
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN (
    'received', 'matched', 'unmatched', 'recorded', 'rejected', 'reversed', 'superseded'
  )),
  match_status_reason TEXT
    CHECK (match_status_reason IS NULL OR length(BTRIM(match_status_reason)) BETWEEN 1 AND 500),
  matched_inventory_receipt_id UUID REFERENCES public.petroleum_inventory_receipts(id),
  matched_bill_id UUID REFERENCES public.bills(id),
  matched_bill_item_id UUID REFERENCES public.bill_items(id),
  matched_at TIMESTAMPTZ,
  superseded_at TIMESTAMPTZ,
  reversed_at TIMESTAMPTZ,
  reversal_reason TEXT
    CHECK (reversal_reason IS NULL OR length(BTRIM(reversal_reason)) BETWEEN 1 AND 500),
  notes TEXT
    CHECK (notes IS NULL OR length(BTRIM(notes)) <= 1000),
  payload_digest TEXT NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  checksum TEXT NOT NULL CHECK (checksum ~ '^[0-9a-f]{16,64}$'),
  received_by UUID REFERENCES auth.users(id),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_fuel_movements_identity_key
    UNIQUE (business_id, source_system, external_movement_id, external_version),
  CONSTRAINT petroleum_fuel_movements_quantity_check CHECK (
    (movement_type = 'reversal' AND quantity = 0)
    OR (movement_type IN ('adjustment', 'correction') AND quantity <> 0)
    OR (movement_type NOT IN ('reversal', 'adjustment', 'correction') AND quantity > 0)
  ),
  CONSTRAINT petroleum_fuel_movements_receipt_bill_check CHECK (
    movement_type <> 'receipt' OR supplier_bill_number IS NOT NULL
  ),
  CONSTRAINT petroleum_fuel_movements_reversal_parent_check CHECK (
    movement_type <> 'reversal' OR parent_movement_id IS NOT NULL
  ),
  CONSTRAINT petroleum_fuel_movements_correction_parent_check CHECK (
    movement_type <> 'correction' OR correction_of_movement_id IS NOT NULL
  ),
  CONSTRAINT petroleum_fuel_movements_reversal_reason_required_check CHECK (
    movement_type <> 'reversal' OR reversal_reason IS NOT NULL
  ),
  CONSTRAINT petroleum_fuel_movements_self_reference_check CHECK (
    (parent_movement_id IS NULL OR parent_movement_id <> id)
    AND (correction_of_movement_id IS NULL OR correction_of_movement_id <> id)
    AND (superseded_by_movement_id IS NULL OR superseded_by_movement_id <> id)
    AND (reversed_by_movement_id IS NULL OR reversed_by_movement_id <> id)
  )
);

COMMENT ON TABLE public.petroleum_fuel_movements IS
  'Immutable external OMC operational fuel movement evidence. Receipts may match one Stage 01 petroleum inventory receipt. Sales, returns, adjustments, reversals and corrections are evidence only: no journal, COGS, invoice or stock balance is created here.';

CREATE INDEX IF NOT EXISTS petroleum_fuel_movements_business_date_idx
  ON public.petroleum_fuel_movements (business_id, business_date DESC);
CREATE INDEX IF NOT EXISTS petroleum_fuel_movements_status_idx
  ON public.petroleum_fuel_movements (business_id, status, received_at DESC);
CREATE INDEX IF NOT EXISTS petroleum_fuel_movements_product_idx
  ON public.petroleum_fuel_movements (business_id, product_id, business_date DESC);
CREATE INDEX IF NOT EXISTS petroleum_fuel_movements_parent_idx
  ON public.petroleum_fuel_movements (parent_movement_id)
  WHERE parent_movement_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS petroleum_fuel_movements_correction_idx
  ON public.petroleum_fuel_movements (correction_of_movement_id)
  WHERE correction_of_movement_id IS NOT NULL;

-- One live receipt movement per financial inventory receipt. Superseded or
-- reversed evidence no longer blocks a reviewed replacement.
CREATE UNIQUE INDEX IF NOT EXISTS petroleum_fuel_movements_one_active_receipt_idx
  ON public.petroleum_fuel_movements (matched_inventory_receipt_id)
  WHERE matched_inventory_receipt_id IS NOT NULL
    AND movement_type = 'receipt'
    AND status IN ('matched', 'recorded');

-- ---------------------------------------------------------------------------
-- 2) Rejection and audit history
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_fuel_movement_rejections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  integration_id UUID REFERENCES public.petroleum_omc_integrations(id),
  source_system TEXT NOT NULL,
  external_movement_id TEXT,
  external_version INTEGER,
  business_date DATE,
  payload_checksum TEXT,
  errors JSONB NOT NULL CHECK (jsonb_typeof(errors) = 'array'),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE public.petroleum_fuel_movement_rejections IS
  'Audit trail of rejected external fuel movement submissions. Contains error metadata only; no financial or operational movement is stored.';

CREATE INDEX IF NOT EXISTS petroleum_fuel_movement_rejections_business_idx
  ON public.petroleum_fuel_movement_rejections (business_id, received_at DESC);

CREATE TABLE IF NOT EXISTS public.petroleum_fuel_movement_audit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  movement_id UUID NOT NULL REFERENCES public.petroleum_fuel_movements(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('inserted', 'updated')),
  old_status TEXT,
  new_status TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE public.petroleum_fuel_movement_audit IS
  'Append-only audit history for external fuel movement evidence and match/status changes.';

CREATE INDEX IF NOT EXISTS petroleum_fuel_movement_audit_movement_idx
  ON public.petroleum_fuel_movement_audit (movement_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 3) Immutability guard
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.petroleum_fuel_movement_guard_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  IF (to_jsonb(NEW) - ARRAY[
        'status',
        'match_status_reason',
        'matched_inventory_receipt_id',
        'matched_bill_id',
        'matched_bill_item_id',
        'matched_at',
        'superseded_by_movement_id',
        'superseded_at',
        'reversed_by_movement_id',
        'reversed_at'
      ]) IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY[
        'status',
        'match_status_reason',
        'matched_inventory_receipt_id',
        'matched_bill_id',
        'matched_bill_item_id',
        'matched_at',
        'superseded_by_movement_id',
        'superseded_at',
        'reversed_by_movement_id',
        'reversed_at'
      ])
  THEN
    RAISE EXCEPTION
      'PETROLEUM_MOVEMENT_IMMUTABLE: source movement evidence cannot be changed';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS petroleum_fuel_movement_guard_update ON public.petroleum_fuel_movements;
CREATE TRIGGER petroleum_fuel_movement_guard_update
  BEFORE UPDATE ON public.petroleum_fuel_movements
  FOR EACH ROW
  EXECUTE FUNCTION public.petroleum_fuel_movement_guard_update();

-- ---------------------------------------------------------------------------
-- 4) Audit trigger
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.petroleum_fuel_movement_audit_trigger()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  INSERT INTO public.petroleum_fuel_movement_audit (
    business_id, movement_id, action, old_status, new_status, details
  ) VALUES (
    NEW.business_id,
    NEW.id,
    CASE WHEN TG_OP = 'INSERT' THEN 'inserted' ELSE 'updated' END,
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.status ELSE NULL END,
    NEW.status,
    jsonb_build_object(
      'match_status_reason', NEW.match_status_reason,
      'matched_inventory_receipt_id', NEW.matched_inventory_receipt_id,
      'matched_bill_id', NEW.matched_bill_id,
      'matched_bill_item_id', NEW.matched_bill_item_id,
      'superseded_by_movement_id', NEW.superseded_by_movement_id,
      'reversed_by_movement_id', NEW.reversed_by_movement_id
    )
  );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS petroleum_fuel_movement_audit_insert ON public.petroleum_fuel_movements;
CREATE TRIGGER petroleum_fuel_movement_audit_insert
  AFTER INSERT ON public.petroleum_fuel_movements
  FOR EACH ROW
  EXECUTE FUNCTION public.petroleum_fuel_movement_audit_trigger();

DROP TRIGGER IF EXISTS petroleum_fuel_movement_audit_update ON public.petroleum_fuel_movements;
CREATE TRIGGER petroleum_fuel_movement_audit_update
  AFTER UPDATE ON public.petroleum_fuel_movements
  FOR EACH ROW
  EXECUTE FUNCTION public.petroleum_fuel_movement_audit_trigger();

-- ---------------------------------------------------------------------------
-- 5) RLS and grants
-- ---------------------------------------------------------------------------
ALTER TABLE public.petroleum_fuel_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_fuel_movement_rejections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.petroleum_fuel_movement_audit ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Petroleum fuel movement readers" ON public.petroleum_fuel_movements;
CREATE POLICY "Petroleum fuel movement readers"
  ON public.petroleum_fuel_movements
  FOR SELECT
  USING (public.finza_user_can_access_business(petroleum_fuel_movements.business_id));

DROP POLICY IF EXISTS "Petroleum fuel movement rejection readers" ON public.petroleum_fuel_movement_rejections;
CREATE POLICY "Petroleum fuel movement rejection readers"
  ON public.petroleum_fuel_movement_rejections
  FOR SELECT
  USING (public.finza_user_can_access_business(petroleum_fuel_movement_rejections.business_id));

DROP POLICY IF EXISTS "Petroleum fuel movement audit readers" ON public.petroleum_fuel_movement_audit;
CREATE POLICY "Petroleum fuel movement audit readers"
  ON public.petroleum_fuel_movement_audit
  FOR SELECT
  USING (public.finza_user_can_access_business(petroleum_fuel_movement_audit.business_id));

REVOKE ALL ON TABLE public.petroleum_fuel_movements FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_fuel_movements TO authenticated;
GRANT ALL ON TABLE public.petroleum_fuel_movements TO service_role;

REVOKE ALL ON TABLE public.petroleum_fuel_movement_rejections FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_fuel_movement_rejections TO authenticated;
GRANT ALL ON TABLE public.petroleum_fuel_movement_rejections TO service_role;

REVOKE ALL ON TABLE public.petroleum_fuel_movement_audit FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_fuel_movement_audit TO authenticated;
GRANT ALL ON TABLE public.petroleum_fuel_movement_audit TO service_role;

-- ---------------------------------------------------------------------------
-- 6) Atomic, idempotent ingestion and matching
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ingest_petroleum_fuel_movement(
  p_integration_id UUID DEFAULT NULL,
  p_external_movement_id TEXT DEFAULT NULL,
  p_external_version INTEGER DEFAULT NULL,
  p_movement_type TEXT DEFAULT NULL,
  p_omc_product_code TEXT DEFAULT NULL,
  p_product_id UUID DEFAULT NULL,
  p_quantity NUMERIC DEFAULT NULL,
  p_unit TEXT DEFAULT NULL,
  p_business_date DATE DEFAULT NULL,
  p_source_reference TEXT DEFAULT NULL,
  p_supplier_bill_number TEXT DEFAULT NULL,
  p_supplier_line_reference TEXT DEFAULT NULL,
  p_sales_batch_reference TEXT DEFAULT NULL,
  p_parent_external_movement_id TEXT DEFAULT NULL,
  p_parent_external_version INTEGER DEFAULT NULL,
  p_correction_of_external_movement_id TEXT DEFAULT NULL,
  p_correction_of_external_version INTEGER DEFAULT NULL,
  p_reversal_reason TEXT DEFAULT NULL,
  p_notes TEXT DEFAULT NULL,
  p_checksum TEXT DEFAULT NULL,
  p_payload_digest TEXT DEFAULT NULL
)
RETURNS TABLE (
  movement_id UUID,
  status TEXT,
  match_status_reason TEXT,
  matched_inventory_receipt_id UUID,
  matched_bill_id UUID,
  matched_bill_item_id UUID,
  is_duplicate BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_integration public.petroleum_omc_integrations%ROWTYPE;
  v_business RECORD;
  v_existing public.petroleum_fuel_movements%ROWTYPE;
  v_parent public.petroleum_fuel_movements%ROWTYPE;
  v_correction public.petroleum_fuel_movements%ROWTYPE;
  v_product RECORD;
  v_receipt public.petroleum_inventory_receipts%ROWTYPE;
  v_match_count INTEGER := 0;
  v_any_bill BOOLEAN := FALSE;
  v_already_matched BOOLEAN := FALSE;
  v_movement_id UUID;
  v_status TEXT;
  v_reason TEXT;
  v_matched_receipt UUID;
  v_matched_bill UUID;
  v_matched_item UUID;
  v_parent_id UUID;
  v_correction_id UUID;
BEGIN
  IF p_integration_id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_INTEGRATION_INVALID: integration credentials are required';
  END IF;

  SELECT * INTO v_integration
  FROM public.petroleum_omc_integrations i
  WHERE i.id = p_integration_id
  FOR SHARE;
  IF v_integration.id IS NULL OR v_integration.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'PETROLEUM_INTEGRATION_INVALID: invalid or revoked integration credentials';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.petroleum_tax_module_settings s
    WHERE s.business_id = v_integration.business_id AND s.enabled = TRUE
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_MODULE_DISABLED: the Petroleum Tax module is not enabled for this business';
  END IF;

  SELECT b.id, b.archived_at INTO v_business
  FROM public.businesses b
  WHERE b.id = v_integration.business_id;
  IF v_business.id IS NULL OR v_business.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'PETROLEUM_INTEGRATION_INVALID: business not found or archived';
  END IF;

  IF p_external_movement_id IS NULL
     OR length(BTRIM(p_external_movement_id)) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: external_movement_id is required (1-128 characters)';
  END IF;
  IF p_external_version IS NULL OR p_external_version < 1 THEN
    RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: external_version must be an integer >= 1';
  END IF;
  IF p_movement_type IS NULL OR p_movement_type NOT IN (
    'receipt', 'sale', 'return', 'adjustment', 'reversal', 'correction'
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: unsupported movement_type';
  END IF;
  IF p_business_date IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: business_date is required';
  END IF;
  IF p_unit IS DISTINCT FROM 'litres' THEN
    RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: unit must be litres';
  END IF;
  IF p_quantity IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: quantity is required';
  END IF;
  IF p_checksum IS NULL OR p_checksum !~ '^[0-9a-f]{16,64}$' THEN
    RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: checksum must be 16-64 lowercase hex characters';
  END IF;
  IF p_payload_digest IS NULL OR p_payload_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: payload_digest must be a SHA-256 hex digest';
  END IF;

  IF p_movement_type = 'reversal' THEN
    IF p_quantity <> 0 THEN
      RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: a reversal must carry quantity 0';
    END IF;
    IF p_parent_external_movement_id IS NULL OR length(BTRIM(p_parent_external_movement_id)) = 0 THEN
      RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: a reversal requires the original external movement';
    END IF;
    IF p_reversal_reason IS NULL OR length(BTRIM(p_reversal_reason)) < 1 THEN
      RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: a reversal requires a reason';
    END IF;
  ELSIF p_movement_type = 'adjustment' THEN
    IF p_quantity = 0 THEN
      RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: a stock adjustment cannot be zero';
    END IF;
  ELSIF p_movement_type = 'correction' THEN
    IF p_quantity = 0 THEN
      RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: a correction quantity cannot be zero';
    END IF;
  ELSIF p_quantity <= 0 THEN
    RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: quantity must be positive';
  END IF;

  IF p_movement_type = 'receipt'
     AND (p_supplier_bill_number IS NULL OR length(BTRIM(p_supplier_bill_number)) = 0) THEN
    RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: a receipt requires supplier_bill_number';
  END IF;
  IF p_movement_type = 'correction'
     AND (p_correction_of_external_movement_id IS NULL
          OR length(BTRIM(p_correction_of_external_movement_id)) = 0) THEN
    RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: a correction requires the corrected external movement';
  END IF;
  IF p_movement_type NOT IN ('reversal', 'return', 'adjustment')
     AND p_parent_external_movement_id IS NOT NULL THEN
    RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: only return, adjustment or reversal may reference a parent';
  END IF;
  IF p_movement_type <> 'correction'
     AND p_correction_of_external_movement_id IS NOT NULL THEN
    RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: only a correction may reference a corrected movement';
  END IF;

  -- Idempotency: exact replay returns the stored movement; changed content is a
  -- conflict.
  SELECT * INTO v_existing
  FROM public.petroleum_fuel_movements m
  WHERE m.business_id = v_integration.business_id
    AND m.source_system = v_integration.source_system
    AND m.external_movement_id = BTRIM(p_external_movement_id)
    AND m.external_version = p_external_version
  FOR UPDATE;
  IF v_existing.id IS NOT NULL THEN
    IF v_existing.payload_digest = p_payload_digest THEN
      RETURN QUERY SELECT v_existing.id, v_existing.status, v_existing.match_status_reason,
        v_existing.matched_inventory_receipt_id, v_existing.matched_bill_id,
        v_existing.matched_bill_item_id, TRUE;
      RETURN;
    END IF;
    RAISE EXCEPTION 'PETROLEUM_MOVEMENT_CONFLICT: movement identity % v% was already received with different content; submit a correction or reversal',
      p_external_movement_id, p_external_version;
  END IF;

  -- Product mapping is tenant-scoped and authoritative. The submitted product
  -- must match the mapping and the catalogue unit.
  SELECT p.id, p.code, p.name, p.unit, p.is_active
  INTO v_product
  FROM public.petroleum_product_omc_mappings m
  JOIN public.petroleum_products p ON p.id = m.product_id
  WHERE m.business_id = v_integration.business_id
    AND m.omc_product_code = BTRIM(p_omc_product_code)
    AND m.is_active = TRUE
    AND p.id = p_product_id;

  IF v_product.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_MOVEMENT_PRODUCT_INVALID: the product does not match an active OMC mapping for this business';
  END IF;
  IF v_product.is_active IS NOT TRUE OR v_product.unit IS DISTINCT FROM 'litres' THEN
    RAISE EXCEPTION 'PETROLEUM_MOVEMENT_PRODUCT_INVALID: the catalogue product is inactive or not measured in litres';
  END IF;

  -- Resolve parent/correction references inside the same business and source.
  IF p_parent_external_movement_id IS NOT NULL THEN
    SELECT * INTO v_parent
    FROM public.petroleum_fuel_movements m
    WHERE m.business_id = v_integration.business_id
      AND m.source_system = v_integration.source_system
      AND m.external_movement_id = BTRIM(p_parent_external_movement_id)
      AND m.external_version = COALESCE(p_parent_external_version, 1)
    FOR UPDATE;
    IF v_parent.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_MOVEMENT_PARENT_NOT_FOUND: the parent movement does not exist for this business';
    END IF;
    v_parent_id := v_parent.id;
  END IF;

  IF p_correction_of_external_movement_id IS NOT NULL THEN
    SELECT * INTO v_correction
    FROM public.petroleum_fuel_movements m
    WHERE m.business_id = v_integration.business_id
      AND m.source_system = v_integration.source_system
      AND m.external_movement_id = BTRIM(p_correction_of_external_movement_id)
      AND m.external_version = COALESCE(p_correction_of_external_version, 1)
    FOR UPDATE;
    IF v_correction.id IS NULL THEN
      RAISE EXCEPTION 'PETROLEUM_MOVEMENT_CORRECTION_NOT_FOUND: the corrected movement does not exist for this business';
    END IF;
    v_correction_id := v_correction.id;
  END IF;

  IF p_movement_type = 'reversal' THEN
    IF v_parent.status IN ('reversed', 'superseded') THEN
      RAISE EXCEPTION 'PETROLEUM_MOVEMENT_ALREADY_REVERSED: the original movement is already reversed or superseded';
    END IF;
    v_status := 'recorded';
    v_reason := 'REVERSAL_RECORDED';
  ELSIF p_movement_type = 'correction' THEN
    IF v_correction.status IN ('reversed', 'superseded') THEN
      RAISE EXCEPTION 'PETROLEUM_MOVEMENT_ALREADY_SUPERSEDED: the original movement is already reversed or superseded';
    END IF;
    v_status := 'unmatched';
    v_reason := 'CORRECTION_REQUIRES_REVIEW';
  ELSIF p_movement_type = 'receipt' THEN
    -- Exact matching only: supplier bill number + product + quantity + unit.
    -- Never guess from product name, amount or date.
    SELECT count(*) INTO v_match_count
    FROM public.petroleum_inventory_receipts r
    JOIN public.bills b ON b.id = r.bill_id
    JOIN public.bill_items bi ON bi.id = r.bill_item_id
    WHERE r.business_id = v_integration.business_id
      AND r.status = 'posted'
      AND r.product_id = p_product_id
      AND b.deleted_at IS NULL
      AND lower(BTRIM(b.bill_number)) = lower(BTRIM(p_supplier_bill_number))
      AND bi.petroleum_product_id = p_product_id
      AND bi.qty = p_quantity
      AND (bi.petroleum_unit IS NULL OR bi.petroleum_unit = 'litres');

    IF v_match_count = 1 THEN
      SELECT r.* INTO v_receipt
      FROM public.petroleum_inventory_receipts r
      JOIN public.bills b ON b.id = r.bill_id
      JOIN public.bill_items bi ON bi.id = r.bill_item_id
      WHERE r.business_id = v_integration.business_id
        AND r.status = 'posted'
        AND r.product_id = p_product_id
        AND b.deleted_at IS NULL
        AND lower(BTRIM(b.bill_number)) = lower(BTRIM(p_supplier_bill_number))
        AND bi.petroleum_product_id = p_product_id
        AND bi.qty = p_quantity
        AND (bi.petroleum_unit IS NULL OR bi.petroleum_unit = 'litres')
      LIMIT 1
      FOR UPDATE;

      SELECT EXISTS (
        SELECT 1 FROM public.petroleum_fuel_movements m
        WHERE m.matched_inventory_receipt_id = v_receipt.id
          AND m.movement_type = 'receipt'
          AND m.status IN ('matched', 'recorded')
      ) INTO v_already_matched;

      IF v_already_matched THEN
        v_status := 'unmatched';
        v_reason := 'INVENTORY_RECEIPT_ALREADY_MATCHED';
      ELSE
        v_status := 'matched';
        v_reason := 'MATCHED_TO_SUPPLIER_BILL_LINE';
        v_matched_receipt := v_receipt.id;
        v_matched_bill := v_receipt.bill_id;
        v_matched_item := v_receipt.bill_item_id;
      END IF;
    ELSIF v_match_count > 1 THEN
      v_status := 'unmatched';
      v_reason := 'AMBIGUOUS_INVENTORY_RECEIPT';
    ELSE
      SELECT EXISTS (
        SELECT 1
        FROM public.petroleum_inventory_receipts r
        JOIN public.bills b ON b.id = r.bill_id
        WHERE r.business_id = v_integration.business_id
          AND r.status = 'posted'
          AND b.deleted_at IS NULL
          AND lower(BTRIM(b.bill_number)) = lower(BTRIM(p_supplier_bill_number))
      ) INTO v_any_bill;
      v_status := 'unmatched';
      v_reason := CASE WHEN v_any_bill THEN 'PRODUCT_QUANTITY_MISMATCH' ELSE 'SUPPLIER_BILL_NOT_FOUND' END;
    END IF;
  ELSE
    v_status := 'recorded';
    v_reason := CASE p_movement_type
      WHEN 'sale' THEN 'SALES_EVIDENCE_RECORDED'
      WHEN 'return' THEN 'RETURN_EVIDENCE_RECORDED'
      WHEN 'adjustment' THEN 'ADJUSTMENT_EVIDENCE_RECORDED'
      ELSE 'EVIDENCE_RECORDED'
    END;
  END IF;

  INSERT INTO public.petroleum_fuel_movements (
    business_id, integration_id, source_system, external_movement_id, external_version,
    movement_type, product_id, omc_product_code, quantity, unit, business_date,
    source_reference, supplier_bill_number, supplier_line_reference, sales_batch_reference,
    parent_movement_id, correction_of_movement_id, status, match_status_reason,
    matched_inventory_receipt_id, matched_bill_id, matched_bill_item_id, matched_at,
    reversal_reason, notes, payload_digest, checksum
  ) VALUES (
    v_integration.business_id, v_integration.id, v_integration.source_system,
    BTRIM(p_external_movement_id), p_external_version,
    p_movement_type, p_product_id, BTRIM(p_omc_product_code), p_quantity, p_unit, p_business_date,
    NULLIF(BTRIM(COALESCE(p_source_reference, '')), ''),
    NULLIF(BTRIM(COALESCE(p_supplier_bill_number, '')), ''),
    NULLIF(BTRIM(COALESCE(p_supplier_line_reference, '')), ''),
    NULLIF(BTRIM(COALESCE(p_sales_batch_reference, '')), ''),
    v_parent_id, v_correction_id, v_status, v_reason,
    v_matched_receipt, v_matched_bill, v_matched_item,
    CASE WHEN v_status = 'matched' THEN NOW() ELSE NULL END,
    NULLIF(BTRIM(COALESCE(p_reversal_reason, '')), ''),
    NULLIF(BTRIM(COALESCE(p_notes, '')), ''),
    p_payload_digest, p_checksum
  ) RETURNING id INTO v_movement_id;

  IF p_movement_type = 'reversal' THEN
    UPDATE public.petroleum_fuel_movements m
    SET status = 'reversed',
        reversed_by_movement_id = v_movement_id,
        reversed_at = NOW()
    WHERE m.id = v_parent_id;
  ELSIF p_movement_type = 'correction' THEN
    UPDATE public.petroleum_fuel_movements m
    SET status = 'superseded',
        superseded_by_movement_id = v_movement_id,
        superseded_at = NOW()
    WHERE m.id = v_correction_id;
  END IF;

  RETURN QUERY SELECT v_movement_id, v_status, v_reason,
    v_matched_receipt, v_matched_bill, v_matched_item, FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.ingest_petroleum_fuel_movement(
  UUID, TEXT, INTEGER, TEXT, TEXT, UUID, NUMERIC, TEXT, DATE, TEXT, TEXT, TEXT, TEXT,
  TEXT, INTEGER, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ingest_petroleum_fuel_movement(
  UUID, TEXT, INTEGER, TEXT, TEXT, UUID, NUMERIC, TEXT, DATE, TEXT, TEXT, TEXT, TEXT,
  TEXT, INTEGER, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT
) TO service_role;

COMMENT ON FUNCTION public.ingest_petroleum_fuel_movement(
  UUID, TEXT, INTEGER, TEXT, TEXT, UUID, NUMERIC, TEXT, DATE, TEXT, TEXT, TEXT, TEXT,
  TEXT, INTEGER, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT
) IS
  'Atomic, idempotent external fuel movement intake and receipt matching. Derives the business from the integration credential, validates the tenant product mapping and unit, stores immutable evidence, matches receipts to Stage 01 inventory receipts using bill number + product + quantity, and records corrections/reversals. It never posts a journal, releases inventory value, calculates COGS or changes a Supplier Bill.';
