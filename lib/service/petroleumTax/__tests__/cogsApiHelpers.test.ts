/**
 * Stage 03 COGS API error mapping.
 */

import { describe, it, expect } from "@jest/globals"
import { mapCogsRpcError } from "../cogs/cogsApiHelpers"

describe("mapCogsRpcError", () => {
  it("maps authorization failures to 403", () => {
    expect(mapCogsRpcError({ message: "PETROLEUM_COGS_FORBIDDEN: no access" }).status).toBe(403)
    expect(mapCogsRpcError({ message: "PETROLEUM_COGS_READONLY: read only" }).status).toBe(403)
  })

  it("maps sale and inventory conflicts to 409", () => {
    expect(mapCogsRpcError({ message: "PETROLEUM_COGS_INSUFFICIENT_RECEIVED: too much" }).status).toBe(409)
    expect(mapCogsRpcError({ message: "PETROLEUM_COGS_INSUFFICIENT_INVENTORY: no value" }).status).toBe(409)
    expect(mapCogsRpcError({ message: "PETROLEUM_COGS_DUPLICATE_SALE: duplicate" }).status).toBe(409)
  })

  it("maps missing policy or cost basis to 422", () => {
    expect(mapCogsRpcError({ message: "PETROLEUM_COGS_POLICY_REQUIRED: no policy" }).status).toBe(422)
    expect(mapCogsRpcError({ message: "PETROLEUM_COGS_COST_BASIS_MISSING: no cost" }).status).toBe(422)
  })

  it("maps locked accounting periods to 409", () => {
    expect(
      mapCogsRpcError({
        message:
          "Accounting period is locked (period_start: 2026-12-01). Posting is blocked for all entries.",
      }).status
    ).toBe(409)
  })

  it("does not leak unknown database errors", () => {
    const mapped = mapCogsRpcError({ message: "some internal database failure" })
    expect(mapped.status).toBe(500)
    expect(mapped.message).not.toMatch(/internal database failure/)
  })
})
