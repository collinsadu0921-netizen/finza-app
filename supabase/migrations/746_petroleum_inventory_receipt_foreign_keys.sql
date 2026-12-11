-- 746_petroleum_inventory_receipt_forekeys.sql
-- Follow-up to 745: protect posted petroleum inventory evidence from being
-- removed indirectly through Supplier Bill or Bill Item deletion.
--
-- 741 created both receipt foreign keys with ON DELETE CASCADE. Authenticated
-- accounting writers can delete a bill or bill item under existing bill RLS,
-- which silently deleted the linked financial inventory receipt and its
-- acquisition-cost evidence. The direct-table grants are revoked by 745, but
-- referential cascades bypass table policies and privileges.
--
-- Change both petroleum receipt relationships to ON DELETE RESTRICT. Draft
-- bills with no receipt are unaffected; once a receipt exists, the bill and its
-- line become undeletable until the financial evidence is explicitly handled
-- through an approved correction/reversal process (never by deleting history).

ALTER TABLE public.petroleum_inventory_receipts
  DROP CONSTRAINT IF EXISTS petroleum_inventory_receipts_bill_id_fkey;
ALTER TABLE public.petroleum_inventory_receipts
  ADD CONSTRAINT petroleum_inventory_receipts_bill_id_fkey
  FOREIGN KEY (bill_id) REFERENCES public.bills(id) ON DELETE RESTRICT;

ALTER TABLE public.petroleum_inventory_receipts
  DROP CONSTRAINT IF EXISTS petroleum_inventory_receipts_bill_item_id_fkey;
ALTER TABLE public.petroleum_inventory_receipts
  ADD CONSTRAINT petroleum_inventory_receipts_bill_item_id_fkey
  FOREIGN KEY (bill_item_id) REFERENCES public.bill_items(id) ON DELETE RESTRICT;

COMMENT ON CONSTRAINT petroleum_inventory_receipts_bill_id_fkey
  ON public.petroleum_inventory_receipts IS
  'Posted financial inventory evidence must not disappear through Supplier Bill deletion.';
COMMENT ON CONSTRAINT petroleum_inventory_receipts_bill_item_id_fkey
  ON public.petroleum_inventory_receipts IS
  'Posted financial inventory evidence must not disappear through Supplier Bill line deletion.';
