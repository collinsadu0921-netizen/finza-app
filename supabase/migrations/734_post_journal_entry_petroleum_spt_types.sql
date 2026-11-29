-- 734_post_journal_entry_petroleum_spt_types.sql
-- Stage 14 Fix 05: allow the dedicated SPT postings to use revenue accounts
-- without colliding with the one-live-source-journal guard for the invoice or
-- credit note itself.
--
-- The function body is the authoritative 710 lineage with two additional
-- reference types:
--   invoice_petroleum_spt       -> issued invoice, SPT reclassification
--   credit_note_petroleum_spt   -> applied credit note, SPT reversal
--
-- No other posting behaviour changes.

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
  IF COALESCE(auth.role(), '') <> 'service_role'
     AND pg_trigger_depth() = 0 THEN
    IF COALESCE(auth.role(), '') = ''
       AND auth.uid() IS NULL
       AND session_user IN ('postgres', 'supabase_admin') THEN
      NULL;
    ELSE
      PERFORM public.finza_assert_direct_journal_write_authorized(p_business_id);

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
    ELSIF p_reference_type = 'invoice_petroleum_spt' THEN
      IF p_reference_id IS NULL THEN
        RAISE EXCEPTION 'SPT journal entries must reference an issued invoice (reference_id required).';
      END IF;
      SELECT status INTO invoice_status FROM invoices WHERE id = p_reference_id AND business_id = p_business_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'SPT journal entries must reference an issued invoice. Invoice not found: %', p_reference_id;
      END IF;
      IF invoice_status NOT IN ('sent', 'paid', 'partially_paid') THEN
        RAISE EXCEPTION 'SPT journal entries require an issued invoice. Invoice status: %', invoice_status;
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
    ELSIF p_reference_type = 'credit_note_petroleum_spt' THEN
      IF p_reference_id IS NULL THEN
        RAISE EXCEPTION 'SPT reversal journal entries must reference an applied credit note (reference_id required).';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM credit_notes
        WHERE id = p_reference_id
          AND business_id = p_business_id
          AND status = 'applied'
          AND deleted_at IS NULL
      ) THEN
        RAISE EXCEPTION 'SPT reversal journal lines must reference an applied credit note. Credit note not found or not applied: %', p_reference_id;
      END IF;
    ELSIF p_reference_type = 'reversal' THEN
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
      RAISE EXCEPTION 'Revenue journal lines are only allowed for invoice issuance (reference_type = invoice), SPT postings (invoice_petroleum_spt/credit_note_petroleum_spt), credit notes (reference_type = credit_note), reversals (reference_type = reversal), retail POS (reference_type = sale), or explicitly flagged revenue corrections (reference_type = adjustment/reconciliation, is_revenue_correction = true).';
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

REVOKE ALL ON FUNCTION public.post_journal_entry(uuid, date, text, text, uuid, jsonb, boolean, text, text, uuid, text, text, text, uuid, text, boolean, uuid) FROM PUBLIC, anon, authenticated;
