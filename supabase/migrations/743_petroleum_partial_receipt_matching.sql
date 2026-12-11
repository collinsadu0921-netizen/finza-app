-- 743_petroleum_partial_receipt_matching.sql
-- Stage 02 fix: multiple approved fuel receipts may cumulatively match one
-- posted Supplier Bill line. Financial inventory remains unchanged: the Stage
-- 01 petroleum inventory receipt is still the single financial anchor.
--
-- This migration:
--   1. removes the one-live-receipt-per-inventory-receipt unique index;
--   2. adds a cumulative position view (billed / received / remaining);
--   3. replaces the movement RPC with cumulative, decimal-safe matching;
--   4. re-matches receipt corrections against the same bill line.
--
-- No journal, Supplier Bill, COGS, invoice, levy or inventory-value change is
-- made here.

-- ---------------------------------------------------------------------------
-- 1) Allow multiple active receipts against one Supplier Bill line
-- ---------------------------------------------------------------------------
DROP INDEX IF EXISTS public.petroleum_fuel_movements_one_active_receipt_idx;

CREATE INDEX IF NOT EXISTS petroleum_fuel_movements_receipt_match_idx
  ON public.petroleum_fuel_movements (matched_inventory_receipt_id)
  WHERE matched_inventory_receipt_id IS NOT NULL
    AND movement_type IN ('receipt', 'correction')
    AND status = 'matched';

-- ---------------------------------------------------------------------------
-- 2) Cumulative receipt position per posted Stage 01 inventory receipt
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.petroleum_fuel_receipt_positions
WITH (security_invoker = true) AS
SELECT
  r.id AS inventory_receipt_id,
  r.business_id,
  r.bill_id,
  r.bill_item_id,
  r.product_id,
  bi.petroleum_product_code AS product_code,
  bi.qty AS billed_quantity,
  COALESCE(SUM(m.quantity), 0) AS received_quantity,
  bi.qty - COALESCE(SUM(m.quantity), 0) AS remaining_quantity,
  COUNT(m.id)::integer AS active_receipt_count
FROM public.petroleum_inventory_receipts r
JOIN public.bill_items bi ON bi.id = r.bill_item_id
LEFT JOIN public.petroleum_fuel_movements m
  ON m.matched_inventory_receipt_id = r.id
 AND m.movement_type IN ('receipt', 'correction')
 AND m.status = 'matched'
WHERE r.status = 'posted'
GROUP BY
  r.id, r.business_id, r.bill_id, r.bill_item_id, r.product_id,
  bi.petroleum_product_code, bi.qty;

COMMENT ON VIEW public.petroleum_fuel_receipt_positions IS
  'Cumulative operational receipt position per posted Stage 01 petroleum inventory receipt: billed quantity from the Supplier Bill line, active matched receipt quantity, and remaining quantity. Read-only evidence; no financial balance is derived here.';

REVOKE ALL ON public.petroleum_fuel_receipt_positions FROM anon, authenticated;
GRANT SELECT ON public.petroleum_fuel_receipt_positions TO authenticated;
GRANT SELECT ON public.petroleum_fuel_receipt_positions TO service_role;

