-- 735_petroleum_invoice_cleanup.sql
-- Petroleum levy cleanup: Customer Invoice levies are informational and part
-- of the OMC's selling price. They are paid at the depot and recorded through
-- the Supplier Bill. This migration removes the invoice-side SPT liability
-- posting and its dedicated journal reference types, restores the standard
-- post_journal_entry function, and simplifies the invoice stale-calculation
-- backstop while keeping effective-dated rule/evidence checks.
--
-- Forward-only. Historical journals are not modified.

-- ---------------------------------------------------------------------------
-- 1) Remove invoice-side SPT posting and guards.
-- ---------------------------------------------------------------------------
DROP TRIGGER IF EXISTS trigger_post_invoice_petroleum_spt ON public.invoices;
DROP TRIGGER IF EXISTS trigger_post_credit_note_petroleum_spt ON public.credit_notes;
DROP TRIGGER IF EXISTS trigger_assert_invoice_petroleum_spt_accounting_resolved ON public.invoices;
DROP TRIGGER IF EXISTS trigger_assert_invoice_journal_spt_accounting_resolved ON public.journal_entries;

DROP FUNCTION IF EXISTS public.post_invoice_petroleum_spt(UUID);
DROP FUNCTION IF EXISTS public.trigger_post_invoice_petroleum_spt();
DROP FUNCTION IF EXISTS public.post_credit_note_petroleum_spt(UUID);
DROP FUNCTION IF EXISTS public.trigger_post_credit_note_petroleum_spt();
DROP FUNCTION IF EXISTS public.invoice_petroleum_spt_policy_is_resolved(UUID);
DROP FUNCTION IF EXISTS public.assert_invoice_petroleum_spt_accounting_resolved();
DROP FUNCTION IF EXISTS public.assert_invoice_journal_spt_accounting_resolved();
DROP FUNCTION IF EXISTS public.invoice_petroleum_has_due_spt(UUID);

