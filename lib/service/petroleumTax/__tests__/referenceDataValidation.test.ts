/**
 * Petroleum reference-data validators (Stage 02).
 *
 * Covers: product code/unit validation, litres vs kilograms distinctness,
 * component classification validation, pricing-window date validation and
 * overlap detection, source provenance validation, and tenant mapping input.
 */

import { describe, it, expect } from "@jest/globals"
import {
  validatePetroleumProductInput,
  validatePetroleumComponentInput,
  validatePetroleumPricingWindowInput,
  petroleumPricingWindowOverlapsExisting,
  findPetroleumPricingWindowConflicts,
  validatePetroleumSourceInput,
  validatePetroleumProductMappingInput,
  PETROLEUM_MEASUREMENT_UNITS,
  PETROLEUM_COMPONENT_CLASSIFICATIONS,
} from "../referenceDataValidation"

const SOURCE_ID = "11111111-1111-4111-8111-111111111111"
const PRODUCT_ID = "22222222-2222-4222-8222-222222222222"

describe("validatePetroleumProductInput", () => {
  const validPetrol = {
    code: "PETROL",
    name: "Petrol (Gasoline)",
    npa_product_classification: "Gasoline",
    unit: "litres",
    source_id: SOURCE_ID,
  }

  it("accepts a valid petrol product measured in litres", () => {
    const result = validatePetroleumProductInput(validPetrol)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.unit).toBe("litres")
      expect(result.value.is_active).toBe(true)
    }
  })

  it("accepts LPG measured in kilograms — distinct from litres", () => {
    const result = validatePetroleumProductInput({
      ...validPetrol,
      code: "LPG",
      name: "Liquefied Petroleum Gas (LPG)",
      unit: "kilograms",
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value.unit).toBe("kilograms")
  })

  it("rejects any unit outside litres/kilograms (gallons, kg, l, empty)", () => {
    for (const unit of ["gallons", "kg", "l", "litre", "KG", "", null, 5]) {
      const result = validatePetroleumProductInput({ ...validPetrol, unit: unit as never })
      expect(result.ok).toBe(false)
    }
  })

  it("keeps litres and kilograms as distinct canonical units", () => {
    expect(PETROLEUM_MEASUREMENT_UNITS).toEqual(["litres", "kilograms"])
  })

  it("normalizes the code to uppercase and rejects invalid code characters", () => {
    const lower = validatePetroleumProductInput({ ...validPetrol, code: "diesel" })
    expect(lower.ok).toBe(true)
    if (lower.ok) expect(lower.value.code).toBe("DIESEL")

    for (const code of ["A", "TOO-LONG-CODE-WAY-OVER-THIRTY-TWO-CHARS", "BAD CODE!", "di_esel#", ""]) {
      const result = validatePetroleumProductInput({ ...validPetrol, code })
      expect(result.ok).toBe(false)
    }
  })

  it("requires a valid source reference and validates dates", () => {
    expect(validatePetroleumProductInput({ ...validPetrol, source_id: "nope" }).ok).toBe(false)
    expect(
      validatePetroleumProductInput({ ...validPetrol, source_id: SOURCE_ID, effective_date: "2026-13-01" }).ok
    ).toBe(false)
    expect(
      validatePetroleumProductInput({ ...validPetrol, source_id: SOURCE_ID, effective_date: "2026-01-16" }).ok
    ).toBe(true)
  })
})

describe("validatePetroleumComponentInput", () => {
  const validSpt = {
    code: "SPT",
    name: "Special Petroleum Tax",
    classification: "statutory_tax",
    source_id: SOURCE_ID,
  }

  it("accepts the five supported classifications", () => {
    for (const classification of PETROLEUM_COMPONENT_CLASSIFICATIONS) {
      const result = validatePetroleumComponentInput({ ...validSpt, classification })
      expect(result.ok).toBe(true)
    }
    expect(PETROLEUM_COMPONENT_CLASSIFICATIONS).toEqual([
      "statutory_tax",
      "statutory_levy",
      "regulatory_margin",
      "commercial_margin",
      "claim_recovery",
    ])
  })

  it("rejects classifications outside the controlled list (e.g. plain 'margin' or 'tax')", () => {
    for (const classification of ["margin", "tax", "levy", "gsl", "cit", "", null]) {
      const result = validatePetroleumComponentInput({
        ...validSpt,
        classification: classification as never,
      })
      expect(result.ok).toBe(false)
    }
  })

  it("requires code, name and source", () => {
    expect(validatePetroleumComponentInput({ ...validSpt, name: "" }).ok).toBe(false)
    expect(validatePetroleumComponentInput({ ...validSpt, source_id: null }).ok).toBe(false)
    expect(validatePetroleumComponentInput(null).ok).toBe(false)
  })
})

