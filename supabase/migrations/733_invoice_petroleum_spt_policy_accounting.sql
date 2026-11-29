-- 733_invoice_petroleum_spt_policy_accounting.sql
-- Stage 14 Fix 05: policy-driven SPT accounting for customer invoices.
--
-- The approved tenant policy decides the treatment:
--   omc_remits    -> the invoice recognises an SPT payable out of the
--                    tax-inclusive selling price.
--   bidec_remits  -> SPT is accounted for upstream; the invoice keeps the levy
--                    disclosure and does not create an OMC SPT payable.
--
-- A missing, conflicting or incomplete policy fails closed. No rate, remitter
-- or liability account is inferred from a product name or client payload.

-- ---------------------------------------------------------------------------
-- Policy resolution for one invoice.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.invoice_petroleum_spt_policy_is_resolved(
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
  v_levy JSONB;
  v_policy RECORD;
  v_component_id UUID;
  v_count INTEGER;
  v_date DATE;
BEGIN
  SELECT i.id, i.business_id, i.issue_date
    INTO v_invoice
    FROM public.invoices i
   WHERE i.id = p_invoice_id;

  IF v_invoice.id IS NULL THEN
    RETURN FALSE;
  END IF;

  FOR v_item IN
    SELECT *
      FROM public.invoice_items ii
     WHERE ii.invoice_id = p_invoice_id
       AND ii.petroleum_product_id IS NOT NULL
       AND jsonb_typeof(ii.petroleum_levies) = 'array'
  LOOP
    v_date := COALESCE(v_item.petroleum_transaction_date, v_invoice.issue_date);
    IF v_date IS NULL THEN
      RETURN FALSE;
    END IF;

    FOR v_levy IN
      SELECT e.value
        FROM jsonb_array_elements(v_item.petroleum_levies) e
       WHERE upper(COALESCE(e.value->>'component_code', '')) = 'SPT'
          OR left(upper(COALESCE(e.value->>'component_code', '')), 4) = 'SPT_'
          OR upper(COALESCE(e.value->>'component_code', '')) LIKE '%SPECIAL_PETROLEUM%'
    LOOP
      IF (v_levy->>'status') NOT IN ('ready', 'discrepancy') THEN
        CONTINUE;
      END IF;
      IF COALESCE((v_levy->>'calculated_amount')::NUMERIC, 0) <= 0 THEN
        CONTINUE;
      END IF;

      SELECT c.id
        INTO v_component_id
        FROM public.petroleum_price_components c
       WHERE upper(c.code) = upper(v_levy->>'component_code')
       LIMIT 1;

      IF v_component_id IS NULL THEN
        RETURN FALSE;
      END IF;

      SELECT count(*)
        INTO v_count
        FROM public.petroleum_tax_business_policies p
       WHERE p.business_id = v_invoice.business_id
         AND p.product_id = v_item.petroleum_product_id
         AND p.component_id = v_component_id
         AND p.status = 'approved'
         AND v_date BETWEEN p.effective_start_date AND p.effective_end_date;

      IF v_count <> 1 THEN
        RETURN FALSE;
      END IF;

      SELECT p.*
        INTO v_policy
        FROM public.petroleum_tax_business_policies p
       WHERE p.business_id = v_invoice.business_id
         AND p.product_id = v_item.petroleum_product_id
         AND p.component_id = v_component_id
         AND p.status = 'approved'
         AND v_date BETWEEN p.effective_start_date AND p.effective_end_date
       ORDER BY p.version DESC
       LIMIT 1;

      IF v_policy.remitting_arrangement = 'bidec_remits' THEN
        CONTINUE;
      END IF;
      IF v_policy.remitting_arrangement IS DISTINCT FROM 'omc_remits' THEN
        RETURN FALSE;
      END IF;
      IF v_policy.liability_account_id IS NULL THEN
        RETURN FALSE;
      END IF;
      IF NOT EXISTS (
        SELECT 1
          FROM public.accounts a
         WHERE a.id = v_policy.liability_account_id
           AND a.business_id = v_invoice.business_id
           AND a.deleted_at IS NULL
      ) THEN
        RETURN FALSE;
      END IF;
    END LOOP;
  END LOOP;

  RETURN TRUE;
END;
$$;

-- ---------------------------------------------------------------------------
-- Replace the temporary fail-closed guards from 728 with policy-aware guards.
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
     AND NOT public.invoice_petroleum_spt_policy_is_resolved(NEW.id)
  THEN
    RAISE EXCEPTION
      'PETROLEUM_SPT_POLICY_UNRESOLVED: invoice % includes Special Petroleum Tax but has no single approved SPT accounting policy with an active liability account; keep the invoice in draft',
      NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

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
     AND NOT public.invoice_petroleum_spt_policy_is_resolved(NEW.reference_id)
  THEN
    RAISE EXCEPTION
      'PETROLEUM_SPT_POLICY_UNRESOLVED: refusing to post a journal for invoice % with an unresolved Special Petroleum Tax accounting policy',
      NEW.reference_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Post the OMC-remitted SPT reclassification for one invoice.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.post_invoice_petroleum_spt(
  p_invoice_id UUID
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_invoice RECORD;
  v_item RECORD;
  v_levy JSONB;
  v_policy RECORD;
  v_component_id UUID;
  v_existing UUID;
  v_total NUMERIC := 0;
  v_amount NUMERIC;
  v_revenue_account UUID;
  v_credit_lines JSONB := '[]'::JSONB;
  v_lines JSONB;
  v_journal_id UUID;
  v_date DATE;
  v_count INTEGER;
BEGIN
  SELECT i.*
    INTO v_invoice
    FROM public.invoices i
   WHERE i.id = p_invoice_id;

  IF v_invoice.id IS NULL
     OR v_invoice.status NOT IN ('sent', 'paid', 'partially_paid') THEN
    RETURN NULL;
  END IF;

  SELECT je.id
    INTO v_existing
    FROM public.journal_entries je
   WHERE je.business_id = v_invoice.business_id
     AND je.reference_type = 'invoice_petroleum_spt'
     AND je.reference_id = p_invoice_id
     AND je.entry_type = 'petroleum_spt'
   LIMIT 1;

  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  FOR v_item IN
    SELECT *
      FROM public.invoice_items ii
     WHERE ii.invoice_id = p_invoice_id
       AND ii.petroleum_product_id IS NOT NULL
       AND jsonb_typeof(ii.petroleum_levies) = 'array'
  LOOP
    v_date := COALESCE(v_item.petroleum_transaction_date, v_invoice.issue_date);
    IF v_date IS NULL THEN
      RAISE EXCEPTION
        'PETROLEUM_SPT_POLICY_UNRESOLVED: invoice % has a petroleum line without a transaction date',
        p_invoice_id
        USING ERRCODE = 'check_violation';
    END IF;

    FOR v_levy IN
      SELECT e.value
        FROM jsonb_array_elements(v_item.petroleum_levies) e
       WHERE upper(COALESCE(e.value->>'component_code', '')) = 'SPT'
          OR left(upper(COALESCE(e.value->>'component_code', '')), 4) = 'SPT_'
          OR upper(COALESCE(e.value->>'component_code', '')) LIKE '%SPECIAL_PETROLEUM%'
    LOOP
      IF (v_levy->>'status') NOT IN ('ready', 'discrepancy') THEN
        CONTINUE;
      END IF;
      v_amount := COALESCE((v_levy->>'calculated_amount')::NUMERIC, 0);
      IF v_amount <= 0 THEN
        CONTINUE;
      END IF;

      SELECT c.id
        INTO v_component_id
        FROM public.petroleum_price_components c
       WHERE upper(c.code) = upper(v_levy->>'component_code')
       LIMIT 1;

      IF v_component_id IS NULL THEN
        RAISE EXCEPTION
          'PETROLEUM_SPT_POLICY_UNRESOLVED: invoice % has an unknown SPT component',
          p_invoice_id
          USING ERRCODE = 'check_violation';
      END IF;

      SELECT count(*)
        INTO v_count
        FROM public.petroleum_tax_business_policies p
       WHERE p.business_id = v_invoice.business_id
         AND p.product_id = v_item.petroleum_product_id
         AND p.component_id = v_component_id
         AND p.status = 'approved'
         AND v_date BETWEEN p.effective_start_date AND p.effective_end_date;

      IF v_count <> 1 THEN
        RAISE EXCEPTION
          'PETROLEUM_SPT_POLICY_UNRESOLVED: invoice % requires exactly one approved SPT policy for product % on %',
          p_invoice_id, v_item.petroleum_product_id, v_date
          USING ERRCODE = 'check_violation';
      END IF;

      SELECT p.*
        INTO v_policy
        FROM public.petroleum_tax_business_policies p
       WHERE p.business_id = v_invoice.business_id
         AND p.product_id = v_item.petroleum_product_id
         AND p.component_id = v_component_id
         AND p.status = 'approved'
         AND v_date BETWEEN p.effective_start_date AND p.effective_end_date
       ORDER BY p.version DESC
       LIMIT 1;

      IF v_policy.remitting_arrangement = 'bidec_remits' THEN
        CONTINUE;
      END IF;
      IF v_policy.remitting_arrangement IS DISTINCT FROM 'omc_remits' THEN
        RAISE EXCEPTION
          'PETROLEUM_SPT_POLICY_UNRESOLVED: invoice % has an unsupported SPT remitting arrangement',
          p_invoice_id
          USING ERRCODE = 'check_violation';
      END IF;
      IF v_policy.liability_account_id IS NULL OR NOT EXISTS (
        SELECT 1
          FROM public.accounts a
         WHERE a.id = v_policy.liability_account_id
           AND a.business_id = v_invoice.business_id
           AND a.deleted_at IS NULL
      ) THEN
        RAISE EXCEPTION
          'PETROLEUM_SPT_POLICY_UNRESOLVED: invoice % SPT policy has no active liability account',
          p_invoice_id
          USING ERRCODE = 'check_violation';
      END IF;

      v_credit_lines := v_credit_lines || jsonb_build_array(
        jsonb_build_object(
          'account_id', v_policy.liability_account_id,
          'credit', v_amount,
          'description', 'SPT payable Ã¢â‚¬â€ ' || COALESCE(v_item.petroleum_product_code, 'petroleum')
        )
      );
      v_total := v_total + v_amount;
    END LOOP;
  END LOOP;

  IF v_total <= 0 THEN
    RETURN NULL;
  END IF;

  v_revenue_account := public.get_account_by_code(v_invoice.business_id, '4000');
  IF v_revenue_account IS NULL THEN
    RAISE EXCEPTION
      'PETROLEUM_SPT_POLICY_UNRESOLVED: revenue account 4000 is not available for invoice %',
      p_invoice_id
      USING ERRCODE = 'check_violation';
  END IF;

  v_lines := jsonb_build_array(
    jsonb_build_object(
      'account_id', v_revenue_account,
      'debit', v_total,
      'description', 'SPT included in fuel selling price'
    )
  ) || v_credit_lines;

  v_journal_id := public.post_journal_entry(
    v_invoice.business_id,
    COALESCE(v_invoice.issue_date, CURRENT_DATE),
    'Petroleum SPT included in invoice ' || COALESCE(v_invoice.invoice_number, p_invoice_id::TEXT),
    'invoice_petroleum_spt',
    p_invoice_id,
    v_lines,
    FALSE, NULL, NULL,
    NULL,
    'petroleum_spt',
    NULL, NULL, NULL,
    'system',
    FALSE,
    NULL
  );

  RETURN v_journal_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.trigger_post_invoice_petroleum_spt()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  PERFORM public.post_invoice_petroleum_spt(NEW.id);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_post_invoice_petroleum_spt ON public.invoices;
CREATE TRIGGER trigger_post_invoice_petroleum_spt
  AFTER INSERT OR UPDATE OF status ON public.invoices
  FOR EACH ROW
  WHEN (NEW.status IN ('sent', 'paid', 'partially_paid'))
  EXECUTE FUNCTION public.trigger_post_invoice_petroleum_spt();

-- ---------------------------------------------------------------------------
-- Reverse the SPT component when a customer invoice is credited.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.post_credit_note_petroleum_spt(
  p_credit_note_id UUID
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_cn RECORD;
  v_invoice RECORD;
  v_existing UUID;
  v_spt_journal UUID;
  v_total_spt NUMERIC;
  v_reversal NUMERIC;
  v_revenue_account UUID;
  v_line RECORD;
  v_line_count INTEGER;
  v_index INTEGER := 0;
  v_remaining NUMERIC;
  v_amount NUMERIC;
  v_debit_lines JSONB := '[]'::JSONB;
  v_lines JSONB;
  v_journal_id UUID;
BEGIN
  SELECT cn.*
    INTO v_cn
    FROM public.credit_notes cn
   WHERE cn.id = p_credit_note_id
     AND cn.status = 'applied';

  IF v_cn.id IS NULL OR v_cn.invoice_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT i.*
    INTO v_invoice
    FROM public.invoices i
   WHERE i.id = v_cn.invoice_id;

  IF v_invoice.id IS NULL OR COALESCE(v_invoice.total, 0) <= 0 THEN
    RETURN NULL;
  END IF;

  SELECT je.id
    INTO v_spt_journal
    FROM public.journal_entries je
   WHERE je.business_id = v_invoice.business_id
     AND je.reference_type = 'invoice_petroleum_spt'
     AND je.reference_id = v_invoice.id
     AND je.entry_type = 'petroleum_spt'
   LIMIT 1;

  IF v_spt_journal IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT je.id
    INTO v_existing
    FROM public.journal_entries je
   WHERE je.business_id = v_invoice.business_id
     AND je.reference_type = 'credit_note_petroleum_spt'
     AND je.reference_id = p_credit_note_id
     AND je.entry_type = 'petroleum_spt'
   LIMIT 1;

  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  SELECT COALESCE(sum(jel.credit), 0)
    INTO v_total_spt
    FROM public.journal_entry_lines jel
   WHERE jel.journal_entry_id = v_spt_journal
     AND jel.credit > 0;

  IF v_total_spt <= 0 THEN
    RETURN NULL;
  END IF;

  v_reversal := round(v_total_spt * least(v_cn.total / v_invoice.total, 1), 2);
  IF v_reversal <= 0 THEN
    RETURN NULL;
  END IF;

  SELECT count(*)
    INTO v_line_count
    FROM (
      SELECT jel.account_id
        FROM public.journal_entry_lines jel
       WHERE jel.journal_entry_id = v_spt_journal
         AND jel.credit > 0
       GROUP BY jel.account_id
    ) accounts;

  v_remaining := v_reversal;

  FOR v_line IN
    SELECT jel.account_id, sum(jel.credit) AS amount
      FROM public.journal_entry_lines jel
     WHERE jel.journal_entry_id = v_spt_journal
       AND jel.credit > 0
     GROUP BY jel.account_id
     ORDER BY jel.account_id
  LOOP
    v_index := v_index + 1;
    IF v_index = v_line_count THEN
      v_amount := v_remaining;
    ELSE
      v_amount := round(v_reversal * v_line.amount / v_total_spt, 2);
    END IF;
    v_remaining := v_remaining - v_amount;
    v_debit_lines := v_debit_lines || jsonb_build_array(
      jsonb_build_object(
        'account_id', v_line.account_id,
        'debit', v_amount,
        'description', 'SPT reversal on credit note ' || COALESCE(v_cn.credit_number, p_credit_note_id::TEXT)
      )
    );
  END LOOP;

  v_revenue_account := public.get_account_by_code(v_invoice.business_id, '4000');
  IF v_revenue_account IS NULL THEN
    RAISE EXCEPTION
      'PETROLEUM_SPT_POLICY_UNRESOLVED: revenue account 4000 is not available for credit note %',
      p_credit_note_id
      USING ERRCODE = 'check_violation';
  END IF;

  v_lines := v_debit_lines || jsonb_build_array(
    jsonb_build_object(
      'account_id', v_revenue_account,
      'credit', v_reversal,
      'description', 'Revenue adjustment for SPT on credit note ' || COALESCE(v_cn.credit_number, p_credit_note_id::TEXT)
    )
  );

  v_journal_id := public.post_journal_entry(
    v_invoice.business_id,
    COALESCE(v_cn.date, CURRENT_DATE),
    'Petroleum SPT reversal for credit note ' || COALESCE(v_cn.credit_number, p_credit_note_id::TEXT),
    'credit_note_petroleum_spt',
    p_credit_note_id,
    v_lines,
    FALSE, NULL, NULL,
    NULL,
    'petroleum_spt',
    NULL, NULL, NULL,
    'system',
    FALSE,
    NULL
  );

  RETURN v_journal_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.trigger_post_credit_note_petroleum_spt()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  IF NEW.status = 'applied'
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'applied') THEN
    PERFORM public.post_credit_note_petroleum_spt(NEW.id);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_post_credit_note_petroleum_spt ON public.credit_notes;
CREATE TRIGGER trigger_post_credit_note_petroleum_spt
  AFTER INSERT OR UPDATE OF status ON public.credit_notes
  FOR EACH ROW
  WHEN (NEW.status = 'applied')
  EXECUTE FUNCTION public.trigger_post_credit_note_petroleum_spt();

REVOKE ALL ON FUNCTION public.invoice_petroleum_spt_policy_is_resolved(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.post_invoice_petroleum_spt(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.post_credit_note_petroleum_spt(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trigger_post_invoice_petroleum_spt() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trigger_post_credit_note_petroleum_spt() FROM PUBLIC, anon, authenticated;

