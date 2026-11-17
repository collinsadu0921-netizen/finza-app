/**
 * Stage 08 pure calculation helpers.
 *
 * These mirror the database workpaper formulas for UI previews and unit tests.
 * Authoritative workpapers are still built and approved in PostgreSQL; no tax
 * rate is defined here. Rates/thresholds always come from approved config.
 */

import { normalizeDecimal } from "../decimal"
import type {
  GslConfig,
  GslPayment,
  InputAttribution,
  VatApportionmentConfig,
  VatProductClassification,
  VatSupplyOverride,
  VatTreatment,
} from "./types"

export type TaxAmounts = {
  vat: number
  nhil: number
  getfund: number
  covid: number
}

export const ZERO_TAX: TaxAmounts = { vat: 0, nhil: 0, getfund: 0, covid: 0 }

export function sumTaxAmounts(amounts: TaxAmounts): number {
  return amounts.vat + amounts.nhil + amounts.getfund + amounts.covid
}

export function roundHalfUp(value: number, scale: number): number {
  const factor = 10 ** scale
  const sign = value < 0 ? -1 : 1
  return (sign * Math.round(Math.abs(value) * factor + 1e-9)) / factor
}

export function formatAmount(value: string | number | null | undefined): string {
  if (value == null) return "0.00"
  return normalizeDecimal(String(value), 2)
}

