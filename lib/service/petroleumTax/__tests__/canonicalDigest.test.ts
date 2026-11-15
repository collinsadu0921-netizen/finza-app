/**
 * Canonical payload digest (Stage 05 correction of Stage 04).
 * Verifies determinism, decimal normalization and field sensitivity, and that
 * the shipped fixtures carry the correct digest as their checksum.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "fs"
import { join } from "path"
import {
  canonicalBatchPayload,
  computeBatchPayloadDigest,
} from "../canonicalDigest"
import { validateIngestionPayload, type IngestionBatchInput } from "../ingestionValidation"

const validFixture = JSON.parse(
  readFileSync(join(process.cwd(), "fixtures", "petroleum-ingestion", "sales-batch-v1.json"), "utf8")
)
const invalidFixture = JSON.parse(
  readFileSync(
    join(process.cwd(), "fixtures", "petroleum-ingestion", "sales-batch-v1-invalid-totals.json"),
    "utf8"
  )
)

function validatedFixture(): IngestionBatchInput {
  const result = validateIngestionPayload(validFixture)
  if (!result.ok) throw new Error("fixture invalid")
  return result.value
}

describe("canonicalBatchPayload / computeBatchPayloadDigest", () => {
  it("is deterministic for the same content", () => {
    const input = validatedFixture()
    expect(computeBatchPayloadDigest(input)).toBe(computeBatchPayloadDigest(input))
    expect(canonicalBatchPayload(input)).toBe(canonicalBatchPayload(input))
  })

  it("normalizes equivalent decimal spellings to the same digest", () => {
    const base = validatedFixture()
    const variant: IngestionBatchInput = {
      ...base,
      declared: { ...base.declared, net: "1950.0" },
      lines: base.lines.map((line) => ({ ...line, net_sales: line.net_sales.replace("1150.00", "1150.0") })),
    }
    expect(computeBatchPayloadDigest(variant)).toBe(computeBatchPayloadDigest(base))
  })

  it("changes when any material field changes", () => {
    const base = validatedFixture()
    const changedAmount = computeBatchPayloadDigest({
      ...base,
      declared: { ...base.declared, net: "1950.01" },
    })
    const changedLine = computeBatchPayloadDigest({
      ...base,
      lines: base.lines.map((line, index) =>
        index === 0 ? { ...line, quantity: "1000.000001" } : line
      ),
    })
    const changedOptional = computeBatchPayloadDigest({ ...base, outlet_ref: "STATION-02" })
    const baseDigest = computeBatchPayloadDigest(base)

    expect(changedAmount).not.toBe(baseDigest)
    expect(changedLine).not.toBe(baseDigest)
    expect(changedOptional).not.toBe(baseDigest)
  })

  it("does not include the declared checksum in the digest (no circularity)", () => {
    const base = validatedFixture()
    const withDifferentChecksum: IngestionBatchInput = { ...base, checksum: "f".repeat(64) }
    expect(computeBatchPayloadDigest(withDifferentChecksum)).toBe(computeBatchPayloadDigest(base))
  })

  it("the shipped fixture's declared checksum equals the canonical digest", () => {
    expect(validFixture.checksum).toBe(computeBatchPayloadDigest(validatedFixture()))
  })

  it("the invalid-totals fixture carries its correct canonical digest too", () => {
    const result = validateIngestionPayload(invalidFixture)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(invalidFixture.checksum).toBe(computeBatchPayloadDigest(result.value))
    }
  })
})
