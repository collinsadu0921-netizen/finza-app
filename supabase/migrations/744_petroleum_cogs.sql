-- 744_petroleum_cogs.sql
-- Petroleum Finance Stage 03: financial COGS and inventory release.
--
-- Financial inventory remains anchored to posted Stage 01 Supplier Bill lines.
-- Stage 02 sales movements are operational evidence. This migration adds an
-- explicit, approved weighted-average costing policy, COGS drafts, approval,
-- journal posting and auditable reversals. It never changes Supplier Bill
-- journals, revenue, VAT, levies or physical stock records.

-- ---------------------------------------------------------------------------
-- 1) Petroleum COGS account
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ensure_petroleum_cogs_accounts(p_business_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  IF p_business_id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_ACCOUNT_INVALID: business_id is required';
  END IF;

  IF auth.uid() IS NOT NULL
     AND NOT public.finza_user_can_access_business(p_business_id) THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_FORBIDDEN: no access to business %', p_business_id;
  END IF;

  PERFORM public.ensure_petroleum_inventory_accounts(p_business_id);

  INSERT INTO public.accounts (
    business_id, name, code, type, sub_type, description, is_system, is_postable
  )
  SELECT
    p_business_id,
    'Cost of Goods Sold - Petroleum',
    '5010',
    'expense',
    NULL,
    'Cost of confirmed petroleum sales released from 1460 Petroleum Inventory',
    TRUE,
    TRUE
  WHERE NOT EXISTS (
    SELECT 1 FROM public.accounts a
    WHERE a.business_id = p_business_id
      AND a.code = '5010'
      AND a.deleted_at IS NULL
  );
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_petroleum_cogs_accounts(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_petroleum_cogs_accounts(UUID) TO service_role;

DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT business_id FROM public.petroleum_tax_module_settings WHERE enabled = TRUE
  LOOP
    PERFORM public.ensure_petroleum_cogs_accounts(r.business_id);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 2) Explicit business-level costing policy
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_costing_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  method TEXT NOT NULL CHECK (method IN ('weighted_average')),
  version INTEGER NOT NULL CHECK (version >= 1),
  status TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('approved', 'retired')),
  effective_start_date DATE NOT NULL,
  effective_end_date DATE,
  notes TEXT,
  created_by UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_by UUID REFERENCES auth.users(id),
  approved_at TIMESTAMPTZ,
  retired_by UUID REFERENCES auth.users(id),
  retired_at TIMESTAMPTZ,
  CONSTRAINT petroleum_costing_policies_version_key UNIQUE (business_id, version),
  CONSTRAINT petroleum_costing_policies_dates_check CHECK (
    effective_end_date IS NULL OR effective_end_date >= effective_start_date
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS petroleum_costing_policies_one_approved_idx
  ON public.petroleum_costing_policies (business_id)
  WHERE status = 'approved';

COMMENT ON TABLE public.petroleum_costing_policies IS
  'Explicit, auditable business-level petroleum inventory costing method. Weighted-average is the only method in Stage 03.';

ALTER TABLE public.petroleum_costing_policies ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Petroleum costing policy readers" ON public.petroleum_costing_policies;
CREATE POLICY "Petroleum costing policy readers"
  ON public.petroleum_costing_policies
  FOR SELECT
  USING (public.finza_user_can_access_business(petroleum_costing_policies.business_id));

REVOKE ALL ON TABLE public.petroleum_costing_policies FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_costing_policies TO authenticated;
GRANT ALL ON TABLE public.petroleum_costing_policies TO service_role;

CREATE OR REPLACE FUNCTION public.set_petroleum_costing_policy(
  p_business_id UUID,
  p_actor_user_id UUID,
  p_effective_start_date DATE DEFAULT CURRENT_DATE,
  p_notes TEXT DEFAULT NULL
)
RETURNS TABLE (
  policy_id UUID,
  policy_version INTEGER,
  policy_method TEXT,
  policy_effective_start_date DATE,
  policy_status TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_role TEXT;
  v_version INTEGER;
  v_policy_id UUID;
BEGIN
  IF p_business_id IS NULL OR p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_POLICY_INVALID: business and actor are required';
  END IF;

  v_role := public.petroleum_policy_actor_role(p_business_id, p_actor_user_id);
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_FORBIDDEN: user cannot maintain the petroleum costing policy for this business';
  END IF;
  IF v_role = 'accountant' AND EXISTS (
    SELECT 1 FROM public.business_users bu
    WHERE bu.business_id = p_business_id
      AND bu.user_id = p_actor_user_id
      AND COALESCE(bu.accountant_readonly, FALSE) = TRUE
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_READONLY: read-only accountants cannot change the costing policy';
  END IF;
  IF p_effective_start_date IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_POLICY_DATE_REQUIRED: an effective start date is required';
  END IF;

  PERFORM public.ensure_petroleum_cogs_accounts(p_business_id);

  UPDATE public.petroleum_costing_policies
  SET status = 'retired',
      retired_by = p_actor_user_id,
      retired_at = NOW()
  WHERE business_id = p_business_id
    AND status = 'approved';

  SELECT COALESCE(MAX(version), 0) + 1 INTO v_version
  FROM public.petroleum_costing_policies
  WHERE business_id = p_business_id;

  INSERT INTO public.petroleum_costing_policies (
    business_id, method, version, status, effective_start_date, notes,
    created_by, approved_by, approved_at
  ) VALUES (
    p_business_id, 'weighted_average', v_version, 'approved', p_effective_start_date,
    NULLIF(BTRIM(COALESCE(p_notes, '')), ''),
    p_actor_user_id, p_actor_user_id, NOW()
  ) RETURNING id INTO v_policy_id;

  RETURN QUERY SELECT v_policy_id, v_version, 'weighted_average'::TEXT,
    p_effective_start_date, 'approved'::TEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.set_petroleum_costing_policy(UUID, UUID, DATE, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_petroleum_costing_policy(UUID, UUID, DATE, TEXT)
  TO service_role;

COMMENT ON FUNCTION public.set_petroleum_costing_policy(UUID, UUID, DATE, TEXT) IS
  'Records an explicit approved weighted-average petroleum costing policy. Retires the previous approved policy and preserves history.';

-- ---------------------------------------------------------------------------
-- 3) COGS postings and audit events
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_cogs_postings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES public.petroleum_products(id),
  sale_movement_id UUID NOT NULL REFERENCES public.petroleum_fuel_movements(id),
  costing_policy_id UUID NOT NULL REFERENCES public.petroleum_costing_policies(id),
  quantity NUMERIC(18,6) NOT NULL CHECK (quantity > 0),
  billed_quantity NUMERIC(18,6) NOT NULL CHECK (billed_quantity > 0),
  purchased_cost NUMERIC(18,2) NOT NULL CHECK (purchased_cost >= 0),
  unit_cost NUMERIC(18,6) NOT NULL CHECK (unit_cost >= 0),
  cogs_amount NUMERIC(18,2) NOT NULL CHECK (cogs_amount > 0),
  cogs_account_id UUID NOT NULL REFERENCES public.accounts(id),
  inventory_account_id UUID NOT NULL REFERENCES public.accounts(id),
  status TEXT NOT NULL DEFAULT 'pending_approval'
    CHECK (status IN ('pending_approval', 'posted', 'reversed', 'rejected')),
  journal_entry_id UUID REFERENCES public.journal_entries(id),
  reversal_journal_entry_id UUID REFERENCES public.journal_entries(id),
  period_id UUID REFERENCES public.accounting_periods(id),
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(evidence) = 'object'),
  approved_by UUID REFERENCES auth.users(id),
  approved_at TIMESTAMPTZ,
  posted_by UUID REFERENCES auth.users(id),
  posted_at TIMESTAMPTZ,
  reversed_by UUID REFERENCES auth.users(id),
  reversed_at TIMESTAMPTZ,
  reversal_reason TEXT,
  created_by UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS petroleum_cogs_postings_active_sale_idx
  ON public.petroleum_cogs_postings (sale_movement_id)
  WHERE status IN ('pending_approval', 'posted');

COMMENT ON TABLE public.petroleum_cogs_postings IS
  'Stage 03 petroleum COGS evidence: one active posting per approved sale movement, linked to the posted COGS journal and the original evidence.';

ALTER TABLE public.petroleum_cogs_postings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Petroleum COGS posting readers" ON public.petroleum_cogs_postings;
CREATE POLICY "Petroleum COGS posting readers"
  ON public.petroleum_cogs_postings
  FOR SELECT
  USING (public.finza_user_can_access_business(petroleum_cogs_postings.business_id));

REVOKE ALL ON TABLE public.petroleum_cogs_postings FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_cogs_postings TO authenticated;
GRANT ALL ON TABLE public.petroleum_cogs_postings TO service_role;

CREATE TABLE IF NOT EXISTS public.petroleum_cogs_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  posting_id UUID NOT NULL REFERENCES public.petroleum_cogs_postings(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('draft_created', 'posted', 'reversed')),
  actor_user_id UUID REFERENCES auth.users(id),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS petroleum_cogs_events_posting_idx
  ON public.petroleum_cogs_events (posting_id, created_at DESC);

COMMENT ON TABLE public.petroleum_cogs_events IS
  'Append-only audit trail for petroleum COGS draft, posting and reversal actions.';

ALTER TABLE public.petroleum_cogs_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Petroleum COGS event readers" ON public.petroleum_cogs_events;
CREATE POLICY "Petroleum COGS event readers"
  ON public.petroleum_cogs_events
  FOR SELECT
  USING (public.finza_user_can_access_business(petroleum_cogs_events.business_id));

REVOKE ALL ON TABLE public.petroleum_cogs_events FROM anon, authenticated;
GRANT SELECT ON TABLE public.petroleum_cogs_events TO authenticated;
GRANT ALL ON TABLE public.petroleum_cogs_events TO service_role;
-- ---------------------------------------------------------------------------
-- 4) Preview and summary (read-only, service-role API)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.petroleum_cogs_preview(p_business_id UUID)
RETURNS TABLE (
  sale_movement_id UUID,
  external_movement_id TEXT,
  business_date DATE,
  product_id UUID,
  product_code TEXT,
  product_name TEXT,
  sale_quantity NUMERIC,
  sale_status TEXT,
  sales_batch_reference TEXT,
  source_reference TEXT,
  received_at TIMESTAMPTZ,
  policy_id UUID,
  policy_version INTEGER,
  policy_method TEXT,
  billed_quantity NUMERIC,
  purchased_cost NUMERIC,
  active_received_quantity NUMERIC,
  prior_cogs_quantity NUMERIC,
  prior_cogs_value NUMERIC,
  weighted_average_unit_cost NUMERIC,
  calculated_cogs NUMERIC,
  eligible BOOLEAN,
  ineligible_reason TEXT,
  posting_id UUID,
  posting_status TEXT,
  posting_cogs_amount NUMERIC,
  posting_journal_entry_id UUID,
  posting_reversal_journal_entry_id UUID
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_sale RECORD;
  v_policy RECORD;
  v_posting RECORD;
  v_billed_qty NUMERIC := 0;
  v_purchased_cost NUMERIC := 0;
  v_received_qty NUMERIC := 0;
  v_prior_qty NUMERIC := 0;
  v_prior_value NUMERIC := 0;
  v_unit_cost NUMERIC := 0;
  v_cogs NUMERIC := 0;
  v_eligible BOOLEAN := TRUE;
  v_reason TEXT := NULL;
BEGIN
  IF p_business_id IS NULL THEN
    RETURN;
  END IF;

  FOR v_sale IN
    SELECT m.id, m.external_movement_id, m.business_date, m.product_id,
           m.quantity, m.status, m.sales_batch_reference, m.source_reference,
           m.received_at, p.code AS product_code, p.name AS product_name
    FROM public.petroleum_fuel_movements m
    JOIN public.petroleum_products p ON p.id = m.product_id
    WHERE m.business_id = p_business_id
      AND m.movement_type = 'sale'
    ORDER BY m.business_date DESC, m.received_at DESC
  LOOP
    SELECT cp.* INTO v_policy
    FROM public.petroleum_costing_policies cp
    WHERE cp.business_id = p_business_id
      AND cp.status = 'approved'
      AND cp.method = 'weighted_average'
      AND cp.effective_start_date <= v_sale.business_date
      AND (cp.effective_end_date IS NULL OR cp.effective_end_date >= v_sale.business_date)
    ORDER BY cp.version DESC
    LIMIT 1;

    SELECT COALESCE(SUM(r.acquisition_cost), 0), COALESCE(SUM(bi.qty), 0)
    INTO v_purchased_cost, v_billed_qty
    FROM public.petroleum_inventory_receipts r
    JOIN public.bills b ON b.id = r.bill_id
    JOIN public.bill_items bi ON bi.id = r.bill_item_id
    WHERE r.business_id = p_business_id
      AND r.product_id = v_sale.product_id
      AND r.status = 'posted'
      AND b.deleted_at IS NULL
      AND b.issue_date <= v_sale.business_date
      AND (bi.petroleum_unit IS NULL OR bi.petroleum_unit = 'litres')
      AND bi.qty > 0;

    SELECT COALESCE(SUM(m.quantity), 0) INTO v_received_qty
    FROM public.petroleum_fuel_movements m
    WHERE m.business_id = p_business_id
      AND m.product_id = v_sale.product_id
      AND m.movement_type IN ('receipt', 'correction')
      AND m.status = 'matched';

    SELECT cp.* INTO v_posting
    FROM public.petroleum_cogs_postings cp
    WHERE cp.sale_movement_id = v_sale.id
    ORDER BY cp.created_at DESC
    LIMIT 1;

    SELECT COALESCE(SUM(cp.quantity), 0), COALESCE(SUM(cp.cogs_amount), 0)
    INTO v_prior_qty, v_prior_value
    FROM public.petroleum_cogs_postings cp
    WHERE cp.business_id = p_business_id
      AND cp.product_id = v_sale.product_id
      AND cp.status IN ('posted', 'pending_approval')
      AND cp.id IS DISTINCT FROM v_posting.id;

    IF v_billed_qty > 0 THEN
      v_unit_cost := ROUND(v_purchased_cost / v_billed_qty, 6);
      v_cogs := ROUND(v_sale.quantity * v_unit_cost, 2);
    ELSE
      v_unit_cost := 0;
      v_cogs := 0;
    END IF;

    v_eligible := TRUE;
    v_reason := NULL;

    IF v_sale.status <> 'recorded' THEN
      v_eligible := FALSE;
      v_reason := 'SALE_NOT_ACTIVE';
    ELSIF v_policy.id IS NULL THEN
      v_eligible := FALSE;
      v_reason := 'COSTING_POLICY_REQUIRED';
    ELSIF v_billed_qty <= 0 THEN
      v_eligible := FALSE;
      v_reason := 'COST_BASIS_MISSING';
    ELSIF v_posting.id IS NOT NULL AND v_posting.status = 'posted' THEN
      v_eligible := FALSE;
      v_reason := 'ALREADY_POSTED';
    ELSIF v_posting.id IS NOT NULL AND v_posting.status = 'pending_approval' THEN
      v_eligible := FALSE;
      v_reason := 'PENDING_APPROVAL';
    ELSIF v_prior_qty + v_sale.quantity > v_received_qty THEN
      v_eligible := FALSE;
      v_reason := 'INSUFFICIENT_RECEIVED';
    ELSIF v_prior_value + v_cogs > v_purchased_cost THEN
      v_eligible := FALSE;
      v_reason := 'INSUFFICIENT_INVENTORY';
    END IF;

    sale_movement_id := v_sale.id;
    external_movement_id := v_sale.external_movement_id;
    business_date := v_sale.business_date;
    product_id := v_sale.product_id;
    product_code := v_sale.product_code;
    product_name := v_sale.product_name;
    sale_quantity := v_sale.quantity;
    sale_status := v_sale.status;
    sales_batch_reference := v_sale.sales_batch_reference;
    source_reference := v_sale.source_reference;
    received_at := v_sale.received_at;
    policy_id := v_policy.id;
    policy_version := v_policy.version;
    policy_method := v_policy.method;
    billed_quantity := v_billed_qty;
    purchased_cost := v_purchased_cost;
    active_received_quantity := v_received_qty;
    prior_cogs_quantity := v_prior_qty;
    prior_cogs_value := v_prior_value;
    weighted_average_unit_cost := v_unit_cost;
    calculated_cogs := v_cogs;
    eligible := v_eligible;
    ineligible_reason := v_reason;
    posting_id := v_posting.id;
    posting_status := v_posting.status;
    posting_cogs_amount := v_posting.cogs_amount;
    posting_journal_entry_id := v_posting.journal_entry_id;
    posting_reversal_journal_entry_id := v_posting.reversal_journal_entry_id;
    RETURN NEXT;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.petroleum_cogs_preview(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.petroleum_cogs_preview(UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.petroleum_cogs_summary(p_business_id UUID)
RETURNS TABLE (
  purchased_cost NUMERIC,
  billed_quantity NUMERIC,
  active_received_quantity NUMERIC,
  received_cost NUMERIC,
  cogs_posted_quantity NUMERIC,
  cogs_posted_value NUMERIC,
  in_transit_cost NUMERIC,
  inventory_balance NUMERIC,
  cogs_account_balance NUMERIC
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_purchased_cost NUMERIC := 0;
  v_billed_qty NUMERIC := 0;
  v_received_qty NUMERIC := 0;
  v_received_cost NUMERIC := 0;
  v_cogs_qty NUMERIC := 0;
  v_cogs_value NUMERIC := 0;
  v_inventory_balance NUMERIC := 0;
  v_cogs_balance NUMERIC := 0;
BEGIN
  SELECT COALESCE(SUM(r.acquisition_cost), 0), COALESCE(SUM(bi.qty), 0)
  INTO v_purchased_cost, v_billed_qty
  FROM public.petroleum_inventory_receipts r
  JOIN public.bills b ON b.id = r.bill_id
  JOIN public.bill_items bi ON bi.id = r.bill_item_id
  WHERE r.business_id = p_business_id
    AND r.status = 'posted'
    AND b.deleted_at IS NULL
    AND (bi.petroleum_unit IS NULL OR bi.petroleum_unit = 'litres')
    AND bi.qty > 0;

  SELECT COALESCE(SUM(m.quantity), 0) INTO v_received_qty
  FROM public.petroleum_fuel_movements m
  WHERE m.business_id = p_business_id
    AND m.movement_type IN ('receipt', 'correction')
    AND m.status = 'matched';

  IF v_billed_qty > 0 THEN
    v_received_cost := ROUND(v_purchased_cost * v_received_qty / v_billed_qty, 2);
  END IF;

  SELECT COALESCE(SUM(cp.quantity), 0), COALESCE(SUM(cp.cogs_amount), 0)
  INTO v_cogs_qty, v_cogs_value
  FROM public.petroleum_cogs_postings cp
  WHERE cp.business_id = p_business_id
    AND cp.status = 'posted';

  SELECT COALESCE(SUM(l.debit - l.credit), 0) INTO v_inventory_balance
  FROM public.journal_entry_lines l
  JOIN public.journal_entries je ON je.id = l.journal_entry_id
  JOIN public.accounts a ON a.id = l.account_id
  WHERE je.business_id = p_business_id
    AND a.code = '1460';

  SELECT COALESCE(SUM(l.debit - l.credit), 0) INTO v_cogs_balance
  FROM public.journal_entry_lines l
  JOIN public.journal_entries je ON je.id = l.journal_entry_id
  JOIN public.accounts a ON a.id = l.account_id
  WHERE je.business_id = p_business_id
    AND a.code = '5010';

  purchased_cost := v_purchased_cost;
  billed_quantity := v_billed_qty;
  active_received_quantity := v_received_qty;
  received_cost := v_received_cost;
  cogs_posted_quantity := v_cogs_qty;
  cogs_posted_value := v_cogs_value;
  in_transit_cost := GREATEST(v_purchased_cost - v_received_cost, 0);
  inventory_balance := v_inventory_balance;
  cogs_account_balance := v_cogs_balance;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.petroleum_cogs_summary(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.petroleum_cogs_summary(UUID) TO service_role;
-- ---------------------------------------------------------------------------
-- 5) COGS draft, approval/posting and reversal
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_petroleum_cogs_draft(
  p_business_id UUID,
  p_sale_movement_id UUID,
  p_actor_user_id UUID
)
RETURNS TABLE (
  posting_id UUID,
  posting_status TEXT,
  posting_cogs_amount NUMERIC,
  posting_journal_entry_id UUID,
  already_exists BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_role TEXT;
  v_sale public.petroleum_fuel_movements%ROWTYPE;
  v_policy public.petroleum_costing_policies%ROWTYPE;
  v_existing public.petroleum_cogs_postings%ROWTYPE;
  v_billed_qty NUMERIC := 0;
  v_purchased_cost NUMERIC := 0;
  v_received_qty NUMERIC := 0;
  v_prior_qty NUMERIC := 0;
  v_prior_value NUMERIC := 0;
  v_unit_cost NUMERIC := 0;
  v_cogs NUMERIC := 0;
  v_cogs_account UUID;
  v_inventory_account UUID;
  v_posting_id UUID;
  v_evidence JSONB;
  v_duplicate BOOLEAN := FALSE;
BEGIN
  IF p_business_id IS NULL OR p_sale_movement_id IS NULL OR p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_INVALID: business, sale movement and actor are required';
  END IF;

  v_role := public.petroleum_policy_actor_role(p_business_id, p_actor_user_id);
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_FORBIDDEN: user cannot create petroleum COGS for this business';
  END IF;
  IF v_role = 'accountant' AND EXISTS (
    SELECT 1 FROM public.business_users bu
    WHERE bu.business_id = p_business_id
      AND bu.user_id = p_actor_user_id
      AND COALESCE(bu.accountant_readonly, FALSE) = TRUE
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_READONLY: read-only accountants cannot create petroleum COGS';
  END IF;

  SELECT * INTO v_sale
  FROM public.petroleum_fuel_movements m
  WHERE m.id = p_sale_movement_id
    AND m.business_id = p_business_id
  FOR UPDATE;

  IF v_sale.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_SALE_NOT_FOUND: sale movement not found for this business';
  END IF;
  IF v_sale.movement_type <> 'sale' OR v_sale.status <> 'recorded' THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_SALE_NOT_ACTIVE: only an active recorded sale can be costed';
  END IF;

  SELECT * INTO v_existing
  FROM public.petroleum_cogs_postings cp
  WHERE cp.sale_movement_id = p_sale_movement_id
    AND cp.status IN ('pending_approval', 'posted')
  ORDER BY cp.created_at DESC
  LIMIT 1;

  IF v_existing.id IS NOT NULL THEN
    RETURN QUERY SELECT v_existing.id, v_existing.status, v_existing.cogs_amount,
      v_existing.journal_entry_id, TRUE;
    RETURN;
  END IF;

  IF v_sale.sales_batch_reference IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.petroleum_cogs_postings cp
      JOIN public.petroleum_fuel_movements m ON m.id = cp.sale_movement_id
      WHERE cp.business_id = p_business_id
        AND cp.product_id = v_sale.product_id
        AND cp.status IN ('pending_approval', 'posted')
        AND cp.sale_movement_id <> v_sale.id
        AND m.sales_batch_reference = v_sale.sales_batch_reference
        AND m.quantity = v_sale.quantity
        AND m.business_date = v_sale.business_date
    ) INTO v_duplicate;
    IF v_duplicate THEN
      RAISE EXCEPTION 'PETROLEUM_COGS_DUPLICATE_SALE: a COGS posting already exists for the same sales batch, product and quantity';
    END IF;
  END IF;

  SELECT * INTO v_policy
  FROM public.petroleum_costing_policies cp
  WHERE cp.business_id = p_business_id
    AND cp.status = 'approved'
    AND cp.method = 'weighted_average'
    AND cp.effective_start_date <= v_sale.business_date
    AND (cp.effective_end_date IS NULL OR cp.effective_end_date >= v_sale.business_date)
  ORDER BY cp.version DESC
  LIMIT 1;

  IF v_policy.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_POLICY_REQUIRED: an approved weighted-average costing policy is required for this business and sale date';
  END IF;

  SELECT COALESCE(SUM(r.acquisition_cost), 0), COALESCE(SUM(bi.qty), 0)
  INTO v_purchased_cost, v_billed_qty
  FROM public.petroleum_inventory_receipts r
  JOIN public.bills b ON b.id = r.bill_id
  JOIN public.bill_items bi ON bi.id = r.bill_item_id
  WHERE r.business_id = p_business_id
    AND r.product_id = v_sale.product_id
    AND r.status = 'posted'
    AND b.deleted_at IS NULL
    AND b.issue_date <= v_sale.business_date
    AND (bi.petroleum_unit IS NULL OR bi.petroleum_unit = 'litres')
    AND bi.qty > 0;

  IF v_billed_qty <= 0 OR v_purchased_cost <= 0 THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_COST_BASIS_MISSING: no posted petroleum purchase cost exists for this product and sale date';
  END IF;

  SELECT COALESCE(SUM(m.quantity), 0) INTO v_received_qty
  FROM public.petroleum_fuel_movements m
  WHERE m.business_id = p_business_id
    AND m.product_id = v_sale.product_id
    AND m.movement_type IN ('receipt', 'correction')
    AND m.status = 'matched';

  SELECT COALESCE(SUM(cp.quantity), 0), COALESCE(SUM(cp.cogs_amount), 0)
  INTO v_prior_qty, v_prior_value
  FROM public.petroleum_cogs_postings cp
  WHERE cp.business_id = p_business_id
    AND cp.product_id = v_sale.product_id
    AND cp.status IN ('posted', 'pending_approval');

  v_unit_cost := ROUND(v_purchased_cost / v_billed_qty, 6);
  v_cogs := ROUND(v_sale.quantity * v_unit_cost, 2);

  IF v_prior_qty + v_sale.quantity > v_received_qty THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_INSUFFICIENT_RECEIVED: sale % needs % L but only % L are confirmed received',
      v_sale.external_movement_id, v_sale.quantity, v_received_qty;
  END IF;
  IF v_cogs <= 0 THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_AMOUNT_INVALID: calculated COGS must be positive';
  END IF;
  IF v_prior_value + v_cogs > v_purchased_cost THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_INSUFFICIENT_INVENTORY: sale % needs % value but only % value remains',
      v_sale.external_movement_id, v_cogs, GREATEST(v_purchased_cost - v_prior_value, 0);
  END IF;

  PERFORM public.ensure_petroleum_cogs_accounts(p_business_id);
  SELECT id INTO v_cogs_account FROM public.accounts
   WHERE business_id = p_business_id AND code = '5010' AND deleted_at IS NULL;
  SELECT id INTO v_inventory_account FROM public.accounts
   WHERE business_id = p_business_id AND code = '1460' AND deleted_at IS NULL;
  IF v_cogs_account IS NULL OR v_inventory_account IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_ACCOUNT_MISSING: accounts 5010 and 1460 are required';
  END IF;

  v_evidence := jsonb_build_object(
    'sale_movement_id', v_sale.id,
    'sale_external_movement_id', v_sale.external_movement_id,
    'sale_business_date', v_sale.business_date,
    'sale_quantity', v_sale.quantity,
    'sales_batch_reference', v_sale.sales_batch_reference,
    'source_reference', v_sale.source_reference,
    'product_id', v_sale.product_id,
    'product_code', v_sale.omc_product_code,
    'costing_policy_id', v_policy.id,
    'costing_policy_version', v_policy.version,
    'costing_method', v_policy.method,
    'billed_quantity', v_billed_qty,
    'purchased_cost', v_purchased_cost,
    'weighted_average_unit_cost', v_unit_cost,
    'active_received_quantity', v_received_qty,
    'prior_cogs_quantity', v_prior_qty,
    'prior_cogs_value', v_prior_value,
    'calculated_cogs', v_cogs,
    'cost_basis_receipts', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'inventory_receipt_id', r.id,
        'bill_id', b.id,
        'bill_number', b.bill_number,
        'bill_item_id', bi.id,
        'billed_quantity', bi.qty,
        'acquisition_cost', r.acquisition_cost
      ) ORDER BY r.posted_at), '[]'::jsonb)
      FROM public.petroleum_inventory_receipts r
      JOIN public.bills b ON b.id = r.bill_id
      JOIN public.bill_items bi ON bi.id = r.bill_item_id
      WHERE r.business_id = p_business_id
        AND r.product_id = v_sale.product_id
        AND r.status = 'posted'
        AND b.deleted_at IS NULL
        AND b.issue_date <= v_sale.business_date
        AND (bi.petroleum_unit IS NULL OR bi.petroleum_unit = 'litres')
        AND bi.qty > 0
    )
  );

  INSERT INTO public.petroleum_cogs_postings (
    business_id, product_id, sale_movement_id, costing_policy_id,
    quantity, billed_quantity, purchased_cost, unit_cost, cogs_amount,
    cogs_account_id, inventory_account_id, status, evidence, created_by
  ) VALUES (
    p_business_id, v_sale.product_id, v_sale.id, v_policy.id,
    v_sale.quantity, v_billed_qty, v_purchased_cost, v_unit_cost, v_cogs,
    v_cogs_account, v_inventory_account, 'pending_approval', v_evidence, p_actor_user_id
  ) RETURNING id INTO v_posting_id;

  INSERT INTO public.petroleum_cogs_events (business_id, posting_id, action, actor_user_id, details)
  VALUES (p_business_id, v_posting_id, 'draft_created', p_actor_user_id, v_evidence);

  RETURN QUERY SELECT v_posting_id, 'pending_approval'::TEXT, v_cogs, NULL::UUID, FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.create_petroleum_cogs_draft(UUID, UUID, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_petroleum_cogs_draft(UUID, UUID, UUID)
  TO service_role;
CREATE OR REPLACE FUNCTION public.approve_and_post_petroleum_cogs(
  p_posting_id UUID,
  p_actor_user_id UUID
)
RETURNS TABLE (
  posting_id UUID,
  posting_status TEXT,
  posting_journal_entry_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_role TEXT;
  v_posting public.petroleum_cogs_postings%ROWTYPE;
  v_sale public.petroleum_fuel_movements%ROWTYPE;
  v_policy public.petroleum_costing_policies%ROWTYPE;
  v_product public.petroleum_products%ROWTYPE;
  v_billed_qty NUMERIC := 0;
  v_purchased_cost NUMERIC := 0;
  v_received_qty NUMERIC := 0;
  v_prior_qty NUMERIC := 0;
  v_prior_value NUMERIC := 0;
  v_journal_id UUID;
  v_lines JSONB;
  v_description TEXT;
BEGIN
  IF p_posting_id IS NULL OR p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_INVALID: posting and actor are required';
  END IF;

  SELECT * INTO v_posting
  FROM public.petroleum_cogs_postings cp
  WHERE cp.id = p_posting_id
  FOR UPDATE;

  IF v_posting.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_POSTING_NOT_FOUND: COGS posting not found';
  END IF;

  v_role := public.petroleum_policy_actor_role(v_posting.business_id, p_actor_user_id);
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_FORBIDDEN: user cannot approve petroleum COGS for this business';
  END IF;
  IF v_role = 'accountant' AND EXISTS (
    SELECT 1 FROM public.business_users bu
    WHERE bu.business_id = v_posting.business_id
      AND bu.user_id = p_actor_user_id
      AND COALESCE(bu.accountant_readonly, FALSE) = TRUE
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_READONLY: read-only accountants cannot approve petroleum COGS';
  END IF;

  IF v_posting.status = 'posted' THEN
    RETURN QUERY SELECT v_posting.id, v_posting.status, v_posting.journal_entry_id;
    RETURN;
  END IF;
  IF v_posting.status <> 'pending_approval' THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_NOT_PENDING: only a pending COGS draft can be approved and posted';
  END IF;

  SELECT * INTO v_sale
  FROM public.petroleum_fuel_movements m
  WHERE m.id = v_posting.sale_movement_id
    AND m.business_id = v_posting.business_id
  FOR UPDATE;

  IF v_sale.id IS NULL OR v_sale.movement_type <> 'sale' OR v_sale.status <> 'recorded' THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_SALE_NOT_ACTIVE: the sale is no longer active';
  END IF;

  SELECT * INTO v_policy
  FROM public.petroleum_costing_policies cp
  WHERE cp.id = v_posting.costing_policy_id
    AND cp.status = 'approved'
    AND cp.effective_start_date <= v_sale.business_date
    AND (cp.effective_end_date IS NULL OR cp.effective_end_date >= v_sale.business_date);

  IF v_policy.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_POLICY_REQUIRED: the approved costing policy is no longer effective';
  END IF;

  SELECT COALESCE(SUM(r.acquisition_cost), 0), COALESCE(SUM(bi.qty), 0)
  INTO v_purchased_cost, v_billed_qty
  FROM public.petroleum_inventory_receipts r
  JOIN public.bills b ON b.id = r.bill_id
  JOIN public.bill_items bi ON bi.id = r.bill_item_id
  WHERE r.business_id = v_posting.business_id
    AND r.product_id = v_posting.product_id
    AND r.status = 'posted'
    AND b.deleted_at IS NULL
    AND b.issue_date <= v_sale.business_date
    AND (bi.petroleum_unit IS NULL OR bi.petroleum_unit = 'litres')
    AND bi.qty > 0;

  IF v_billed_qty <= 0 OR v_purchased_cost <= 0 THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_COST_BASIS_MISSING: no posted purchase cost remains for this product and sale date';
  END IF;

  SELECT COALESCE(SUM(m.quantity), 0) INTO v_received_qty
  FROM public.petroleum_fuel_movements m
  WHERE m.business_id = v_posting.business_id
    AND m.product_id = v_posting.product_id
    AND m.movement_type IN ('receipt', 'correction')
    AND m.status = 'matched';

  SELECT COALESCE(SUM(cp.quantity), 0), COALESCE(SUM(cp.cogs_amount), 0)
  INTO v_prior_qty, v_prior_value
  FROM public.petroleum_cogs_postings cp
  WHERE cp.business_id = v_posting.business_id
    AND cp.product_id = v_posting.product_id
    AND cp.status IN ('posted', 'pending_approval')
    AND cp.id <> v_posting.id;

  IF v_prior_qty + v_posting.quantity > v_received_qty THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_INSUFFICIENT_RECEIVED: only % L are confirmed received; % L are already allocated or requested',
      v_received_qty, v_prior_qty + v_posting.quantity;
  END IF;
  IF v_prior_value + v_posting.cogs_amount > v_purchased_cost THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_INSUFFICIENT_INVENTORY: only % value remains for this product',
      GREATEST(v_purchased_cost - v_prior_value, 0);
  END IF;

  SELECT * INTO v_product FROM public.petroleum_products WHERE id = v_posting.product_id;
  v_description := 'Petroleum COGS - ' || COALESCE(v_product.code, 'fuel') || ' - sale ' || v_sale.external_movement_id;
  v_lines := jsonb_build_array(
    jsonb_build_object(
      'account_id', v_posting.cogs_account_id,
      'debit', v_posting.cogs_amount,
      'description', 'Petroleum COGS - ' || COALESCE(v_product.code, 'fuel')
    ),
    jsonb_build_object(
      'account_id', v_posting.inventory_account_id,
      'credit', v_posting.cogs_amount,
      'description', 'Petroleum inventory release - ' || COALESCE(v_product.code, 'fuel')
    )
  );

  SELECT public.post_journal_entry(
    v_posting.business_id,
    v_sale.business_date,
    v_description,
    'petroleum_cogs',
    v_posting.id,
    v_lines,
    FALSE,
    NULL,
    NULL,
    p_actor_user_id,
    'petroleum_cogs',
    NULL,
    NULL,
    NULL,
    'system',
    FALSE,
    NULL
  ) INTO v_journal_id;

  UPDATE public.petroleum_cogs_postings
  SET status = 'posted',
      journal_entry_id = v_journal_id,
      period_id = (SELECT period_id FROM public.journal_entries WHERE id = v_journal_id),
      approved_by = p_actor_user_id,
      approved_at = NOW(),
      posted_by = p_actor_user_id,
      posted_at = NOW(),
      updated_at = NOW()
  WHERE id = v_posting.id;

  INSERT INTO public.petroleum_cogs_events (business_id, posting_id, action, actor_user_id, details)
  VALUES (
    v_posting.business_id,
    v_posting.id,
    'posted',
    p_actor_user_id,
    jsonb_build_object(
      'journal_entry_id', v_journal_id,
      'cogs_amount', v_posting.cogs_amount,
      'quantity', v_posting.quantity,
      'unit_cost', v_posting.unit_cost,
      'costing_policy_id', v_posting.costing_policy_id
    )
  );

  RETURN QUERY SELECT v_posting.id, 'posted'::TEXT, v_journal_id;
END;
$$;

REVOKE ALL ON FUNCTION public.approve_and_post_petroleum_cogs(UUID, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.approve_and_post_petroleum_cogs(UUID, UUID)
  TO service_role;

CREATE OR REPLACE FUNCTION public.reverse_petroleum_cogs_posting(
  p_posting_id UUID,
  p_actor_user_id UUID,
  p_reversal_date DATE,
  p_reason TEXT
)
RETURNS TABLE (
  posting_id UUID,
  posting_status TEXT,
  reversal_journal_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_role TEXT;
  v_posting public.petroleum_cogs_postings%ROWTYPE;
  v_product public.petroleum_products%ROWTYPE;
  v_journal_id UUID;
  v_lines JSONB;
  v_description TEXT;
BEGIN
  IF p_posting_id IS NULL OR p_actor_user_id IS NULL OR p_reversal_date IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_REVERSAL_INVALID: posting, actor and reversal date are required';
  END IF;
  IF p_reason IS NULL OR length(BTRIM(p_reason)) < 10 OR length(BTRIM(p_reason)) > 500 THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_REVERSAL_INVALID: reversal reason must be 10-500 characters';
  END IF;

  SELECT * INTO v_posting
  FROM public.petroleum_cogs_postings cp
  WHERE cp.id = p_posting_id
  FOR UPDATE;

  IF v_posting.id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_POSTING_NOT_FOUND: COGS posting not found';
  END IF;

  v_role := public.petroleum_policy_actor_role(v_posting.business_id, p_actor_user_id);
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_FORBIDDEN: user cannot reverse petroleum COGS for this business';
  END IF;
  IF v_role = 'accountant' AND EXISTS (
    SELECT 1 FROM public.business_users bu
    WHERE bu.business_id = v_posting.business_id
      AND bu.user_id = p_actor_user_id
      AND COALESCE(bu.accountant_readonly, FALSE) = TRUE
  ) THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_READONLY: read-only accountants cannot reverse petroleum COGS';
  END IF;

  IF v_posting.status = 'reversed' THEN
    RETURN QUERY SELECT v_posting.id, v_posting.status, v_posting.reversal_journal_entry_id;
    RETURN;
  END IF;
  IF v_posting.status <> 'posted' OR v_posting.journal_entry_id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_COGS_NOT_POSTED: only a posted COGS journal can be reversed';
  END IF;

  SELECT * INTO v_product FROM public.petroleum_products WHERE id = v_posting.product_id;
  v_description := 'Petroleum COGS reversal - ' || COALESCE(v_product.code, 'fuel') || ' - posting ' || v_posting.id;
  v_lines := jsonb_build_array(
    jsonb_build_object(
      'account_id', v_posting.inventory_account_id,
      'debit', v_posting.cogs_amount,
      'description', 'Petroleum inventory restored - ' || COALESCE(v_product.code, 'fuel')
    ),
    jsonb_build_object(
      'account_id', v_posting.cogs_account_id,
      'credit', v_posting.cogs_amount,
      'description', 'Petroleum COGS reversed - ' || COALESCE(v_product.code, 'fuel')
    )
  );

  SELECT public.post_journal_entry(
    v_posting.business_id,
    p_reversal_date,
    v_description,
    'reversal',
    v_posting.journal_entry_id,
    v_lines,
    FALSE,
    NULL,
    NULL,
    p_actor_user_id,
    'petroleum_cogs_reversal',
    NULL,
    NULL,
    NULL,
    'system',
    FALSE,
    v_posting.journal_entry_id
  ) INTO v_journal_id;

  UPDATE public.petroleum_cogs_postings
  SET status = 'reversed',
      reversal_journal_entry_id = v_journal_id,
      reversed_by = p_actor_user_id,
      reversed_at = NOW(),
      reversal_reason = BTRIM(p_reason),
      updated_at = NOW()
  WHERE id = v_posting.id;

  INSERT INTO public.petroleum_cogs_events (business_id, posting_id, action, actor_user_id, details)
  VALUES (
    v_posting.business_id,
    v_posting.id,
    'reversed',
    p_actor_user_id,
    jsonb_build_object(
      'reversal_journal_entry_id', v_journal_id,
      'original_journal_entry_id', v_posting.journal_entry_id,
      'cogs_amount', v_posting.cogs_amount,
      'reversal_date', p_reversal_date,
      'reason', BTRIM(p_reason)
    )
  );

  RETURN QUERY SELECT v_posting.id, 'reversed'::TEXT, v_journal_id;
END;
$$;

REVOKE ALL ON FUNCTION public.reverse_petroleum_cogs_posting(UUID, UUID, DATE, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reverse_petroleum_cogs_posting(UUID, UUID, DATE, TEXT)
  TO service_role;
