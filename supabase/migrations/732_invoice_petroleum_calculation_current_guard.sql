-- 732_invoice_petroleum_calculation_current_guard.sql
-- Stage 14 Fix 05: reject issuance when the saved petroleum levy snapshot no
-- longer matches the approved, effective-dated configuration.
--
-- The application recalculates the full levy result and compares the saved
-- breakdown, amounts and configuration fingerprint. This database guard is the
-- backstop for posting paths that do not pass through the API: it re-derives
-- each expected component from the approved applicability, rule and liability
-- configuration and compares the saved component amounts and rule versions.
--
-- Ordinary invoices have no petroleum lines and are unaffected.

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
  v_app RECORD;
  v_rule RECORD;
  v_liability RECORD;
  v_known RECORD;
  v_stored JSONB;
  v_date DATE;
  v_qty NUMERIC;
  v_net NUMERIC;
  v_expected NUMERIC;
  v_expected_count INTEGER;
  v_stored_count INTEGER;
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

    v_stored_count := jsonb_array_length(v_item.petroleum_levies);
    v_expected_count := 0;

    -- Completeness: a component that has ever been decided for this product,
    -- or that has an approved effective rule, must also have an applicability
    -- decision for this transaction date. This prevents a newly added levy
    -- from silently disappearing from an old draft.
    FOR v_known IN
      SELECT DISTINCT a.component_id
        FROM public.petroleum_product_levy_applicability a
       WHERE a.product_id = v_item.petroleum_product_id
      UNION
      SELECT DISTINCT r.component_id
        FROM public.petroleum_tax_rules r
       WHERE r.product_id = v_item.petroleum_product_id
         AND r.status = 'approved'
    LOOP
      IF NOT EXISTS (
        SELECT 1
          FROM public.petroleum_product_levy_applicability a
         WHERE a.product_id = v_item.petroleum_product_id
           AND a.component_id = v_known.component_id
           AND a.status = 'approved'
           AND v_date BETWEEN a.effective_start_date AND a.effective_end_date
      ) THEN
        RETURN FALSE;
      END IF;
    END LOOP;

    FOR v_app IN
      SELECT a.*, c.code AS component_code
        FROM public.petroleum_product_levy_applicability a
        JOIN public.petroleum_price_components c ON c.id = a.component_id
       WHERE a.product_id = v_item.petroleum_product_id
         AND a.status = 'approved'
         AND v_date BETWEEN a.effective_start_date AND a.effective_end_date
       ORDER BY a.version DESC
    LOOP
      IF v_app.applicability = 'not_applicable' THEN
        CONTINUE;
      END IF;
      IF v_app.applicability = 'unverified' THEN
        RETURN FALSE;
      END IF;
      IF v_app.applicability IS DISTINCT FROM 'required' THEN
        RETURN FALSE;
      END IF;

      SELECT r.*
        INTO v_rule
        FROM public.petroleum_tax_rules r
       WHERE r.product_id = v_item.petroleum_product_id
         AND r.component_id = v_app.component_id
         AND r.status = 'approved'
         AND v_date BETWEEN r.effective_start_date AND r.effective_end_date
       ORDER BY r.version DESC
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

      SELECT l.*
        INTO v_liability
        FROM public.petroleum_tax_liability_configs l
       WHERE l.product_id = v_item.petroleum_product_id
         AND l.component_id = v_app.component_id
         AND l.status = 'approved'
         AND v_date BETWEEN l.effective_start_date AND l.effective_end_date
       ORDER BY l.version DESC
       LIMIT 1;

      IF v_liability.id IS NULL THEN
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

      SELECT e.value
        INTO v_stored
        FROM jsonb_array_elements(v_item.petroleum_levies) e
       WHERE upper(COALESCE(e.value->>'component_code', ''))
             = upper(v_app.component_code)
       LIMIT 1;

      IF v_stored IS NULL THEN
        RETURN FALSE;
      END IF;
      IF (v_stored->>'rule_id') IS DISTINCT FROM v_rule.id::TEXT THEN
        RETURN FALSE;
      END IF;
      IF (v_stored->>'rule_version')::INTEGER IS DISTINCT FROM v_rule.version THEN
        RETURN FALSE;
      END IF;
      IF (v_stored->>'calculated_amount')::NUMERIC IS DISTINCT FROM v_expected THEN
        RETURN FALSE;
      END IF;
      IF (v_stored->>'status') NOT IN ('ready', 'discrepancy') THEN
        RETURN FALSE;
      END IF;

      v_expected_count := v_expected_count + 1;
    END LOOP;

    IF v_expected_count <> v_stored_count THEN
      RETURN FALSE;
    END IF;
  END LOOP;

  RETURN TRUE;
END;
$$;

CREATE OR REPLACE FUNCTION public.assert_invoice_petroleum_calculation_current()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  IF NEW.status NOT IN ('sent', 'paid', 'partially_paid') THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM public.invoice_items ii
     WHERE ii.invoice_id = NEW.id
       AND ii.petroleum_product_id IS NOT NULL
  ) THEN
    RETURN NEW;
  END IF;

  IF NOT public.invoice_petroleum_calculation_is_current(NEW.id) THEN
    RAISE EXCEPTION
      'PETROLEUM_CALCULATION_STALE: the saved petroleum levies no longer match the approved configuration for invoice %; recalculate the invoice lines before issuing it',
      NEW.id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_assert_invoice_petroleum_calculation_current ON public.invoices;
CREATE CONSTRAINT TRIGGER trigger_assert_invoice_petroleum_calculation_current
  AFTER INSERT OR UPDATE OF status ON public.invoices
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.status IN ('sent', 'paid', 'partially_paid'))
  EXECUTE FUNCTION public.assert_invoice_petroleum_calculation_current();

REVOKE ALL ON FUNCTION public.invoice_petroleum_calculation_is_current(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_invoice_petroleum_calculation_current() FROM PUBLIC, anon, authenticated;
