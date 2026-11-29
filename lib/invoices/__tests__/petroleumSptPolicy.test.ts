/**
 * Stage 14 Fix 05 — approved SPT policy resolution.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { resolveInvoiceSptPolicy } from "../petroleumSptPolicy"

const BUSINESS = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const PRODUCT = "product-pms"

function client(options: {
  component?: { id: string } | null
  policies?: Array<Record<string, unknown>>
  policyError?: boolean
  componentError?: boolean
} = {}) {
  const policies = options.policies ?? [
    {
      id: "policy-1",
      version: 1,
      remitting_arrangement: "omc_remits",
      liability_account_id: "account-1",
      effective_start_date: "2026-01-01",
      effective_end_date: "2026-12-31",
    },
  ]
  return {
    from: jest.fn((table: string) => {
      if (table === "petroleum_price_components") {
        const builder: any = {}
        builder.select = jest.fn(() => builder)
        builder.eq = jest.fn(() => builder)
        builder.maybeSingle = jest.fn(() =>
          Promise.resolve({
            data: options.component === undefined ? { id: "component-spt" } : options.component,
            error: options.componentError ? { message: "boom" } : null,
          })
        )
        return builder
      }
      if (table === "petroleum_tax_business_policies") {
        const builder: any = {}
        builder.select = jest.fn(() => builder)
        builder.eq = jest.fn(() => builder)
        builder.lte = jest.fn(() => builder)
        builder.gte = jest.fn(() => builder)
        builder.order = jest.fn(() =>
          Promise.resolve({
            data: options.policyError ? null : policies,
            error: options.policyError ? { message: "boom" } : null,
          })
        )
        return builder
      }
      throw new Error(`Unexpected table ${table}`)
    }),
  } as any
}

describe("resolveInvoiceSptPolicy", () => {
  beforeEach(() => jest.clearAllMocks())

  it("resolves an OMC-remits policy", async () => {
    const result = await resolveInvoiceSptPolicy(client(), BUSINESS, PRODUCT, "2026-11-24")
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.policy.remittingArrangement).toBe("omc_remits")
    expect(result.policy.liabilityAccountId).toBe("account-1")
  })

  it("resolves a BIDEC-remits policy without a liability account", async () => {
    const result = await resolveInvoiceSptPolicy(
      client({
        policies: [
          {
            id: "policy-1",
            version: 1,
            remitting_arrangement: "bidec_remits",
            liability_account_id: null,
            effective_start_date: "2026-01-01",
            effective_end_date: "2026-12-31",
          },
        ],
      }),
      BUSINESS,
      PRODUCT,
      "2026-11-24"
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.policy.remittingArrangement).toBe("bidec_remits")
  })

  it("fails closed when no policy covers the date", async () => {
    const result = await resolveInvoiceSptPolicy(
      client({ policies: [] }),
      BUSINESS,
      PRODUCT,
      "2026-11-24"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_SPT_POLICY_UNRESOLVED")
  })

  it("fails closed on conflicting policies", async () => {
    const result = await resolveInvoiceSptPolicy(
      client({
        policies: [
          {
            id: "policy-1",
            version: 2,
            remitting_arrangement: "omc_remits",
            liability_account_id: "account-1",
            effective_start_date: "2026-01-01",
            effective_end_date: "2026-12-31",
          },
          {
            id: "policy-2",
            version: 1,
            remitting_arrangement: "bidec_remits",
            liability_account_id: null,
            effective_start_date: "2026-01-01",
            effective_end_date: "2026-12-31",
          },
        ],
      }),
      BUSINESS,
      PRODUCT,
      "2026-11-24"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_SPT_POLICY_CONFLICT")
  })

  it("requires a liability account for OMC-remits", async () => {
    const result = await resolveInvoiceSptPolicy(
      client({
        policies: [
          {
            id: "policy-1",
            version: 1,
            remitting_arrangement: "omc_remits",
            liability_account_id: null,
            effective_start_date: "2026-01-01",
            effective_end_date: "2026-12-31",
          },
        ],
      }),
      BUSINESS,
      PRODUCT,
      "2026-11-24"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_SPT_POLICY_UNRESOLVED")
  })

  it("fails when the SPT component is missing", async () => {
    const result = await resolveInvoiceSptPolicy(
      client({ component: null }),
      BUSINESS,
      PRODUCT,
      "2026-11-24"
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("PETROLEUM_SPT_POLICY_UNRESOLVED")
  })
})