export function numberValue(value: string | number | null | undefined): number {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

export type SupplyLine = {
  batch_id: string
  product_id: string
  business_date: string
  net_sales: number
}

export type SupplyClassificationSummary = {
  taxable: number
  exempt: number
  zeroRated: number
  outOfScope: number
  alreadyRecognized: number
  missingClassificationCount: number
  missingClassificationBase: number
}

/** Classifies petroleum batch lines under approved, effective-dated product rules. */
export function classifyPetroleumSupplies(params: {
  lines: SupplyLine[]
  classifications: VatProductClassification[]
  overrides: Pick<VatSupplyOverride, "batch_id" | "already_recognized">[]
}): SupplyClassificationSummary {
  const overrideMap = new Map(
    params.overrides.map((override) => [override.batch_id, override.already_recognized])
  )
  const summary: SupplyClassificationSummary = {
    taxable: 0,
    exempt: 0,
    zeroRated: 0,
    outOfScope: 0,
    alreadyRecognized: 0,
    missingClassificationCount: 0,
    missingClassificationBase: 0,
  }

  for (const line of params.lines) {
    if (overrideMap.get(line.batch_id) === true) {
      summary.alreadyRecognized += line.net_sales
      continue
    }
    const classification = params.classifications
      .filter(
        (item) =>
          item.status === "approved" &&
          item.product_id === line.product_id &&
          line.business_date >= item.effective_start_date &&
          line.business_date <= item.effective_end_date
      )
      .sort((a, b) => b.version - a.version)[0]
    if (!classification) {
      summary.missingClassificationCount += 1
      summary.missingClassificationBase += line.net_sales
      continue
    }
    const treatment: VatTreatment = classification.vat_treatment
    if (treatment === "standard") summary.taxable += line.net_sales
    else if (treatment === "exempt") summary.exempt += line.net_sales
    else if (treatment === "zero_rated") summary.zeroRated += line.net_sales
    else summary.outOfScope += line.net_sales
  }

  for (const key of ["taxable", "exempt", "zeroRated", "outOfScope", "alreadyRecognized", "missingClassificationBase"] as const) {
    summary[key] = roundHalfUp(summary[key], 2)
  }
  return summary
}

export type VatApportionmentResult = {
  directTaxableTotal: number
  directExemptTotal: number
  commonTotal: number
  ratioPercent: number | null
  recoveryFactor: number
  recoverableCommon: TaxAmounts
  recoverable: TaxAmounts
  nonDeductible: TaxAmounts
  recoverableTotal: number
  nonDeductibleTotal: number
  missing: string[]
}

/**
 * Applies the approved turnover-ratio method, thresholds, de-minimis and
 * rounding. Missing turnover produces an incomplete result, never a guess.
 */
export function calculateVatApportionment(params: {
  config: Pick<
    VatApportionmentConfig,
    | "rounding_scale"
    | "full_recovery_threshold_percent"
    | "no_recovery_threshold_percent"
    | "common_input_de_minimis"
  >
  directTaxable: TaxAmounts
  directExempt: TaxAmounts
  common: TaxAmounts
  taxableTurnover: number
  exemptTurnover: number
}): VatApportionmentResult {
  const { config } = params
  const missing: string[] = []
  const directTaxableTotal = roundHalfUp(sumTaxAmounts(params.directTaxable), 2)
  const directExemptTotal = roundHalfUp(sumTaxAmounts(params.directExempt), 2)
  const commonTotal = roundHalfUp(sumTaxAmounts(params.common), 2)
  const turnover = params.taxableTurnover + params.exemptTurnover
  let ratioPercent: number | null = null
  if (turnover > 0) {
    ratioPercent = roundHalfUp((params.taxableTurnover / turnover) * 100, 4)
  } else {
    missing.push("Taxable and exempt turnover are both zero; apportionment cannot be determined.")
  }

  const full = config.full_recovery_threshold_percent == null
    ? null
    : numberValue(config.full_recovery_threshold_percent)
  const none = config.no_recovery_threshold_percent == null
    ? null
    : numberValue(config.no_recovery_threshold_percent)
  const deMinimis = numberValue(config.common_input_de_minimis)
  const scale = Number(config.rounding_scale ?? 2)

  let factor = 0
  if (ratioPercent != null) {
    if (full != null && ratioPercent >= full) factor = 1
    else if (none != null && ratioPercent <= none) factor = 0
    else if (commonTotal <= deMinimis) factor = 1
    else factor = ratioPercent / 100
  }

  const recoverableCommon: TaxAmounts = {
    vat: roundHalfUp(params.common.vat * factor, scale),
    nhil: roundHalfUp(params.common.nhil * factor, scale),
    getfund: roundHalfUp(params.common.getfund * factor, scale),
    covid: roundHalfUp(params.common.covid * factor, scale),
  }
  const recoverable: TaxAmounts = {
    vat: roundHalfUp(params.directTaxable.vat + recoverableCommon.vat, 2),
    nhil: roundHalfUp(params.directTaxable.nhil + recoverableCommon.nhil, 2),
    getfund: roundHalfUp(params.directTaxable.getfund + recoverableCommon.getfund, 2),
    covid: roundHalfUp(params.directTaxable.covid + recoverableCommon.covid, 2),
  }
  const nonDeductible: TaxAmounts = {
    vat: roundHalfUp(params.directExempt.vat + params.common.vat - recoverableCommon.vat, 2),
    nhil: roundHalfUp(params.directExempt.nhil + params.common.nhil - recoverableCommon.nhil, 2),
    getfund: roundHalfUp(params.directExempt.getfund + params.common.getfund - recoverableCommon.getfund, 2),
    covid: roundHalfUp(params.directExempt.covid + params.common.covid - recoverableCommon.covid, 2),
  }

  return {
    directTaxableTotal,
    directExemptTotal,
    commonTotal,
    ratioPercent,
    recoveryFactor: factor,
    recoverableCommon,
    recoverable,
    nonDeductible,
    recoverableTotal: roundHalfUp(sumTaxAmounts(recoverable), 2),
    nonDeductibleTotal: roundHalfUp(sumTaxAmounts(nonDeductible), 2),
    missing,
  }
}

export function sumsByAttribution(
  allocations: Array<{
    attribution: InputAttribution
    vat_amount: string | number
    nhil_amount: string | number
    getfund_amount: string | number
    covid_amount: string | number
    status?: string
  }>
): Record<InputAttribution, TaxAmounts> {
  const result: Record<InputAttribution, TaxAmounts> = {
    direct_taxable: { ...ZERO_TAX },
    direct_exempt: { ...ZERO_TAX },
    common: { ...ZERO_TAX },
  }
  for (const item of allocations) {
    if (item.status && item.status !== "active") continue
    result[item.attribution].vat += numberValue(item.vat_amount)
    result[item.attribution].nhil += numberValue(item.nhil_amount)
    result[item.attribution].getfund += numberValue(item.getfund_amount)
    result[item.attribution].covid += numberValue(item.covid_amount)
  }
  return result
}

export type GslAdjustment = {
  label?: string
  amount?: string | number
  evidence_reference?: string
}

export type GslCalculationResult = {
  adjustmentTotal: number
  taxableBasis: number
  calculatedProvision: number
  outstanding: number
  missing: string[]
}

export function calculateGslWorkpaper(params: {
  config: Pick<GslConfig, "rate_percent" | "rounding_scale">
  accountingProfit: number
  adjustments: GslAdjustment[]
  priorQuarterlyProvision?: number
  paymentsCredits?: number
  expectedQuarterlyCount?: number
  approvedQuarterlyCount?: number
}): GslCalculationResult {
  const missing: string[] = []
  let adjustmentTotal = 0
  for (const adjustment of params.adjustments) {
    const amount = numberValue(adjustment.amount)
    if (amount === 0) continue
    if (!adjustment.label?.trim() || !adjustment.evidence_reference?.trim()) {
      missing.push(
        `Adjustment ${adjustment.label?.trim() || "(unlabelled)"} is missing a label or supporting evidence and was not included.`
      )
      continue
    }
    adjustmentTotal += amount
  }
  if (
    params.expectedQuarterlyCount != null &&
    params.approvedQuarterlyCount != null &&
    params.approvedQuarterlyCount < params.expectedQuarterlyCount
  ) {
    missing.push(
      `Annual true-up requires four approved quarterly workpapers; only ${params.approvedQuarterlyCount} are approved.`
    )
  }

  const scale = Number(params.config.rounding_scale ?? 2)
  const taxableBasis = roundHalfUp(params.accountingProfit + adjustmentTotal, 2)
  const calculatedProvision = roundHalfUp(
    Math.max(0, taxableBasis) * (numberValue(params.config.rate_percent) / 100),
    scale
  )
  const outstanding = roundHalfUp(
    calculatedProvision -
      numberValue(params.priorQuarterlyProvision) -
      numberValue(params.paymentsCredits),
    2
  )
  return {
    adjustmentTotal: roundHalfUp(adjustmentTotal, 2),
    taxableBasis,
    calculatedProvision,
    outstanding,
    missing,
  }
}

export function sumGslPayments(
  payments: Pick<GslPayment, "fiscal_year" | "quarter" | "entry_type" | "amount">[],
  fiscalYear: number,
  quarter: number
): number {
  return roundHalfUp(
    payments
      .filter(
        (payment) =>
          payment.fiscal_year === fiscalYear &&
          (quarter === 0 || payment.quarter === 0 || payment.quarter === quarter)
      )
      .reduce(
        (total, payment) =>
          total + (payment.entry_type === "payment" ? numberValue(payment.amount) : -numberValue(payment.amount)),
        0
      ),
    2
  )
}

export function findEffectiveApproved<T extends {
  status: string
  effective_start_date: string
  effective_end_date: string
  version: number
}>(rows: T[], date: string): T | null {
  return (
    rows
      .filter(
        (row) =>
          row.status === "approved" &&
          date >= row.effective_start_date &&
          date <= row.effective_end_date
      )
      .sort((a, b) => b.version - a.version)[0] ?? null
  )
}
