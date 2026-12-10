/**
 * External fuel-movement validation and canonical digest (Stage 02).
 *
 * Structural/format validation only. The database ingestion RPC re-validates
 * the integration, tenant product mapping, unit, quantity, idempotency and
 * matching inside one transaction. Nothing here calculates COGS, releases
 * inventory value, creates invoices or posts journals.
 */

import { createHash } from "crypto"
import { compareDecimalStrings, normalizeDecimal } from "../decimal"

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STRICT_ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const QUANTITY_PATTERN = /^-?\d{1,12}(\.\d{1,6})?$/
const CHECKSUM_PATTERN = /^[0-9a-f]{16,64}$/

export const FUEL_MOVEMENT_TYPES = [
  "receipt",
  "sale",
  "return",
  "adjustment",
  "reversal",
  "correction",
] as const

export type FuelMovementType = (typeof FUEL_MOVEMENT_TYPES)[number]

export type FuelMovementInput = {
  external_movement_id: string
  external_version: number
  movement_type: FuelMovementType
  omc_product_code: string
  product_id: string
  quantity: string
  unit: "litres"
  business_date: string
  source_reference: string | null
  supplier_bill_number: string | null
  supplier_line_reference: string | null
  sales_batch_reference: string | null
  parent_external_movement_id: string | null
  parent_external_version: number | null
  correction_of_external_movement_id: string | null
  correction_of_external_version: number | null
  reversal_reason: string | null
  notes: string | null
  checksum: string
}

export type FuelMovementValidationResult =
  | { ok: true; value: FuelMovementInput }
  | { ok: false; errors: Array<{ code: string; message: string }> }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isValidIsoDate(value: string): boolean {
  if (!STRICT_ISO_DATE.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function optionalText(value: unknown, max = 200): string | null | undefined {
  if (value == null || value === "") return null
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (trimmed.length < 1 || trimmed.length > max) return undefined
  return trimmed
}

function optionalUuid(value: unknown): string | null | undefined {
  if (value == null || value === "") return null
  if (typeof value !== "string" || !UUID_PATTERN.test(value.trim())) return undefined
  return value.trim().toLowerCase()
}

function optionalVersion(value: unknown): number | null | undefined {
  if (value == null || value === "") return null
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) return value
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value)
    return Number.isInteger(parsed) && parsed >= 1 ? parsed : undefined
  }
  return undefined
}

export function isFuelMovementType(value: unknown): value is FuelMovementType {
  return typeof value === "string" && (FUEL_MOVEMENT_TYPES as readonly string[]).includes(value)
}