-- ---------------------------------------------------------------------------
-- 2) Restore the standard ledger function without the SPT-only reference
--    types (invoice_petroleum_spt / credit_note_petroleum_spt).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.post_journal_entry(p_business_id uuid, p_date date, p_description text, p_reference_type text, p_reference_id uuid, p_lines jsonb, p_is_adjustment boolean DEFAULT false, p_adjustment_reason text DEFAULT NULL::text, p_adjustment_ref text DEFAULT NULL::text, p_created_by uuid DEFAULT NULL::uuid, p_entry_type text DEFAULT NULL::text, p_backfill_reason text DEFAULT NULL::text, p_backfill_actor text DEFAULT NULL::text, p_posted_by_accountant_id uuid DEFAULT NULL::uuid, p_posting_source text DEFAULT NULL::text, p_is_revenue_correction boolean DEFAULT false, p_reverses_entry_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  journal_id UUID;
  line JSONB;
  total_debit NUMERIC := 0;
  total_credit NUMERIC := 0;
  account_id UUID;
  system_accountant_id UUID;
  revenue_account_id UUID;
  has_revenue_line BOOLEAN := FALSE;
  invoice_status TEXT;
  v_scale INT := 2;
  v_currency TEXT;
  v_timezone TEXT;
  v_normalized_date DATE;
  v_period_id UUID;
  v_accounting_start_date DATE;
BEGIN
  -- Direct (non-trigger, non-service-role) calls must be authenticated and
  -- authorized. A NULL auth.uid() no longer skips this check, so anonymous
  -- callers are rejected even from a privileged database session.
  IF COALESCE(auth.role(), '') <> 'service_role'
     AND pg_trigger_depth() = 0 THEN
    -- A direct database session with no application JWT is a trusted
    -- migration/job context (the same trust boundary used by the table guard).
    IF COALESCE(auth.role(), '') = ''
       AND auth.uid() IS NULL
       AND session_user IN ('postgres', 'supabase_admin') THEN
      NULL;
    ELSE
      PERFORM public.finza_assert_direct_journal_write_authorized(p_business_id);

      -- Direct callers cannot spoof the actor identity. Internal service-role
      -- and trigger-driven callers are not subject to these parameter checks.
      IF p_created_by IS NOT NULL AND p_created_by <> auth.uid() THEN
        RAISE EXCEPTION 'LEDGER_POSTING_ACTOR_FORBIDDEN: p_created_by must match the authenticated user for direct posting'
          USING ERRCODE = '42501';
      END IF;
      IF p_posted_by_accountant_id IS NOT NULL
         AND p_posted_by_accountant_id <> auth.uid() THEN
        RAISE EXCEPTION 'LEDGER_POSTING_ACTOR_FORBIDDEN: p_posted_by_accountant_id must match the authenticated user for direct posting'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  -- Tenant isolation: every line account must belong to the posting business.
  FOR line IN SELECT * FROM jsonb_array_elements(p_lines)
  LOOP
    account_id := NULLIF(line->>'account_id', '')::UUID;
    IF account_id IS NULL OR NOT EXISTS (
      SELECT 1
      FROM public.accounts a
      WHERE a.id = account_id
        AND a.business_id = p_business_id
        AND a.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION 'LEDGER_POSTING_ACCOUNT_INVALID: account % does not belong to business %',
        account_id, p_business_id
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  IF p_posting_source IS NULL THEN
    RAISE EXCEPTION 'posting_source is required and must be explicitly set to ''system'' or ''accountant''';
  END IF;
  IF p_posting_source NOT IN ('system', 'accountant') THEN
    RAISE EXCEPTION 'posting_source must be ''system'' or ''accountant''. Found: %', p_posting_source;
  END IF;

  -- Scoped: only enforce adjustment-specific rules when entry IS an adjustment
  -- or a reversal (both use is_adjustment for period rules). Allow reference_type
  -- 'adjustment' (standalone) or 'reversal' (references original JE).
  IF p_is_adjustment = TRUE THEN
    IF p_adjustment_reason IS NULL OR TRIM(p_adjustment_reason) = '' THEN
      RAISE EXCEPTION 'Adjustment entries require a non-empty adjustment_reason';
    END IF;
    IF p_reference_type NOT IN ('adjustment', 'reversal') THEN
      RAISE EXCEPTION 'Adjustment/reversal entries must have reference_type = ''adjustment'' or ''reversal''. Found: %', p_reference_type;
    END IF;
    IF p_reference_type = 'reversal' THEN
      IF p_reference_id IS NULL THEN
        RAISE EXCEPTION 'Reversal entries must have reference_id = original journal entry id.';
      END IF;
    ELSIF p_reference_type = 'adjustment' THEN
      IF p_reference_id IS NOT NULL AND COALESCE(p_is_revenue_correction, FALSE) = FALSE THEN
        RAISE EXCEPTION 'Adjustment entries must have reference_id = NULL unless explicitly a revenue correction (is_revenue_correction = true).';
      END IF;
    END IF;
  ELSE
    IF p_adjustment_reason IS NOT NULL OR p_adjustment_ref IS NOT NULL THEN
      RAISE EXCEPTION 'Non-adjustment entries cannot have adjustment_reason or adjustment_ref';
    END IF;
  END IF;

  IF p_entry_type = 'backfill' THEN
    IF p_backfill_reason IS NULL OR TRIM(p_backfill_reason) = '' THEN
      RAISE EXCEPTION 'Backfill entries require a non-empty backfill_reason';
    END IF;
    IF p_backfill_actor IS NULL OR TRIM(p_backfill_actor) = '' THEN
      RAISE EXCEPTION 'Backfill entries require a non-empty backfill_actor';
    END IF;
  END IF;

  revenue_account_id := get_account_by_code(p_business_id, '4000');
  IF revenue_account_id IS NOT NULL THEN
    FOR line IN SELECT * FROM jsonb_array_elements(p_lines)
    LOOP
      IF (line->>'account_id')::UUID = revenue_account_id THEN
        has_revenue_line := TRUE;
        EXIT;
      END IF;
    END LOOP;
  END IF;

  IF has_revenue_line THEN
    IF p_reference_type = 'payment' THEN
      RAISE EXCEPTION 'Revenue is recognized only on invoice issuance. Payments cannot post revenue.';
    END IF;
    IF p_reference_type = 'invoice' THEN
      IF p_reference_id IS NULL THEN
        RAISE EXCEPTION 'Revenue journal entries must reference an issued invoice (reference_id required).';
      END IF;
      SELECT status INTO invoice_status FROM invoices WHERE id = p_reference_id AND business_id = p_business_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Revenue journal entries must reference an issued invoice. Invoice not found: %', p_reference_id;
      END IF;
      IF invoice_status = 'draft' THEN
        RAISE EXCEPTION 'Draft invoices cannot post revenue. Issue the invoice first.';
      END IF;
    ELSIF p_reference_type = 'credit_note' THEN
      IF p_reference_id IS NULL THEN
        RAISE EXCEPTION 'Revenue journal entries for credit notes must reference the credit note (reference_id required).';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM credit_notes
        WHERE id = p_reference_id
          AND business_id = p_business_id
          AND status = 'applied'
          AND deleted_at IS NULL
      ) THEN
        RAISE EXCEPTION 'Revenue journal lines for credit_note must reference an applied credit note. Credit note not found or not applied: %', p_reference_id;
      END IF;
    ELSIF p_reference_type = 'reversal' THEN
      -- Reversals can contain revenue lines (reversing original entry); no extra validation
      NULL;
    ELSIF p_reference_type IN ('adjustment', 'reconciliation') THEN
      IF COALESCE(p_is_revenue_correction, FALSE) = FALSE THEN
        RAISE EXCEPTION 'Reconciliation/adjustment entries cannot post revenue unless explicitly flagged as revenue correction (is_revenue_correction = true).';
      END IF;
      IF p_reference_id IS NULL THEN
        RAISE EXCEPTION 'Revenue correction entries must reference an issued invoice (reference_id required).';
      END IF;
      SELECT status INTO invoice_status FROM invoices WHERE id = p_reference_id AND business_id = p_business_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Revenue correction must reference an issued invoice. Invoice not found: %', p_reference_id;
      END IF;
      IF invoice_status = 'draft' THEN
        RAISE EXCEPTION 'Revenue correction must reference an issued invoice. Draft invoice: %', p_reference_id;
      END IF;
    ELSIF p_reference_type = 'sale' THEN
      IF p_posting_source <> 'system' THEN
        RAISE EXCEPTION 'Revenue journal lines for reference_type = sale are allowed only for automated system postings (posting_source = system).';
      END IF;
      IF p_reference_id IS NULL THEN
        RAISE EXCEPTION 'Revenue journal entries for retail POS sales must reference the sale (reference_id required).';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM sales
        WHERE id = p_reference_id
          AND business_id = p_business_id
      ) THEN
        RAISE EXCEPTION 'Revenue journal lines for sale must reference an existing sale for this business. Sale not found: %', p_reference_id;
      END IF;
    ELSIF p_reference_type IN ('petroleum_batch', 'petroleum_batch_reversal') THEN
      -- Petroleum batches post revenue only through the internal, service-role
      -- controlled review workflow. Direct authenticated/accountant ledger
      -- callers cannot label entries as petroleum postings, even when an
      -- approved review exists.
      IF COALESCE(auth.role(), '') <> 'service_role' THEN
        RAISE EXCEPTION 'Revenue journal lines for petroleum batches are allowed only for the internal service-role posting workflow.';
      END IF;
      IF p_posting_source <> 'system' THEN
        RAISE EXCEPTION 'Revenue journal lines for petroleum batches are allowed only for automated system postings (posting_source = system).';
      END IF;
      IF p_reference_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.petroleum_sales_batches b
        WHERE b.id = p_reference_id AND b.business_id = p_business_id
      ) THEN
        RAISE EXCEPTION 'Revenue journal lines for petroleum batches must reference an existing petroleum batch for this business: %', p_reference_id;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM public.petroleum_batch_reviews r
        WHERE r.batch_id = p_reference_id
          AND r.business_id = p_business_id
          AND r.status = 'approved'
          AND r.review_kind = CASE
            WHEN p_reference_type = 'petroleum_batch_reversal' THEN 'reversal'
            ELSE 'original'
          END
      ) THEN
        RAISE EXCEPTION 'Revenue journal lines for petroleum batches require an approved petroleum batch review for this batch: %', p_reference_id;
      END IF;
    ELSE
      RAISE EXCEPTION 'Revenue journal lines are only allowed for invoice issuance (reference_type = invoice), credit notes (reference_type = credit_note), reversals (reference_type = reversal), retail POS (reference_type = sale), or explicitly flagged revenue corrections (reference_type = adjustment/reconciliation, is_revenue_correction = true).';
    END IF;
  END IF;

  SELECT COALESCE(default_currency, 'USD')
  INTO v_currency
  FROM businesses
  WHERE id = p_business_id;
  v_scale := get_currency_scale(v_currency);

  SELECT timezone, accounting_start_date INTO v_timezone, v_accounting_start_date
  FROM businesses
  WHERE id = p_business_id;
  v_normalized_date := (p_date::timestamp AT TIME ZONE COALESCE(v_timezone, 'UTC'))::date;

  FOR line IN SELECT * FROM jsonb_array_elements(p_lines)
  LOOP
    total_debit := total_debit +
      ROUND(COALESCE((line->>'debit')::NUMERIC, 0), v_scale);
    total_credit := total_credit +
      ROUND(COALESCE((line->>'credit')::NUMERIC, 0), v_scale);
  END LOOP;
  IF ABS(total_debit - total_credit) > 0.01 THEN
    RAISE EXCEPTION 'Journal entry must balance. Debit: %, Credit: %', total_debit, total_credit;
  END IF;

  IF p_posting_source = 'system' AND p_posted_by_accountant_id IS NULL THEN
    SELECT owner_id INTO system_accountant_id FROM businesses WHERE id = p_business_id;
    IF system_accountant_id IS NULL THEN
      RAISE EXCEPTION 'Cannot post journal entry: Business owner not found for business %. System accountant required for automatic posting.', p_business_id;
    END IF;
  END IF;

  IF v_accounting_start_date IS NOT NULL AND v_normalized_date < v_accounting_start_date THEN
    IF COALESCE(TRIM(p_entry_type), '') NOT IN ('opening_balance', 'backfill') THEN
      RAISE EXCEPTION 'Posting date precedes accounting adoption date. Use opening balance or backfill.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  SELECT id INTO v_period_id
  FROM accounting_periods
  WHERE business_id = p_business_id
    AND v_normalized_date >= period_start
    AND v_normalized_date <= period_end
  ORDER BY period_start DESC
  LIMIT 1;
  IF v_period_id IS NULL THEN
    RAISE EXCEPTION 'No accounting period found for business % and date %. Posting is not allowed.', p_business_id, v_normalized_date
      USING ERRCODE = 'P0001';
  END IF;

  PERFORM assert_accounting_period_is_open(p_business_id, v_normalized_date, p_is_adjustment);

  INSERT INTO journal_entries (
    business_id,
    date,
    description,
    reference_type,
    reference_id,
    created_by,
    is_adjustment,
    adjustment_reason,
    adjustment_ref,
    entry_type,
    backfill_reason,
    backfill_actor,
    posted_by_accountant_id,
    posting_source,
    period_id,
    reverses_entry_id
  )
  VALUES (
    p_business_id,
    v_normalized_date,
    p_description,
    p_reference_type,
    p_reference_id,
    COALESCE(p_created_by, system_accountant_id, p_posted_by_accountant_id),
    p_is_adjustment,
    p_adjustment_reason,
    p_adjustment_ref,
    p_entry_type,
    p_backfill_reason,
    p_backfill_actor,
    COALESCE(p_posted_by_accountant_id, system_accountant_id),
    p_posting_source,
    v_period_id,
    p_reverses_entry_id
  )
  RETURNING id INTO journal_id;

  INSERT INTO journal_entry_lines (
    journal_entry_id,
    account_id,
    debit,
    credit,
    description
  )
  SELECT
    journal_id,
    (jl->>'account_id')::UUID,
    ROUND(COALESCE((jl->>'debit')::NUMERIC, 0)::NUMERIC, v_scale),
    ROUND(COALESCE((jl->>'credit')::NUMERIC, 0)::NUMERIC, v_scale),
    jl->>'description'
  FROM jsonb_array_elements(p_lines) AS jl;

  RETURN journal_id;
