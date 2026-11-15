/**
 * OMC ingestion payload validation (contract v1).
 *
 * Covers: decimal strings (never JS numbers), unit enums, quantity precision,
 * line limits, checksum/version/date rules, correction references, and the
 * valid/invalid fixtures.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "fs"
import { join } from "path"
import {
  validateIngestionPayload,
  INGESTION_MAX_LINES,
} from "../ingestionValidation"

const validFixture = JSON.parse(
  readFileSync(join(process.cwd(), "fixtures", "petroleum-ingestion", "sales-batch-v1.json"), "utf8")
)
const invalidFixture = JSON.parse(
  readFileSync(
    join(process.cwd(), "fixtures", "petroleum-ingestion", "sales-batch-v1-invalid-totals.json"),
    "utf8"
  )
)

const basePayload = {
  external_batch_id: "OMC-001",
  external_version: 1,
  business_date: "2026-01-15",
  timezone: "Africa/Accra",
  currency_code: "GHS",
  record_count: 1,
  checksum: "9f2c1d7a4b3e5c6f8a0b1c2d3e4f5a6b",
  declared_totals: {
    gross: "100.00",
    discounts: "0.00",
    refunds: "0.00",
    net: "100.00",
    cash: "100.00",
    bank: "0.00",
    card: "0.00",
    momo: "0.00",
  },
  lines: [
    {
      product_id: "22222222-2222-4222-8222-222222222222",
      omc_product_code: "PMS-001",
      unit: "litres",
      quantity: "10.000000",
      gross_sales: "100.00",
      discounts: "0.00",
      refunds: "0.00",
      net_sales: "100.00",
      transaction_classification: "sale",
    },
  ],
}

describe("validateIngestionPayload", () => {
  it("accepts the valid v1 fixture with decimal strings preserved exactly", () => {
    const result = validateIngestionPayload(validFixture)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.declared.net).toBe("1950.00")
      expect(result.value.lines[0].quantity).toBe("1000.000000")
      expect(result.value.lines[0].net_sales).toBe("1150.00")
      expect(result.value.checksum).toBe("c39030c92f1ff774cbaeda186ab27859e7f12a400c2261769a577786a2187a1a")
      expect(result.value.batch_kind).toBe("daily_sales_summary")
    }
  })

  it("rejects numeric (floating-point) amounts — only decimal strings are accepted", () => {
    const withNumbers = {
      ...basePayload,
      declared_totals: { ...basePayload.declared_totals, net: 100, gross: 100 },
      lines: [{ ...basePayload.lines[0], quantity: 10, net_sales: 100, gross_sales: 100 }],
    }
    const result = validateIngestionPayload(withNumbers)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors.length).toBeGreaterThan(0)
    }
  })

  it("rejects more than 2 decimal places on amounts and more than 6 on quantities", () => {
    const tooPrecise = {
      ...basePayload,
      declared_totals: { ...basePayload.declared_totals, gross: "100.001", net: "100.001" },
      lines: [{ ...basePayload.lines[0], quantity: "10.0000001" }],
    }
    expect(validateIngestionPayload(tooPrecise).ok).toBe(false)
  })

  it("rejects unsupported units (litres/kilograms only) and unknown classifications", () => {
    expect(
      validateIngestionPayload({
        ...basePayload,
        lines: [{ ...basePayload.lines[0], unit: "gallons" }],
      }).ok
    ).toBe(false)
    expect(
      validateIngestionPayload({
        ...basePayload,
        lines: [{ ...basePayload.lines[0], transaction_classification: "maybe" }],
      }).ok
    ).toBe(false)
  })

  it("validates header fields: version, date, timezone, checksum, record_count", () => {
    for (const patch of [
      { external_version: 0 },
      { external_version: 1.5 },
      { business_date: "15/01/2026" },
      { timezone: "" },
      { checksum: "NOTHEX" },
      { record_count: -1 },
      { currency_code: "cedis" },
      { batch_kind: "supplier_summary" },
    ]) {
      expect(validateIngestionPayload({ ...basePayload, ...patch }).ok).toBe(false)
    }
  })

  it("requires at least one line and no more than the line limit", () => {
    expect(validateIngestionPayload({ ...basePayload, lines: [] }).ok).toBe(false)
    expect(
      validateIngestionPayload({
        ...basePayload,
        record_count: INGESTION_MAX_LINES + 1,
        lines: Array.from({ length: INGESTION_MAX_LINES + 1 }, () => basePayload.lines[0]),
      }).ok
    ).toBe(false)
  })

  it("accepts explicit refund/correction classifications and component amounts", () => {
    const refundLine = {
      ...basePayload.lines[0],
      transaction_classification: "refund",
      gross_sales: "-25.00",
      net_sales: "-25.00",
      component_amounts: [{ component_code: "spt", amount: "-4.50" }],
    }
    const totals = {
      gross: "-25.00",
      discounts: "0.00",
      refunds: "0.00",
      net: "-25.00",
      cash: "-25.00",
      bank: "0.00",
      card: "0.00",
      momo: "0.00",
    }
    const result = validateIngestionPayload({
      ...basePayload,
      declared_totals: totals,
      lines: [refundLine],
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.lines[0].component_amounts?.[0].component_code).toBe("SPT")
    }
  })

  it("validates the correction reference as a UUID when supplied", () => {
    expect(
      validateIngestionPayload({
        ...basePayload,
        correction_of_batch_id: "66666666-6666-4666-8666-666666666666",
      }).ok
    ).toBe(true)
    expect(
      validateIngestionPayload({ ...basePayload, correction_of_batch_id: "batch-1" }).ok
    ).toBe(false)
  })

  it("structurally accepts the invalid-totals fixture (total consistency is enforced in PostgreSQL)", () => {
    // The fixture is structurally valid; the totals arithmetic is rejected by
    // the ingestion RPC (NUMERIC, one transaction) and mapped to 422.
    expect(validateIngestionPayload(invalidFixture).ok).toBe(true)
  })
})
