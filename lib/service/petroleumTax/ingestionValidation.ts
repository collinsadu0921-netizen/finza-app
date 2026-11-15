/**
 * OMC ingestion payload validation (Stage 04, API contract v1).
 *
 * Structural/format validation only. Decimal amounts and quantities travel as
 * STRINGS (never JavaScript floats) and are passed to PostgreSQL NUMERIC
 * unchanged. The ingestion RPC remains the authoritative validator: it
 * re-checks every value, the tenant product mappings, units, control totals
 * and idempotency inside one transaction.
 *
 * Nothing here calculates petroleum tax, selects rates or decides liability.
 */

export const INGESTION_MAX_LINES = 500
export const INGESTION_MAX_REQUEST_BYTES = 1_000_000

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STRICT_ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const AMOUNT_PATTERN = /^-?\d{1,12}(\.\d{1,2})?$/
const QUANTITY_PATTERN = /^\d{1,12}(\.\d{1,6})?$/
const CHECKSUM_PATTERN = /^[0-9a-f]{16,64}$/
const CODE_PATTERN = /^[A-Z]{3}$/

export type IngestionLineInput = {
  line_no: number
  product_id: string
  omc_product_code: string
  unit: "litres" | "kilograms"
  quantity: string
  gross_sales: string
  discounts: string
  refunds: string
  net_sales: string
  transaction_classification: "sale" | "refund" | "correction"
  component_amounts: Array<{ component_code: string; amount: string }> | null
}

export type IngestionBatchInput = {
  external_batch_id: string
  external_version: number
  batch_kind: "daily_sales_summary"
  business_date: string
  timezone: string
  currency_code: string
  outlet_ref: string | null
  npa_pricing_window_id: string | null
  source_reference: string | null
  record_count: number
  checksum: string
  declared: {
    gross: string
    discounts: string
    refunds: string
    net: string
    cash: string
    bank: string
    card: string
    momo: string
  }
  lines: IngestionLineInput[]
  correction_of_batch_id: string | null
}

export type IngestionValidationResult =
  | { ok: true; value: IngestionBatchInput }
  | { ok: false; errors: Array<{ code: string; message: string }> }

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
}

