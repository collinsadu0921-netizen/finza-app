/**
 * Stage 07 — UPPF/dealer financial validation, digest, snapshots and balances.
 * Synthetic, explicitly labelled test data only.
 */

import { describe, it, expect } from "@jest/globals"
import {
  buildFinancialReversalSnapshot,
  buildFinancialSnapshot,
  canonicalFinancialEventPayload,
  computeFinancialEventDigest,
  computeFinancialSnapshotHash,
  expectedFinancialLines,
  financialChecksumFromDigest,
  financialOutstanding,
  findFinancialConfig,
  formatFinancialAmount,
  snapshotTotals,
  validateFinancialEventInput,
} from "../financial/financialEvents"
import type {
  FinancialConfigRow,
  FinancialEventRow,
} from "../financial/types"

const BUSINESS = "aaaaaaaa-0000-4000-8000-00000000aaaa"
const DEBIT = "11111111-1111-4111-8111-111111111111"
const CREDIT = "22222222-2222-4222-8222-222222222222"

function baseInput(overrides: Record<string, unknown> = {}) {
  return {
    external_event_id: "UPPF-CLAIM-1",
    external_version: 1,
    event_type: "uppf_claim",
    dealer_arrangement: "",
    settlement_direction: "",
    settlement_type: "",
    counterparty: "OMC Counterparty",
    business_date: "2026-06-11",
    currency_code: "GHS",
    amount: "500",
    contract_reference: "UPPF-CONTRACT-1",
    evidence_reference: "UPPF-EVIDENCE-1",
    adjustment_reference: null,
    parent_event_id: null,
    correction_of_event_id: null,
    ...overrides,
  }
}

function config(overrides: Partial<FinancialConfigRow> = {}): FinancialConfigRow {
  return {
    id: "33333333-3333-4333-8333-333333333333",
    business_id: BUSINESS,
    event_type: "uppf_claim",
    dealer_arrangement: "",
    settlement_direction: "",
    settlement_type: "",
    principal_agent: null,
    revenue_presentation: null,
    debit_account_id: DEBIT,
    credit_account_id: CREDIT,
    requires_contract_reference: true,
    requires_evidence_reference: true,
    allow_over_settlement: false,
    version: 1,
    effective_start_date: "2026-01-01",
    effective_end_date: "2026-12-31",
    status: "approved",
    created_by: "user-maker",
    approved_by: "user-checker",
    approved_at: "2026-01-01T00:00:00Z",
    ...overrides,
  }
}

function event(overrides: Partial<FinancialEventRow> = {}): FinancialEventRow {
  return {
    id: "44444444-4444-4444-8444-444444444444",
    business_id: BUSINESS,
    integration_id: null,
    source_system: "manual",
    external_event_id: "UPPF-CLAIM-1",
    external_version: 1,
    event_type: "uppf_claim",
    dealer_arrangement: "",
    settlement_direction: "",
    settlement_type: "",
    counterparty: "OMC Counterparty",
    business_date: "2026-06-11",
    currency_code: "GHS",
    product_id: null,
    quantity: null,
    unit: null,
    declared_amount: "500.00",
    contract_reference: "UPPF-CONTRACT-1",
    evidence_reference: "UPPF-EVIDENCE-1",
    adjustment_reference: null,
    parent_event_id: null,
    correction_of_event_id: null,
    status: "validated",
    journal_entry_id: null,
    posted_at: null,
    recognition_status: null,
    settled_amount: "0.00",
    adjustment_amount: "0.00",
    settled_at: null,
    payload_digest: "a".repeat(64),
    checksum: "a".repeat(16),
    received_by: "user-maker",
    received_at: "2026-06-11T00:00:00Z",
    ...overrides,
  }
}

