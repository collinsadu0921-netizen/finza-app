/**
 * Petroleum tax calculation service (Stage 05).
 *
 * Every amount is derived from APPROVED, effective-dated configuration for the
 * transaction's business date. Missing, draft, expired, superseded or
 * legally-unconfirmed configuration blocks the affected component — no
 * default rate, base, remitter, price or treatment is ever assumed.
 *
 * Arithmetic is exact (BigInt-scaled decimal strings, configured HALF-UP
 * rounding). No floating point is used for monetary values.
 */

import {
  addDecimalStrings,
  compareDecimalStrings,
  multiplyDecimals,
  normalizeDecimal,
  percentageOfAmount,
  subtractDecimalStrings,
} from "../decimal"
import type {
  BatchCalculation,
  BatchLineView,
  CalculatedComponent,
  CalculationBatchView,
  CalculationStatus,
  ComponentCatalogueView,
  LevyApplicabilityView,
  LineCalculation,
} from "./types"
import type { BatchArrangementOverride } from "./journalPreview"
import {
  isEffectiveOn,
  resolveHistoricalWindow,
  selectApplicableApplicability,
  selectApplicableRule,
  selectLiabilityConfig,
  selectPolicy,
  type CalculationConfiguration,
} from "./resolveConfiguration"
import { buildJournalPreview } from "./journalPreview"

function isStatutoryComponent(component: ComponentCatalogueView): boolean {
  return (
    component.classification === "statutory_tax" ||
    component.classification === "statutory_levy"
  )
}

const STATUS_RANK: Record<CalculationStatus, number> = {
  ready: 0,
  discrepancy: 1,
  configuration_missing: 2,
  legal_confirmation_required: 3,
  invalid_source: 4,
}

function worstStatus(statuses: CalculationStatus[]): CalculationStatus {
  return statuses.reduce<CalculationStatus>(
    (worst, status) => (STATUS_RANK[status] > STATUS_RANK[worst] ? status : worst),
    "ready"
  )
}

function treatmentFor(
  classification: string,
  remittingParty: string | null
): { treatment: CalculatedComponent["treatment"]; issue: string | null } {
  if (classification === "statutory_tax" || classification === "statutory_levy") {
    if (remittingParty === "omc") return { treatment: "omc_remits_liability", issue: null }
    if (remittingParty === "bidec") return { treatment: "supplier_borne_bidec", issue: null }
    return {
      treatment: null,
      issue: "remitting party is not configured; liability treatment cannot be determined",
    }
  }
  if (classification === "regulatory_margin" || classification === "commercial_margin") {
    return { treatment: "non_tax_margin", issue: null }
  }
  if (classification === "claim_recovery") {
    return { treatment: "claim_recovery", issue: null }
  }
  return { treatment: null, issue: `unsupported component classification: ${classification}` }
}

