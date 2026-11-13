/**
 * Petroleum reference-data validation (Stage 02).
 *
 * Pure validators shared by the platform-admin maintenance APIs and the
 * tenant OMC mapping API. They deliberately do NOT accept rates, formulas or
 * posting mappings — those belong to Stage 03+ after approval workflows.
 *
 * Measurement rules:
 * - litres and kilograms are the only supported units and stay distinct;
 * - no unit conversion is performed or implied anywhere in this module.
 */

export const PETROLEUM_MEASUREMENT_UNITS = ["litres", "kilograms"] as const
export type PetroleumMeasurementUnit = (typeof PETROLEUM_MEASUREMENT_UNITS)[number]

/**
 * Component classifications. Not every NPA price-build-up component is a tax:
 * statutory taxes and levies are distinguished from regulatory/distribution
 * margins, commercial margins, and claims/recoveries. GSL and CIT are NOT
 * per-litre petroleum pricing components and have no place in this catalogue.
 */
export const PETROLEUM_COMPONENT_CLASSIFICATIONS = [
  "statutory_tax",
  "statutory_levy",
  "regulatory_margin",
  "commercial_margin",
  "claim_recovery",
] as const
export type PetroleumComponentClassification =
  (typeof PETROLEUM_COMPONENT_CLASSIFICATIONS)[number]

/** Catalogue identifier: uppercase letters/digits/hyphen/underscore, 2-32 chars. */
export const PETROLEUM_CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{1,31}$/

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STRICT_ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const URL_PATTERN = /^https?:\/\/\S+$/i

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string }

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
}

function trimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function optionalString(value: unknown, maxLength: number): string | null | undefined {
  if (value == null) return null
  const trimmed = trimmedString(value)
  if (trimmed == null) return null
  if (trimmed.length > maxLength) {
    throw new RangeError(`too long`)
  }
  return trimmed
}

function requiredString(value: unknown, field: string, minLength: number, maxLength: number):
  ValidationResult<string> {
  if (typeof value !== "string" || value.trim().length < minLength) {
    return { ok: false, error: `${field} is required (${minLength}-${maxLength} characters)` }
  }
  const trimmed = value.trim()
  if (trimmed.length > maxLength) {
    return { ok: false, error: `${field} must be at most ${maxLength} characters` }
  }
  return { ok: true, value: trimmed }
}

function validateUuid(value: unknown, field: string): ValidationResult<string> {
  if (typeof value !== "string" || !UUID_PATTERN.test(value.trim())) {
    return { ok: false, error: `${field} must be a valid UUID` }
  }
  return { ok: true, value: value.trim().toLowerCase() }
}

function validateOptionalUuid(value: unknown, field: string): ValidationResult<string | null> {
  if (value == null || (typeof value === "string" && value.trim() === "")) {
    return { ok: true, value: null }
  }
  return validateUuid(value, field)
}