describe("validateFinancialEventInput", () => {
  it("accepts a valid UPPF claim and normalizes the amount", () => {
    const result = validateFinancialEventInput(baseInput())
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.amount).toBe("500.00")
      expect(result.value.currency_code).toBe("GHS")
      expect(result.value.dealer_arrangement).toBe("")
    }
  })

  it("requires a dealer arrangement for dealer events and forbids it for UPPF", () => {
    const missing = validateFinancialEventInput(
      baseInput({ event_type: "dealer_recognition", dealer_arrangement: "" })
    )
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.errors.some((e) => e.message.includes("dealer arrangement"))).toBe(true)

    const forbidden = validateFinancialEventInput(
      baseInput({ event_type: "uppf_claim", dealer_arrangement: "independent" })
    )
    expect(forbidden.ok).toBe(false)
  })

  it("requires parent, direction and type for settlements", () => {
    const result = validateFinancialEventInput(
      baseInput({ event_type: "uppf_settlement" })
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      const text = result.errors.map((e) => e.message).join(" ")
      expect(text).toContain("original event")
      expect(text).toContain("settlement type")
      expect(text).toContain("direction")
    }
  })

  it("requires a corrected document for adjustments and a non-zero amount", () => {
    const zero = validateFinancialEventInput(
      baseInput({ event_type: "uppf_adjustment", amount: "0.00" })
    )
    expect(zero.ok).toBe(false)
    if (!zero.ok) {
      const text = zero.errors.map((e) => e.message).join(" ")
      expect(text).toContain("corrected document")
      expect(text).toContain("must not be zero")
    }
    const negative = validateFinancialEventInput(
      baseInput({
        event_type: "uppf_adjustment",
        amount: "-50.00",
        correction_of_event_id: "55555555-5555-4555-8555-555555555555",
      })
    )
    expect(negative.ok).toBe(true)
    if (negative.ok) expect(negative.value.amount).toBe("-50.00")
  })

  it("rejects negative amounts for ordinary events, bad dates, bad currency and partial product data", () => {
    expect(validateFinancialEventInput(baseInput({ amount: "-1.00" })).ok).toBe(false)
    expect(validateFinancialEventInput(baseInput({ business_date: "2026-02-30" })).ok).toBe(false)
    expect(validateFinancialEventInput(baseInput({ currency_code: "ghs" })).ok).toBe(true)
    expect(validateFinancialEventInput(baseInput({ currency_code: "GH" })).ok).toBe(false)
    expect(
      validateFinancialEventInput(
        baseInput({ product_id: "66666666-6666-4666-8666-666666666666" })
      ).ok
    ).toBe(false)
  })
})

describe("canonical digest", () => {
  it("normalizes equivalent decimal representations to the same digest", () => {
    const a = validateFinancialEventInput(baseInput({ amount: "500" }))
    const b = validateFinancialEventInput(baseInput({ amount: "500.00" }))
    expect(a.ok && b.ok).toBe(true)
    if (a.ok && b.ok) {
      expect(computeFinancialEventDigest(a.value)).toBe(computeFinancialEventDigest(b.value))
      expect(canonicalFinancialEventPayload(a.value)).toContain('"amount":"500.00"')
      expect(financialChecksumFromDigest(computeFinancialEventDigest(a.value))).toHaveLength(16)
    }
  })

  it("changes when a financial field or evidence changes", () => {
    const base = validateFinancialEventInput(baseInput())
    const changed = validateFinancialEventInput(baseInput({ evidence_reference: "OTHER" }))
    expect(base.ok && changed.ok).toBe(true)
    if (base.ok && changed.ok) {
      expect(computeFinancialEventDigest(base.value)).not.toBe(
        computeFinancialEventDigest(changed.value)
      )
    }
  })
})

describe("balances and expected lines", () => {
  it("computes outstanding and never goes negative", () => {
    expect(financialOutstanding(event({ settled_amount: "200.00" }))).toBe("300.00")
    expect(financialOutstanding(event({ settled_amount: "500.00" }))).toBe("0.00")
    expect(financialOutstanding(event({ settled_amount: "600.00" }))).toBe("0.00")
    expect(financialOutstanding(event({ adjustment_amount: "-50.00" }))).toBe("450.00")
    expect(
      financialOutstanding(event({ adjustment_amount: "-50.00", settled_amount: "450.00" }))
    ).toBe("0.00")
    expect(formatFinancialAmount("12.5")).toBe("12.50")
  })

  it("builds positive, negative (adjustment) and previously-recognised lines", () => {
    const positive = expectedFinancialLines({
      config: { debit_account_id: DEBIT, credit_account_id: CREDIT },
      event: { declared_amount: "500.00", event_type: "uppf_claim" },
      previouslyRecognized: false,
    })
    expect(positive).toEqual([
      { account_id: DEBIT, debit: "500.00", credit: "0.00", description: "Recognition debit" },
      { account_id: CREDIT, debit: "0.00", credit: "500.00", description: "Recognition credit" },
    ])

    const negative = expectedFinancialLines({
      config: { debit_account_id: DEBIT, credit_account_id: CREDIT },
      event: { declared_amount: "-50.00", event_type: "uppf_adjustment" },
      previouslyRecognized: false,
    })
    expect(negative).toEqual([
      { account_id: CREDIT, debit: "50.00", credit: "0.00", description: "Adjustment debit" },
      { account_id: DEBIT, debit: "0.00", credit: "50.00", description: "Adjustment credit" },
    ])

    expect(
      expectedFinancialLines({
        config: { debit_account_id: DEBIT, credit_account_id: CREDIT },
        event: { declared_amount: "500.00", event_type: "uppf_claim" },
        previouslyRecognized: true,
      })
    ).toEqual([])
  })
})

