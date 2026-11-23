/**
 * Stage 06 — review snapshot, treatment rules and migration guards.
 * Synthetic, explicitly labelled test data only.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "fs"
import { join } from "path"
import {
  computeReviewSnapshotHash,
  reverseSnapshotLines,
  snapshotLinesFromPreview,
  type ReviewSnapshot,
} from "../calculation/reviewSnapshot"
import { prepareOriginalReview, prepareReversalReview } from "../calculation/reviewWorkflow"
import type { CalculationBatchView, CalculationConfiguration } from "../calculation/types"

const sql = readFileSync(
  join(process.cwd(), "supabase", "migrations", "710_petroleum_batch_review_posting.sql"),
  "utf8"
)

const BATCH: CalculationBatchView = {
  id: "batch-1",
  business_id: "business-a",
  business_date: "2026-06-15",
  source_system: "omc_system",
  external_batch_id: "OMC-1",
  external_version: 1,
  currency_code: "GHS",
  status: "accepted",
  correction_of_batch_id: null,
  superseded_by_batch_id: null,
  npa_pricing_window_id: null,
  lines: [
    {
      id: "line-1",
      line_no: 1,
      product_id: "product-petrol",
      product_code: "PETROL",
      product_name: "Petrol",
      unit: "litres",
      quantity: "1000.000000",
      gross_sales: "1200.00",
      discounts: "50.00",
      refunds: "0.00",
      net_sales: "1150.00",
      transaction_classification: "sale",
      component_amounts: null,
    },
  ],
}

function config(): CalculationConfiguration {
  const components = [{ id: "comp-spt", code: "SPT", name: "Synthetic SPT", classification: "statutory_tax" }]
  return {
    components,
    componentsById: new Map(components.map((c) => [c.id, c])),
    applicabilityByProduct: new Map([
      [
        "product-petrol",
        [
          {
            id: "applicability-1",
            product_id: "product-petrol",
            component_id: "comp-spt",
            effective_start_date: "2026-01-01",
            effective_end_date: "2026-12-31",
            applicability: "required" as const,
            legal_position: "confirmed",
            status: "approved",
          },
        ],
      ],
    ]),
    rulesByProduct: new Map([
      [
        "product-petrol",
        [
          {
            id: "rule-1",
            version: 1,
            component_id: "comp-spt",
            product_id: "product-petrol",
            calculation_basis: "per_unit_fixed" as const,
            basis_unit: "litres",
            rate_percent: null,
            fixed_amount: "0.18",
            percentage_base: null,
            rounding_scale: 2,
            rounding_method: "half_up",
            effective_start_date: "2026-01-01",
            effective_end_date: "2026-12-31",
            override_of_rule_id: null,
            override_kind: null,
            status: "approved",
            source_id: "source-1",
            pricing_window_id: null,
            legal_confirmation_required: false,
            source: {
              id: "source-1",
              issuing_authority: "SYNTHETIC (TEST ONLY)",
              document_title: "Synthetic notice",
              version_label: "1",
            },
          },
        ],
      ],
    ]),
    liabilityConfigs: [
      {
        id: "liability-1",
        version: 1,
        component_id: "comp-spt",
        product_id: "product-petrol",
        effective_start_date: "2026-01-01",
        effective_end_date: "2026-12-31",
        liable_party: "omc",
        collecting_party: "omc",
        remitting_party: "omc",
        payee_authority: "Synthetic Authority (TEST ONLY)",
        tax_point: "importation",
        legal_position: "confirmed",
        status: "approved",
      },
    ],
    policies: [
      {
        id: "policy-1",
        version: 1,
        component_id: "comp-spt",
        product_id: "product-petrol",
        effective_start_date: "2026-01-01",
        effective_end_date: "2026-12-31",
        status: "approved",
        remitting_arrangement: "omc_remits",
        liability_account_id: "acct-liability",
        clearing_account_id: "acct-clearing",
        supplier_cost_treatment: "expense",
        recoverable_classification: "non_recoverable",
        revenue_cost_treatment: "cost",
        source_sale_recorded: false,
        revenue_treatment: "full_sale",
        sales_amount_basis: "tax_inclusive",
        revenue_account_id: "acct-revenue",
        adjustment_debit_account_id: "acct-adjust",
        source_journal_reference: null,
        purchase_evidence_reference: null,
      },
    ],
    accountsById: new Map([
      ["acct-liability", { id: "acct-liability", code: "2250", name: "Liability" }],
      ["acct-clearing", { id: "acct-clearing", code: "1300", name: "Clearing" }],
      ["acct-revenue", { id: "acct-revenue", code: "4100", name: "Revenue" }],
      ["acct-adjust", { id: "acct-adjust", code: "4105", name: "Adjustment" }],
    ]),
    windowsById: new Map(),
  }
}

describe("review snapshot hashing", () => {
  const base: ReviewSnapshot = {
    business_id: "business-a",
    batch_id: "batch-1",
    batch_payload_digest: "a".repeat(64),
    business_date: "2026-06-15",
    posting_date: "2026-06-15",
    currency_code: "GHS",
    review_kind: "original",
    reverses_review_id: null,
    accounting_treatment: "full_sale",
    source_journal_reference: null,
    purchase_evidence_reference: null,
    has_omc_remittable: true,
    preview_kind: "complete_sale",
    preview_status: "ready",
    lines: [
      { account_id: "acct-clearing", debit: "1150.00", credit: "0.00", description: "Receipts", component_code: null },
      { account_id: "acct-liability", debit: "0.00", credit: "180.00", description: "SPT", component_code: "SPT" },
      { account_id: "acct-revenue", debit: "0.00", credit: "970.00", description: "Revenue", component_code: null },
    ],
    components: [{ component_code: "SPT", rule_id: "rule-1", rule_version: 1, amount: "180.00" }],
  }

  it("is deterministic and changes with any financial input", () => {
    expect(computeReviewSnapshotHash(base)).toBe(computeReviewSnapshotHash(base))
    expect(computeReviewSnapshotHash({ ...base, lines: base.lines.slice(0, 2) })).not.toBe(
      computeReviewSnapshotHash(base)
    )
    expect(
      computeReviewSnapshotHash({
        ...base,
        components: [{ ...base.components[0], amount: "180.01" }],
      })
    ).not.toBe(computeReviewSnapshotHash(base))
    expect(computeReviewSnapshotHash({ ...base, accounting_treatment: "adjustment" })).not.toBe(
      computeReviewSnapshotHash(base)
    )
  })

  it("reversal lines are exact negations", () => {
    const reversed = reverseSnapshotLines(base.lines)
    expect(reversed[0].debit).toBe("0.00")
    expect(reversed[0].credit).toBe("1150.00")
    expect(reversed[1].credit).toBe("0.00")
    expect(reversed[1].debit).toBe("180.00")
  })

  it("preview lines convert to debit/credit entries sorted deterministically", () => {
    const lines = snapshotLinesFromPreview([
      { side: "debit", account_id: "a", account_code: null, account_name: null, amount: "10.00", description: "x", component_code: null },
      { side: "credit", account_id: "b", account_code: null, account_name: null, amount: "10.00", description: "y", component_code: "SPT" },
    ])
    expect(lines[0]).toMatchObject({ account_id: "a", debit: "10.00", credit: "0.00" })
    expect(lines[1]).toMatchObject({ account_id: "b", debit: "0.00", credit: "10.00" })
  })
})

describe("review treatment preparation", () => {
  it("full-sale preparation requires a balanced, complete preview", () => {
    const result = prepareOriginalReview({
      batch: BATCH,
      batchPayloadDigest: "a".repeat(64),
      config: config(),
      treatment: "full_sale",
      sourceJournalReference: null,
      purchaseEvidenceReference: null,
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.prepared.preview?.balanced).toBe(true)
      expect(result.prepared.snapshot.lines).toHaveLength(3)
      expect(result.prepared.snapshot.has_omc_remittable).toBe(true)
    }
  })

  it("adjustment preparation requires the original accounting reference", () => {
    const missing = prepareOriginalReview({
      batch: BATCH,
      batchPayloadDigest: "a".repeat(64),
      config: config(),
      treatment: "adjustment",
      sourceJournalReference: null,
      purchaseEvidenceReference: null,
    })
    expect(missing.ok).toBe(false)

    const withRef = prepareOriginalReview({
      batch: BATCH,
      batchPayloadDigest: "a".repeat(64),
      config: config(),
      treatment: "adjustment",
      sourceJournalReference: "JE-2026-00042",
      purchaseEvidenceReference: null,
    })
    expect(withRef.ok).toBe(true)
    if (withRef.ok) {
      // Adjustment-only: no revenue/clearing lines.
      expect(withRef.prepared.snapshot.lines.some((line) => line.account_id === "acct-clearing")).toBe(false)
      expect(withRef.prepared.snapshot.lines.some((line) => line.account_id === "acct-revenue")).toBe(false)
    }
  })

  it("no-entry and supplier-borne treatments for OMC-remittable batches require an accounting reference", () => {
    const noRef = prepareOriginalReview({
      batch: BATCH,
      batchPayloadDigest: "a".repeat(64),
      config: config(),
      treatment: "no_entry_required",
      sourceJournalReference: null,
      purchaseEvidenceReference: null,
    })
    expect(noRef.ok).toBe(false)

    const withRef = prepareOriginalReview({
      batch: BATCH,
      batchPayloadDigest: "a".repeat(64),
      config: config(),
      treatment: "no_entry_required",
      sourceJournalReference: "JE-EXISTING",
      purchaseEvidenceReference: null,
    })
    expect(withRef.ok).toBe(true)
    if (withRef.ok) expect(withRef.prepared.snapshot.lines).toHaveLength(0)
  })

  it("reversal snapshots negate the original and preserve the linkage", () => {
    const prepared = prepareReversalReview({
      originalSnapshot: {
        business_id: BATCH.business_id,
        batch_id: BATCH.id,
        batch_payload_digest: "a".repeat(64),
        business_date: BATCH.business_date,
        posting_date: BATCH.business_date,
        currency_code: "GHS",
        review_kind: "original",
        reverses_review_id: null,
        accounting_treatment: "full_sale",
        source_journal_reference: null,
        purchase_evidence_reference: null,
        has_omc_remittable: true,
        preview_kind: "complete_sale",
        preview_status: "ready",
        lines: [
          { account_id: "acct-liability", debit: "0.00", credit: "180.00", description: "SPT", component_code: "SPT" },
        ],
        components: [],
      },
      businessId: BATCH.business_id,
      batchId: BATCH.id,
      batchPayloadDigest: "a".repeat(64),
      businessDate: BATCH.business_date,
      currencyCode: "GHS",
      originalReviewId: "review-1",
      reversalDate: "2026-07-01",
      reversalReason: "Correcting recognised tax",
    })
    expect(prepared.snapshot.review_kind).toBe("reversal")
    expect(prepared.snapshot.reverses_review_id).toBe("review-1")
    expect(prepared.snapshot.lines[0]).toMatchObject({ debit: "180.00", credit: "0.00" })
  })
})

describe("Stage 11 Fix 01 - review preparation fails closed", () => {
  it("does not prepare an approvable snapshot when a required levy has no approved rule", () => {
    const broken = config()
    broken.rulesByProduct = new Map()
    const result = prepareOriginalReview({
      batch: BATCH,
      batchPayloadDigest: "a".repeat(64),
      config: broken,
      treatment: "full_sale",
      sourceJournalReference: null,
      purchaseEvidenceReference: null,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors.join(" ")).toMatch(/calculation is incomplete/i)
      expect(result.errors.join(" ")).toMatch(/SPT.*required/i)
    }
  })
})

describe("migration 710 guards", () => {
  it("creates the review table with lifecycle, immutability and uniqueness", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_batch_reviews/)
    expect(sql).toMatch(/status IN \('pending_review', 'approved', 'rejected', 'posted', 'invalidated', 'reversed'\)/)
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS petroleum_batch_reviews_one_posted_original_uidx/)
    expect(sql).toMatch(/petroleum_batch_reviews_guard_update/)
    expect(sql).toMatch(/PETROLEUM_REVIEW_IMMUTABLE/)
    // Approved snapshots are hash-pinned.
    expect(sql).toMatch(/snapshot_hash TEXT NOT NULL/)
    expect(sql).toMatch(/snapshot_hash ~ '\^\[0-9a-f\]\{64\}\$'/)
  })

  it("is tenant-scoped read-only for authenticated users and RPC-writable only", () => {
    expect(sql).toMatch(/finza_user_can_access_business\(petroleum_batch_reviews\.business_id\)/)
    expect(sql).toMatch(/REVOKE ALL ON TABLE public\.petroleum_batch_reviews FROM anon, authenticated/)
    expect(sql).toMatch(/GRANT SELECT ON TABLE public\.petroleum_batch_reviews TO authenticated/)
    expect((sql.match(/CREATE POLICY[^;]*?FOR (INSERT|UPDATE|DELETE)/g) ?? []).length).toBe(0)
  })

  it("enforces maker/checker, periods, accounts, balance and idempotency inside the RPCs", () => {
    expect(sql).toMatch(/PETROLEUM_SELF_APPROVAL_NOT_ALLOWED/)
    expect(sql).toMatch(/PETROLEUM_PERIOD_LOCKED/)
    expect(sql).toMatch(/PETROLEUM_ACCOUNT_INVALID/)
    expect(sql).toMatch(/PETROLEUM_UNBALANCED/)
    expect(sql).toMatch(/IF v_review\.status = 'posted' THEN/)
    expect(sql).toMatch(/FOR UPDATE/)
    expect(sql).toMatch(/PETROLEUM_APPROVAL_STALE/)
    // Reuses the existing journal posting function and period controls.
    expect(sql).toMatch(/public\.post_journal_entry\(/)
    expect(sql).toMatch(/public\.accounting_periods/)
  })

  it("extends the revenue guard only for verified petroleum batches", () => {
    expect(sql).toMatch(/petroleum_batch_reversal/)
    expect(sql).toMatch(/FROM public\.petroleum_sales_batches b/)
    expect(sql).toMatch(/p_posting_source <> 'system'/)
    // The redefinition must be the AUTHORITATIVE hardened lineage (627 on
    // origin/main), not the older 418/598 bodies: direct-write authorization,
    // tenant line-account isolation and actor-identity checks must survive.
    expect(sql).toMatch(/finza_assert_direct_journal_write_authorized/)
    expect(sql).toMatch(/LEDGER_POSTING_ACCOUNT_INVALID/)
    expect(sql).toMatch(/LEDGER_POSTING_ACTOR_FORBIDDEN/)
    expect(sql).toMatch(/SET search_path TO 'public', 'pg_catalog'/)
    // Petroleum revenue is reachable only through the internal service-role
    // posting workflow and an approved review.
    expect(sql).toMatch(/internal service-role posting workflow/)
    expect(sql).toMatch(/FROM public\.petroleum_batch_reviews r/)
    expect(sql).toMatch(/request\.jwt\.claim\.sub/)
    expect(sql).toMatch(/request\.jwt\.claim\.role', 'service_role'/)
  })

  it("grants RPC execution to the service role only", () => {
    for (const fn of [
      "prepare_petroleum_batch_review",
      "approve_petroleum_batch_review",
      "reject_petroleum_batch_review",
      "invalidate_petroleum_batch_review",
      "post_petroleum_batch_review",
    ]) {
      expect(sql).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\([^)]*\\) FROM PUBLIC, anon, authenticated`))
      expect(sql).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}\\([^)]*\\) TO service_role`))
      expect(sql).not.toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}\\([^)]*\\) TO authenticated`))
    }
  })
})
