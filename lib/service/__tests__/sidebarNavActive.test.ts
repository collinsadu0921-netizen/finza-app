import { describe, it, expect } from "@jest/globals"
import {
  computeWinningSidebarNavPathBases,
  isServiceSidebarNavItemActive,
} from "../sidebarNavActive"

const QUOTES_CANONICAL = "/service/estimates?business_id=biz-1"

describe("Service sidebar Quotes active state", () => {
  it("is active on the canonical estimates list (with query)", () => {
    expect(isServiceSidebarNavItemActive("/service/estimates", QUOTES_CANONICAL)).toBe(true)
    expect(
      isServiceSidebarNavItemActive("/service/estimates/", QUOTES_CANONICAL)
    ).toBe(true)
  })

  it("stays active on legacy quote detail routes", () => {
    expect(
      isServiceSidebarNavItemActive("/estimates/abc-123/view", QUOTES_CANONICAL)
    ).toBe(true)
    expect(isServiceSidebarNavItemActive("/quotes", QUOTES_CANONICAL)).toBe(true)
  })

  it("is not active on other service pages", () => {
    expect(
      isServiceSidebarNavItemActive("/service/invoices", QUOTES_CANONICAL)
    ).toBe(false)
    expect(
      isServiceSidebarNavItemActive("/service/proposals", QUOTES_CANONICAL)
    ).toBe(false)
  })
})

describe("computeWinningSidebarNavPathBases", () => {
  it("wins for the canonical quotes list", () => {
    const wins = computeWinningSidebarNavPathBases("/service/estimates", [
      {
        items: [
          { route: "/service/customers" },
          { route: QUOTES_CANONICAL },
        ],
      },
    ])
    expect([...wins]).toEqual(["/service/estimates"])
  })
})
