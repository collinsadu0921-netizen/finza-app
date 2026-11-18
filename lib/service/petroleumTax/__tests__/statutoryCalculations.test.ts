/**
 * Stage 09 pure statutory helpers. Synthetic data only; no statutory rate,
 * deadline or responsible party is asserted.
 */

import { describe, it, expect } from "@jest/globals"
import {
  calculateOutstanding,
  calculateStatutoryDueDate,
  computeStatutoryFingerprint,
  filingStatusFromRecords,
  amountsEqual,
  sumAmounts,
} from "../statutory/calculations"

describe("statutory due dates", () => {
  it("derives the due date from approved month offset and day", () => {
    expect(calculateStatutoryDueDate("2026-01-31", { due_month_offset: 1, due_day_of_month: 21 }))
      .toBe("2026-02-21")
    expect(calculateStatutoryDueDate("2026-01-31", { due_month_offset: 1, due_day_of_month: 31 }))
      .toBe("2026-02-28")
    expect(calculateStatutoryDueDate("2026-12-31", { due_month_offset: 1, due_day_of_month: 15 }))
      .toBe("2027-01-15")
  })

  it("returns null when no approved due-date rule exists", () => {
    expect(calculateStatutoryDueDate("2026-06-30", null)).toBeNull()
    expect(calculateStatutoryDueDate("not-a-date", { due_month_offset: 1, due_day_of_month: 21 }))
      .toBeNull()
  })
})

describe("statutory outstanding balances", () => {
  it("separates payments, credits and signed adjustments", () => {
    const partial = calculateOutstanding("1000.00", [
      { entry_type: "payment", amount: "400.00", journal_entry_id: "je-1" },
      { entry_type: "credit", amount: "100.00", journal_entry_id: "je-2" },
    ])
    expect(partial.paid).toBe("500.00")
    expect(partial.linkedPaid).toBe("500.00")
    expect(partial.outstanding).toBe("500.00")
    expect(partial.paymentStatus).toBe("partially_paid")

    const adjusted = calculateOutstanding("1000.00", [
      { entry_type: "payment", amount: "400.00", journal_entry_id: "je-1" },
      { entry_type: "adjustment", amount: "-50.00" },
    ])
    expect(adjusted.outstanding).toBe("650.00")

    const settled = calculateOutstanding("100.00", [
      { entry_type: "payment", amount: "100.00", journal_entry_id: "je-1" },
    ])
    expect(settled.outstanding).toBe("0.00")
    expect(settled.paymentStatus).toBe("settled")

    const evidenceOnly = calculateOutstanding("100.00", [
      { entry_type: "payment", amount: "100.00" },
    ])
    expect(evidenceOnly.outstanding).toBe("0.00")
    expect(evidenceOnly.paymentStatus).toBe("evidence_recorded")
  })

  it("never reports a negative outstanding balance", () => {
    const result = calculateOutstanding("100.00", [
      { entry_type: "payment", amount: "150.00", journal_entry_id: "je-1" },
    ])
    expect(result.outstanding).toBe("0.00")
    expect(result.paymentStatus).toBe("settled")
  })
})

describe("filing state", () => {
  it("uses the latest version and distinguishes amendments", () => {
    expect(filingStatusFromRecords([]).status).toBe("not_filed")
    expect(filingStatusFromRecords([{ status: "filed", version: 1 }]).status).toBe("filed")
    expect(
      filingStatusFromRecords([
        { status: "amended", version: 1 },
        { status: "filed", version: 2 },
      ]).status
    ).toBe("filed")
    expect(
      filingStatusFromRecords([{ status: "amendment_required", version: 1 }]).status
    ).toBe("amendment_required")
  })
})

describe("fingerprints", () => {
  it("is deterministic and changes when a source changes", () => {
    const a = computeStatutoryFingerprint({ batch: "b1", net: "100.00", line: "1" })
    const b = computeStatutoryFingerprint({ batch: "b1", net: "100.00", line: "1" })
    const c = computeStatutoryFingerprint({ batch: "b1", net: "100.01", line: "1" })
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
  })

  it("aggregates exact decimal strings and respects the 0.01 tolerance", () => {
    expect(sumAmounts(["1.10", "2.20", "3.30"])).toBe("6.60")
    expect(amountsEqual("100.00", "100.01")).toBe(true)
    expect(amountsEqual("100.00", "100.02")).toBe(false)
  })
})