END;
$function$;

-- ---------------------------------------------------------------------------
-- 3) Simplified invoice calculation backstop.
--
-- The TypeScript calculator remains the calculation authority. The database
-- verifies that the saved breakdown:
--   * has a valid fingerprint and total;
--   * has one component per required approved applicability decision;
--   * references approved, effective rules and applicability evidence;
--   * carries rule versions that match the saved evidence; and
--   * carries amounts that match the referenced approved rule.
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

    IF EXISTS (
      SELECT 1
        FROM public.petroleum_product_levy_applicability a
       WHERE a.product_id = v_item.petroleum_product_id
         AND a.status = 'approved'
         AND a.applicability = 'unverified'
         AND v_date BETWEEN a.effective_start_date AND a.effective_end_date
    ) THEN
      RETURN FALSE;
    END IF;

    SELECT count(DISTINCT a.component_id)
      INTO v_required_count
      FROM public.petroleum_product_levy_applicability a
     WHERE a.product_id = v_item.petroleum_product_id
       AND a.status = 'approved'
       AND a.applicability = 'required'
       AND v_date BETWEEN a.effective_start_date AND a.effective_end_date;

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

REVOKE ALL ON FUNCTION public.invoice_petroleum_calculation_is_current(UUID) FROM PUBLIC, anon, authenticated;