describe("approved snapshots", () => {
  it("captures the approved policy, amount and balanced lines deterministically", () => {
    const snapshot = buildFinancialSnapshot({
      event: event(),
      config: config(),
      previouslyRecognized: false,
    })
    expect(snapshot.subject).toBe("financial_event")
    expect(snapshot.policy_id).toBe(config().id)
    expect(snapshot.policy_version).toBe(1)
    expect(snapshot.amount).toBe("500.00")
    expect(snapshot.review_kind).toBe("original")
    expect(snapshotTotals(snapshot).balanced).toBe(true)
    const hash = computeFinancialSnapshotHash(snapshot)
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(computeFinancialSnapshotHash({ ...snapshot })).toBe(hash)
  })

  it("changes the hash when the posting date or approved inputs change", () => {
    const snapshot = buildFinancialSnapshot({
      event: event(),
      config: config(),
      previouslyRecognized: false,
    })
    const hash = computeFinancialSnapshotHash(snapshot)
    expect(
      computeFinancialSnapshotHash({ ...snapshot, posting_date: "2026-06-30" })
    ).not.toBe(hash)
    expect(
      computeFinancialSnapshotHash({ ...snapshot, policy_version: 2 })
    ).not.toBe(hash)
  })

  it("records settlement parent and outstanding balance in the snapshot", () => {
    const settlement = event({
      event_type: "uppf_settlement",
      settlement_direction: "inbound",
      settlement_type: "payment",
      parent_event_id: "77777777-7777-4777-8777-777777777777",
      declared_amount: "200.00",
    })
    const snapshot = buildFinancialSnapshot({
      event: settlement,
      config: config({ event_type: "uppf_settlement", settlement_direction: "inbound", settlement_type: "payment" }),
      previouslyRecognized: false,
      parentOutstanding: "500",
    })
    expect(snapshot.parent_event_id).toBe(settlement.parent_event_id)
    expect(snapshot.parent_outstanding_before).toBe("500.00")
    expect(snapshot.settlement_type).toBe("payment")
  })

  it("builds a reversal that negates the original lines and links the review", () => {
    const original = buildFinancialSnapshot({
      event: event(),
      config: config(),
      previouslyRecognized: false,
    })
    const reversal = buildFinancialReversalSnapshot({
      originalSnapshot: original,
      originalReviewId: "88888888-8888-4888-8888-888888888888",
      event: event(),
      postingDate: "2026-06-30",
    })
    expect(reversal.review_kind).toBe("reversal")
    expect(reversal.reverses_review_id).toBe("88888888-8888-4888-8888-888888888888")
    expect(reversal.lines.map((line) => [line.debit, line.credit])).toEqual([
      ["0.00", "500.00"],
      ["500.00", "0.00"],
    ])
    expect(snapshotTotals(reversal).balanced).toBe(true)
    expect(computeFinancialSnapshotHash(reversal)).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe("configuration resolution", () => {
  it("selects the approved configuration covering the document scope and date", () => {
    const oldConfig = config({ id: "old", version: 1, effective_end_date: "2026-05-31" })
    const current = config({ id: "current", version: 2 })
    const draft = config({ id: "draft", version: 3, status: "draft" })
    const otherScope = config({ id: "other", dealer_arrangement: "independent", event_type: "dealer_recognition" })
    const selected = findFinancialConfig(
      [oldConfig, current, draft, otherScope],
      event()
    )
    expect(selected?.id).toBe("current")
  })

  it("returns null when no approved configuration covers the event", () => {
    expect(
      findFinancialConfig([config({ status: "draft" })], event())
    ).toBeNull()
    expect(
      findFinancialConfig([config({ effective_end_date: "2026-01-31" })], event())
    ).toBeNull()
  })
})
