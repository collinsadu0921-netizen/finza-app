-- 741_petroleum_financial_inventory.sql
-- Stage 01: fuel financial inventory foundation.
--
-- Finza records the financial value of petroleum purchased for resale. It does
-- not record tanks, pumps, litres or physical stock: those remain in the
-- external OMC system. Acquisitions post Dr Petroleum Inventory (1460) /
-- Cr Accounts Payable, with recoverable levies moved to 1465 and non-recoverable
-- levies retained in inventory cost. Existing historical bills and journals are
-- not rewritten.

-- ---------------------------------------------------------------------------
-- 1) Business-scoped inventory and levy-receivable accounts
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ensure_petroleum_inventory_accounts(p_business_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  IF p_business_id IS NULL THEN
    RAISE EXCEPTION 'PETROLEUM_INVENTORY_ACCOUNT_INVALID: business_id is required';
  END IF;

  IF auth.uid() IS NOT NULL
     AND NOT public.finza_user_can_access_business(p_business_id) THEN
    RAISE EXCEPTION 'PETROLEUM_INVENTORY_FORBIDDEN: no access to business %', p_business_id;
  END IF;

  INSERT INTO public.accounts (
    business_id, name, code, type, description, is_system, is_postable, sub_type
  )
  SELECT v.business_id, v.name, v.code, v.type, v.description, TRUE, TRUE, v.sub_type
  FROM (VALUES
    (p_business_id, 'Petroleum Inventory', '1460', 'asset',
     'Fuel purchased for resale - financial value only; physical stock remains in the OMC system',
     'inventory'),
    (p_business_id, 'Petroleum Levy Receivable', '1465', 'asset',
     'Recoverable petroleum levies paid on purchases',
     'receivable')
  ) AS v(business_id, name, code, type, description, sub_type)
  WHERE NOT EXISTS (
    SELECT 1 FROM public.accounts a
    WHERE a.business_id = v.business_id
      AND a.code = v.code
      AND a.deleted_at IS NULL
  );
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_petroleum_inventory_accounts(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_petroleum_inventory_accounts(UUID) TO authenticated, service_role;

DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT business_id FROM public.petroleum_tax_module_settings WHERE enabled = TRUE
  LOOP
    PERFORM public.ensure_petroleum_inventory_accounts(r.business_id);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 2) Bill-line accounting evidence
-- ---------------------------------------------------------------------------
ALTER TABLE public.bill_items
  ADD COLUMN IF NOT EXISTS petroleum_inventory BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS petroleum_recoverable_levy_total NUMERIC(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS petroleum_non_recoverable_levy_total NUMERIC(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS petroleum_inventory_policy_snapshot JSONB;

ALTER TABLE public.bill_items
  DROP CONSTRAINT IF EXISTS bill_items_petroleum_inventory_check;
ALTER TABLE public.bill_items
  ADD CONSTRAINT bill_items_petroleum_inventory_check
  CHECK (
    petroleum_inventory = FALSE
    OR petroleum_product_id IS NOT NULL
  ) NOT VALID;

-- A petroleum purchase line must never be routed through service-material
-- inventory. Fuel is valued in 1460 only; service materials remain in 1450.
ALTER TABLE public.bill_items
  DROP CONSTRAINT IF EXISTS bill_items_petroleum_material_identity_check;
ALTER TABLE public.bill_items
  ADD CONSTRAINT bill_items_petroleum_material_identity_check
  CHECK (
    petroleum_product_id IS NULL
    OR material_id IS NULL
  ) NOT VALID;

COMMENT ON COLUMN public.bill_items.petroleum_inventory IS
  'True when the approved policy / user resale flag requires this petroleum purchase line to be capitalised to Petroleum Inventory (1460).';
COMMENT ON COLUMN public.bill_items.petroleum_recoverable_levy_total IS
  'Levy amount moved to Petroleum Levy Receivable (1465) instead of inventory cost.';
COMMENT ON COLUMN public.bill_items.petroleum_non_recoverable_levy_total IS
  'Levy amount retained in Petroleum Inventory cost because the approved policy classifies it as non-recoverable.';
COMMENT ON COLUMN public.bill_items.petroleum_inventory_policy_snapshot IS
  'Approved policy evidence used for the inventory/recoverability decision at save time.';

-- ---------------------------------------------------------------------------
-- 3) Financial inventory receipt evidence (no physical quantities)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.petroleum_inventory_receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  bill_id UUID NOT NULL REFERENCES public.bills(id) ON DELETE CASCADE,
  bill_item_id UUID NOT NULL REFERENCES public.bill_items(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES public.petroleum_products(id),
  product_code TEXT,
  inventory_account_id UUID NOT NULL REFERENCES public.accounts(id),
  levy_receivable_account_id UUID REFERENCES public.accounts(id),
  journal_entry_id UUID NOT NULL REFERENCES public.journal_entries(id),
  period_id UUID REFERENCES public.accounting_periods(id),
  acquisition_cost NUMERIC(18,2) NOT NULL CHECK (acquisition_cost >= 0),
  recoverable_levy_total NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (recoverable_levy_total >= 0),
  non_recoverable_levy_total NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (non_recoverable_levy_total >= 0),
  levy_components JSONB NOT NULL DEFAULT '[]'::jsonb,
  policy_snapshot JSONB,
  source_reference TEXT,
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  posted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT petroleum_inventory_receipts_bill_item_key UNIQUE (bill_item_id)
);

COMMENT ON TABLE public.petroleum_inventory_receipts IS
  'Financial evidence for petroleum purchased for resale. Links the Supplier Bill line, product, approved policy, inventory/levy accounts and posted journal. It intentionally stores no physical stock or quantity: the external OMC remains the stock system of record.';

CREATE INDEX IF NOT EXISTS petroleum_inventory_receipts_business_period_idx
  ON public.petroleum_inventory_receipts (business_id, period_id);
CREATE INDEX IF NOT EXISTS petroleum_inventory_receipts_bill_idx
  ON public.petroleum_inventory_receipts (bill_id);

ALTER TABLE public.petroleum_inventory_receipts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Petroleum inventory receipt readers" ON public.petroleum_inventory_receipts;
CREATE POLICY "Petroleum inventory receipt readers"
  ON public.petroleum_inventory_receipts
  FOR SELECT
  USING (public.finza_user_can_access_business(petroleum_inventory_receipts.business_id));

DROP POLICY IF EXISTS "Petroleum inventory receipt writers" ON public.petroleum_inventory_receipts;
CREATE POLICY "Petroleum inventory receipt writers"
  ON public.petroleum_inventory_receipts
  FOR INSERT
  WITH CHECK (
    public.finza_user_can_access_business(petroleum_inventory_receipts.business_id)
    AND EXISTS (
      SELECT 1 FROM public.bills b
      WHERE b.id = petroleum_inventory_receipts.bill_id
        AND b.business_id = petroleum_inventory_receipts.business_id
    )
    AND EXISTS (
      SELECT 1 FROM public.journal_entries je
      WHERE je.id = petroleum_inventory_receipts.journal_entry_id
        AND je.business_id = petroleum_inventory_receipts.business_id
    )
    AND EXISTS (
      SELECT 1 FROM public.accounts a
      WHERE a.id = petroleum_inventory_receipts.inventory_account_id
        AND a.business_id = petroleum_inventory_receipts.business_id
    )
  );

REVOKE ALL ON TABLE public.petroleum_inventory_receipts FROM anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.petroleum_inventory_receipts TO authenticated;
GRANT ALL ON TABLE public.petroleum_inventory_receipts TO service_role;

-- ---------------------------------------------------------------------------
-- 4) Inventory-aware Supplier Bill posting
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.post_bill_to_ledger_pkgb_body(p_bill_id uuid, p_entry_type text DEFAULT NULL::text, p_backfill_reason text DEFAULT NULL::text, p_backfill_actor text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
AS $function$
DECLARE
  bill_record              RECORD;
  business_id_val          UUID;
  ap_account_id            UUID;
  expense_account_id       UUID;
  landed_account_id        UUID;
  clearing_account_id      UUID;
  wht_account_id           UUID;
  journal_id               UUID;
  tax_lines_jsonb          JSONB;
  tax_line_item            JSONB;
  parsed_tax_lines         JSONB[] := ARRAY[]::JSONB[];
  journal_lines            JSONB;
  tax_account_id           UUID;
  tax_code                 TEXT;
  tax_amount               NUMERIC;
  tax_ledger_side          TEXT;
  tax_ledger_account_code  TEXT;
  ap_account_code          TEXT;
  tax_added_from_jsonb     NUMERIC := 0;
  v_nhil                   NUMERIC;
  v_getfund                NUMERIC;
  v_vat                    NUMERIC;
  v_covid                  NUMERIC;
  v_total_tax              NUMERIC;
  v_tax_parts_sum          NUMERIC;
  v_wht_applicable         BOOLEAN;
  v_wht_amount             NUMERIC;
  v_ap_credit              NUMERIC;
  v_bill_type              TEXT;
  v_landed_cost            NUMERIC;
  v_clearing_fee           NUMERIC;
  v_landed_account         TEXT;
  v_item                   RECORD;
  v_total_line_subtotal    NUMERIC;
  v_line_pre_tax           NUMERIC;
  v_cum_pre_tax            NUMERIC := 0;
  v_exempt_line_total      NUMERIC := 0;
  v_taxable_line_total     NUMERIC := 0;
  v_taxable_pre_tax        NUMERIC := 0;
  v_taxable_cum_pre_tax    NUMERIC := 0;
  v_prev_qty               NUMERIC;
  v_prev_cost              NUMERIC;
  v_new_qty                NUMERIC;
  v_new_avg_cost           NUMERIC;
  v_import_unit_cost       NUMERIC;
  v_apply_fx               BOOLEAN := FALSE;
  v_total_debit_lines      NUMERIC := 0;
  v_total_credit_lines     NUMERIC := 0;
  v_balance_delta          NUMERIC := 0;
  v_last_tax_debit_idx     INTEGER := NULL;
  v_last_expense_debit_idx INTEGER := NULL;
  v_candidate_idx          INTEGER := NULL;
  v_line_account_id        UUID;
  v_tax_account_ids        UUID[] := ARRAY[]::UUID[];
  v_tax_account_code       TEXT;
  v_line_json              JSONB;
  v_line_debit             NUMERIC;
  v_line_credit            NUMERIC;
  v_new_debit              NUMERIC;
  v_line_rec               RECORD;
  v_bill_json              JSONB;
  v_resolved_account_id    UUID;
  v_material_agg           JSONB := '{}'::jsonb;
  v_mat_debit_lines        JSONB := '[]'::jsonb;
  v_mat_track              JSONB;
  v_mat_key                TEXT;
  v_mat_prev               JSONB;
  v_mat_id                 UUID;
  v_agg_qty                NUMERIC;
  v_agg_value              NUMERIC;
  v_unit_cost              NUMERIC;
  v_has_material_lines     BOOLEAN := FALSE;
  v_1450_account_id        UUID;
  v_petroleum_inventory_account_id UUID;
  v_petroleum_levy_receivable_account_id UUID;
  v_inventory_cost         NUMERIC;
  v_recoverable_levy       NUMERIC;
  v_inventory_receipts     JSONB := '[]'::jsonb;
  v_sum_1450               NUMERIC := 0;
  v_sum_receipt_value      NUMERIC := 0;
  v_je_line_idx            INTEGER;
BEGIN
  -- Idempotent: existing bill JE → return without touching stock
  SELECT je.id INTO journal_id
  FROM public.journal_entries je
  WHERE je.reference_type = 'bill'
    AND je.reference_id = p_bill_id
  LIMIT 1;

  IF journal_id IS NOT NULL THEN
    RETURN journal_id;
  END IF;

  SELECT to_jsonb(b.*) INTO v_bill_json
  FROM public.bills b
  WHERE b.id = p_bill_id;

  IF v_bill_json IS NULL THEN
    RAISE EXCEPTION 'Bill not found: %', p_bill_id;
  END IF;

  IF (v_bill_json ? 'discount_amount')
     AND COALESCE((v_bill_json->>'discount_amount')::NUMERIC, 0) <> 0 THEN
    RAISE EXCEPTION
      'unsupported_bill_level_discount: bills.discount_amount is not supported; use line-level discount_amount on bill_items';
  END IF;

  SELECT
    b.business_id,
    b.total,
    b.subtotal,
    b.total_tax,
    b.nhil,
    b.getfund,
    b.vat,
    b.covid,
    b.bill_number,
    b.issue_date,
    b.tax_lines,
    COALESCE(b.wht_applicable, FALSE)            AS wht_applicable,
    COALESCE(b.wht_amount, 0)                   AS wht_amount,
    COALESCE(b.bill_type, 'standard')           AS bill_type,
    COALESCE(b.cif_value, 0)                   AS cif_value,
    COALESCE(b.import_duty_amount, 0)          AS import_duty_amount,
    COALESCE(b.ecowas_levy, 0)                 AS ecowas_levy,
    COALESCE(b.au_levy, 0)                     AS au_levy,
    COALESCE(b.exim_levy, 0)                   AS exim_levy,
    COALESCE(b.sil_levy, 0)                    AS sil_levy,
    COALESCE(b.examination_fee, 0)             AS examination_fee,
    COALESCE(b.clearing_agent_fee, 0)          AS clearing_agent_fee,
    COALESCE(b.landed_cost_account_code, '5200') AS landed_cost_account_code,
    b.material_id                              AS material_id,
    COALESCE(b.quantity, 1)                    AS quantity,
    b.currency_code                            AS currency_code,
    b.fx_rate                                  AS fx_rate,
    b.home_currency_total                      AS home_currency_total
  INTO bill_record
  FROM public.bills b
  WHERE b.id = p_bill_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bill not found: %', p_bill_id;
  END IF;

  v_apply_fx := COALESCE(bill_record.fx_rate, 0) > 0 AND bill_record.currency_code IS NOT NULL;

  IF v_apply_fx THEN
    bill_record.subtotal := ROUND(COALESCE(bill_record.subtotal, 0) * bill_record.fx_rate, 2);
    bill_record.total := COALESCE(
      bill_record.home_currency_total,
      ROUND(COALESCE(bill_record.total, 0) * bill_record.fx_rate, 2)
    );
    bill_record.total_tax := ROUND(COALESCE(bill_record.total_tax, 0) * bill_record.fx_rate, 2);
    bill_record.nhil := ROUND(COALESCE(bill_record.nhil, 0) * bill_record.fx_rate, 2);
    bill_record.getfund := ROUND(COALESCE(bill_record.getfund, 0) * bill_record.fx_rate, 2);
    bill_record.vat := ROUND(COALESCE(bill_record.vat, 0) * bill_record.fx_rate, 2);
    bill_record.covid := ROUND(COALESCE(bill_record.covid, 0) * bill_record.fx_rate, 2);
    bill_record.wht_amount := ROUND(COALESCE(bill_record.wht_amount, 0) * bill_record.fx_rate, 2);
    bill_record.cif_value := ROUND(COALESCE(bill_record.cif_value, 0) * bill_record.fx_rate, 2);
    bill_record.import_duty_amount := ROUND(COALESCE(bill_record.import_duty_amount, 0) * bill_record.fx_rate, 2);
    bill_record.ecowas_levy := ROUND(COALESCE(bill_record.ecowas_levy, 0) * bill_record.fx_rate, 2);
    bill_record.au_levy := ROUND(COALESCE(bill_record.au_levy, 0) * bill_record.fx_rate, 2);
    bill_record.exim_levy := ROUND(COALESCE(bill_record.exim_levy, 0) * bill_record.fx_rate, 2);
    bill_record.sil_levy := ROUND(COALESCE(bill_record.sil_levy, 0) * bill_record.fx_rate, 2);
    bill_record.examination_fee := ROUND(COALESCE(bill_record.examination_fee, 0) * bill_record.fx_rate, 2);
    bill_record.clearing_agent_fee := ROUND(COALESCE(bill_record.clearing_agent_fee, 0) * bill_record.fx_rate, 2);
  END IF;

  business_id_val  := bill_record.business_id;
  v_wht_applicable := bill_record.wht_applicable;
  v_wht_amount     := bill_record.wht_amount;
  v_bill_type      := bill_record.bill_type;
  v_clearing_fee   := bill_record.clearing_agent_fee;
  v_landed_account := bill_record.landed_cost_account_code;

  v_ap_credit := bill_record.total
    - CASE WHEN v_wht_applicable AND v_wht_amount > 0 THEN v_wht_amount ELSE 0 END;

  v_landed_cost := bill_record.cif_value
    + bill_record.import_duty_amount
    + bill_record.ecowas_levy
    + bill_record.au_levy
    + bill_record.exim_levy
    + bill_record.sil_levy
    + bill_record.examination_fee;

  PERFORM assert_accounting_period_is_open(business_id_val, bill_record.issue_date);

  tax_lines_jsonb := bill_record.tax_lines;
  IF tax_lines_jsonb IS NOT NULL THEN
    IF jsonb_typeof(tax_lines_jsonb) = 'object' AND tax_lines_jsonb ? 'tax_lines' THEN
      tax_lines_jsonb := tax_lines_jsonb->'tax_lines';
    END IF;
    IF jsonb_typeof(tax_lines_jsonb) = 'array' THEN
      FOR tax_line_item IN SELECT * FROM jsonb_array_elements(tax_lines_jsonb)
      LOOP
        IF tax_line_item ? 'code' AND tax_line_item ? 'amount' THEN
          parsed_tax_lines := array_append(parsed_tax_lines, tax_line_item);
        END IF;
      END LOOP;
    END IF;
  END IF;

  v_nhil    := COALESCE(bill_record.nhil,    0);
  v_getfund := COALESCE(bill_record.getfund, 0);
  v_vat     := COALESCE(bill_record.vat,     0);
  v_covid   := COALESCE(bill_record.covid,   0);
  v_total_tax := COALESCE(bill_record.total_tax, v_nhil + v_getfund + v_vat + v_covid);

  v_tax_parts_sum := v_nhil + v_getfund + v_vat + v_covid;
  IF v_total_tax > 0 AND v_tax_parts_sum IS DISTINCT FROM v_total_tax THEN
    v_vat := v_vat + (v_total_tax - v_tax_parts_sum);
  END IF;

  IF v_apply_fx AND v_bill_type = 'standard' THEN
    bill_record.subtotal := ROUND(bill_record.total - v_total_tax, 2);
    IF bill_record.subtotal < 0 THEN
      bill_record.subtotal := 0;
    END IF;
  END IF;

  IF v_bill_type = 'import' AND v_apply_fx THEN
    v_landed_cost := bill_record.total - v_clearing_fee - v_total_tax;
    IF v_landed_cost < 0 THEN
      v_landed_cost := 0;
    END IF;
  END IF;

  ap_account_code := get_control_account_code(business_id_val, 'AP');
  PERFORM assert_account_exists(business_id_val, ap_account_code);

  IF v_bill_type = 'import' THEN
    PERFORM assert_account_exists(business_id_val, v_landed_account);
    IF v_clearing_fee > 0 THEN
      PERFORM assert_account_exists(business_id_val, '5220');
    END IF;
  ELSE
    PERFORM assert_account_exists(business_id_val, '5200');
    SELECT EXISTS (
      SELECT 1 FROM public.bill_items bi
      WHERE bi.bill_id = p_bill_id AND bi.material_id IS NOT NULL
    ) INTO v_has_material_lines;
    IF v_has_material_lines THEN
      PERFORM assert_account_exists(business_id_val, '1450');
    END IF;
  END IF;

  FOR tax_line_item IN SELECT * FROM unnest(parsed_tax_lines)
  LOOP
    tax_ledger_account_code := tax_line_item->>'ledger_account_code';
    IF tax_ledger_account_code IS NOT NULL AND COALESCE((tax_line_item->>'amount')::NUMERIC, 0) > 0 THEN
      PERFORM assert_account_exists(business_id_val, tax_ledger_account_code);
    END IF;
  END LOOP;

  IF v_total_tax > 0 THEN
    PERFORM assert_account_exists(business_id_val, '2100');
    IF v_nhil    > 0 THEN PERFORM assert_account_exists(business_id_val, '2110'); END IF;
    IF v_getfund > 0 THEN PERFORM assert_account_exists(business_id_val, '2120'); END IF;
    IF v_covid   > 0 THEN PERFORM assert_account_exists(business_id_val, '2130'); END IF;
  END IF;

  IF v_wht_applicable AND v_wht_amount > 0 THEN
    PERFORM assert_account_exists(business_id_val, '2150');
  END IF;

  ap_account_id := get_account_by_control_key(business_id_val, 'AP');

  IF v_bill_type = 'import' THEN
    landed_account_id := get_account_by_code(business_id_val, v_landed_account);

    journal_lines := jsonb_build_array(
      jsonb_build_object(
        'account_id',  landed_account_id,
        'debit',       v_landed_cost,
        'description', 'Import landed cost (CIF + duty + levies)'
      ),
      jsonb_build_object(
        'account_id',  ap_account_id,
        'credit',      v_ap_credit,
        'description', CASE WHEN v_wht_applicable AND v_wht_amount > 0
                         THEN 'Import bill payable (net of WHT)'
                         ELSE 'Import bill payable'
                       END
      )
    );

    IF v_clearing_fee > 0 THEN
      clearing_account_id := get_account_by_code(business_id_val, '5220');
      journal_lines := journal_lines || jsonb_build_array(
        jsonb_build_object(
          'account_id',  clearing_account_id,
          'debit',       v_clearing_fee,
          'description', 'Clearing & forwarding fee'
        )
      );
    END IF;

  ELSE
    SELECT COALESCE(SUM(
      CASE WHEN v_apply_fx THEN ROUND(bi.line_subtotal * bill_record.fx_rate, 2) ELSE bi.line_subtotal END
    ), 0)
    INTO v_total_line_subtotal
    FROM public.bill_items bi
    WHERE bi.bill_id = p_bill_id;

    IF v_total_line_subtotal = 0 AND COALESCE(bill_record.subtotal, 0) > 0 THEN
      RAISE EXCEPTION
        'Bill % has subtotal but no bill_items; refuse posting until lines exist',
        p_bill_id;
    END IF;

    -- Approved non-taxable petroleum value is expensed at face value and never
    -- receives a share of the bill's Ghana input tax. Legacy rows with no
    -- classification keep the previous proportional allocation.
    SELECT
      COALESCE(SUM(
        CASE
          WHEN bi.petroleum_product_id IS NOT NULL
           AND bi.petroleum_vat_treatment IN ('exempt','zero_rated','out_of_scope')
          THEN CASE WHEN v_apply_fx THEN ROUND(bi.line_subtotal * bill_record.fx_rate, 2) ELSE bi.line_subtotal END
          ELSE 0
        END
      ), 0),
      COALESCE(SUM(
        CASE
          WHEN bi.petroleum_product_id IS NOT NULL
           AND bi.petroleum_vat_treatment IN ('exempt','zero_rated','out_of_scope')
          THEN 0
          ELSE CASE WHEN v_apply_fx THEN ROUND(bi.line_subtotal * bill_record.fx_rate, 2) ELSE bi.line_subtotal END
        END
      ), 0)
    INTO v_exempt_line_total, v_taxable_line_total
    FROM public.bill_items bi
    WHERE bi.bill_id = p_bill_id;

    v_taxable_pre_tax := ROUND(COALESCE(bill_record.subtotal, 0) - v_exempt_line_total, 2);

    journal_lines := jsonb_build_array(
      jsonb_build_object(
        'account_id',  ap_account_id,
        'credit',      v_ap_credit,
        'description', CASE WHEN v_wht_applicable AND v_wht_amount > 0
                         THEN 'Bill payable (net of WHT)'
                         ELSE 'Bill payable'
                       END
      )
    );

    v_cum_pre_tax := 0;

    FOR v_item IN
      SELECT
        bi.id,
        bi.description,
        bi.qty,
        CASE WHEN v_apply_fx THEN ROUND(bi.unit_price * bill_record.fx_rate, 2) ELSE bi.unit_price END AS unit_price,
        CASE WHEN v_apply_fx THEN ROUND(bi.line_subtotal * bill_record.fx_rate, 2) ELSE bi.line_subtotal END AS line_subtotal,
        bi.material_id,
        bi.account_id,
        bi.petroleum_product_id,
        bi.petroleum_product_code,
        bi.petroleum_vat_treatment,
        bi.petroleum_inventory,
        bi.petroleum_recoverable_levy_total,
        bi.petroleum_non_recoverable_levy_total,
        bi.petroleum_inventory_policy_snapshot,
        ROW_NUMBER() OVER (ORDER BY bi.created_at NULLS LAST, bi.id) AS _rn,
        COUNT(*) OVER () AS _cnt,
        ROW_NUMBER() OVER (
          PARTITION BY CASE
            WHEN bi.petroleum_product_id IS NOT NULL
             AND bi.petroleum_vat_treatment IN ('exempt','zero_rated','out_of_scope')
            THEN 1 ELSE 0 END
          ORDER BY bi.created_at NULLS LAST, bi.id
        ) AS _group_rn,
        COUNT(*) OVER (
          PARTITION BY CASE
            WHEN bi.petroleum_product_id IS NOT NULL
             AND bi.petroleum_vat_treatment IN ('exempt','zero_rated','out_of_scope')
            THEN 1 ELSE 0 END
        ) AS _group_cnt
      FROM public.bill_items bi
      WHERE bi.bill_id = p_bill_id
    LOOP
      IF v_item.petroleum_product_id IS NOT NULL
         AND v_item.petroleum_vat_treatment IN ('exempt','zero_rated','out_of_scope') THEN
        v_line_pre_tax := v_item.line_subtotal;
      ELSIF v_taxable_line_total > 0 AND v_taxable_pre_tax > 0 THEN
        IF v_item._group_rn < v_item._group_cnt THEN
          v_line_pre_tax := ROUND(
            v_item.line_subtotal / v_taxable_line_total * v_taxable_pre_tax,
            2
          );
          v_taxable_cum_pre_tax := v_taxable_cum_pre_tax + v_line_pre_tax;
        ELSE
          v_line_pre_tax := v_taxable_pre_tax - v_taxable_cum_pre_tax;
        END IF;
      ELSE
        v_line_pre_tax := 0;
      END IF;

      -- Financial fuel inventory: value only. Physical litres and stock remain
      -- in the external OMC system. Non-recoverable levies stay in inventory;
      -- recoverable levies move to the levy receivable.
      IF v_item.petroleum_inventory
         AND v_item.petroleum_product_id IS NOT NULL THEN
        PERFORM public.ensure_petroleum_inventory_accounts(business_id_val);
        v_petroleum_inventory_account_id := get_account_by_code(business_id_val, '1460');
        v_petroleum_levy_receivable_account_id := get_account_by_code(business_id_val, '1465');
        IF v_petroleum_inventory_account_id IS NULL
           OR v_petroleum_levy_receivable_account_id IS NULL THEN
          RAISE EXCEPTION
            'petroleum_inventory_account_missing: business % has no accounts.code 1460/1465; refusing to post petroleum inventory bill %',
            business_id_val,
            p_bill_id;
        END IF;

        v_recoverable_levy := ROUND(COALESCE(v_item.petroleum_recoverable_levy_total, 0), 2);
        IF v_recoverable_levy < 0 OR v_recoverable_levy > v_line_pre_tax THEN
          RAISE EXCEPTION
            'petroleum_inventory_levy_invalid: recoverable levy % exceeds line pre-tax value % on bill %',
            v_recoverable_levy, v_line_pre_tax, p_bill_id;
        END IF;
        v_inventory_cost := ROUND(v_line_pre_tax - v_recoverable_levy, 2);

        IF v_inventory_cost > 0 THEN
          journal_lines := journal_lines || jsonb_build_array(
            jsonb_build_object(
              'account_id',  v_petroleum_inventory_account_id,
              'debit',       v_inventory_cost,
              'description', COALESCE(v_item.description, 'Petroleum inventory') || ' — petroleum inventory'
            )
          );
        END IF;

        IF v_recoverable_levy > 0 THEN
          journal_lines := journal_lines || jsonb_build_array(
            jsonb_build_object(
              'account_id',  v_petroleum_levy_receivable_account_id,
              'debit',       v_recoverable_levy,
              'description', 'Recoverable petroleum levy — ' || COALESCE(v_item.description, '')
            )
          );
        END IF;

        v_inventory_receipts := v_inventory_receipts || jsonb_build_array(
          jsonb_build_object(
            'bill_item_id', v_item.id,
            'product_id', v_item.petroleum_product_id,
            'product_code', v_item.petroleum_product_code,
            'acquisition_cost', v_inventory_cost,
            'recoverable_levy_total', v_recoverable_levy,
            'non_recoverable_levy_total', ROUND(COALESCE(v_item.petroleum_non_recoverable_levy_total, 0), 2),
            'policy_snapshot', v_item.petroleum_inventory_policy_snapshot
          )
        );
        CONTINUE;
      END IF;

      IF v_item.material_id IS NOT NULL THEN
        v_resolved_account_id := get_account_by_code(business_id_val, '1450');
        IF v_resolved_account_id IS NULL THEN
          RAISE EXCEPTION
            'material_inventory_account_missing: business % has no accounts.code 1450; refusing to post material bill % to expense',
            business_id_val,
            p_bill_id;
        END IF;
      ELSE
        SELECT a.id
        INTO v_resolved_account_id
        FROM public.chart_of_accounts c
        JOIN public.accounts a
          ON a.business_id = business_id_val
         AND a.code = c.account_code
         AND a.deleted_at IS NULL
        WHERE c.id = v_item.account_id
          AND c.business_id = business_id_val
        LIMIT 1;

        IF v_resolved_account_id IS NULL THEN
          v_resolved_account_id := get_account_by_code(business_id_val, '5200');
        END IF;
      END IF;

      IF v_line_pre_tax > 0 THEN
        journal_lines := journal_lines || jsonb_build_array(
          jsonb_build_object(
            'account_id',  v_resolved_account_id,
            'debit',       v_line_pre_tax,
            'description', COALESCE(
              v_item.description,
              CASE WHEN v_item.material_id IS NOT NULL
                THEN 'Service materials inventory'
                ELSE 'Supplier bill expense'
              END
            )
          )
        );

        -- Track material debit lines; final values aggregated after 0.01 correction
        IF v_item.material_id IS NOT NULL AND COALESCE(v_item.qty, 0) > 0 THEN
          v_je_line_idx := jsonb_array_length(journal_lines) - 1;
          v_mat_debit_lines := v_mat_debit_lines || jsonb_build_array(
            jsonb_build_object(
              'idx', v_je_line_idx,
              'material_id', v_item.material_id,
              'qty', v_item.qty
            )
          );
        END IF;
      END IF;
    END LOOP;
  END IF;

  IF v_wht_applicable AND v_wht_amount > 0 THEN
    wht_account_id := get_account_by_code(business_id_val, '2150');
    journal_lines := journal_lines || jsonb_build_array(
      jsonb_build_object(
        'account_id',  wht_account_id,
        'credit',      v_wht_amount,
        'description', 'WHT withheld – payable to GRA'
      )
    );
  END IF;

  FOR tax_line_item IN SELECT * FROM unnest(parsed_tax_lines)
  LOOP
    tax_code                := tax_line_item->>'code';
    tax_amount              := COALESCE((tax_line_item->>'amount')::NUMERIC, 0);
    IF v_apply_fx THEN
      tax_amount := ROUND(tax_amount * bill_record.fx_rate, 2);
    END IF;
    tax_ledger_account_code := tax_line_item->>'ledger_account_code';
    tax_ledger_side         := tax_line_item->>'ledger_side';

    IF tax_ledger_account_code IS NOT NULL AND tax_amount > 0 THEN
      tax_account_id := get_account_by_code(business_id_val, tax_ledger_account_code);

      IF tax_ledger_side = 'credit' THEN
        journal_lines := journal_lines || jsonb_build_array(
          jsonb_build_object('account_id', tax_account_id, 'credit', tax_amount,
            'description', COALESCE(tax_code, 'Tax') || ' tax')
        );
      ELSIF tax_ledger_side = 'debit' THEN
        journal_lines := journal_lines || jsonb_build_array(
          jsonb_build_object('account_id', tax_account_id, 'debit', tax_amount,
            'description', COALESCE(tax_code, 'Tax') || ' tax')
        );
        tax_added_from_jsonb := tax_added_from_jsonb + tax_amount;
      END IF;
    END IF;
  END LOOP;

  IF v_total_tax > 0 AND tax_added_from_jsonb <= 0 THEN
    IF v_vat > 0 THEN
      journal_lines := journal_lines || jsonb_build_array(
        jsonb_build_object('account_id', get_account_by_code(business_id_val, '2100'),
          'debit', v_vat, 'description', 'VAT input tax')
      );
    END IF;
    IF v_nhil > 0 THEN
      journal_lines := journal_lines || jsonb_build_array(
        jsonb_build_object('account_id', get_account_by_code(business_id_val, '2110'),
          'debit', v_nhil, 'description', 'NHIL input tax')
      );
    END IF;
    IF v_getfund > 0 THEN
      journal_lines := journal_lines || jsonb_build_array(
        jsonb_build_object('account_id', get_account_by_code(business_id_val, '2120'),
          'debit', v_getfund, 'description', 'GETFund input tax')
      );
    END IF;
    IF v_covid > 0 THEN
      journal_lines := journal_lines || jsonb_build_array(
        jsonb_build_object('account_id', get_account_by_code(business_id_val, '2130'),
          'debit', v_covid, 'description', 'COVID levy (legacy) input tax')
      );
    END IF;
    IF (v_nhil + v_getfund + v_vat + v_covid) <= 0 AND v_total_tax > 0 THEN
      journal_lines := journal_lines || jsonb_build_array(
        jsonb_build_object('account_id', get_account_by_code(business_id_val, '2100'),
          'debit', v_total_tax, 'description', 'Input tax')
      );
    END IF;
  END IF;

  FOR v_tax_account_code IN
    SELECT unnest(ARRAY['2100','2110','2120','2130'])
  LOOP
    tax_account_id := get_account_by_code(business_id_val, v_tax_account_code);
    IF tax_account_id IS NOT NULL THEN
      v_tax_account_ids := array_append(v_tax_account_ids, tax_account_id);
    END IF;
  END LOOP;
  FOR tax_line_item IN SELECT * FROM unnest(parsed_tax_lines)
  LOOP
    tax_ledger_account_code := tax_line_item->>'ledger_account_code';
    IF tax_ledger_account_code IS NOT NULL THEN
      tax_account_id := get_account_by_code(business_id_val, tax_ledger_account_code);
      IF tax_account_id IS NOT NULL AND NOT (tax_account_id = ANY(v_tax_account_ids)) THEN
        v_tax_account_ids := array_append(v_tax_account_ids, tax_account_id);
      END IF;
    END IF;
  END LOOP;

  FOR v_line_rec IN
    SELECT value AS line_value, (ordinality - 1) AS idx
    FROM jsonb_array_elements(journal_lines) WITH ORDINALITY
  LOOP
    v_line_json := v_line_rec.line_value;
    v_line_account_id := NULLIF(v_line_json->>'account_id','')::UUID;
    v_line_debit := COALESCE((v_line_json->>'debit')::NUMERIC, 0);
    v_line_credit := COALESCE((v_line_json->>'credit')::NUMERIC, 0);

    v_total_debit_lines := v_total_debit_lines + v_line_debit;
    v_total_credit_lines := v_total_credit_lines + v_line_credit;

    IF v_line_debit > 0 THEN
      IF v_line_account_id IS NOT NULL AND v_line_account_id = ANY(v_tax_account_ids) THEN
        v_last_tax_debit_idx := v_line_rec.idx;
      ELSIF v_line_account_id IS DISTINCT FROM ap_account_id THEN
        v_last_expense_debit_idx := v_line_rec.idx;
      END IF;
    END IF;
  END LOOP;

  v_balance_delta := ROUND(v_total_credit_lines - v_total_debit_lines, 2);

  IF ABS(v_balance_delta) = 0.01 THEN
    v_candidate_idx := COALESCE(v_last_tax_debit_idx, v_last_expense_debit_idx);
    IF v_candidate_idx IS NULL THEN
      RAISE EXCEPTION
        'Bill posting 0.01 drift detected but no eligible debit line found for deterministic correction. Bill ID: %, Debits: %, Credits: %',
        p_bill_id, v_total_debit_lines, v_total_credit_lines;
    END IF;

    v_line_json := journal_lines -> v_candidate_idx;
    v_line_debit := COALESCE((v_line_json->>'debit')::NUMERIC, 0);
    v_new_debit := ROUND(v_line_debit + v_balance_delta, 2);

    IF v_new_debit <= 0 THEN
      RAISE EXCEPTION
        'Bill posting correction would produce non-positive debit. Bill ID: %, line_idx: %, old_debit: %, delta: %',
        p_bill_id, v_candidate_idx, v_line_debit, v_balance_delta;
    END IF;

    journal_lines := jsonb_set(
      journal_lines,
      ARRAY[v_candidate_idx::TEXT, 'debit'],
      to_jsonb(v_new_debit),
      FALSE
    );
  ELSIF ABS(v_balance_delta) > 0.01 THEN
    RAISE EXCEPTION
      'Bill journal assembly unbalanced before posting. Bill ID: %, Debits: %, Credits: %, Delta: %',
      p_bill_id, ROUND(v_total_debit_lines, 2), ROUND(v_total_credit_lines, 2), v_balance_delta;
  END IF;

  -- Rebuild material aggregation from FINAL journal debits (after any 0.01 correction)
  -- so Dr 1450, receipt value, and inventory-value increase stay exactly aligned.
  IF v_bill_type <> 'import' THEN
    v_material_agg := '{}'::jsonb;
    v_1450_account_id := get_account_by_code(business_id_val, '1450');

    FOR v_line_rec IN
      SELECT value AS track
      FROM jsonb_array_elements(v_mat_debit_lines)
    LOOP
      v_mat_track := v_line_rec.track;
      v_je_line_idx := (v_mat_track->>'idx')::INTEGER;
      v_mat_id := (v_mat_track->>'material_id')::UUID;
      v_agg_qty := COALESCE((v_mat_track->>'qty')::NUMERIC, 0);
      v_line_json := journal_lines -> v_je_line_idx;
      v_line_account_id := NULLIF(v_line_json->>'account_id', '')::UUID;
      v_line_debit := ROUND(COALESCE((v_line_json->>'debit')::NUMERIC, 0), 2);

      IF v_1450_account_id IS NULL
         OR v_line_account_id IS DISTINCT FROM v_1450_account_id
         OR v_agg_qty <= 0
         OR v_line_debit <= 0 THEN
        CONTINUE;
      END IF;

      v_mat_key := v_mat_id::TEXT;
      v_mat_prev := v_material_agg -> v_mat_key;
      IF v_mat_prev IS NULL THEN
        v_material_agg := v_material_agg || jsonb_build_object(
          v_mat_key,
          jsonb_build_object('qty', v_agg_qty, 'value', v_line_debit)
        );
      ELSE
        v_material_agg := jsonb_set(
          v_material_agg,
          ARRAY[v_mat_key],
          jsonb_build_object(
            'qty', (v_mat_prev->>'qty')::NUMERIC + v_agg_qty,
            'value', ROUND((v_mat_prev->>'value')::NUMERIC + v_line_debit, 2)
          ),
          TRUE
        );
      END IF;
    END LOOP;

    v_sum_1450 := 0;
    v_sum_receipt_value := 0;

    IF v_1450_account_id IS NOT NULL THEN
      FOR v_line_rec IN
        SELECT value AS line_value
        FROM jsonb_array_elements(journal_lines)
      LOOP
        v_line_json := v_line_rec.line_value;
        IF NULLIF(v_line_json->>'account_id', '')::UUID IS NOT DISTINCT FROM v_1450_account_id THEN
          v_sum_1450 := v_sum_1450 + COALESCE((v_line_json->>'debit')::NUMERIC, 0);
        END IF;
      END LOOP;
    END IF;

    FOR v_line_rec IN
      SELECT value AS agg_value
      FROM jsonb_each(v_material_agg)
    LOOP
      v_sum_receipt_value := v_sum_receipt_value
        + COALESCE((v_line_rec.agg_value->>'value')::NUMERIC, 0);
    END LOOP;

    v_sum_1450 := ROUND(v_sum_1450, 2);
    v_sum_receipt_value := ROUND(v_sum_receipt_value, 2);

    IF v_sum_1450 IS DISTINCT FROM v_sum_receipt_value THEN
      RAISE EXCEPTION
        'material_inventory_value_mismatch: bill % Dr1450=% receipt_value=% (must be exact at 0.01)',
        p_bill_id, v_sum_1450, v_sum_receipt_value;
    END IF;
  END IF;

  SELECT post_journal_entry(
    business_id_val,
    bill_record.issue_date,
    CASE v_bill_type
      WHEN 'import' THEN 'Import Bill #' || bill_record.bill_number
      ELSE 'Bill #' || bill_record.bill_number
    END,
    'bill',
    p_bill_id,
    journal_lines,
    FALSE, NULL, NULL, NULL,
    p_entry_type, p_backfill_reason, p_backfill_actor,
    NULL, 'system'
  ) INTO journal_id;

  IF jsonb_array_length(v_inventory_receipts) > 0 THEN
    INSERT INTO public.petroleum_inventory_receipts (
      business_id, bill_id, bill_item_id, product_id, product_code,
      inventory_account_id, levy_receivable_account_id, journal_entry_id, period_id,
      acquisition_cost, recoverable_levy_total, non_recoverable_levy_total,
      levy_components, policy_snapshot, source_reference, status, posted_at
    )
    SELECT
      business_id_val,
      p_bill_id,
      (r->>'bill_item_id')::UUID,
      (r->>'product_id')::UUID,
      r->>'product_code',
      v_petroleum_inventory_account_id,
      v_petroleum_levy_receivable_account_id,
      journal_id,
      je.period_id,
      (r->>'acquisition_cost')::NUMERIC,
      (r->>'recoverable_levy_total')::NUMERIC,
      (r->>'non_recoverable_levy_total')::NUMERIC,
      bi.petroleum_levies,
      r->'policy_snapshot',
      b.bill_number,
      'posted',
      NOW()
    FROM jsonb_array_elements(v_inventory_receipts) AS r
    JOIN public.bill_items bi ON bi.id = (r->>'bill_item_id')::UUID
    JOIN public.bills b ON b.id = p_bill_id
    JOIN public.journal_entries je ON je.id = journal_id
    ON CONFLICT (bill_item_id) DO NOTHING;
  END IF;

  IF v_bill_type = 'import' THEN
    IF bill_record.material_id IS NOT NULL AND bill_record.quantity > 0 THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.service_material_movements
        WHERE movement_type = 'bill_receipt'
          AND reference_id = p_bill_id
          AND material_id = bill_record.material_id
      ) THEN
        SELECT quantity_on_hand, average_cost
        INTO v_prev_qty, v_prev_cost
        FROM public.service_material_inventory
        WHERE id = bill_record.material_id AND business_id = business_id_val;

        IF FOUND THEN
          v_prev_qty         := COALESCE(v_prev_qty, 0);
          v_prev_cost        := COALESCE(v_prev_cost, 0);
          v_new_qty          := v_prev_qty + bill_record.quantity;
          v_import_unit_cost := CASE WHEN bill_record.quantity > 0
                                  THEN v_landed_cost / bill_record.quantity
                                  ELSE 0 END;
          v_new_avg_cost     := CASE WHEN v_new_qty > 0
                                  THEN (v_prev_qty * v_prev_cost + bill_record.quantity * v_import_unit_cost) / v_new_qty
                                  ELSE 0 END;

          UPDATE public.service_material_inventory
          SET quantity_on_hand = v_new_qty,
              average_cost     = v_new_avg_cost,
              updated_at       = NOW()
          WHERE id = bill_record.material_id AND business_id = business_id_val;

          INSERT INTO public.service_material_movements
            (business_id, material_id, movement_type, quantity, unit_cost, reference_id)
          VALUES
            (business_id_val, bill_record.material_id, 'bill_receipt',
             bill_record.quantity, v_import_unit_cost, p_bill_id);
        END IF;
      END IF;
    END IF;
  ELSE
    FOR v_line_rec IN
      SELECT key, value FROM jsonb_each(v_material_agg)
    LOOP
      v_mat_id := v_line_rec.key::UUID;
      v_agg_qty := COALESCE((v_line_rec.value->>'qty')::NUMERIC, 0);
      v_agg_value := COALESCE((v_line_rec.value->>'value')::NUMERIC, 0);

      IF v_agg_qty <= 0 OR v_agg_value <= 0 THEN
        CONTINUE;
      END IF;

      IF EXISTS (
        SELECT 1 FROM public.service_material_movements
        WHERE movement_type = 'bill_receipt'
          AND reference_id = p_bill_id
          AND material_id = v_mat_id
      ) THEN
        CONTINUE;
      END IF;

      SELECT quantity_on_hand, average_cost
      INTO v_prev_qty, v_prev_cost
      FROM public.service_material_inventory
      WHERE id = v_mat_id AND business_id = business_id_val;

      IF FOUND THEN
        v_prev_qty  := COALESCE(v_prev_qty, 0);
        v_prev_cost := COALESCE(v_prev_cost, 0);
        v_new_qty   := v_prev_qty + v_agg_qty;
        v_unit_cost := ROUND(v_agg_value / v_agg_qty, 6);
        v_new_avg_cost := CASE WHEN v_new_qty > 0
                            THEN (v_prev_qty * v_prev_cost + v_agg_value) / v_new_qty
                            ELSE 0 END;

        UPDATE public.service_material_inventory
        SET quantity_on_hand = v_new_qty,
            average_cost     = v_new_avg_cost,
            updated_at       = NOW()
        WHERE id = v_mat_id AND business_id = business_id_val;

        INSERT INTO public.service_material_movements
          (business_id, material_id, movement_type, quantity, unit_cost, reference_id)
        VALUES
          (business_id_val, v_mat_id, 'bill_receipt',
           v_agg_qty, v_unit_cost, p_bill_id);
      END IF;
    END LOOP;
  END IF;

  RETURN journal_id;
END;
$function$

