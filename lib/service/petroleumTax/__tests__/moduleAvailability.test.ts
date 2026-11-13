/**
 * Petroleum Tax module availability helper.
 * Absence of a row (the default for every existing business) must resolve to
 * disabled — fail closed.
 */

import { describe, it, expect } from "@jest/globals"
import { isPetroleumTaxModuleEnabled } from "../moduleAvailability"

function createMockSupabase(settingsRow: { enabled: boolean } | null) {
  const maybeSingle = jest.fn().mockResolvedValue({ data: settingsRow, error: null })
  const select = jest.fn().mockReturnValue({ eq: jest.fn().mockReturnValue({ maybeSingle }) })
  const from = jest.fn().mockReturnValue({ select })
  return { from, maybeSingle }
}

describe("isPetroleumTaxModuleEnabled", () => {
  it("returns false when no settings row exists (default disabled)", async () => {
    const supabase = createMockSupabase(null)
    await expect(isPetroleumTaxModuleEnabled(supabase as never, "biz-1")).resolves.toBe(false)
    expect(supabase.from).toHaveBeenCalledWith("petroleum_tax_module_settings")
    expect(supabase.maybeSingle).toHaveBeenCalled()
  })

  it("returns false when the row exists but enabled is false", async () => {
    const supabase = createMockSupabase({ enabled: false })
    await expect(isPetroleumTaxModuleEnabled(supabase as never, "biz-1")).resolves.toBe(false)
  })

  it("returns true only when the row exists with enabled true", async () => {
    const supabase = createMockSupabase({ enabled: true })
    await expect(isPetroleumTaxModuleEnabled(supabase as never, "biz-1")).resolves.toBe(true)
  })

  it("returns false when the read errors (fail closed)", async () => {
    const maybeSingle = jest.fn().mockResolvedValue({ data: null, error: new Error("boom") })
    const select = jest.fn().mockReturnValue({ eq: jest.fn().mockReturnValue({ maybeSingle }) })
    const from = jest.fn().mockReturnValue({ select })
    const supabase = { from }
    await expect(isPetroleumTaxModuleEnabled(supabase as never, "biz-1")).resolves.toBe(false)
  })
})