export function validateFuelMovementInput(raw: unknown): FuelMovementValidationResult {
  if (!isRecord(raw)) {
    return {
      ok: false,
      errors: [{ code: "MALFORMED_PAYLOAD", message: "Request body must be a JSON object" }],
    }
  }
  const errors: Array<{ code: string; message: string }> = []

  const externalMovementId =
    typeof raw.external_movement_id === "string" ? raw.external_movement_id.trim() : ""
  if (externalMovementId.length < 1 || externalMovementId.length > 128) {
    errors.push({
      code: "MOVEMENT_INVALID",
      message: "external_movement_id is required (1-128 characters)",
    })
  }

  const externalVersion =
    typeof raw.external_version === "number" && Number.isInteger(raw.external_version)
      ? raw.external_version
      : typeof raw.external_version === "string" && /^\d+$/.test(raw.external_version)
        ? Number(raw.external_version)
        : null
  if (externalVersion == null || externalVersion < 1) {
    errors.push({ code: "MOVEMENT_INVALID", message: "external_version must be an integer >= 1" })
  }

  const movementType = raw.movement_type
  if (!isFuelMovementType(movementType)) {
    errors.push({ code: "MOVEMENT_INVALID", message: "Unsupported movement_type" })
  }

  const omcProductCode =
    typeof raw.omc_product_code === "string" ? raw.omc_product_code.trim() : ""
  if (omcProductCode.length < 1 || omcProductCode.length > 64) {
    errors.push({ code: "MOVEMENT_INVALID", message: "omc_product_code is required (1-64 characters)" })
  }

  const productId = optionalUuid(raw.product_id)
  if (productId == null) {
    errors.push({ code: "MOVEMENT_INVALID", message: "product_id must be a UUID" })
  }

  const quantity =
    typeof raw.quantity === "string" ? raw.quantity.trim() : ""
  if (!QUANTITY_PATTERN.test(quantity)) {
    errors.push({
      code: "MOVEMENT_INVALID",
      message: "quantity must be a decimal string with at most 6 decimals",
    })
  } else if (isFuelMovementType(movementType)) {
    if (movementType === "reversal") {
      if (compareDecimalStrings(quantity, "0", 6) !== 0) {
        errors.push({ code: "MOVEMENT_INVALID", message: "A reversal must carry quantity 0" })
      }
    } else if (movementType === "adjustment") {
      if (compareDecimalStrings(quantity, "0", 6) === 0) {
        errors.push({ code: "MOVEMENT_INVALID", message: "A stock adjustment cannot be zero" })
      }
    } else if (movementType === "correction") {
      if (compareDecimalStrings(quantity, "0", 6) === 0) {
        errors.push({ code: "MOVEMENT_INVALID", message: "A correction quantity cannot be zero" })
      }
    } else if (compareDecimalStrings(quantity, "0", 6) <= 0) {
      errors.push({ code: "MOVEMENT_INVALID", message: "quantity must be positive" })
    }
  }

  const unit = raw.unit
  if (unit !== "litres") {
    errors.push({ code: "MOVEMENT_INVALID", message: "unit must be litres" })
  }

  const businessDate = typeof raw.business_date === "string" ? raw.business_date.trim() : ""
  if (!isValidIsoDate(businessDate)) {
    errors.push({ code: "MOVEMENT_INVALID", message: "business_date must be a valid ISO date" })
  }

  const sourceReference = optionalText(raw.source_reference)
  const supplierBillNumber = optionalText(raw.supplier_bill_number)
  const supplierLineReference = optionalText(raw.supplier_line_reference)
  const salesBatchReference = optionalText(raw.sales_batch_reference)
  for (const [label, value] of [
    ["source_reference", sourceReference],
    ["supplier_bill_number", supplierBillNumber],
    ["supplier_line_reference", supplierLineReference],
    ["sales_batch_reference", salesBatchReference],
  ] as const) {
    if (value === undefined) {
      errors.push({ code: "MOVEMENT_INVALID", message: `${label} must be 1-200 characters` })
    }
  }

  const parentExternalMovementId =
    typeof raw.parent_external_movement_id === "string"
      ? raw.parent_external_movement_id.trim()
      : null
  if (
    parentExternalMovementId != null &&
    (parentExternalMovementId.length < 1 || parentExternalMovementId.length > 128)
  ) {
    errors.push({
      code: "MOVEMENT_INVALID",
      message: "parent_external_movement_id must be 1-128 characters",
    })
  }
  const parentExternalVersion = optionalVersion(raw.parent_external_version)
  if (parentExternalVersion === undefined) {
    errors.push({
      code: "MOVEMENT_INVALID",
      message: "parent_external_version must be an integer >= 1",
    })
  }

  const correctionOfExternalMovementId =
    typeof raw.correction_of_external_movement_id === "string"
      ? raw.correction_of_external_movement_id.trim()
      : null
  if (
    correctionOfExternalMovementId != null &&
    (correctionOfExternalMovementId.length < 1 || correctionOfExternalMovementId.length > 128)
  ) {
    errors.push({
      code: "MOVEMENT_INVALID",
      message: "correction_of_external_movement_id must be 1-128 characters",
    })
  }
  const correctionOfExternalVersion = optionalVersion(raw.correction_of_external_version)
  if (correctionOfExternalVersion === undefined) {
    errors.push({
      code: "MOVEMENT_INVALID",
      message: "correction_of_external_version must be an integer >= 1",
    })
  }

  const reversalReason = optionalText(raw.reversal_reason, 500)
  if (reversalReason === undefined) {
    errors.push({ code: "MOVEMENT_INVALID", message: "reversal_reason must be 1-500 characters" })
  }
  const notes = optionalText(raw.notes, 1000)
  if (notes === undefined) {
    errors.push({ code: "MOVEMENT_INVALID", message: "notes must be 1-1000 characters" })
  }

  if (isFuelMovementType(movementType)) {
    if (movementType === "receipt" && !supplierBillNumber) {
      errors.push({
        code: "MOVEMENT_INVALID",
        message: "A receipt requires supplier_bill_number for exact matching",
      })
    }
    if (movementType === "reversal" && !parentExternalMovementId) {
      errors.push({
        code: "MOVEMENT_INVALID",
        message: "A reversal requires parent_external_movement_id",
      })
    }
    if (movementType === "reversal" && !reversalReason) {
      errors.push({
        code: "MOVEMENT_INVALID",
        message: "A reversal requires reversal_reason",
      })
    }
    if (movementType === "correction" && !correctionOfExternalMovementId) {
      errors.push({
        code: "MOVEMENT_INVALID",
        message: "A correction requires correction_of_external_movement_id",
      })
    }
    if (
      movementType !== "reversal" &&
      movementType !== "return" &&
      movementType !== "adjustment" &&
      parentExternalMovementId
    ) {
      errors.push({
        code: "MOVEMENT_INVALID",
        message: "Only return, adjustment or reversal movements may reference a parent",
      })
    }
    if (movementType !== "correction" && correctionOfExternalMovementId) {
      errors.push({
        code: "MOVEMENT_INVALID",
        message: "Only a correction may reference a corrected movement",
      })
    }
  }

  const checksum =
    typeof raw.checksum === "string" ? raw.checksum.trim().toLowerCase() : ""
  if (!CHECKSUM_PATTERN.test(checksum)) {
    errors.push({
      code: "MOVEMENT_INVALID",
      message: "checksum must be 16-64 lowercase hex characters",
    })
  }

  if (errors.length > 0) return { ok: false, errors }

  return {
    ok: true,
    value: {
      external_movement_id: externalMovementId,
      external_version: externalVersion as number,
      movement_type: movementType as FuelMovementType,
      omc_product_code: omcProductCode,
      product_id: productId as string,
      quantity: normalizeDecimal(quantity, 6),
      unit: "litres",
      business_date: businessDate,
      source_reference: sourceReference ?? null,
      supplier_bill_number: supplierBillNumber ?? null,
      supplier_line_reference: supplierLineReference ?? null,
      sales_batch_reference: salesBatchReference ?? null,
      parent_external_movement_id: parentExternalMovementId ?? null,
      parent_external_version: parentExternalVersion ?? null,
      correction_of_external_movement_id: correctionOfExternalMovementId ?? null,
      correction_of_external_version: correctionOfExternalVersion ?? null,
      reversal_reason: reversalReason ?? null,
      notes: notes ?? null,
      checksum,
    },
  }
}

/** Canonical document representation used for the SHA-256 digest. */
export function canonicalFuelMovementPayload(input: FuelMovementInput): string {
  return JSON.stringify({
    external_movement_id: input.external_movement_id,
    external_version: input.external_version,
    movement_type: input.movement_type,
    omc_product_code: input.omc_product_code,
    product_id: input.product_id,
    quantity: normalizeDecimal(input.quantity, 6),
    unit: input.unit,
    business_date: input.business_date,
    source_reference: input.source_reference,
    supplier_bill_number: input.supplier_bill_number,
    supplier_line_reference: input.supplier_line_reference,
    sales_batch_reference: input.sales_batch_reference,
    parent_external_movement_id: input.parent_external_movement_id,
    parent_external_version: input.parent_external_version,
    correction_of_external_movement_id: input.correction_of_external_movement_id,
    correction_of_external_version: input.correction_of_external_version,
    reversal_reason: input.reversal_reason,
    notes: input.notes,
  })
}

export function computeFuelMovementDigest(input: FuelMovementInput): string {
  return createHash("sha256")
    .update(canonicalFuelMovementPayload(input), "utf8")
    .digest("hex")
}