export function calculateBatchComponents(
  batch: CalculationBatchView,
  config: CalculationConfiguration,
  arrangementOverride?: BatchArrangementOverride
): BatchCalculation {
  const batchIssues: string[] = []

  if (batch.status === "superseded") {
    batchIssues.push(
      "Source batch has been superseded by a correction; it is excluded from current-period totals and shown for historical traceability only."
    )
  }
  if (batch.correction_of_batch_id) {
    batchIssues.push(`Source correction of batch ${batch.correction_of_batch_id}.`)
  }
  const historicalWindow = resolveHistoricalWindow(
    config.windowsById,
    batch.npa_pricing_window_id,
    batch.business_date
  )
  if (historicalWindow.window) {
    batchIssues.push(
      historicalWindow.superseded
        ? `Pricing window ${historicalWindow.window.window_code} was superseded; it remains valid for this historical business date.`
        : `Pricing window ${historicalWindow.window.window_code} applies to this business date.`
    )
  }

  const lines: LineCalculation[] = batch.lines.map((line) => {
    const lineIssues: string[] = []
    const invalidSourceReasons: string[] = []
    const components: CalculatedComponent[] = []

    if (line.unit !== "litres" && line.unit !== "kilograms") {
      invalidSourceReasons.push(`Unsupported measurement unit: ${line.unit}`)
    }

    // Applicability is authoritative and independent of rate rules. A
    // required levy must be evaluated even when no approved rule exists, so
    // its absence cannot silently disappear from the calculation.
    const reported = line.component_amounts ?? []
    const rulesForProduct = config.rulesByProduct.get(line.product_id) ?? []
    const applicabilityHistory = config.applicabilityByProduct.get(line.product_id) ?? []
    const applicability = selectApplicableApplicability(
      applicabilityHistory,
      line.product_id,
      batch.business_date
    )
    const applicabilityByComponentId = new Map(
      applicability.map((row) => [row.component_id, row])
    )

    const componentsToEvaluate: Array<{
      catalogue: ComponentCatalogueView
      applicability: LevyApplicabilityView | null
      reason: "source_reported" | "no_applicability_decision" | "commercial_rule"
    }> = []
    const queuedComponentIds = new Set<string>()

    for (const row of applicability) {
      const catalogue = config.componentsById.get(row.component_id)
      if (!catalogue) {
        invalidSourceReasons.push(
          `Levy applicability references unknown component ${row.component_id}.`
        )
        continue
      }
      if (row.applicability === "not_applicable") {
        // Legally not applicable: this is a confirmed exemption, not a missing
        // rate. Do not manufacture a zero amount. A source-reported amount for
        // a levy the law does not impose must still be surfaced, never dropped.
        const reportedEntry = reported.find(
          (entry) => entry.component_code.toUpperCase() === catalogue.code.toUpperCase()
        )
        if (reportedEntry) {
          components.push({
            component_code: catalogue.code,
            component_name: catalogue.name,
            classification: catalogue.classification,
            rule: null,
            quantity: line.quantity,
            unit: line.unit,
            basis_amount: null,
            calculated_amount: null,
            reported_amount: normalizeDecimal(reportedEntry.amount, 2),
            difference: null,
            liability: null,
            treatment: null,
            policy: null,
            status: "discrepancy",
            issues: [
              `${catalogue.code} is legally not applicable to ${line.product_code} on ${batch.business_date}, but the source reported ${normalizeDecimal(
                reportedEntry.amount,
                2
              )}; no liability is calculated.`,
            ],
          })
        }
        continue
      }
      componentsToEvaluate.push({ catalogue, applicability: row, reason: "source_reported" })
    }

    // A source-reported component is still evaluated if it has no applicability
    // row, but it is blocked rather than trusted or silently ignored.
    for (const reportedEntry of reported) {
      const code = reportedEntry.component_code.toUpperCase()
      const catalogue = config.components.find(
        (component) => component.code.toUpperCase() === code
      )
      if (!catalogue) {
        invalidSourceReasons.push(`Source reported unknown component ${code}.`)
        continue
      }
      if (applicabilityByComponentId.has(catalogue.id)) continue
      if (queuedComponentIds.has(catalogue.id)) continue
      queuedComponentIds.add(catalogue.id)
      componentsToEvaluate.push({ catalogue, applicability: null, reason: "source_reported" })
    }

    // Completeness: a levy that has ever been decided for this product, or that
    // has an approved effective rule, must also have an applicability decision
    // for this date. Without this check a new levy, or a gap between effective
    // periods, is simply absent and the remaining levies look complete.
    const knownComponentIds = new Set<string>()
    for (const row of applicabilityHistory) knownComponentIds.add(row.component_id)
    for (const rule of rulesForProduct) {
      if (rule.status === "approved" && isEffectiveOn(rule, batch.business_date)) {
        knownComponentIds.add(rule.component_id)
      }
    }
    for (const componentId of knownComponentIds) {
      if (applicabilityByComponentId.has(componentId) || queuedComponentIds.has(componentId)) {
        continue
      }
      const catalogue = config.componentsById.get(componentId)
      if (!catalogue) continue
      queuedComponentIds.add(componentId)
      componentsToEvaluate.push({
        catalogue,
        applicability: null,
        // Commercial components (margins) keep their rule-driven behaviour;
        // statutory levies must always be explicitly decided.
        reason: isStatutoryComponent(catalogue)
          ? "no_applicability_decision"
          : "commercial_rule",
      })
    }

    const hasApplicability = applicability.length > 0
    const hasEvaluableComponent = componentsToEvaluate.length > 0

    for (const item of componentsToEvaluate) {
      const catalogue = item.catalogue
      const applicabilityRow = item.applicability
      const reportedEntry = reported.find(
        (entry) => entry.component_code.toUpperCase() === catalogue.code.toUpperCase()
      )
      const reportedAmount = reportedEntry ? normalizeDecimal(reportedEntry.amount, 2) : null

      if (applicabilityRow?.applicability === "unverified") {
        components.push({
          component_code: catalogue.code,
          component_name: catalogue.name,
          classification: catalogue.classification,
          rule: null,
          quantity: line.quantity,
          unit: line.unit,
          basis_amount: null,
          calculated_amount: null,
          reported_amount: reportedAmount,
          difference: null,
          liability: null,
          treatment: null,
          policy: null,
          status: "legal_confirmation_required",
          issues: [
            `Legal applicability of ${catalogue.code} for ${line.product_code} on ${batch.business_date} is unverified; calculation blocked.`,
          ],
        })
        continue
      }

      if (!applicabilityRow && item.reason === "no_applicability_decision") {
        components.push({
          component_code: catalogue.code,
          component_name: catalogue.name,
          classification: catalogue.classification,
          rule: null,
          quantity: line.quantity,
          unit: line.unit,
          basis_amount: null,
          calculated_amount: null,
          reported_amount: reportedAmount,
          difference: null,
          liability: null,
          treatment: null,
          policy: null,
          status: "configuration_missing",
          issues: [
            `${catalogue.code} is a statutory levy for ${line.product_code} on ${batch.business_date}, but no approved applicability decision covers this date; calculation blocked.`,
          ],
        })
        continue
      }

      if (!applicabilityRow && item.reason !== "commercial_rule") {
        components.push({
          component_code: catalogue.code,
          component_name: catalogue.name,
          classification: catalogue.classification,
          rule: null,
          quantity: line.quantity,
          unit: line.unit,
          basis_amount: null,
          calculated_amount: null,
          reported_amount: reportedAmount,
          difference: null,
          liability: null,
          treatment: null,
          policy: null,
          status: "configuration_missing",
          issues: [
            `Source reported ${catalogue.code} for ${line.product_code} on ${batch.business_date}, but no approved levy applicability is configured; calculation blocked.`,
          ],
        })
        continue
      }

      const selection = selectApplicableRule(
        rulesForProduct,
        catalogue.id,
        line.product_id,
        batch.business_date
      )
      const issues: string[] = []

      if (!selection.rule) {
        issues.push(
          `${catalogue.code} is required for ${line.product_code} on ${batch.business_date}, but no approved rule is effective; calculated amount withheld.`
        )
        if (reportedAmount != null) {
          issues.push(`Source reported ${reportedAmount} for ${catalogue.code}.`)
        }
        if (selection.reason) issues.push(selection.reason)
        components.push({
          component_code: catalogue.code,
          component_name: catalogue.name,
          classification: catalogue.classification,
          rule: null,
          quantity: line.quantity,
          unit: line.unit,
          basis_amount: null,
          calculated_amount: null,
          reported_amount: reportedAmount,
          difference: null,
          liability: null,
          treatment: null,
          policy: null,
          status: "configuration_missing",
          issues,
        })
        continue
      }

      const rule = selection.rule
      let calculated: string | null = null
      let basisAmount: string | null = null
      const amountScale = rule.rounding_scale
      const blockedReasons: string[] = []

      if (rule.legal_confirmation_required) {
        blockedReasons.push("Rule requires legal confirmation and cannot drive a calculation.")
      }
      if (!Number.isInteger(rule.rounding_scale) || rule.rounding_scale < 0 || rule.rounding_scale > 6) {
        blockedReasons.push("Approved rounding configuration is missing for this rule.")
      } else if (rule.rounding_method !== "half_up") {
        blockedReasons.push(`Unsupported rounding method: ${rule.rounding_method}.`)
      }

      if (rule.override_kind === "suspension") {
        // An approved suspension means no amount is chargeable for the period.
        calculated = normalizeDecimal("0", Math.min(Math.max(amountScale, 0), 6))
        issues.push("Component suspended by an approved temporary suspension for this period.")
      } else if (rule.calculation_basis === "per_unit_fixed") {
        if (rule.fixed_amount == null) {
          blockedReasons.push("Approved fixed amount is missing.")
        } else if (rule.basis_unit !== line.unit) {
          blockedReasons.push(
            `Rule basis unit (${rule.basis_unit}) does not match the product unit (${line.unit}); litres and kilograms are never converted.`
          )
        } else {
          calculated = multiplyDecimals(rule.fixed_amount, 6, line.quantity, 6, amountScale)
        }
      } else if (rule.calculation_basis === "percentage") {
        if (rule.percentage_base !== "gross_sales" && rule.percentage_base !== "net_sales") {
          blockedReasons.push("Percentage basis is not configured for this rule; no basis is assumed.")
        } else if (rule.rate_percent == null) {
          blockedReasons.push("Approved percentage rate is missing.")
        } else {
          basisAmount = rule.percentage_base === "gross_sales" ? line.gross_sales : line.net_sales
          calculated = percentageOfAmount(basisAmount, 2, rule.rate_percent, 6, amountScale)
        }
      } else {
        blockedReasons.push(`Unsupported calculation basis: ${rule.calculation_basis}`)
      }

      const liabilitySelection = selectLiabilityConfig(
        config.liabilityConfigs,
        catalogue.id,
        line.product_id,
        batch.business_date
      )
      const policy = selectPolicy(config.policies, catalogue.id, line.product_id, batch.business_date)

      let liability: CalculatedComponent["liability"] = null
      let treatment: CalculatedComponent["treatment"] = null
      const isStatutory =
        catalogue.classification === "statutory_tax" || catalogue.classification === "statutory_levy"

      if (isStatutory) {
        if (!liabilitySelection.config) {
          blockedReasons.push(
            liabilitySelection.unconfirmed
              ? "Liability configuration requires legal confirmation; the calculation is blocked for this component."
              : "No approved liability configuration is effective on the business date."
          )
        } else {
          liability = {
            config_id: liabilitySelection.config.id,
            version: liabilitySelection.config.version,
            liable_party: liabilitySelection.config.liable_party,
            collecting_party: liabilitySelection.config.collecting_party,
            remitting_party: liabilitySelection.config.remitting_party,
            payee_authority: liabilitySelection.config.payee_authority,
            tax_point: liabilitySelection.config.tax_point,
            legal_position: liabilitySelection.config.legal_position,
          }
          const mapped = treatmentFor(catalogue.classification, liabilitySelection.config.remitting_party)
          treatment = mapped.treatment
          if (mapped.issue) blockedReasons.push(mapped.issue)
        }
      } else {
        // Margins and claims are never government tax liabilities; their
        // treatment is derived from the approved component classification.
        const mapped = treatmentFor(catalogue.classification, null)
        treatment = mapped.treatment
        if (mapped.issue) blockedReasons.push(mapped.issue)
      }

      // A calculated amount is only exposed when the rule, its rounding and
      // the liability configuration are all approved and resolvable.
      const blocked = blockedReasons.length > 0
      const exposedAmount = blocked ? null : calculated

      let difference: string | null = null
      let status: CalculationStatus = blocked
        ? liabilitySelection.unconfirmed && !liabilitySelection.config
          ? "legal_confirmation_required"
          : "configuration_missing"
        : "ready"
      if (blocked) {
        issues.push(...blockedReasons)
      }
      if (exposedAmount != null && reportedAmount != null) {
        difference = subtractDecimalStrings(exposedAmount, reportedAmount, 2)
        if (compareDecimalStrings(exposedAmount, reportedAmount, 2) !== 0) {
          status = "discrepancy"
          issues.push(
            `Source-reported amount (${reportedAmount}) differs from the calculated amount (${exposedAmount}); investigation required.`
          )
        }
      }

      components.push({
        component_code: catalogue.code,
        component_name: catalogue.name,
        classification: catalogue.classification,
        rule: {
          id: rule.id,
          version: rule.version,
          calculation_basis: rule.calculation_basis,
          basis_unit: rule.basis_unit,
          rate_percent: rule.rate_percent,
          fixed_amount: rule.fixed_amount,
          percentage_base: rule.percentage_base,
          rounding_scale: rule.rounding_scale,
          rounding_method: rule.rounding_method,
          effective_start_date: rule.effective_start_date,
          effective_end_date: rule.effective_end_date,
          override_kind: rule.override_kind,
          supersedes_rule_id: rule.override_of_rule_id,
          pricing_window_id: rule.pricing_window_id,
          source: rule.source,
        },
        quantity: line.quantity,
        unit: line.unit,
        basis_amount: basisAmount,
        calculated_amount: exposedAmount,
        reported_amount: reportedAmount,
        difference,
        liability,
        treatment,
        policy: policy
          ? {
              id: policy.id,
              version: policy.version,
              liability_account_id: policy.liability_account_id,
              clearing_account_id: policy.clearing_account_id,
              supplier_cost_treatment: policy.supplier_cost_treatment,
              recoverable_classification: policy.recoverable_classification,
              revenue_cost_treatment: policy.revenue_cost_treatment,
              remitting_arrangement: policy.remitting_arrangement,
              source_sale_recorded: policy.source_sale_recorded,
              revenue_treatment: policy.revenue_treatment,
              sales_amount_basis: policy.sales_amount_basis,
              revenue_account_id: policy.revenue_account_id,
              adjustment_debit_account_id: policy.adjustment_debit_account_id,
              source_journal_reference: policy.source_journal_reference,
              purchase_evidence_reference: policy.purchase_evidence_reference,
            }
          : null,
        status,
        issues,
      })
    }

    if (components.length === 0) {
      if (!hasApplicability) {
        lineIssues.push(
          `No approved levy applicability is configured for ${line.product_code} on ${batch.business_date}; calculation blocked.`
        )
      } else if (hasEvaluableComponent) {
        lineIssues.push(
          `Required levy components for ${line.product_code} on ${batch.business_date} could not be evaluated; calculation blocked.`
        )
      }
      // If applicability exists and every levy is explicitly not_applicable,
      // the product legitimately has no levy component for this date.
    }

    const completenessMissing = components.length === 0 && (!hasApplicability || hasEvaluableComponent)
    const lineStatus = worstStatus([
      ...(invalidSourceReasons.length > 0 ? (["invalid_source"] as CalculationStatus[]) : []),
      ...components.map((component) => component.status),
      ...(completenessMissing ? (["configuration_missing"] as CalculationStatus[]) : []),
    ])

    return {
      line,
      components,
      status: lineStatus,
      ...(lineIssues.length > 0 || invalidSourceReasons.length > 0
        ? { issues: [...lineIssues, ...invalidSourceReasons] }
        : {}),
    }
  })

  const status = worstStatus(lines.map((line) => line.status))

  const omcComponents = lines.flatMap((line) =>
    line.components.filter(
      (component) =>
        component.treatment === "omc_remits_liability" &&
        component.calculated_amount != null &&
        (component.status === "ready" || component.status === "discrepancy")
    )
  )
  // Never expose a complete-looking total for an incomplete calculation.
  const omcTotal =
    (status === "ready" || status === "discrepancy") && omcComponents.length
      ? addDecimalStrings(
          omcComponents.map((component) => component.calculated_amount as string),
          2
        )
      : null

  const journalPreview = buildJournalPreview(batch, lines, config, arrangementOverride)

  return {
    business_id: batch.business_id,
    batch: {
      id: batch.id,
      business_date: batch.business_date,
      source_system: batch.source_system,
      external_batch_id: batch.external_batch_id,
      external_version: batch.external_version,
      currency_code: batch.currency_code,
      status: batch.status,
      correction_of_batch_id: batch.correction_of_batch_id,
      superseded_by_batch_id: batch.superseded_by_batch_id,
    },
    status,
    issues: batchIssues,
    lines,
    omc_remittable_total: omcTotal,
    journal_preview: journalPreview,
  }
}
