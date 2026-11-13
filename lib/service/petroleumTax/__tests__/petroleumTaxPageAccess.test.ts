/**
 * Petroleum Tax page access guard (server-side route rejection).
 * Disabled businesses must never resolve to "available" — the page renders 404.
 */

import { describe, it, expect } from "@jest/globals"
import { resolvePetroleumTaxPageAccess } from "../petroleumTaxPageAccess"
import type { PracticeClientBooksContext } from "@/lib/practice/resolvePracticeClientBooksContext"

function createMockSupabase(settingsRow: { enabled: boolean } | null) {
  const maybeSingle = jest.fn().mockResolvedValue({ data: settingsRow, error: null })
  const select = jest.fn().mockReturnValue({ eq: jest.fn().mockReturnValue({ maybeSingle }) })
  const from = jest.fn().mockReturnValue({ select })
  return { from }
}

const SERVICE_CTX: PracticeClientBooksContext = { kind: "service", businessId: "biz-1" }
const PRACTICE_CTX: PracticeClientBooksContext = {
  kind: "practice",
  businessId: "biz-1",
  clientName: "Client",
  accessLevel: "read",
  firmId: "firm-1",
  engagementId: "eng-1",
}
const DENIED_CTX: PracticeClientBooksContext = { kind: "denied", reason: "CROSS_BUSINESS_DENIED" }
const NO_CONTEXT_CTX: PracticeClientBooksContext = { kind: "no_context" }

describe("resolvePetroleumTaxPageAccess", () => {
  it("rejects a Service business without a settings row (module disabled)", async () => {
    const supabase = createMockSupabase(null)
    const access = await resolvePetroleumTaxPageAccess({
      supabase: supabase as never,
      context: SERVICE_CTX,
      businessId: "biz-1",
    })
    expect(access).toEqual({ kind: "unavailable" })
  })

  it("rejects a Service business whose row has enabled false", async () => {
    const supabase = createMockSupabase({ enabled: false })
    const access = await resolvePetroleumTaxPageAccess({
      supabase: supabase as never,
      context: SERVICE_CTX,
      businessId: "biz-1",
    })
    expect(access).toEqual({ kind: "unavailable" })
  })

  it("allows an authorized, enabled Service business", async () => {
    const supabase = createMockSupabase({ enabled: true })
    const access = await resolvePetroleumTaxPageAccess({
      supabase: supabase as never,
      context: SERVICE_CTX,
      businessId: "biz-1",
    })
    expect(access).toEqual({ kind: "available", businessId: "biz-1" })
  })

  it("allows an enabled business viewed through a Practice client-books context", async () => {
    const supabase = createMockSupabase({ enabled: true })
    const access = await resolvePetroleumTaxPageAccess({
      supabase: supabase as never,
      context: PRACTICE_CTX,
      businessId: "biz-1",
    })
    expect(access).toEqual({ kind: "available", businessId: "biz-1" })
  })

  it("rejects denied page contexts (no module access)", async () => {
    const supabase = createMockSupabase({ enabled: true })
    const access = await resolvePetroleumTaxPageAccess({
      supabase: supabase as never,
      context: DENIED_CTX,
      businessId: "biz-1",
    })
    expect(access).toEqual({ kind: "unavailable" })
  })

  it("rejects when no business context can be resolved", async () => {
    const supabase = createMockSupabase({ enabled: true })
    const access = await resolvePetroleumTaxPageAccess({
      supabase: supabase as never,
      context: NO_CONTEXT_CTX,
      businessId: null,
    })
    expect(access).toEqual({ kind: "unavailable" })
    // No tenant query should even run without a business scope.
    expect(supabase.from).not.toHaveBeenCalled()
  })
})