function isValidIsoDate(value: string): boolean {
  if (!STRICT_ISO_DATE.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function asDecimalString(value: unknown, pattern: RegExp): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return pattern.test(trimmed) ? trimmed : null
}

function optionalUuid(value: unknown): string | null | undefined {
  if (value == null || value === "") return null
  if (typeof value !== "string" || !UUID_PATTERN.test(value.trim())) return undefined
  return value.trim().toLowerCase()
}

export function validateIngestionPayload(raw: unknown): IngestionValidationResult {
  const errors: Array<{ code: string; message: string }> = []
  const fail = (code: string, message: string): IngestionValidationResult => ({
    ok: false,
    errors: [...errors, { code, message }],
  })

  if (!isRecord(raw)) {
    return fail("MALFORMED_PAYLOAD", "Request body must be a JSON object")
  }

  const externalBatchId =
    typeof raw.external_batch_id === "string" ? raw.external_batch_id.trim() : ""
  if (externalBatchId.length < 1 || externalBatchId.length > 128) {
    errors.push({
      code: "BATCH_INVALID",
      message: "external_batch_id is required (1-128 characters)",
    })
  }

  const externalVersion =
    typeof raw.external_version === "number" && Number.isInteger(raw.external_version)
      ? raw.external_version
      : null
  if (externalVersion == null || externalVersion < 1) {
    errors.push({ code: "BATCH_INVALID", message: "external_version must be an integer >= 1" })
  }

  const batchKind = raw.batch_kind == null ? "daily_sales_summary" : raw.batch_kind
  if (batchKind !== "daily_sales_summary") {
    errors.push({
      code: "BATCH_KIND_UNSUPPORTED",
      message: "Only daily_sales_summary is supported in ingestion contract v1",
    })
  }

  const businessDate =
    typeof raw.business_date === "string" ? raw.business_date.trim() : ""
  if (!isValidIsoDate(businessDate)) {
    errors.push({ code: "BATCH_INVALID", message: "business_date must be an ISO date (YYYY-MM-DD)" })
  }

  const timezone = typeof raw.timezone === "string" ? raw.timezone.trim() : ""
  if (timezone.length < 1 || timezone.length > 64) {
    errors.push({ code: "TIMEZONE_INVALID", message: "timezone must be a valid IANA name" })
  }

  const currencyCode =
    typeof raw.currency_code === "string" ? raw.currency_code.trim().toUpperCase() : ""
  if (!CODE_PATTERN.test(currencyCode)) {
    errors.push({ code: "CURRENCY_UNSUPPORTED", message: "currency_code must be a 3-letter ISO code" })
  }

  const outletRef =
    typeof raw.outlet_ref === "string" && raw.outlet_ref.trim() !== ""
      ? raw.outlet_ref.trim()
      : null
  if (outletRef != null && outletRef.length > 120) {
    errors.push({ code: "BATCH_INVALID", message: "outlet_ref must be at most 120 characters" })
  }

  const sourceReference =
    typeof raw.source_reference === "string" && raw.source_reference.trim() !== ""
      ? raw.source_reference.trim()
      : null
  if (sourceReference != null && sourceReference.length > 200) {
    errors.push({ code: "BATCH_INVALID", message: "source_reference must be at most 200 characters" })
  }

  const windowId = optionalUuid(raw.npa_pricing_window_id)
  if (windowId === undefined) {
    errors.push({ code: "WINDOW_INVALID", message: "npa_pricing_window_id must be a UUID" })
  }

  const correctionId = optionalUuid(raw.correction_of_batch_id)
  if (correctionId === undefined) {
    errors.push({ code: "CORRECTION_INVALID", message: "correction_of_batch_id must be a UUID" })
  }

  const recordCount =
    typeof raw.record_count === "number" && Number.isInteger(raw.record_count)
      ? raw.record_count
      : null
  if (recordCount == null || recordCount < 0) {
    errors.push({ code: "BATCH_INVALID", message: "record_count must be an integer >= 0" })
  }

  const checksum = typeof raw.checksum === "string" ? raw.checksum.trim().toLowerCase() : ""
  if (!CHECKSUM_PATTERN.test(checksum)) {
    errors.push({ code: "BATCH_INVALID", message: "checksum must be 16-64 lowercase hex characters" })
  }

  const totalsRaw = isRecord(raw.declared_totals) ? raw.declared_totals : {}
  const declared = {
    gross: asDecimalString(totalsRaw.gross, AMOUNT_PATTERN),
    discounts: asDecimalString(totalsRaw.discounts, AMOUNT_PATTERN),
    refunds: asDecimalString(totalsRaw.refunds, AMOUNT_PATTERN),
    net: asDecimalString(totalsRaw.net, AMOUNT_PATTERN),
    cash: asDecimalString(totalsRaw.cash, AMOUNT_PATTERN),
    bank: asDecimalString(totalsRaw.bank, AMOUNT_PATTERN),
    card: asDecimalString(totalsRaw.card, AMOUNT_PATTERN),
    momo: asDecimalString(totalsRaw.momo, AMOUNT_PATTERN),
  }
  for (const [key, value] of Object.entries(declared)) {
    if (value == null) {
      errors.push({
        code: "TOTALS_INVALID",
        message: `declared_totals.${key} must be a decimal string with at most 2 decimal places`,
      })
    }
  }

  if (!Array.isArray(raw.lines)) {
    return fail("BATCH_INVALID", "lines must be an array")
  }
  if (raw.lines.length < 1 || raw.lines.length > INGESTION_MAX_LINES) {
    errors.push({
      code: "BATCH_INVALID",
      message: `lines must contain between 1 and ${INGESTION_MAX_LINES} entries`,
    })
  }

  const lines: IngestionLineInput[] = []
  raw.lines.forEach((candidate, index) => {
    const lineNumber = index + 1
    if (!isRecord(candidate)) {
      errors.push({ code: "LINE_INVALID", message: `line ${lineNumber} must be an object` })
      return
    }
    const productId = optionalUuid(candidate.product_id)
    if (!productId) {
      errors.push({ code: "PRODUCT_MAPPING_INVALID", message: `line ${lineNumber} product_id must be a UUID` })
    }
    const omcCode =
      typeof candidate.omc_product_code === "string" ? candidate.omc_product_code.trim() : ""
    if (omcCode.length < 1 || omcCode.length > 64) {
      errors.push({
        code: "PRODUCT_MAPPING_INVALID",
        message: `line ${lineNumber} omc_product_code is required (1-64 characters)`,
      })
    }
    const unit = candidate.unit
    if (unit !== "litres" && unit !== "kilograms") {
      errors.push({
        code: "UNIT_MISMATCH",
        message: `line ${lineNumber} unit must be litres or kilograms (they are not interchangeable)`,
      })
    }
    const quantity = asDecimalString(candidate.quantity, QUANTITY_PATTERN)
    if (quantity == null) {
      errors.push({
        code: "LINE_INVALID",
        message: `line ${lineNumber} quantity must be a non-negative decimal string with at most 6 decimal places`,
      })
    }
    const gross = asDecimalString(candidate.gross_sales, AMOUNT_PATTERN)
    const discounts = asDecimalString(candidate.discounts, AMOUNT_PATTERN)
    const refunds = asDecimalString(candidate.refunds, AMOUNT_PATTERN)
    const net = asDecimalString(candidate.net_sales, AMOUNT_PATTERN)
    for (const [field, value] of Object.entries({
      gross_sales: gross,
      discounts,
      refunds,
      net_sales: net,
    })) {
      if (value == null) {
        errors.push({
          code: "LINE_INVALID",
          message: `line ${lineNumber} ${field} must be a decimal string with at most 2 decimal places`,
        })
      }
    }
    const classification = candidate.transaction_classification
    if (classification !== "sale" && classification !== "refund" && classification !== "correction") {
      errors.push({
        code: "LINE_INVALID",
        message: `line ${lineNumber} transaction_classification must be sale, refund or correction`,
      })
    }

    let componentAmounts: IngestionLineInput["component_amounts"] = null
    if (candidate.component_amounts != null) {
      if (!Array.isArray(candidate.component_amounts)) {
        errors.push({
          code: "LINE_INVALID",
          message: `line ${lineNumber} component_amounts must be an array`,
        })
      } else {
        componentAmounts = []
        candidate.component_amounts.forEach((component, componentIndex) => {
          if (!isRecord(component)) {
            errors.push({
              code: "LINE_INVALID",
              message: `line ${lineNumber} component ${componentIndex + 1} must be an object`,
            })
            return
          }
          const code =
            typeof component.component_code === "string"
              ? component.component_code.trim().toUpperCase()
              : ""
          const amount = asDecimalString(component.amount, AMOUNT_PATTERN)
          if (!code) {
            errors.push({
              code: "COMPONENT_INVALID",
              message: `line ${lineNumber} component ${componentIndex + 1} component_code is required`,
            })
            return
          }
          if (amount == null) {
            errors.push({
              code: "LINE_INVALID",
              message: `line ${lineNumber} component ${componentIndex + 1} amount must be a decimal string`,
            })
            return
          }
          componentAmounts!.push({ component_code: code, amount })
        })
      }
    }

    if (
      productId &&
      omcCode.length >= 1 &&
      (unit === "litres" || unit === "kilograms") &&
      quantity != null &&
      gross != null &&
      discounts != null &&
      refunds != null &&
      net != null &&
      (classification === "sale" || classification === "refund" || classification === "correction")
    ) {
      lines.push({
        line_no: lineNumber,
        product_id: productId,
        omc_product_code: omcCode,
        unit,
        quantity,
        gross_sales: gross,
        discounts,
        refunds,
        net_sales: net,
        transaction_classification: classification,
        component_amounts: componentAmounts,
      })
    }
  })

  if (errors.length > 0) {
    return { ok: false, errors }
  }

  return {
    ok: true,
    value: {
      external_batch_id: externalBatchId,
      external_version: externalVersion as number,
      batch_kind: "daily_sales_summary",
      business_date: businessDate,
      timezone,
      currency_code: currencyCode,
      outlet_ref: outletRef,
      npa_pricing_window_id: windowId ?? null,
      source_reference: sourceReference,
      record_count: recordCount as number,
      checksum,
      declared: {
        gross: declared.gross as string,
        discounts: declared.discounts as string,
        refunds: declared.refunds as string,
        net: declared.net as string,
        cash: declared.cash as string,
        bank: declared.bank as string,
        card: declared.card as string,
        momo: declared.momo as string,
      },
      lines,
      correction_of_batch_id: correctionId ?? null,
    },
  }
}
