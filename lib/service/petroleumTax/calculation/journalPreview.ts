/**
 * Non-posting journal preview (Stage 05).
 *
 * Builds the accounting preview strictly from the accepted batch, calculated
 * component amounts (approved configuration) and approved tenant accounting
 * policies. It never invents amounts, supplier balances, revenue splits,
 * inventory values or suspense lines, and it never saves or posts anything.
 *
 * Complete preview: when every OMC-remittable component has an approved
 * policy with a liability account and a single consistent clearing account
 * exists, the tax-collection entry balances exactly:
 *   debit  clearing/cash (collected petroleum tax)
 *   credit petroleum tax liability (per component/account)
 * Refund-only net negatives are not forced into a balanced entry; they are
 * reported as requiring period/tax-policy review.
 *
 * Non-OMC components (BIDEC-remits, margins, claims) never create an OMC
 * liability line; their approved treatment is described (supplier-borne /
 * embedded in purchase cost / non-tax margin) without fabricated amounts.
 */

import { addDecimalStrings, compareDecimalStrings } from "../decimal"
import type {
  BatchCalculation,
  BatchLineView,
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

export function buildJournalPreview(
  batch: BatchCalculation["batch"],
  lines: LineCalculation[],
  config: CalculationConfiguration
): JournalPreview {
  const missing: string[] = []
  const credits: JournalPreviewLine[] = []
  const treatments: JournalPreview["treatments"] = []

  const omcComponents = lines.flatMap((line) =>
    line.components.filter(
      (component) =>
        component.treatment === "omc_remits_liability" &&
        component.calculated_amount != null &&
        (component.status === "ready" || component.status === "discrepancy")
    )
  )

  const nonOmcComponents = lines.flatMap((line) =>
    line.components.filter(
      (component) =>
        component.treatment != null &&
        component.treatment !== "omc_remits_liability" &&
        component.calculated_amount != null &&
        (component.status === "ready" || component.status === "discrepancy")
    )
  )

  for (const component of nonOmcComponents) {
    const label = TREATMENT_LABELS[component.treatment ?? ""] ?? "Configured treatment"
    const policyDetails = component.policy
      ? [
          component.policy.supplier_cost_treatment
            ? `supplier cost: ${component.policy.supplier_cost_treatment}`
            : null,
          component.policy.recoverable_classification
            ? `recoverability: ${component.policy.recoverable_classification}`
            : null,
          component.policy.revenue_cost_treatment
            ? `revenue/cost: ${component.policy.revenue_cost_treatment}`
            : null,
        ]
          .filter(Boolean)
          .join("; ")
      : "approved accounting policy not configured"
    treatments.push({
      component_code: component.component_code,
      treatment: component.treatment ?? "unknown",
      description: `${label}${policyDetails ? ` (${policyDetails})` : ""}`,
    })
  }

  for (const component of omcComponents) {
    const policy = component.policy
    if (!policy) {
      missing.push(
        `Approved accounting policy missing for ${component.component_code} (product line ${component.quantity} ${component.unit}); liability account cannot be determined.`
      )
      continue
    }
    if (!policy.liability_account_id) {
      missing.push(
        `Liability account mapping missing in the approved policy for ${component.component_code}.`
      )
      continue
    }
    credits.push({
      side: "credit",
      account_id: policy.liability_account_id,
      account_code: config.accountsById.get(policy.liability_account_id)?.code ?? null,
      account_name: config.accountsById.get(policy.liability_account_id)?.name ?? null,
      amount: component.calculated_amount as string,
      description: `Petroleum tax liability — ${component.component_name} (rule v${component.rule?.version ?? "?"}, ${
        component.liability?.payee_authority ?? "payee not configured"
      })`,
      component_code: component.component_code,
    })
  }

  // Aggregate credits by account (one line per liability account).
  const creditsByAccount = new Map<string, JournalPreviewLine>()
  for (const credit of credits) {
    const existing = creditsByAccount.get(credit.account_id)
    if (!existing) {
      creditsByAccount.set(credit.account_id, credit)
      continue
    }
    existing.amount = addDecimalStrings([existing.amount, credit.amount], 2)
    existing.description = `${existing.description}; ${credit.description}`
  }
  const creditLines = Array.from(creditsByAccount.values()).sort((a, b) =>
    (a.account_code ?? "").localeCompare(b.account_code ?? "")
  )

  const creditTotal = addDecimalStrings(creditLines.map((line) => line.amount), 2)

  if (omcComponents.length === 0) {
    return {
      status: "no_liability",
      balanced: true,
      lines: [],
      debit_total: "0.00",
      credit_total: "0.00",
      missing,
      treatments,
    }
  }

  // Net-negative (refund-only) tax totals require period/tax-policy review.
  if (compareDecimalStrings(creditTotal, "0", 2) <= 0) {
    if (compareDecimalStrings(creditTotal, "0", 2) < 0) {
      missing.push(
        `Net petroleum tax total is negative (${creditTotal}); refund treatment requires accounting-period and tax-policy review.`
      )
    }
    return {
      status: missing.length > 0 ? "incomplete" : "no_liability",
      balanced: missing.length === 0,
      lines: [],
      debit_total: "0.00",
      credit_total: creditTotal,
      missing,
      treatments,
    }
  }

  // Funding side: the collected petroleum tax is debited to the configured
  // clearing account. All captured components must share one account.
  const clearingAccounts = new Set(
    omcComponents
      .map((component) => component.policy?.clearing_account_id ?? null)
      .filter((id): id is string => Boolean(id))
  )
  for (const component of omcComponents) {
    if (!component.policy?.clearing_account_id) {
      missing.push(
        `Clearing/settlement account mapping missing in the approved policy for ${component.component_code}.`
      )
    }
  }
  if (!missing.some((entry) => entry.includes("Clearing/settlement")) && clearingAccounts.size !== 1) {
    missing.push(
      "Multiple clearing accounts are configured across the applicable policies; the funding side cannot be aggregated deterministically."
    )
  }

  let debitLines: JournalPreviewLine[] = []
  if (missing.length === 0) {
    const clearingAccountId = Array.from(clearingAccounts)[0]
    debitLines = [
      {
        side: "debit",
        account_id: clearingAccountId,
        account_code: config.accountsById.get(clearingAccountId)?.code ?? null,
        account_name: config.accountsById.get(clearingAccountId)?.name ?? null,
        amount: creditTotal,
        description: "Petroleum tax collected via sales (clearing)",
        component_code: null,
      },
    ]
  }

  const debitTotal = addDecimalStrings(debitLines.map((line) => line.amount), 2)
  const balanced =
    missing.length === 0 && compareDecimalStrings(debitTotal, creditTotal, 2) === 0

  const result: JournalPreview = {
    status: missing.length === 0 ? "ready" : "incomplete",
    balanced,
    lines: [...debitLines, ...creditLines],
    debit_total: debitTotal,
    credit_total: creditTotal,
    missing,
    treatments,
  }

  // Preview must never save or post anything; this function is pure.
  void batch
  return result
}
