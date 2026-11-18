/**
 * Stage 09 pure helpers: due dates, exact decimal aggregation and the source
 * fingerprint used to invalidate stale workpaper approvals.
 *
 * No statutory rate, deadline or responsible party is defined here. Due dates
 * are derived only from approved obligation configuration.
 */

import { createHash } from "crypto"
import {
  addDecimalStrings,
  compareDecimalStrings,
  subtractDecimalStrings,
} from "../decimal"

export const STATUTORY_AMOUNT_TOLERANCE = 0.01

export function sumAmounts(values: Array<string | number | null | undefined>): string {
  return addDecimalStrings(
    values.map((value) => (value == null ? "0" : String(value))),
    2
  )
}

export function subtractAmounts(a: string | number, b: string | number): string {
  return subtractDecimalStrings(String(a), String(b), 2)
}

export function amountsEqual(
  a: string | number,
  b: string | number,
  tolerance = STATUTORY_AMOUNT_TOLERANCE
): boolean {
  const difference = Math.abs(Number(subtractAmounts(a, b)))
  return difference <= tolerance
}

/** True when the amount is materially above/below zero. */
export function isMaterialAmount(
  value: string | number,
  tolerance = STATUTORY_AMOUNT_TOLERANCE
): boolean {
  return Math.abs(Number(value)) > tolerance
}

function lastDayOfMonth(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate()
}

/**
 * Due date = period end + approved month offset, then the approved day of
 * month (clamped to the month's last day). The caller must treat a null result
 * as unconfigured rather than assuming a deadline.
 */
export function calculateStatutoryDueDate(
  periodEnd: string,
  config: { due_month_offset: number; due_day_of_month: number } | null
): string | null {
  if (!config) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(periodEnd)
  if (!match) return null
  const year = Number(match[1])
  const monthIndex = Number(match[2]) - 1
  const offset = Number(config.due_month_offset)
  const day = Number(config.due_day_of_month)
  if (!Number.isInteger(offset) || offset < 0 || offset > 12) return null
  if (!Number.isInteger(day) || day < 1 || day > 31) return null
  const dueMonth = monthIndex + offset
  const dueYear = year + Math.floor(dueMonth / 12)
  const normalisedMonth = ((dueMonth % 12) + 12) % 12
  const clampedDay = Math.min(day, lastDayOfMonth(dueYear, normalisedMonth))
  return `${dueYear}-${String(normalisedMonth + 1).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`
}

export function filingStatusFromRecords(filings: Array<{ status: string; version: number }>): {
  status: "not_filed" | "filed" | "amendment_required" | "amended" | "superseded"
} {
  if (filings.length === 0) return { status: "not_filed" }
  const latest = [...filings].sort((a, b) => b.version - a.version)[0]
  const allowed = ["filed", "amendment_required", "amended", "superseded"] as const
  const status = allowed.includes(latest.status as (typeof allowed)[number])
    ? (latest.status as (typeof allowed)[number])
    : "filed"
  return { status }
}

export type StatutoryPaymentStatus =
  | "outstanding"
  | "evidence_recorded"
  | "partially_paid"
  | "settled"

/** Outstanding = base liability - payments - credits - signed adjustments. */
export function calculateOutstanding(
  base: string | number,
  entries: Array<{
    entry_type: "payment" | "credit" | "adjustment"
    amount: string | number
    journal_entry_id?: string | null
  }>
): {
  paid: string
  linkedPaid: string
  outstanding: string
  paymentStatus: StatutoryPaymentStatus
} {
  const paid = sumAmounts(entries.map((entry) => entry.amount))
  const linkedPaid = sumAmounts(
    entries
      .filter((entry) => entry.journal_entry_id != null)
      .map((entry) => entry.amount)
  )
  const outstanding = Math.max(Number(subtractAmounts(base, paid)), 0)
  const outstandingString = outstanding.toFixed(2)
  const baseNumber = Number(base)
  let paymentStatus: StatutoryPaymentStatus
  if (compareDecimalStrings(outstandingString, "0", 2) <= 0) {
    // Evidence can fully cover the balance without any linked financial
    // payment. That is not a financially settled obligation.
    paymentStatus =
      Number(linkedPaid) + STATUTORY_AMOUNT_TOLERANCE >= baseNumber &&
      isMaterialAmount(linkedPaid)
        ? "settled"
        : "evidence_recorded"
  } else if (isMaterialAmount(linkedPaid)) {
    paymentStatus = "partially_paid"
  } else if (isMaterialAmount(paid)) {
    paymentStatus = "evidence_recorded"
  } else {
    paymentStatus = "outstanding"
  }
  return { paid, linkedPaid, outstanding: outstandingString, paymentStatus }
}

/**
 * Canonical fingerprint of every source used by a statutory workpaper.
 * Approval recomputes this and rejects any drift.
 */
export function computeStatutoryFingerprint(snapshot: unknown): string {
  return createHash("sha256").update(JSON.stringify(snapshot), "utf8").digest("hex")
}
