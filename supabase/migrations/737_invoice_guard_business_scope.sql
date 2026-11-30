-- ---------------------------------------------------------------------------
-- Stage 15: make the invoice stale/evidence guard business-scope aware.
--
-- Migration 736 made levy rates and applicability business-scoped, but the
-- invoice issuance guard still resolved applicability globally. A business with
-- its own approved rate could therefore be blocked by an unrelated global
-- unverified row, and a stored component could reference a rate from another
-- scope. This replaces the guard with per-business resolution:
--   * a business applicability/rate overrides the platform baseline for that
--     component/product/date;
--   * the global baseline is used only where the business has no row;
--   * stored rule/applicability ids must belong to the resolved scope.
-- The rest of the stale-evidence contract is unchanged.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.invoice_petroleum_calculation_is_current(
  p_invoice_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_invoice RECORD;
  v_item RECORD;
  v_component JSONB;
  v_rule RECORD;
  v_date DATE;
  v_qty NUMERIC;
  v_net NUMERIC;
  v_expected NUMERIC;
  v_component_count INTEGER;
  v_required_count INTEGER;
  v_sum NUMERIC := 0;
  v_codes TEXT[] := ARRAY[]::TEXT[];
  v_code TEXT;
BEGIN
  SELECT i.business_id, i.issue_date
    INTO v_invoice
    FROM public.invoices i
   WHERE i.id = p_invoice_id;

  IF v_invoice.business_id IS NULL THEN
    RETURN FALSE;
  END IF;

  FOR v_item IN
    SELECT *
      FROM public.invoice_items ii
     WHERE ii.invoice_id = p_invoice_id
       AND ii.petroleum_product_id IS NOT NULL
  LOOP
    v_date := COALESCE(v_item.petroleum_transaction_date, v_invoice.issue_date);
    IF v_date IS NULL THEN
      RETURN FALSE;
    END IF;

    v_qty := COALESCE(v_item.petroleum_quantity, v_item.qty);
    IF v_qty IS NULL OR v_qty <= 0 THEN
      RETURN FALSE;
    END IF;

    v_net := COALESCE(
      v_item.line_subtotal,
      (COALESCE(v_item.qty, 0) * COALESCE(v_item.unit_price, 0))
        - COALESCE(v_item.discount_amount, 0)
    );

    IF v_item.petroleum_calculation_status NOT IN ('ready', 'discrepancy') THEN
      RETURN FALSE;
    END IF;
    IF jsonb_typeof(v_item.petroleum_levies) IS DISTINCT FROM 'array' THEN
      RETURN FALSE;
    END IF;
    IF v_item.petroleum_calculated_total IS NULL THEN
      RETURN FALSE;
    END IF;
    IF COALESCE(v_item.petroleum_config_fingerprint, '') !~ '^[0-9a-f]{64}$' THEN
      RETURN FALSE;
    END IF;

    -- An unverified decision blocks only where it is the resolved scope:
    -- a business's own applicability overrides the global row.
    IF EXISTS (
      SELECT 1
        FROM public.petroleum_product_levy_applicability a
       WHERE a.product_id = v_item.petroleum_product_id
         AND a.status = 'approved'
         AND a.applicability = 'unverified'
         AND v_date BETWEEN a.effective_start_date AND a.effective_end_date
         AND (
           a.business_id = v_invoice.business_id
           OR (
             a.business_id IS NULL
             AND NOT EXISTS (
               SELECT 1
                 FROM public.petroleum_product_levy_applicability b
                WHERE b.business_id = v_invoice.business_id
                  AND b.product_id = a.product_id
                  AND b.component_id = a.component_id
                  AND b.status = 'approved'
                  AND v_date BETWEEN b.effective_start_date AND b.effective_end_date
             )
           )
         )
    ) THEN
      RETURN FALSE;
    END IF;

    -- One resolved applicability per component: business rows win, otherwise
    -- the platform baseline row applies.
    SELECT count(*)
      INTO v_required_count
      FROM (
        SELECT DISTINCT ON (a.component_id) a.component_id, a.applicability
          FROM public.petroleum_product_levy_applicability a
         WHERE a.product_id = v_item.petroleum_product_id
           AND a.status = 'approved'
           AND v_date BETWEEN a.effective_start_date AND a.effective_end_date
           AND (a.business_id = v_invoice.business_id OR a.business_id IS NULL)
         ORDER BY a.component_id,
                  (a.business_id = v_invoice.business_id) DESC NULLS LAST,
                  a.version DESC
      ) resolved
     WHERE resolved.applicability = 'required';

    v_component_count := jsonb_array_length(v_item.petroleum_levies);
    IF v_component_count <> v_required_count THEN
      RETURN FALSE;
    END IF;

    v_sum := 0;
    v_codes := ARRAY[]::TEXT[];

    FOR v_component IN
      SELECT e.value
        FROM jsonb_array_elements(v_item.petroleum_levies) e
    LOOP
      v_code := upper(COALESCE(v_component->>'component_code', ''));
      IF v_code = '' OR v_code = ANY(v_codes) THEN
        RETURN FALSE;
      END IF;
      v_codes := array_append(v_codes, v_code);

      IF (v_component->>'status') NOT IN ('ready', 'discrepancy') THEN
        RETURN FALSE;
      END IF;
      IF (v_component->>'rule_id') IS NULL
         OR (v_component->>'applicability_id') IS NULL
         OR (v_component->>'rule_version') IS NULL THEN
        RETURN FALSE;
      END IF;

      SELECT r.*
        INTO v_rule
        FROM public.petroleum_tax_rules r
        JOIN public.petroleum_product_levy_applicability a
          ON a.id = (v_component->>'applicability_id')::UUID
         AND a.component_id = r.component_id
        JOIN public.petroleum_price_components c
          ON c.id = r.component_id
       WHERE r.id = (v_component->>'rule_id')::UUID
         AND r.product_id = v_item.petroleum_product_id
         AND r.status = 'approved'
         AND r.version = (v_component->>'rule_version')::INTEGER
         AND a.product_id = v_item.petroleum_product_id
         AND a.status = 'approved'
         AND a.applicability = 'required'
         AND v_date BETWEEN a.effective_start_date AND a.effective_end_date
         AND v_date BETWEEN r.effective_start_date AND r.effective_end_date
         AND upper(c.code) = v_code
         -- The stored rule must be the resolved one: a business rate, or the
         -- baseline only when the business has no approved rate for the date.
         AND (
           r.business_id = v_invoice.business_id
           OR (
             r.business_id IS NULL
             AND NOT EXISTS (
               SELECT 1
                 FROM public.petroleum_tax_rules br
                WHERE br.business_id = v_invoice.business_id
                  AND br.product_id = v_item.petroleum_product_id
                  AND br.component_id = r.component_id
                  AND br.status = 'approved'
                  AND v_date BETWEEN br.effective_start_date AND br.effective_end_date
             )
           )
         )
         -- Likewise the stored applicability must be the resolved scope.
         AND (
           a.business_id = v_invoice.business_id
           OR (
             a.business_id IS NULL
             AND NOT EXISTS (
               SELECT 1
                 FROM public.petroleum_product_levy_applicability ba
                WHERE ba.business_id = v_invoice.business_id
                  AND ba.product_id = v_item.petroleum_product_id
                  AND ba.component_id = a.component_id
                  AND ba.status = 'approved'
                  AND v_date BETWEEN ba.effective_start_date AND ba.effective_end_date
             )
           )
         )
       LIMIT 1;

      IF v_rule.id IS NULL THEN
        RETURN FALSE;
      END IF;
      IF v_rule.legal_confirmation_required
         OR v_rule.rounding_method IS DISTINCT FROM 'half_up'
         OR v_rule.rounding_scale IS NULL
         OR v_rule.rounding_scale < 0
         OR v_rule.rounding_scale > 6 THEN
        RETURN FALSE;
      END IF;

      IF v_rule.calculation_basis = 'per_unit_fixed' THEN
        IF v_rule.fixed_amount IS NULL
           OR v_rule.basis_unit IS DISTINCT FROM v_item.petroleum_unit THEN
          RETURN FALSE;
        END IF;
        v_expected := round(v_rule.fixed_amount * v_qty, v_rule.rounding_scale);
      ELSIF v_rule.calculation_basis = 'percentage' THEN
        IF v_rule.rate_percent IS NULL
           OR v_rule.percentage_base NOT IN ('gross_sales', 'net_sales') THEN
          RETURN FALSE;
        END IF;
        v_expected := round(v_net * v_rule.rate_percent / 100, v_rule.rounding_scale);
      ELSE
        RETURN FALSE;
      END IF;

      IF (v_component->>'calculated_amount')::NUMERIC IS DISTINCT FROM v_expected THEN
        RETURN FALSE;
      END IF;

      v_sum := v_sum + (v_component->>'calculated_amount')::NUMERIC;
    END LOOP;

    IF v_sum IS DISTINCT FROM v_item.petroleum_calculated_total THEN
      RETURN FALSE;
    END IF;
  END LOOP;

  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.invoice_petroleum_calculation_is_current(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.invoice_petroleum_calculation_is_current(UUID)
  TO service_role;