describe("validatePetroleumPricingWindowInput", () => {
  const validWindow = {
    window_code: "2026-01-A",
    start_date: "2026-01-01",
    end_date: "2026-01-15",
    source_id: SOURCE_ID,
  }

  it("accepts the normal first-half window and second-half window (general by default)", () => {
    const general = validatePetroleumPricingWindowInput(validWindow)
    expect(general.ok).toBe(true)
    if (general.ok) {
      expect(general.value.applicability).toBe("all_products")
      expect(general.value.supersedes_window_id).toBeNull()
    }
    expect(
      validatePetroleumPricingWindowInput({
        ...validWindow,
        window_code: "2026-01-B",
        start_date: "2026-01-16",
        end_date: "2026-01-31",
      }).ok
    ).toBe(true)
  })

  it("accepts an exceptional official window with arbitrary dates", () => {
    expect(
      validatePetroleumPricingWindowInput({
        ...validWindow,
        window_code: "2026-EX-REVISED",
        start_date: "2026-02-05",
        end_date: "2026-02-09",
      }).ok
    ).toBe(true)
  })

  it("requires product_ids on specific_products windows and forbids them on general windows", () => {
    const specific = validatePetroleumPricingWindowInput({
      ...validWindow,
      applicability: "specific_products",
      product_ids: [PRODUCT_ID],
    })
    expect(specific.ok).toBe(true)
    if (specific.ok) expect(specific.value.applicability).toBe("specific_products")

    expect(
      validatePetroleumPricingWindowInput({ ...validWindow, applicability: "specific_products" }).ok
    ).toBe(false)
    expect(
      validatePetroleumPricingWindowInput({ ...validWindow, product_ids: [PRODUCT_ID] }).ok
    ).toBe(false)
  })

  it("validates the supersedes reference", () => {
    expect(
      validatePetroleumPricingWindowInput({ ...validWindow, supersedes_window_id: PRODUCT_ID }).ok
    ).toBe(true)
    expect(
      validatePetroleumPricingWindowInput({ ...validWindow, supersedes_window_id: "junk" }).ok
    ).toBe(false)
  })

  it("rejects end dates before start dates and malformed dates", () => {
    expect(
      validatePetroleumPricingWindowInput({ ...validWindow, end_date: "2025-12-31" }).ok
    ).toBe(false)
    expect(validatePetroleumPricingWindowInput({ ...validWindow, start_date: "01/01/2026" }).ok).toBe(false)
    expect(validatePetroleumPricingWindowInput({ ...validWindow, end_date: null }).ok).toBe(false)
    expect(validatePetroleumPricingWindowInput({ ...validWindow, source_id: "abc" }).ok).toBe(false)
    expect(
      validatePetroleumPricingWindowInput({ ...validWindow, applicability: "some_products" }).ok
    ).toBe(false)
  })

  it("validates product applicability ids", () => {
    const result = validatePetroleumPricingWindowInput({
      ...validWindow,
      applicability: "specific_products",
      product_ids: [PRODUCT_ID, "not-a-uuid"],
    })
    expect(result.ok).toBe(false)
  })
})

describe("petroleumPricingWindowOverlapsExisting", () => {
  const firstHalf = { start_date: "2026-01-01", end_date: "2026-01-15" }
  const secondHalf = { start_date: "2026-01-16", end_date: "2026-01-31" }

  it("does not flag the normal 1st-15th / 16th-month-end split", () => {
    expect(petroleumPricingWindowOverlapsExisting(secondHalf, [firstHalf])).toBe(false)
    expect(petroleumPricingWindowOverlapsExisting(firstHalf, [secondHalf])).toBe(false)
  })

  it("flags inclusive boundary contact (a window ending on the 15th and one starting on the 15th)", () => {
    expect(
      petroleumPricingWindowOverlapsExisting(
        { start_date: "2026-01-15", end_date: "2026-01-20" },
        [firstHalf]
      )
    ).toBe(true)
  })

  it("flags full containment and partial overlap", () => {
    expect(
      petroleumPricingWindowOverlapsExisting({ start_date: "2026-01-02", end_date: "2026-01-03" }, [firstHalf])
    ).toBe(true)
    expect(
      petroleumPricingWindowOverlapsExisting({ start_date: "2026-01-10", end_date: "2026-02-10" }, [firstHalf])
    ).toBe(true)
  })

  it("returns false against an empty catalogue", () => {
    expect(petroleumPricingWindowOverlapsExisting(firstHalf, [])).toBe(false)
  })
})