-- ---------------------------------------------------------------------------
-- 3) Atomic, idempotent ingestion and cumulative matching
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
  v_any_posted_receipt BOOLEAN := FALSE;
  v_billed_quantity NUMERIC := 0;
  v_received_quantity NUMERIC := 0;
  v_remaining_quantity NUMERIC := 0;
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
    IF v_correction.movement_type = 'receipt' AND p_quantity <= 0 THEN
      RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: a receipt correction quantity must be positive';
    END IF;
    IF v_correction.matched_inventory_receipt_id IS NOT NULL AND p_quantity <= 0 THEN
      RAISE EXCEPTION 'PETROLEUM_MOVEMENT_INVALID: a matched receipt correction quantity must be positive';
    END IF;
    -- A correction starts in review; receipt corrections are re-matched after
    -- the original is superseded so its quantity no longer counts.
    v_status := 'unmatched';
    v_reason := 'CORRECTION_REQUIRES_REVIEW';
  ELSIF p_movement_type = 'receipt' THEN
    -- Cumulative matching: supplier bill number + product identify the posted
    -- Stage 01 inventory receipt (one per bill line). Never guess from product
    -- name, amount or date alone.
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
      AND (bi.petroleum_unit IS NULL OR bi.petroleum_unit = 'litres')
      AND bi.qty > 0;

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
        AND (bi.petroleum_unit IS NULL OR bi.petroleum_unit = 'litres')
        AND bi.qty > 0
      LIMIT 1
      FOR UPDATE;

      SELECT bi.qty INTO v_billed_quantity
      FROM public.bill_items bi
      WHERE bi.id = v_receipt.bill_item_id;

      SELECT COALESCE(SUM(m.quantity), 0) INTO v_received_quantity
      FROM public.petroleum_fuel_movements m
      WHERE m.matched_inventory_receipt_id = v_receipt.id
        AND m.movement_type IN ('receipt', 'correction')
        AND m.status = 'matched';

      v_remaining_quantity := v_billed_quantity - v_received_quantity;

      IF v_remaining_quantity <= 0 THEN
        v_status := 'unmatched';
        v_reason := 'BILL_LINE_FULLY_RECEIVED';
      ELSIF p_quantity > v_remaining_quantity THEN
        v_status := 'unmatched';
        v_reason := 'EXCESS_RECEIPT_QUANTITY';
      ELSE
        v_status := 'matched';
        v_reason := CASE
          WHEN p_quantity = v_remaining_quantity THEN 'MATCHED_TO_SUPPLIER_BILL_LINE'
          ELSE 'MATCHED_PARTIAL_RECEIPT'
        END;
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
        FROM public.bills b
        WHERE b.business_id = v_integration.business_id
          AND b.deleted_at IS NULL
          AND lower(BTRIM(b.bill_number)) = lower(BTRIM(p_supplier_bill_number))
      ) INTO v_any_bill;

      SELECT EXISTS (
        SELECT 1
        FROM public.petroleum_inventory_receipts r
        JOIN public.bills b ON b.id = r.bill_id
        WHERE r.business_id = v_integration.business_id
          AND r.status = 'posted'
          AND b.deleted_at IS NULL
          AND lower(BTRIM(b.bill_number)) = lower(BTRIM(p_supplier_bill_number))
      ) INTO v_any_posted_receipt;

      v_status := 'unmatched';
      v_reason := CASE
        WHEN NOT v_any_bill THEN 'SUPPLIER_BILL_NOT_FOUND'
        WHEN NOT v_any_posted_receipt THEN 'SUPPLIER_BILL_NOT_POSTED'
        ELSE 'PRODUCT_LINE_NOT_FOUND'
      END;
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

  -- Receipt corrections: after the original is superseded, re-match the
  -- corrected quantity against the same bill line. The original row remains as
  -- immutable history and no quantity is fabricated.
  IF p_movement_type = 'correction'
     AND v_correction.matched_inventory_receipt_id IS NOT NULL THEN
    SELECT r.* INTO v_receipt
    FROM public.petroleum_inventory_receipts r
    WHERE r.id = v_correction.matched_inventory_receipt_id
      AND r.business_id = v_integration.business_id
      AND r.status = 'posted'
    FOR UPDATE;

    IF v_receipt.id IS NOT NULL AND v_receipt.product_id = p_product_id THEN
      SELECT bi.qty INTO v_billed_quantity
      FROM public.bill_items bi
      WHERE bi.id = v_receipt.bill_item_id;

      SELECT COALESCE(SUM(m.quantity), 0) INTO v_received_quantity
      FROM public.petroleum_fuel_movements m
      WHERE m.matched_inventory_receipt_id = v_receipt.id
        AND m.movement_type IN ('receipt', 'correction')
        AND m.status = 'matched';

      v_remaining_quantity := v_billed_quantity - v_received_quantity;

      IF v_remaining_quantity <= 0 THEN
        v_status := 'unmatched';
        v_reason := 'BILL_LINE_FULLY_RECEIVED';
      ELSIF p_quantity > v_remaining_quantity THEN
        v_status := 'unmatched';
        v_reason := 'EXCESS_RECEIPT_QUANTITY';
      ELSE
        v_status := 'matched';
        v_reason := CASE
          WHEN p_quantity = v_remaining_quantity THEN 'MATCHED_TO_SUPPLIER_BILL_LINE'
          ELSE 'MATCHED_PARTIAL_RECEIPT'
        END;
        v_matched_receipt := v_receipt.id;
        v_matched_bill := v_receipt.bill_id;
        v_matched_item := v_receipt.bill_item_id;
      END IF;
    ELSE
      v_status := 'unmatched';
      v_reason := 'CORRECTION_REQUIRES_REVIEW';
    END IF;

    UPDATE public.petroleum_fuel_movements m
    SET status = v_status,
        match_status_reason = v_reason,
        matched_inventory_receipt_id = v_matched_receipt,
        matched_bill_id = v_matched_bill,
        matched_bill_item_id = v_matched_item,
        matched_at = CASE WHEN v_status = 'matched' THEN NOW() ELSE NULL END
    WHERE m.id = v_movement_id;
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
  'Atomic, idempotent external fuel movement intake and cumulative receipt matching. Derives the business from the integration credential, validates the tenant product mapping and unit, stores immutable evidence, cumulatively matches approved receipts to a posted Stage 01 inventory receipt using bill number + product, re-matches receipt corrections after superseding the original, and records reversals. It never posts a journal, releases inventory value, calculates COGS or changes a Supplier Bill.';
