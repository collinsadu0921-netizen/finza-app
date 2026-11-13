/**
 * Petroleum Tax navigation wiring.
 *
 * Covers:
 * - the nav item route/tier,
 * - the route → permission rule for /service/petroleum-tax,
 * - nav filtering by role (existing filterServiceNavSections behaviour),
 * - neighbouring service routes keep their existing permissions (regression).
 */

import { describe, it, expect } from "@jest/globals"
import { petroleumTaxNavItem, PETROLEUM_TAX_ROUTE_PATH } from "../petroleumTaxNav"
import {
  getRequiredPermissionForPath,
  normalizePathForPermission,
} from "@/lib/nav/routePermissionRules"
import { filterServiceNavSections } from "@/lib/nav/filterServiceNavSections"

describe("petroleumTaxNavItem", () => {
  it("builds a business-scoped route", () => {
    const item = petroleumTaxNavItem("biz-1")
    expect(item.label).toBe("Petroleum Tax")
    expect(item.route).toBe("/service/petroleum-tax?business_id=biz-1")
    expect(item.minTier).toBe("business")
  })

  it("builds a plain route when no business id is in scope", () => {
    const item = petroleumTaxNavItem(null)
    expect(item.route).toBe(PETROLEUM_TAX_ROUTE_PATH)
  })
})

describe("Petroleum Tax route permission rule", () => {
  it("requires accounting.view for the module route and its sub-routes", () => {
    expect(getRequiredPermissionForPath("/service/petroleum-tax")).toBe("accounting.view")
    expect(getRequiredPermissionForPath("/service/petroleum-tax/rules")).toBe("accounting.view")
  })

  it("does not change neighbouring service route permissions", () => {
    expect(getRequiredPermissionForPath("/service/materials")).toBe("jobs.view")
    expect(getRequiredPermissionForPath("/service/health")).toBe("accounting.view")
    expect(getRequiredPermissionForPath("/service/accounting/cit")).toBe("accounting.view")
    expect(getRequiredPermissionForPath("/service/jobs")).toBe("jobs.view")
  })
})

describe("Petroleum Tax nav visibility by role", () => {
  const sections = [
    {
      title: "Tax & compliance",
      items: [
        { label: "VAT Report", route: "/reports/vat" },
        { label: "Withholding Tax", route: "/service/accounting/wht" },
        petroleumTaxNavItem("biz-1"),
      ],
    },
  ]

  it("keeps the item for owners", () => {
    const filtered = filterServiceNavSections(sections, { role: "owner", customPermissions: null })
    expect(filtered[0].items.map((i) => i.label)).toContain("Petroleum Tax")
  })

  it("keeps the item for accountants (accounting.view)", () => {
    const filtered = filterServiceNavSections(sections, {
      role: "accountant",
      customPermissions: null,
    })
    expect(filtered[0].items.map((i) => i.label)).toContain("Petroleum Tax")
  })

  it("drops the item for staff (no accounting.view — the whole section is filtered)", () => {
    const filtered = filterServiceNavSections(sections, { role: "staff", customPermissions: null })
    expect(filtered).toEqual([])
  })

  it("drops the item for managers while existing reports.view items stay (existing behaviour unchanged)", () => {
    const filtered = filterServiceNavSections(sections, {
      role: "manager",
      customPermissions: null,
    })
    const labels = filtered[0].items.map((i) => i.label)
    expect(labels).not.toContain("Petroleum Tax")
    expect(labels).not.toContain("Withholding Tax") // existing accounting.view item, unchanged
    expect(labels).toContain("VAT Report")
  })

  it("normalizes query-string routes before permission lookup", () => {
    expect(
      getRequiredPermissionForPath(normalizePathForPermission("/service/petroleum-tax?business_id=biz-1"))
    ).toBe("accounting.view")
  })
})
