/**
 * UPPF and dealer financial-event validation, canonical digest and immutable
 * review snapshots (Stage 07).
 *
 * Amounts and quantities travel as decimal strings and are normalized with the
 * existing exact BigInt helpers. Structural validation only: the database
 * re-validates the event, the approved configuration, account ownership,
 * settlement limits and the balanced journal inside one transaction.
 */

import { createHash } from "crypto"
import {
  addDecimalStrings,
  compareDecimalStrings,
  normalizeDecimal,
} from "../decimal"
import {
  FINANCIAL_EVENT_TYPES,
  financialEventDefinition,
  type DealerArrangement,
  type FinancialConfigRow,
  type FinancialEventRow,
  type FinancialEventType,
  type FinancialSnapshot,
  type FinancialSnapshotLine,
  type SettlementDirection,
  type SettlementType,
} from "./types"

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STRICT_ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const AMOUNT_PATTERN = /^-?\d{1,12}(\.\d{1,2})?$/
const QUANTITY_PATTERN = /^\d{1,12}(\.\d{1,6})?$/
const CURRENCY_PATTERN = /^[A-Z]{3}$/
const CHECKSUM_PATTERN = /^[0-9a-f]{16,64}$/

export const FINANCIAL_EVENT_MAX_REFERENCE_LENGTH = 200

export type FinancialEventInput = {
  external_event_id: string
  external_version: number
  event_type: FinancialEventType
  dealer_arrangement: DealerArrangement
  settlement_direction: SettlementDirection
  settlement_type: SettlementType
  counterparty: string
  business_date: string
  currency_code: string
  product_id: string | null
  quantity: string | null
  unit: "litres" | "kilograms" | null
  amount: string
  contract_reference: string | null
  evidence_reference: string | null
  adjustment_reference: string | null
  parent_event_id: string | null
  correction_of_event_id: string | null
}

