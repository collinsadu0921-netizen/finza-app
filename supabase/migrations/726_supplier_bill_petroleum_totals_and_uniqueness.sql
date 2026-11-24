-- 726_supplier_bill_petroleum_totals_and_uniqueness.sql
-- Stage 13 Fix 01.
--
-- 1) Explicit petroleum pricing basis per bill line:
--    included  = the entered unit price already contains the levies
--    separate  = the entered unit price excludes the separately charged levies
--    Version 1 is the Stage 13 ambiguous basis. Existing lines stay version 1
--    and must be explicitly reconfirmed before the bill can be finalized.
-- 2) Persist the levy amount actually added to the payable (once).
-- 3) Authoritative supplier-invoice uniqueness (business + supplier + reference).
-- 4) Finalization guards for deferred status changes and any ledger posting.

ALTER TABLE public.bill_items
  ADD COLUMN IF NOT EXISTS petroleum_pricing_basis_version SMALLINT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS petroleum_payable_levy_total NUMERIC(18,2),
  ADD COLUMN IF NOT EXISTS petroleum_supplier_amounts_complete BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.bill_items
  DROP CONSTRAINT IF EXISTS bill_items_petroleum_pricing_basis_check;
ALTER TABLE public.bill_items
  ADD CONSTRAINT bill_items_petroleum_pricing_basis_check
  CHECK (petroleum_pricing_basis_version IN (1, 2));

ALTER TABLE public.bill_items
  DROP CONSTRAINT IF EXISTS bill_items_petroleum_status_check;
ALTER TABLE public.bill_items
  ADD CONSTRAINT bill_items_petroleum_status_check
  CHECK (
    petroleum_calculation_status IS NULL
    OR petroleum_calculation_status IN (
      'ready',
      'discrepancy',
      'reconciliation_required',
      'configuration_missing',
      'legal_confirmation_required',
      'invalid_source'
    )
  );

COMMENT ON COLUMN public.bill_items.petroleum_pricing_basis_version IS
  '1 = Stage 13 ambiguous price basis (legacy; must be reconfirmed before finalization). 2 = explicit included/separate basis under Stage 13 Fix 01.';
COMMENT ON COLUMN public.bill_items.petroleum_payable_levy_total IS
  'Levy amount added once to the payable for a separately charged line. NULL for included lines.';
COMMENT ON COLUMN public.bill_items.petroleum_supplier_amounts_complete IS
  'True when supplier-reported amounts cover every applicable levy on a separately charged line.';

-- ---------------------------------------------------------------------------
-- Supplier invoice uniqueness: active bills only; same reference by a
-- different supplier or a different tenant remains allowed; soft-deleted rows
-- do not participate.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_conflicts TEXT;
BEGIN
  SELECT string_agg(
           format(
             'business=%s supplier=%s reference=%s count=%s',
             business_id,
             supplier_key,
             reference,
             n
           ),
           '; '
         )
    INTO v_conflicts
    FROM (
      SELECT business_id,
             COALESCE(supplier_id::text, 'name:' || lower(btrim(supplier_name))) AS supplier_key,
             lower(btrim(bill_number)) AS reference,
             count(*)::INT AS n
        FROM public.bills
       WHERE deleted_at IS NULL
       GROUP BY 1, 2, 3
      HAVING count(*) > 1
    ) conflicts;

  IF v_conflicts IS NOT NULL THEN
    RAISE EXCEPTION
      'DUPLICATE_BILL_REFERENCES: resolve active supplier bill duplicates before applying the uniqueness constraint: %',
      v_conflicts;
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS bills_active_supplier_reference_key
  ON public.bills (
    business_id,
    COALESCE(supplier_id::text, 'name:' || lower(btrim(supplier_name))),
    lower(btrim(bill_number))
  )
  WHERE deleted_at IS NULL;

-- ---------------------------------------------------------------------------
-- Finalization guard helper.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.bill_petroleum_levies_are_resolved(p_bill_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT NOT EXISTS (
    SELECT 1
      FROM public.bill_items bi
     WHERE bi.bill_id = p_bill_id
       AND bi.petroleum_product_id IS NOT NULL
       AND (
         COALESCE(bi.petroleum_calculation_status, '') NOT IN ('ready', 'discrepancy')
         OR COALESCE(bi.petroleum_pricing_basis_version, 1) < 2
       )
  );
$$;

CREATE OR REPLACE FUNCTION public.assert_bill_petroleum_levies_resolved()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  IF NEW.status IN ('open', 'partially_paid', 'paid', 'overdue')
     AND NOT public.bill_petroleum_levies_are_resolved(NEW.id)
  THEN
    RAISE EXCEPTION
      'PETROLEUM_LEVY_UNRESOLVED: bill % has a petroleum levy line that is not verified or not reconciled; keep the bill in draft until the statutory configuration and supplier amounts are resolved',
      NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- Replace the immediate Stage 13 update-only trigger with a deferred trigger
-- that also covers INSERT ... status = 'open'. Deferred evaluation sees the
-- completed bill items inserted in the same transaction.
DROP TRIGGER IF EXISTS trigger_assert_bill_petroleum_levies_resolved ON public.bills;
CREATE CONSTRAINT TRIGGER trigger_assert_bill_petroleum_levies_resolved
  AFTER INSERT OR UPDATE OF status ON public.bills
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.status IN ('open', 'partially_paid', 'paid', 'overdue'))
  EXECUTE FUNCTION public.assert_bill_petroleum_levies_resolved();

-- Petroleum lines may never be attached to a bill that has already left draft;
-- this closes the "insert open bill first, add petroleum lines later" path.
CREATE OR REPLACE FUNCTION public.assert_petroleum_line_only_on_draft()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_status TEXT;
BEGIN
  IF NEW.petroleum_product_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT b.status INTO v_status FROM public.bills b WHERE b.id = NEW.bill_id;
  IF v_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION
      'PETROLEUM_LINE_REQUIRES_DRAFT: petroleum lines can only be added while bill % is a draft',
      NEW.bill_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_assert_petroleum_line_only_on_draft ON public.bill_items;
CREATE TRIGGER trigger_assert_petroleum_line_only_on_draft
  BEFORE INSERT OR UPDATE OF petroleum_product_id ON public.bill_items
  FOR EACH ROW
  EXECUTE FUNCTION public.assert_petroleum_line_only_on_draft();

-- Any ledger posting that references a bill must pass the same guard. This
-- covers direct RPC calls and alternative posting paths that do not change the
-- bill status.
CREATE OR REPLACE FUNCTION public.assert_bill_journal_petroleum_resolved()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  IF NEW.reference_type = 'bill'
     AND NEW.reference_id IS NOT NULL
     AND NOT public.bill_petroleum_levies_are_resolved(NEW.reference_id)
  THEN
    RAISE EXCEPTION
      'PETROLEUM_LEVY_UNRESOLVED: refusing to post a journal for bill % with an unresolved or unreconciled petroleum levy line',
      NEW.reference_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_assert_bill_journal_petroleum_resolved ON public.journal_entries;
CREATE TRIGGER trigger_assert_bill_journal_petroleum_resolved
  BEFORE INSERT ON public.journal_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.assert_bill_journal_petroleum_resolved();

REVOKE ALL ON FUNCTION public.bill_petroleum_levies_are_resolved(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_bill_petroleum_levies_resolved() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_petroleum_line_only_on_draft() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_bill_journal_petroleum_resolved() FROM PUBLIC, anon, authenticated;
