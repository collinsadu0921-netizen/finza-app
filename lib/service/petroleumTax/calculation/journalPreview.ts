/**
 * Non-posting journal preview (Stage 05, arrangement-aware).
 *
 * The preview follows the OMC's APPROVED tenant accounting policy — never a
 * fixed debit-clearing / credit-liability assumption. Supported arrangements:
 *
 * 1. `complete_sale` — the source sale is NOT yet recorded: preview the full
 *    sale accounting (debit clearing/receipts, credit revenue, credit the
 *    resolved petroleum liabilities), using the policy's explicit
 *    tax_inclusive / tax_exclusive sales basis.
 * 2. `adjustment` — the source sale IS already recorded (source journal
 *    reference captured): preview ONLY the petroleum adjustment (debit the
 *    configured adjustment account, credit liabilities). Revenue, cash,
 *    receivables and clearing are never repeated.
 * 3. `no_entry_required` — nothing this feed must book (e.g. BIDEC-remits or
 *    margins only, or a recorded sale with no OMC liability).
 * 4. `incomplete` — required configuration or financial information is
 *    missing; the preview lists exactly what is missing and never fabricates
 *    balancing, revenue, supplier or suspense amounts.
 *
 * Missing information that affects the entry amounts/mappings BLOCKS the
 * entry (no lines). A non-blocking gap (e.g. supplier-cost purchase evidence,
 * which sits outside the tax entry) still shows the balanced tax lines but
 * keeps the preview incomplete and non-postable — a balanced journal is not
 * automatically complete or postable.
 *
 * This function is pure: it never saves or posts anything.
 */

import { addDecimalStrings, compareDecimalStrings, subtractDecimalStrings } from "../decimal"
import type {
  BatchCalculation,
  JournalPreview,
  JournalPreviewLine,
  LineCalculation,
} from "./types"
import type { CalculationConfiguration } from "./resolveConfiguration"

const TREATMENT_LABELS: Record<string, string> = {
  supplier_borne_bidec: "Supplier-borne — BIDEC remits; embedded in purchase cost per approved policy",
  non_tax_margin: "Non-tax pricing margin — no statutory liability",
  claim_recovery: "Claim / recovery — not a statutory liability",
}

function accountLine(
  config: CalculationConfiguration,
  accountId: string,
  side: JournalPreviewLine["side"],
  amount: string,
  description: string,
  componentCode: string | null
): JournalPreviewLine {
  const account = config.accountsById.get(accountId)
  return {
    side,
    account_id: accountId,
    account_code: account?.code ?? null,
    account_name: account?.name ?? null,
    amount,
    description,
    component_code: componentCode,
  }
}

/** Aggregates lines by account+side (one line per account and side). */
function aggregateLines(lines: JournalPreviewLine[]): JournalPreviewLine[] {
  const byKey = new Map<string, JournalPreviewLine>()
  for (const line of lines) {
    const key = `${line.side}:${line.account_id}`
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, { ...line })
      continue
    }
    existing.amount = addDecimalStrings([existing.amount, line.amount], 2)
    existing.description = `${existing.description}; ${line.description}`
  }
  return Array.from(byKey.values()).sort((a, b) => {
    if (a.side !== b.side) return a.side === "debit" ? -1 : 1
    return (a.account_code ?? "").localeCompare(b.account_code ?? "")
  })
}

export type BatchArrangementOverride = {
  /** Reviewer-confirmed recognition status for this specific batch. */
  sourceSaleRecorded: boolean
  sourceJournalReference?: string | null
}