export type FinancialValidationResult =
  | { ok: true; value: FinancialEventInput }
  | { ok: false; errors: Array<{ code: string; message: string }> }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isValidIsoDate(value: string): boolean {
  if (!STRICT_ISO_DATE.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function optionalText(value: unknown, max = FINANCIAL_EVENT_MAX_REFERENCE_LENGTH): string | null | undefined {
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

function optionalDecimal(value: unknown, pattern: RegExp): string | null | undefined {
  if (value == null || value === "") return null
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return pattern.test(trimmed) ? trimmed : undefined
}

/** Structural validation shared by the external gateway and the manual form. */
export function validateFinancialEventInput(raw: unknown): FinancialValidationResult {
  if (!isRecord(raw)) {
    return { ok: false, errors: [{ code: "MALFORMED_PAYLOAD", message: "Request body must be a JSON object" }] }
  }
  const errors: Array<{ code: string; message: string }> = []

  const externalEventId =
    typeof raw.external_event_id === "string" ? raw.external_event_id.trim() : ""
  if (externalEventId.length < 1 || externalEventId.length > 128) {
    errors.push({ code: "EVENT_INVALID", message: "external_event_id is required (1-128 characters)" })
  }

  const externalVersion =
    typeof raw.external_version === "number" && Number.isInteger(raw.external_version)
      ? raw.external_version
      : typeof raw.external_version === "string" && /^\d+$/.test(raw.external_version)
        ? Number(raw.external_version)
        : null
  if (externalVersion == null || externalVersion < 1) {
    errors.push({ code: "EVENT_INVALID", message: "external_version must be an integer >= 1" })
  }

  const eventType = raw.event_type
  const definition =
    typeof eventType === "string" &&
    FINANCIAL_EVENT_TYPES.includes(eventType as FinancialEventType)
      ? financialEventDefinition(eventType)
      : null
  if (!definition) {
    errors.push({ code: "EVENT_INVALID", message: "Unsupported financial event type" })
  }

  const arrangement =
    typeof raw.dealer_arrangement === "string" ? raw.dealer_arrangement.trim() : ""
  const allowedArrangements = ["", "company_owned", "dealer_operated", "commission", "independent"]
  if (!allowedArrangements.includes(arrangement)) {
    errors.push({ code: "EVENT_INVALID", message: "Unsupported dealer arrangement" })
  }
  if (definition) {
    if (definition.requiresDealerArrangement && arrangement === "") {
      errors.push({ code: "EVENT_INVALID", message: "A dealer arrangement is required for dealer events" })
    }
    if (!definition.requiresDealerArrangement && arrangement !== "") {
      errors.push({ code: "EVENT_INVALID", message: "A dealer arrangement is only valid for dealer events" })
    }
  }

  const direction =
    typeof raw.settlement_direction === "string" ? raw.settlement_direction.trim() : ""
  if (!["", "outbound", "inbound"].includes(direction)) {
    errors.push({ code: "EVENT_INVALID", message: "Unsupported settlement direction" })
  }
  const settlementType =
    typeof raw.settlement_type === "string" ? raw.settlement_type.trim() : ""
  if (!["", "payment", "offset", "adjustment"].includes(settlementType)) {
    errors.push({ code: "EVENT_INVALID", message: "Unsupported settlement type" })
  }

  const counterparty = typeof raw.counterparty === "string" ? raw.counterparty.trim() : ""
  if (counterparty.length < 1 || counterparty.length > 200) {
    errors.push({ code: "EVENT_INVALID", message: "counterparty is required (1-200 characters)" })
  }

  const businessDate = typeof raw.business_date === "string" ? raw.business_date.trim() : ""
  if (!isValidIsoDate(businessDate)) {
    errors.push({ code: "EVENT_INVALID", message: "business_date must be a valid ISO date" })
  }

  const currencyCode =
    typeof raw.currency_code === "string" ? raw.currency_code.trim().toUpperCase() : ""
  if (!CURRENCY_PATTERN.test(currencyCode)) {
    errors.push({ code: "EVENT_INVALID", message: "currency_code must be a three-letter code" })
  }

  const amount = typeof raw.amount === "string" ? raw.amount.trim() : ""
  if (!AMOUNT_PATTERN.test(amount)) {
    errors.push({ code: "EVENT_INVALID", message: "amount must be a decimal string with at most 2 decimals" })
  } else if (definition) {
    if (definition.isAdjustment) {
      if (compareDecimalStrings(amount, "0.00", 2) === 0) {
        errors.push({ code: "EVENT_INVALID", message: "An adjustment amount must not be zero" })
      }
    } else if (compareDecimalStrings(amount, "0.00", 2) <= 0) {
      errors.push({ code: "EVENT_INVALID", message: "amount must be positive" })
    }
  }

  const productId = optionalUuid(raw.product_id)
  if (productId === undefined) {
    errors.push({ code: "EVENT_INVALID", message: "product_id must be a UUID" })
  }
  const quantity = optionalDecimal(raw.quantity, QUANTITY_PATTERN)
  if (quantity === undefined) {
    errors.push({ code: "EVENT_INVALID", message: "quantity must have at most 6 decimals" })
  }
  const unit = raw.unit == null || raw.unit === "" ? null : raw.unit
  if (unit !== null && unit !== "litres" && unit !== "kilograms") {
    errors.push({ code: "EVENT_INVALID", message: "unit must be litres or kilograms" })
  }
  if ((productId == null) !== (quantity == null) || (productId == null) !== (unit == null)) {
    errors.push({ code: "EVENT_INVALID", message: "product, quantity and unit must be provided together" })
  }

  const contractReference = optionalText(raw.contract_reference)
  const evidenceReference = optionalText(raw.evidence_reference)
  const adjustmentReference = optionalText(raw.adjustment_reference)
  for (const [label, value] of [
    ["contract_reference", contractReference],
    ["evidence_reference", evidenceReference],
    ["adjustment_reference", adjustmentReference],
  ] as const) {
    if (value === undefined) {
      errors.push({ code: "EVENT_INVALID", message: `${label} must be 1-200 characters` })
    }
  }

  const parentEventId = optionalUuid(raw.parent_event_id)
  const correctionOfEventId = optionalUuid(raw.correction_of_event_id)
  if (parentEventId === undefined) {
    errors.push({ code: "EVENT_INVALID", message: "parent_event_id must be a UUID" })
  }
  if (correctionOfEventId === undefined) {
    errors.push({ code: "EVENT_INVALID", message: "correction_of_event_id must be a UUID" })
  }

  if (definition?.isSettlement) {
    if (parentEventId == null) {
      errors.push({ code: "EVENT_INVALID", message: "A settlement requires the original event" })
    }
    if (!settlementType) {
      errors.push({ code: "EVENT_INVALID", message: "A settlement requires a settlement type" })
    }
    if (!direction) {
      errors.push({ code: "EVENT_INVALID", message: "A settlement requires a direction" })
    }
    if (correctionOfEventId != null) {
      errors.push({ code: "EVENT_INVALID", message: "A settlement cannot reference a correction" })
    }
  } else {
    if (parentEventId != null) {
      errors.push({ code: "EVENT_INVALID", message: "Only settlements may reference a parent event" })
    }
    if (settlementType || direction) {
      errors.push({ code: "EVENT_INVALID", message: "Only settlements may carry settlement details" })
    }
    if (definition?.isAdjustment) {
      if (correctionOfEventId == null) {
        errors.push({ code: "EVENT_INVALID", message: "An adjustment requires the corrected document" })
      }
    } else if (correctionOfEventId != null) {
      errors.push({ code: "EVENT_INVALID", message: "Only adjustments may reference a corrected document" })
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }

  return {
    ok: true,
    value: {
      external_event_id: externalEventId,
      external_version: externalVersion as number,
      event_type: eventType as FinancialEventType,
      dealer_arrangement: arrangement as DealerArrangement,
      settlement_direction: direction as SettlementDirection,
      settlement_type: settlementType as SettlementType,
      counterparty,
      business_date: businessDate,
      currency_code: currencyCode,
      product_id: productId ?? null,
      quantity: quantity == null ? null : normalizeDecimal(quantity, 6),
      unit: unit as "litres" | "kilograms" | null,
      amount: normalizeDecimal(amount, 2),
      contract_reference: contractReference ?? null,
      evidence_reference: evidenceReference ?? null,
      adjustment_reference: adjustmentReference ?? null,
      parent_event_id: parentEventId ?? null,
      correction_of_event_id: correctionOfEventId ?? null,
    },
  }
}

/** Canonical document representation used for the SHA-256 digest. */
export function canonicalFinancialEventPayload(input: FinancialEventInput): string {
  return JSON.stringify({
    external_event_id: input.external_event_id,
    external_version: input.external_version,
    event_type: input.event_type,
    dealer_arrangement: input.dealer_arrangement,
    settlement_direction: input.settlement_direction,
    settlement_type: input.settlement_type,
    counterparty: input.counterparty,
    business_date: input.business_date,
    currency_code: input.currency_code,
    product_id: input.product_id,
    quantity: input.quantity == null ? null : normalizeDecimal(input.quantity, 6),
    unit: input.unit,
    amount: normalizeDecimal(input.amount, 2),
    contract_reference: input.contract_reference,
    evidence_reference: input.evidence_reference,
    adjustment_reference: input.adjustment_reference,
    parent_event_id: input.parent_event_id,
    correction_of_event_id: input.correction_of_event_id,
  })
}

export function computeFinancialEventDigest(input: FinancialEventInput): string {
  return createHash("sha256")
    .update(canonicalFinancialEventPayload(input), "utf8")
    .digest("hex")
}

export function financialChecksumFromDigest(digest: string): string {
  return digest.slice(0, 16)
}

/** Exact outstanding balance for a posted/partially settled obligation. */
export function financialOutstanding(event: Pick<FinancialEventRow, "declared_amount" | "settled_amount" | "adjustment_amount">): string {
  const declared = normalizeDecimal(String(event.declared_amount), 2)
  const settled = normalizeDecimal(String(event.settled_amount), 2)
  const adjusted = normalizeDecimal(String(event.adjustment_amount ?? "0.00"), 2)
  const outstanding = addDecimalStrings([declared, adjusted, `-${settled}`], 2)
  return compareDecimalStrings(outstanding, "0.00", 2) < 0 ? "0.00" : outstanding
}

export function expectedFinancialLines(params: {
  config: Pick<FinancialConfigRow, "debit_account_id" | "credit_account_id">
  event: Pick<FinancialEventRow, "declared_amount" | "event_type">
  previouslyRecognized: boolean
}): FinancialSnapshotLine[] {
  if (params.previouslyRecognized) return []
  const definition = financialEventDefinition(params.event.event_type)
  const amount = normalizeDecimal(String(params.event.declared_amount), 2)
  const absolute = normalizeDecimal(amount.replace(/^-/, ""), 2)
  const base = definition?.isAdjustment
    ? "Adjustment"
    : definition?.isSettlement
      ? "Settlement"
      : "Recognition"
  if (compareDecimalStrings(amount, "0.00", 2) >= 0) {
    return [
      {
        account_id: params.config.debit_account_id,
        debit: absolute,
        credit: "0.00",
        description: `${base} debit`,
      },
      {
        account_id: params.config.credit_account_id,
        debit: "0.00",
        credit: absolute,
        description: `${base} credit`,
      },
    ]
  }
  return [
    {
      account_id: params.config.credit_account_id,
      debit: absolute,
      credit: "0.00",
      description: `${base} debit`,
    },
    {
      account_id: params.config.debit_account_id,
      debit: "0.00",
      credit: absolute,
      description: `${base} credit`,
    },
  ]
}

/**
 * Finds the approved configuration that covers the document in force on its
 * business date. Mirrors the database lookup exactly.
 */
export function findFinancialConfig(
  configs: FinancialConfigRow[],
  event: Pick<
    FinancialEventRow,
    "event_type" | "dealer_arrangement" | "settlement_direction" | "settlement_type" | "business_date"
  >
): FinancialConfigRow | null {
  const settlementType = event.settlement_type ?? ""
  return (
    configs
      .filter(
        (config) =>
          config.status === "approved" &&
          config.event_type === event.event_type &&
          config.dealer_arrangement === event.dealer_arrangement &&
          config.settlement_direction === event.settlement_direction &&
          config.settlement_type === settlementType &&
          event.business_date >= config.effective_start_date &&
          event.business_date <= config.effective_end_date
      )
      .sort((a, b) => b.version - a.version)[0] ?? null
  )
}

export function buildFinancialSnapshot(params: {
  event: FinancialEventRow
  config: FinancialConfigRow
  previouslyRecognized: boolean
  postingDate?: string | null
  parentOutstanding?: string | null
}): FinancialSnapshot {
  const { event, config } = params
  const parentOutstanding =
    event.parent_event_id != null && params.parentOutstanding != null
      ? normalizeDecimal(params.parentOutstanding, 2)
      : null
  return {
    schema_version: 1,
    subject: "financial_event",
    business_id: event.business_id,
    event_id: event.id,
    event_type: event.event_type,
    dealer_arrangement: event.dealer_arrangement,
    settlement_direction: event.settlement_direction,
    currency_code: event.currency_code,
    business_date: event.business_date,
    posting_date: params.postingDate ?? event.business_date,
    amount: normalizeDecimal(String(event.declared_amount), 2),
    previously_recognized: params.previouslyRecognized,
    policy_id: config.id,
    policy_version: config.version,
    contract_reference: event.contract_reference,
    evidence_reference: event.evidence_reference,
    adjustment_reference: event.adjustment_reference,
    parent_event_id: event.parent_event_id,
    settlement_type: event.settlement_type || null,
    parent_outstanding_before: parentOutstanding,
    lines: expectedFinancialLines({
      config,
      event,
      previouslyRecognized: params.previouslyRecognized,
    }),
    review_kind: "original",
    reverses_review_id: null,
  }
}

export function reverseFinancialLines(lines: FinancialSnapshotLine[]): FinancialSnapshotLine[] {
  return lines.map((line) => ({
    account_id: line.account_id,
    debit: line.credit,
    credit: line.debit,
    description: `Reversal: ${line.description}`,
  }))
}

export function buildFinancialReversalSnapshot(params: {
  originalSnapshot: FinancialSnapshot
  originalReviewId: string
  event: FinancialEventRow
  postingDate: string
}): FinancialSnapshot {
  const original = params.originalSnapshot
  return {
    schema_version: 1,
    subject: "financial_event",
    business_id: original.business_id,
    event_id: original.event_id,
    event_type: original.event_type,
    dealer_arrangement: original.dealer_arrangement,
    settlement_direction: original.settlement_direction,
    currency_code: original.currency_code,
    business_date: original.business_date,
    posting_date: params.postingDate,
    amount: original.amount,
    previously_recognized: original.previously_recognized,
    policy_id: original.policy_id,
    policy_version: original.policy_version,
    contract_reference: original.contract_reference,
    evidence_reference: original.evidence_reference,
    adjustment_reference: original.adjustment_reference,
    parent_event_id: original.parent_event_id,
    settlement_type: original.settlement_type,
    parent_outstanding_before: original.parent_outstanding_before,
    lines: reverseFinancialLines(original.lines),
    review_kind: "reversal",
    reverses_review_id: params.originalReviewId,
  }
}

/**
 * Canonical snapshot hash. Order is fixed and amounts are normalized so the
 * route can rebuild and compare the same snapshot deterministically.
 */
export function computeFinancialSnapshotHash(snapshot: FinancialSnapshot): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        schema_version: snapshot.schema_version,
        subject: snapshot.subject,
        business_id: snapshot.business_id,
        event_id: snapshot.event_id,
        event_type: snapshot.event_type,
        dealer_arrangement: snapshot.dealer_arrangement,
        settlement_direction: snapshot.settlement_direction,
        currency_code: snapshot.currency_code,
        business_date: snapshot.business_date,
        posting_date: snapshot.posting_date,
        amount: normalizeDecimal(snapshot.amount, 2),
        previously_recognized: snapshot.previously_recognized,
        policy_id: snapshot.policy_id,
        policy_version: snapshot.policy_version,
        contract_reference: snapshot.contract_reference,
        evidence_reference: snapshot.evidence_reference,
        adjustment_reference: snapshot.adjustment_reference,
        parent_event_id: snapshot.parent_event_id,
        settlement_type: snapshot.settlement_type,
        parent_outstanding_before:
          snapshot.parent_outstanding_before == null
            ? null
            : normalizeDecimal(snapshot.parent_outstanding_before, 2),
        lines: snapshot.lines.map((line) => ({
          account_id: line.account_id,
          debit: normalizeDecimal(line.debit, 2),
          credit: normalizeDecimal(line.credit, 2),
          description: line.description,
        })),
        review_kind: snapshot.review_kind ?? "original",
        reverses_review_id: snapshot.reverses_review_id ?? null,
      }),
      "utf8"
    )
    .digest("hex")
}

/** Exact sum of a snapshot's debit/credit lines (for display). */
export function snapshotTotals(snapshot: FinancialSnapshot): { debit: string; credit: string; balanced: boolean } {
  const debit = addDecimalStrings(snapshot.lines.map((line) => line.debit), 2)
  const credit = addDecimalStrings(snapshot.lines.map((line) => line.credit), 2)
  return { debit, credit, balanced: compareDecimalStrings(debit, credit, 2) === 0 }
}

export function formatFinancialAmount(value: string | number | null | undefined): string {
  if (value == null) return "0.00"
  return normalizeDecimal(String(value), 2)
}