describe("findPetroleumPricingWindowConflicts (scope-aware)", () => {
  const GENERAL = {
    id: "w-general",
    applicability: "all_products",
    superseded_by_window_id: null,
    start_date: "2026-01-01",
    end_date: "2026-01-15",
    product_ids: [],
  }
  const LPG_WINDOW = {
    id: "w-lpg",
    applicability: "specific_products",
    superseded_by_window_id: null,
    start_date: "2026-01-05",
    end_date: "2026-01-10",
    product_ids: ["lpg-id"],
  }
  const DIESEL_WINDOW = {
    id: "w-diesel",
    applicability: "specific_products",
    superseded_by_window_id: null,
    start_date: "2026-01-01",
    end_date: "2026-01-15",
    product_ids: ["diesel-id"],
  }
  const existing = [GENERAL, LPG_WINDOW, DIESEL_WINDOW]

  it("lets windows for different products overlap the same dates", () => {
    const candidate = {
      start_date: "2026-01-01",
      end_date: "2026-01-15",
      applicability: "specific_products",
      product_ids: ["petrol-id"],
    }
    expect(findPetroleumPricingWindowConflicts(candidate, existing)).toEqual([])
  })

  it("lets a product-specific exception overlap the general window", () => {
    const candidate = {
      start_date: "2026-01-08",
      end_date: "2026-01-15",
      applicability: "specific_products",
      product_ids: ["petrol-id"],
    }
    expect(findPetroleumPricingWindowConflicts(candidate, existing)).toEqual([])
  })

  it("rejects a conflicting window for the same product and dates", () => {
    const candidate = {
      start_date: "2026-01-09",
      end_date: "2026-01-12",
      applicability: "specific_products",
      product_ids: ["lpg-id"],
    }
    const conflicts = findPetroleumPricingWindowConflicts(candidate, existing)
    expect(conflicts.map((w) => w.id)).toEqual(["w-lpg"])
  })

  it("rejects overlapping general windows", () => {
    const candidate = {
      start_date: "2026-01-15",
      end_date: "2026-01-31",
      applicability: "all_products",
      product_ids: [],
    }
    const conflicts = findPetroleumPricingWindowConflicts(candidate, existing)
    expect(conflicts.map((w) => w.id)).toEqual(["w-general"])
  })

  it("never conflicts with superseded windows (authorized supersession resolves it)", () => {
    const superseded = {
      ...LPG_WINDOW,
      superseded_by_window_id: "w-replacement",
    }
    const candidate = {
      start_date: "2026-01-05",
      end_date: "2026-01-10",
      applicability: "specific_products",
      product_ids: ["lpg-id"],
    }
    expect(findPetroleumPricingWindowConflicts(candidate, [GENERAL, superseded])).toEqual([])
  })
})

describe("validatePetroleumSourceInput", () => {
  const validSource = {
    issuing_authority: "National Petroleum Authority",
    document_title: "NPA Petroleum Product Pricing — January 2026",
  }

  it("accepts a minimal valid source and defaults the version label", () => {
    const result = validatePetroleumSourceInput(validSource)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value.version_label).toBe("1")
  })

  it("validates URLs and checksums", () => {
    expect(validatePetroleumSourceInput({ ...validSource, source_url: "ftp://bad" }).ok).toBe(false)
    expect(
      validatePetroleumSourceInput({ ...validSource, source_url: "https://npa.gov.gh/example" }).ok
    ).toBe(true)
    expect(validatePetroleumSourceInput({ ...validSource, file_checksum: "short" }).ok).toBe(false)
    expect(
      validatePetroleumSourceInput({ ...validSource, file_checksum: "sha256:abcdef0123456789" }).ok
    ).toBe(true)
  })

  it("validates dates and the supersedes reference", () => {
    expect(
      validatePetroleumSourceInput({ ...validSource, publication_date: "2026-02-30" }).ok
    ).toBe(false)
    expect(
      validatePetroleumSourceInput({ ...validSource, supersedes_source_id: SOURCE_ID }).ok
    ).toBe(true)
    expect(
      validatePetroleumSourceInput({ ...validSource, supersedes_source_id: "junk" }).ok
    ).toBe(false)
  })

  it("requires authority and title", () => {
    expect(validatePetroleumSourceInput({ ...validSource, issuing_authority: "N" }).ok).toBe(false)
    expect(validatePetroleumSourceInput({ ...validSource, document_title: "" }).ok).toBe(false)
  })
})

describe("validatePetroleumProductMappingInput", () => {
  it("accepts a valid OMC mapping and rejects invalid ones", () => {
    const valid = { product_id: PRODUCT_ID, omc_product_code: "PMS-001" }
    expect(validatePetroleumProductMappingInput(valid).ok).toBe(true)

    expect(validatePetroleumProductMappingInput({ ...valid, product_id: "nope" }).ok).toBe(false)
    expect(validatePetroleumProductMappingInput({ ...valid, omc_product_code: "  " }).ok).toBe(false)
    expect(
      validatePetroleumProductMappingInput({ ...valid, omc_product_code: "x".repeat(65) }).ok
    ).toBe(false)
    expect(validatePetroleumProductMappingInput({ ...valid, is_active: "yes" }).ok).toBe(false)
  })
})