function isValidIsoDate(value: string): boolean {
  if (!STRICT_ISO_DATE.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  if (Number.isNaN(parsed.getTime())) return false
  return parsed.toISOString().slice(0, 10) === value
}

function validateRequiredDate(value: unknown, field: string): ValidationResult<string> {
  if (typeof value !== "string" || !isValidIsoDate(value.trim())) {
    return { ok: false, error: `${field} is required and must be an ISO date (YYYY-MM-DD)` }
  }
  return { ok: true, value: value.trim() }
}

function validateOptionalDate(value: unknown, field: string): ValidationResult<string | null> {
  if (value == null || (typeof value === "string" && value.trim() === "")) {
    return { ok: true, value: null }
  }
  const result = validateRequiredDate(value, field)
  return result.ok ? { ok: true, value: result.value } : { ok: false, error: result.error }
}

function validateOptionalUrl(value: unknown, field: string): ValidationResult<string | null> {
  if (value == null || (typeof value === "string" && value.trim() === "")) {
    return { ok: true, value: null }
  }
  const trimmed = (value as string).trim()
  if (!URL_PATTERN.test(trimmed) || trimmed.length > 500) {
    return { ok: false, error: `${field} must be a valid http(s) URL (max 500 characters)` }
  }
  return { ok: true, value: trimmed }
}

// ─── Products ────────────────────────────────────────────────────────────────

export type PetroleumProductInput = {
  code: string
  name: string
  npa_product_classification: string | null
  /** Litres and kilograms are distinct; no conversion is ever applied. */
  unit: PetroleumMeasurementUnit
  is_active: boolean
  effective_date: string | null
  source_id: string
}

export function validatePetroleumProductInput(raw: unknown): ValidationResult<PetroleumProductInput> {
  if (!isRecord(raw)) return { ok: false, error: "Request body must be a JSON object" }

  const code = typeof raw.code === "string" ? raw.code.trim().toUpperCase() : ""
  if (!PETROLEUM_CODE_PATTERN.test(code)) {
    return {
      ok: false,
      error: "code must be 2-32 characters of uppercase letters, digits, hyphen or underscore",
    }
  }

  const name = requiredString(raw.name, "name", 1, 120)
  if (!name.ok) return name

  let npaClassification: string | null
  try {
    npaClassification = optionalString(raw.npa_product_classification, 120) ?? null
  } catch {
    return { ok: false, error: "npa_product_classification must be at most 120 characters" }
  }

  const unitRaw = typeof raw.unit === "string" ? raw.unit.trim().toLowerCase() : ""
  if (!PETROLEUM_MEASUREMENT_UNITS.includes(unitRaw as PetroleumMeasurementUnit)) {
    return {
      ok: false,
      error: `unit must be one of: ${PETROLEUM_MEASUREMENT_UNITS.join(", ")} (litres and kilograms are distinct and never converted)`,
    }
  }
  const unit = unitRaw as PetroleumMeasurementUnit

  if (raw.is_active != null && typeof raw.is_active !== "boolean") {
    return { ok: false, error: "is_active must be a boolean" }
  }

  const effectiveDate = validateOptionalDate(raw.effective_date, "effective_date")
  if (!effectiveDate.ok) return effectiveDate

  const sourceId = validateUuid(raw.source_id, "source_id")
  if (!sourceId.ok) return sourceId

  return {
    ok: true,
    value: {
      code,
      name: name.value,
      npa_product_classification: npaClassification,
      unit,
      is_active: raw.is_active == null ? true : (raw.is_active as boolean),
      effective_date: effectiveDate.value,
      source_id: sourceId.value,
    },
  }
}

// ─── Price components ────────────────────────────────────────────────────────

export type PetroleumComponentInput = {
  code: string
  name: string
  classification: PetroleumComponentClassification
  description: string | null
  source_id: string
}

export function validatePetroleumComponentInput(raw: unknown): ValidationResult<PetroleumComponentInput> {
  if (!isRecord(raw)) return { ok: false, error: "Request body must be a JSON object" }

  const code = typeof raw.code === "string" ? raw.code.trim().toUpperCase() : ""
  if (!PETROLEUM_CODE_PATTERN.test(code)) {
    return {
      ok: false,
      error: "code must be 2-32 characters of uppercase letters, digits, hyphen or underscore",
    }
  }

  const name = requiredString(raw.name, "name", 1, 120)
  if (!name.ok) return name

  if (
    typeof raw.classification !== "string" ||
    !PETROLEUM_COMPONENT_CLASSIFICATIONS.includes(
      raw.classification as PetroleumComponentClassification
    )
  ) {
    return {
      ok: false,
      error: `classification must be one of: ${PETROLEUM_COMPONENT_CLASSIFICATIONS.join(", ")}`,
    }
  }

  let description: string | null
  try {
    description = optionalString(raw.description, 500) ?? null
  } catch {
    return { ok: false, error: "description must be at most 500 characters" }
  }

  const sourceId = validateUuid(raw.source_id, "source_id")
  if (!sourceId.ok) return sourceId

  return {
    ok: true,
    value: {
      code,
      name: name.value,
      classification: raw.classification as PetroleumComponentClassification,
      description,
      source_id: sourceId.value,
    },
  }
}

// ─── Pricing windows ─────────────────────────────────────────────────────────

export type PetroleumPricingWindowApplicability = "all_products" | "specific_products"

export type PetroleumPricingWindowInput = {
  window_code: string
  start_date: string
  end_date: string
  publication_reference: string | null
  notes: string | null
  source_id: string
  /** 'all_products' (default) = general window; 'specific_products' requires product_ids. */
  applicability: PetroleumPricingWindowApplicability
  product_ids: string[]
  /** Authorized replacement: the current window this new window supersedes. */
  supersedes_window_id: string | null
}

export function validatePetroleumPricingWindowInput(raw: unknown): ValidationResult<PetroleumPricingWindowInput> {
  if (!isRecord(raw)) return { ok: false, error: "Request body must be a JSON object" }

  const windowCode = typeof raw.window_code === "string" ? raw.window_code.trim().toUpperCase() : ""
  if (!PETROLEUM_CODE_PATTERN.test(windowCode)) {
    return {
      ok: false,
      error:
        "window_code must be 2-32 characters of uppercase letters, digits, hyphen or underscore",
    }
  }

  const startDate = validateRequiredDate(raw.start_date, "start_date")
  if (!startDate.ok) return startDate
  const endDate = validateRequiredDate(raw.end_date, "end_date")
  if (!endDate.ok) return endDate

  if (endDate.value < startDate.value) {
    return { ok: false, error: "end_date must be on or after start_date" }
  }

  let publicationReference: string | null
  try {
    publicationReference = optionalString(raw.publication_reference, 200) ?? null
  } catch {
    return { ok: false, error: "publication_reference must be at most 200 characters" }
  }

  let notes: string | null
  try {
    notes = optionalString(raw.notes, 500) ?? null
  } catch {
    return { ok: false, error: "notes must be at most 500 characters" }
  }

  const sourceId = validateUuid(raw.source_id, "source_id")
  if (!sourceId.ok) return sourceId

  const applicabilityRaw =
    typeof raw.applicability === "string" && raw.applicability.trim() !== ""
      ? (raw.applicability as string).trim()
      : "all_products"
  if (applicabilityRaw !== "all_products" && applicabilityRaw !== "specific_products") {
    return {
      ok: false,
      error: "applicability must be one of: all_products, specific_products",
    }
  }
  const applicability = applicabilityRaw as PetroleumPricingWindowApplicability

  const productIds: string[] = []
  if (raw.product_ids != null) {
    if (!Array.isArray(raw.product_ids)) {
      return { ok: false, error: "product_ids must be an array of UUIDs" }
    }
    for (const candidate of raw.product_ids) {
      const productId = validateUuid(candidate, "product_ids entry")
      if (!productId.ok) return productId
      if (!productIds.includes(productId.value)) productIds.push(productId.value)
    }
  }

  if (applicability === "specific_products" && productIds.length === 0) {
    return {
      ok: false,
      error: "specific_products windows require at least one product_id",
    }
  }
  if (applicability === "all_products" && productIds.length > 0) {
    return {
      ok: false,
      error: "all_products (general) windows must not declare product_ids",
    }
  }

  const supersedes = validateOptionalUuid(raw.supersedes_window_id, "supersedes_window_id")
  if (!supersedes.ok) return supersedes

  return {
    ok: true,
    value: {
      window_code: windowCode,
      start_date: startDate.value,
      end_date: endDate.value,
      publication_reference: publicationReference,
      notes,
      source_id: sourceId.value,
      applicability,
      product_ids: productIds,
      supersedes_window_id: supersedes.value,
    },
  }
}

/**
 * True when [candidateStart, candidateEnd] (inclusive) overlaps any existing
 * window. Inclusive comparison: a window ending on the 15th and one starting
 * on the 15th conflict, which matches the NPA 1st-15th / 16th-month-end split.
 */
export function petroleumPricingWindowOverlapsExisting(
  candidate: { start_date: string; end_date: string },
  existing: Array<{ start_date: string; end_date: string }>
): boolean {
  return existing.some(
    (w) => candidate.start_date <= w.end_date && w.start_date <= candidate.end_date
  )
}

/** A window as loaded for conflict checking (current or superseded). */
export type ExistingPetroleumPricingWindow = {
  id: string
  applicability: string
  superseded_by_window_id: string | null
  start_date: string
  end_date: string
  product_ids: string[]
}

/**
 * Scope-aware conflict detection, mirroring the database constraints:
 * - two current GENERAL windows may not overlap;
 * - two current SPECIFIC windows may not overlap on a shared product —
 *   windows for different products never conflict;
 * - a specific window never conflicts with a general window (that is the
 *   sanctioned exception model: specific takes precedence for its products);
 * - superseded windows never conflict (authorized supersession resolves it).
 */
export function findPetroleumPricingWindowConflicts(
  candidate: {
    start_date: string
    end_date: string
    applicability: string
    product_ids: string[]
  },
  existing: ExistingPetroleumPricingWindow[]
): ExistingPetroleumPricingWindow[] {
  return existing.filter((window) => {
    if (window.superseded_by_window_id != null) return false
    if (
      candidate.start_date > window.end_date ||
      window.start_date > candidate.end_date
    ) {
      return false
    }
    if (candidate.applicability === "all_products") {
      return window.applicability === "all_products"
    }
    if (window.applicability !== "specific_products") return false
    return candidate.product_ids.some((id) => window.product_ids.includes(id))
  })
}

// ─── Reference sources ───────────────────────────────────────────────────────

export type PetroleumSourceInput = {
  issuing_authority: string
  document_title: string
  document_reference_number: string | null
  source_url: string | null
  publication_date: string | null
  effective_date: string | null
  /** Present only when an actual file is retained; never implies legal approval. */
  file_checksum: string | null
  version_label: string
  supersedes_source_id: string | null
}

const CHECKSUM_PATTERN = /^[A-Za-z0-9:._-]{8,128}$/

export function validatePetroleumSourceInput(raw: unknown): ValidationResult<PetroleumSourceInput> {
  if (!isRecord(raw)) return { ok: false, error: "Request body must be a JSON object" }

  const authority = requiredString(raw.issuing_authority, "issuing_authority", 2, 100)
  if (!authority.ok) return authority

  const title = requiredString(raw.document_title, "document_title", 1, 300)
  if (!title.ok) return title

  let referenceNumber: string | null
  try {
    referenceNumber = optionalString(raw.document_reference_number, 100) ?? null
  } catch {
    return { ok: false, error: "document_reference_number must be at most 100 characters" }
  }

  const sourceUrl = validateOptionalUrl(raw.source_url, "source_url")
  if (!sourceUrl.ok) return sourceUrl

  const publicationDate = validateOptionalDate(raw.publication_date, "publication_date")
  if (!publicationDate.ok) return publicationDate
  const effectiveDate = validateOptionalDate(raw.effective_date, "effective_date")
  if (!effectiveDate.ok) return effectiveDate

  let fileChecksum: string | null
  try {
    fileChecksum = optionalString(raw.file_checksum, 128) ?? null
  } catch {
    return { ok: false, error: "file_checksum must be at most 128 characters" }
  }
  if (fileChecksum != null && !CHECKSUM_PATTERN.test(fileChecksum)) {
    return {
      ok: false,
      error: "file_checksum must be 8-128 characters of letters, digits, colon, dot, underscore or hyphen",
    }
  }

  let versionLabel = "1"
  if (raw.version_label != null) {
    const trimmed = trimmedString(raw.version_label as string)
    if (trimmed == null || trimmed.length > 40) {
      return { ok: false, error: "version_label must be 1-40 characters" }
    }
    versionLabel = trimmed
  }

  const supersedes = validateOptionalUuid(raw.supersedes_source_id, "supersedes_source_id")
  if (!supersedes.ok) return supersedes

  return {
    ok: true,
    value: {
      issuing_authority: authority.value,
      document_title: title.value,
      document_reference_number: referenceNumber,
      source_url: sourceUrl.value,
      publication_date: publicationDate.value,
      effective_date: effectiveDate.value,
      file_checksum: fileChecksum,
      version_label: versionLabel,
      supersedes_source_id: supersedes.value,
    },
  }
}

// ─── Tenant OMC product mappings ─────────────────────────────────────────────

export type PetroleumProductMappingInput = {
  product_id: string
  omc_product_code: string
  is_active: boolean
}

export function validatePetroleumProductMappingInput(raw: unknown): ValidationResult<PetroleumProductMappingInput> {
  if (!isRecord(raw)) return { ok: false, error: "Request body must be a JSON object" }

  const productId = validateUuid(raw.product_id, "product_id")
  if (!productId.ok) return productId

  const omcCode = requiredString(raw.omc_product_code, "omc_product_code", 1, 64)
  if (!omcCode.ok) return omcCode

  if (raw.is_active != null && typeof raw.is_active !== "boolean") {
    return { ok: false, error: "is_active must be a boolean" }
  }

  return {
    ok: true,
    value: {
      product_id: productId.value,
      omc_product_code: omcCode.value,
      is_active: raw.is_active == null ? true : (raw.is_active as boolean),
    },
  }
}