export function buildJournalPreview(
  batch: BatchCalculation["batch"],
  lines: LineCalculation[],
  config: CalculationConfiguration,
  arrangementOverride?: BatchArrangementOverride
): JournalPreview {
  void batch
  /** Gaps that make the entry amounts/mappings undeterminable. */
  const blocking: string[] = []
  /** Gaps outside the tax entry (supplier-cost evidence) — lines may still balance. */
  const nonBlocking: string[] = []
  const notes: string[] = []
  const treatments: JournalPreview["treatments"] = []

  const calculatedComponents = lines.flatMap((line) =>
    line.components.filter(
      (component) =>
        component.calculated_amount != null &&
        (component.status === "ready" || component.status === "discrepancy")
    )
  )
  const omcComponents = calculatedComponents.filter(
    (component) => component.treatment === "omc_remits_liability"
  )
  const nonOmcComponents = calculatedComponents.filter(
    (component) =>
      component.treatment != null && component.treatment !== "omc_remits_liability"
  )

  // Non-OMC treatments are informational only. Supplier-cost recognition
  // requires purchase evidence; inventory costs are never derived from retail
  // sales totals.
  for (const component of nonOmcComponents) {
    const label = TREATMENT_LABELS[component.treatment ?? ""] ?? "Configured treatment"
    const policy = component.policy
    const treatment = policy?.supplier_cost_treatment ?? null
    let description = label
    if (component.treatment === "supplier_borne_bidec" && treatment && treatment !== "not_applicable") {
      if (!policy?.purchase_evidence_reference) {
        nonBlocking.push(
          `Purchase evidence reference missing in the approved policy for ${component.component_code}; supplier-cost recognition (${treatment}) cannot be previewed from retail sales totals.`
        )
      } else {
        description += ` (supplier cost: ${treatment}; purchase evidence: ${policy.purchase_evidence_reference})`
      }
    } else if (policy?.recoverable_classification) {
      description += ` (recoverability: ${policy.recoverable_classification})`
    }
    treatments.push({
      component_code: component.component_code,
      treatment: component.treatment ?? "unknown",
      description,
    })
  }

  // Approved accounting basis — all applicable approved policies must agree.
  const basisComponents = calculatedComponents.filter((component) => component.policy != null)
  let sourceSaleRecorded: boolean | null = null
  let revenueTreatment: string | null = null
  let salesAmountBasis: string | null = null
  let sourceJournalReference: string | null = null

  const recordedStates = new Set(
    basisComponents.map((component) => component.policy!.source_sale_recorded)
  )
  const amountBases = new Set(basisComponents.map((component) => component.policy!.sales_amount_basis))
  if (recordedStates.size > 1 || amountBases.size > 1) {
    blocking.push(
      "The applicable approved accounting policies disagree on the accounting basis (source-sale recognition or sales-amount basis); the arrangement cannot be determined."
    )
  }
  if (basisComponents.length > 0) {
    const first = basisComponents[0].policy!
    sourceSaleRecorded = first.source_sale_recorded
    revenueTreatment = first.revenue_treatment
    salesAmountBasis = first.sales_amount_basis
    sourceJournalReference = first.source_journal_reference
  }

  // Batch-level reviewer confirmation overrides the tenant-wide recognition
  // flag: the policy defines the permitted methods and mappings, while the
  // reviewer confirms the actual status for THIS batch.
  if (arrangementOverride) {
    sourceSaleRecorded = arrangementOverride.sourceSaleRecorded
    revenueTreatment = arrangementOverride.sourceSaleRecorded ? "adjustment_only" : "full_sale"
    if (arrangementOverride.sourceJournalReference !== undefined) {
      sourceJournalReference = arrangementOverride.sourceJournalReference
    }
  }

  const netSales = addDecimalStrings(lines.map((line) => line.line.net_sales), 2)
  const taxTotal = omcComponents.length
    ? addDecimalStrings(omcComponents.map((component) => component.calculated_amount as string), 2)
    : "0.00"

  const basis = {
    source_sale_recorded: sourceSaleRecorded,
    revenue_treatment: revenueTreatment,
    sales_amount_basis: salesAmountBasis,
    source_journal_reference: sourceJournalReference,
  }

  const result = (
    status: JournalPreview["status"],
    kind: JournalPreview["preview_kind"],
    linesOut: JournalPreviewLine[]
  ): JournalPreview => {
    const debitTotal = addDecimalStrings(
      linesOut.filter((line) => line.side === "debit").map((line) => line.amount),
      2
    )
    const creditTotal = addDecimalStrings(
      linesOut.filter((line) => line.side === "credit").map((line) => line.amount),
      2
    )
    const balanced = compareDecimalStrings(debitTotal, creditTotal, 2) === 0
    return {
      status,
      preview_kind: kind,
      balanced,
      postable: false,
      lines: linesOut,
      debit_total: debitTotal,
      credit_total: creditTotal,
      missing: [...blocking, ...nonBlocking],
      treatments,
      basis,
      notes,
    }
  }

  const blocked = (): JournalPreview => result("incomplete", "incomplete", [])

  // Refunds/corrections: negative net receipts or negative tax totals require
  // accounting-period and tax-policy review; no entry is fabricated.
  if (compareDecimalStrings(netSales, "0", 2) < 0 || compareDecimalStrings(taxTotal, "0", 2) < 0) {
    blocking.push(
      "Net receipts or petroleum tax totals are negative (refund/correction); refund treatment requires accounting-period and tax-policy review."
    )
    return blocked()
  }

  const complete = (): boolean => blocking.length === 0 && nonBlocking.length === 0

  // ── No OMC-remittable components ─────────────────────────────────────────
  if (omcComponents.length === 0) {
    if (basisComponents.length === 0) {
      notes.push(
        "No OMC-remittable petroleum tax applies and no approved accounting policy is configured for this batch; no entry is derived."
      )
      return blocking.length > 0
        ? blocked()
        : result(
            complete() ? "no_entry_required" : "incomplete",
            complete() ? "no_entry_required" : "incomplete",
            []
          )
    }
    if (sourceSaleRecorded === true) {
      notes.push(
        `Source sale already recorded (reference: ${sourceJournalReference ?? "missing"}); no petroleum adjustment is required.`
      )
      return blocking.length > 0
        ? blocked()
        : result(
            complete() ? "no_entry_required" : "incomplete",
            complete() ? "no_entry_required" : "incomplete",
            []
          )
    }

    // Full sale not recorded: preview the revenue side (no petroleum liability
    // arises from this feed).
    const policy = basisComponents[0].policy!
    if (!policy.clearing_account_id) {
      blocking.push("Payment/clearing account mapping missing in the approved accounting policy.")
    }
    if (!policy.revenue_account_id) {
      blocking.push("Revenue account mapping missing in the approved accounting policy.")
    }
    notes.push(
      "Full-sale preview: the source sale is not recorded in Finza; revenue and receipts are previewed without any petroleum liability."
    )
    if (blocking.length > 0) return blocked()
    const linesOut: JournalPreviewLine[] = [
      accountLine(config, policy.clearing_account_id!, "debit", netSales, "Sale proceeds (clearing)", null),
      accountLine(config, policy.revenue_account_id!, "credit", netSales, "Fuel sales revenue", null),
    ]
    return result(complete() ? "ready" : "incomplete", complete() ? "complete_sale" : "incomplete", linesOut)
  }

  // Every OMC-remittable component needs an approved policy before any entry
  // can be built.
  for (const component of omcComponents) {
    if (!component.policy) {
      blocking.push(
        `Approved accounting policy missing for ${component.component_code}; its accounting arrangement cannot be determined.`
      )
    }
  }
  if (blocking.length > 0 || sourceSaleRecorded == null) {
    return blocked()
  }

  // ── Adjustment-only (source sale already recorded) ───────────────────────
  if (sourceSaleRecorded) {
    if (!sourceJournalReference) {
      blocking.push(
        "Source journal/transaction reference missing: a recorded sale must be referenced to prevent duplicate recognition."
      )
    }
    const debitLines: JournalPreviewLine[] = []
    const creditLines: JournalPreviewLine[] = []
    for (const component of omcComponents) {
      const policy = component.policy!
      if (!policy.liability_account_id) {
        blocking.push(
          `Liability account mapping missing in the approved policy for ${component.component_code}.`
        )
      } else {
        creditLines.push(
          accountLine(
            config,
            policy.liability_account_id,
            "credit",
            component.calculated_amount as string,
            `Petroleum tax liability — ${component.component_name} (rule v${component.rule?.version ?? "?"})`,
            component.component_code
          )
        )
      }
      if (!policy.adjustment_debit_account_id) {
        blocking.push(
          `Adjustment debit account mapping missing in the approved policy for ${component.component_code}.`
        )
      } else {
        debitLines.push(
          accountLine(
            config,
            policy.adjustment_debit_account_id,
            "debit",
            component.calculated_amount as string,
            `Petroleum adjustment — ${component.component_name} reclassification`,
            component.component_code
          )
        )
      }
    }
    if (blocking.length > 0) return blocked()

    const linesOut = aggregateLines([...debitLines, ...creditLines])
    notes.push(
      `Adjustment-only preview: the source sale is already recorded (reference: ${sourceJournalReference}); only the petroleum adjustment is previewed — revenue, cash, receivables and clearing are not repeated.`
    )
    return result(complete() ? "adjustment" : "incomplete", complete() ? "adjustment" : "incomplete", linesOut)
  }

  // ── Complete sale (source sale not yet recorded) ─────────────────────────
  const debitLines: JournalPreviewLine[] = []
  const creditLines: JournalPreviewLine[] = []
  const clearingAccounts = new Set<string>()
  const revenueAccounts = new Set<string>()

  for (const component of omcComponents) {
    const policy = component.policy!
    if (!policy.liability_account_id) {
      blocking.push(
        `Liability account mapping missing in the approved policy for ${component.component_code}.`
      )
    } else {
      creditLines.push(
        accountLine(
          config,
          policy.liability_account_id,
          "credit",
          component.calculated_amount as string,
          `Petroleum tax liability — ${component.component_name} (rule v${component.rule?.version ?? "?"}, ${
            component.liability?.payee_authority ?? "payee not configured"
          })`,
          component.component_code
        )
      )
    }
    if (!policy.clearing_account_id) {
      blocking.push(
        `Payment/clearing account mapping missing in the approved policy for ${component.component_code}.`
      )
    } else {
      clearingAccounts.add(policy.clearing_account_id)
    }
    if (!policy.revenue_account_id) {
      blocking.push(
        `Revenue account mapping missing in the approved policy for ${component.component_code}.`
      )
    } else {
      revenueAccounts.add(policy.revenue_account_id)
    }
  }
  if (clearingAccounts.size > 1) {
    blocking.push(
      "Multiple clearing accounts are configured across the applicable policies; receipts cannot be aggregated deterministically."
    )
  }
  if (revenueAccounts.size > 1) {
    blocking.push(
      "Multiple revenue accounts are configured across the applicable policies; revenue cannot be aggregated deterministically."
    )
  }

  const taxInclusive = salesAmountBasis === "tax_inclusive"
  const revenueAmount = taxInclusive ? subtractDecimalStrings(netSales, taxTotal, 2) : netSales
  const receiptsAmount = taxInclusive ? netSales : addDecimalStrings([netSales, taxTotal], 2)

  if (taxInclusive && compareDecimalStrings(revenueAmount, "0", 2) < 0) {
    blocking.push(
      "Petroleum tax exceeds the recorded net sales under the configured tax-inclusive basis; the accounting basis requires review."
    )
  }
  if (blocking.length > 0) return blocked()

  debitLines.push(
    accountLine(
      config,
      Array.from(clearingAccounts)[0],
      "debit",
      receiptsAmount,
      taxInclusive
        ? "Sale proceeds (clearing) — tax-inclusive basis"
        : "Sale proceeds including petroleum tax — tax-exclusive basis",
      null
    )
  )
  creditLines.push(
    accountLine(
      config,
      Array.from(revenueAccounts)[0],
      "credit",
      revenueAmount,
      taxInclusive ? "Fuel sales revenue (net of petroleum components)" : "Fuel sales revenue",
      null
    )
  )

  const linesOut = aggregateLines([...debitLines, ...creditLines])
  notes.push(
    `Full-sale preview: the source sale is not recorded in Finza; revenue, receipts and petroleum liabilities are previewed under the approved ${salesAmountBasis?.replace("_", "-")} basis.`
  )
  return result(complete() ? "ready" : "incomplete", complete() ? "complete_sale" : "incomplete", linesOut)
}
