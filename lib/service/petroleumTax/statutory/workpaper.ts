/**
 * Stage 09 statutory workpaper builder.
 *
 * Reuses the Stage 05 calculation service for batches that have not yet been
 * reviewed and the immutable Stage 06 review snapshot for posted batches. It
 * never recalculates a posted amount differently: the approved snapshot amount
 * is the source of truth, and the stored rule version is retained.
 *
 * No amount is posted; this only produces a reviewable reconciliation payload.
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import { addDecimalStrings } from "../decimal"
import {
  calculateBatchComponents,
} from "../calculation/calculateBatch"
import type { CalculationConfiguration } from "../calculation/resolveConfiguration"
import type {
  BatchCalculation,
  BatchLineView,
  CalculationBatchView,
  ComponentCatalogueView,
  LevyApplicabilityView,
  LiabilityConfigView,
  PolicyView,
  RuleView,
} from "../calculation/types"
import {
  computeStatutoryFingerprint,
  isMaterialAmount,
  subtractAmounts,
  sumAmounts,
} from "./calculations"
import type {
  StatutoryBatchRef,
  StatutoryJournalRef,
  StatutoryLineStatus,
  StatutoryReconciliationSummary,
  StatutoryTreatment,
  StatutoryWorkpaperLine,
  StatutoryWorkpaperPreview,
} from "./types"

type Row = Record<string, any>

function one(value: unknown): Row | null {
  if (Array.isArray(value)) return (value[0] as Row) ?? null
  return (value as Row) ?? null
}

function text(value: unknown): string | null {
  return value == null ? null : String(value)
}

function activeOn(row: Row, date: string): boolean {
  return row.effective_start_date <= date && date <= row.effective_end_date
}

export type StatutoryBuildContext = {
  batchById: Map<string, CalculationBatchView>
  batches: CalculationBatchView[]
  batchRows: Row[]
  postedOriginalByBatch: Map<string, Row>
  reversedOriginalByBatch: Map<string, Row>
  reviews: Row[]
  rulesById: Map<string, RuleView>
  rulesByComponentProduct: RuleView[]
  ruleRows: Row[]
  liabilityConfigs: LiabilityConfigView[]
  liabilityRows: Row[]
  policies: PolicyView[]
  policyRows: Row[]
  obligationConfigs: Row[]
  componentsByCode: Map<string, ComponentCatalogueView>
  componentsById: Map<string, ComponentCatalogueView>
  journalEntries: Row[]
  journalLines: Row[]
  reversedJournalIds: Set<string>
  liveCalculationByBatch: Map<string, BatchCalculation>
}

function mapRule(row: Row): RuleView {
  return {
    id: row.id,
    business_id: row.business_id ?? null,
    version: Number(row.version),
    component_id: row.component_id,
    product_id: row.product_id,
    calculation_basis: row.calculation_basis,
    basis_unit: row.basis_unit ?? null,
    rate_percent: row.rate_percent == null ? null : String(row.rate_percent),
    fixed_amount: row.fixed_amount == null ? null : String(row.fixed_amount),
    percentage_base: row.percentage_base ?? null,
    rounding_scale: Number(row.rounding_scale ?? 2),
    rounding_method: row.rounding_method ?? "half_up",
    effective_start_date: row.effective_start_date,
    effective_end_date: row.effective_end_date,
    override_of_rule_id: row.override_of_rule_id ?? null,
    override_kind: row.override_kind ?? null,
    status: row.status,
    source_id: row.source_id,
    pricing_window_id: row.pricing_window_id ?? null,
    legal_confirmation_required: Boolean(row.legal_confirmation_required),
    source: one(row.petroleum_reference_sources) as RuleView["source"],
  }
}

function mapLiability(row: Row): LiabilityConfigView {
  return {
    id: row.id,
    version: Number(row.version),
    component_id: row.component_id,
    product_id: row.product_id,
    effective_start_date: row.effective_start_date,
    effective_end_date: row.effective_end_date,
    liable_party: row.liable_party,
    collecting_party: row.collecting_party ?? null,
    remitting_party: row.remitting_party ?? null,
    payee_authority: row.payee_authority,
    tax_point: row.tax_point,
    legal_position: row.legal_position,
    status: row.status,
  }
}

function mapPolicy(row: Row): PolicyView {
  return {
    id: row.id,
    version: Number(row.version),
    component_id: row.component_id,
    product_id: row.product_id,
    effective_start_date: row.effective_start_date,
    effective_end_date: row.effective_end_date,
    status: row.status,
    remitting_arrangement: row.remitting_arrangement ?? null,
    liability_account_id: row.liability_account_id ?? null,
    clearing_account_id: row.clearing_account_id ?? null,
    supplier_cost_treatment: row.supplier_cost_treatment ?? null,
    recoverable_classification: row.recoverable_classification ?? null,
    revenue_cost_treatment: row.revenue_cost_treatment ?? null,
    source_sale_recorded: Boolean(row.source_sale_recorded),
    revenue_treatment: row.revenue_treatment ?? "full_sale",
    sales_amount_basis: row.sales_amount_basis ?? "tax_inclusive",
    revenue_account_id: row.revenue_account_id ?? null,
    adjustment_debit_account_id: row.adjustment_debit_account_id ?? null,
    source_journal_reference: row.source_journal_reference ?? null,
    purchase_evidence_reference: row.purchase_evidence_reference ?? null,
  }
}

function wasApprovedBy(row: Row, date: string): boolean {
  const approvedAt = row.approved_at == null ? null : String(row.approved_at).slice(0, 10)
  return approvedAt != null && approvedAt <= date
}

/**
 * Builds a point-in-time Stage 05 configuration from rules/configs that were
 * approved by the transaction date. Rules approved later (even with a
 * retroactive effective range) are excluded so today's rules cannot be
 * substituted for historical transactions.
 */
function buildHistoricalConfiguration(params: {
  date: string
  productIds: string[]
  components: ComponentCatalogueView[]
  componentsById: Map<string, ComponentCatalogueView>
  ruleRows: Row[]
  applicabilityRows: Row[]
  liabilityRows: Row[]
  policyRows: Row[]
}): CalculationConfiguration {
  const productSet = new Set(params.productIds)
  const applicabilityByProduct = new Map<string, LevyApplicabilityView[]>()
  for (const row of params.applicabilityRows) {
    if (!productSet.has(row.product_id)) continue
    if (!activeOn(row, params.date)) continue
    if (!["approved", "superseded"].includes(row.status)) continue
    if (!wasApprovedBy(row, params.date)) continue
    const mapped: LevyApplicabilityView = {
      id: row.id,
      business_id: row.business_id ?? null,
      product_id: row.product_id,
      component_id: row.component_id,
      effective_start_date: row.effective_start_date,
      effective_end_date: row.effective_end_date,
      applicability: row.applicability,
      legal_position: row.legal_position,
      status: "approved",
    }
    const list = applicabilityByProduct.get(mapped.product_id) ?? []
    list.push(mapped)
    applicabilityByProduct.set(mapped.product_id, list)
  }

  const rulesByProduct = new Map<string, RuleView[]>()
  for (const row of params.ruleRows) {
    if (!productSet.has(row.product_id)) continue
    if (!activeOn(row, params.date)) continue
    if (!["approved", "superseded"].includes(row.status)) continue
    if (!wasApprovedBy(row, params.date)) continue
    const rule = mapRule({ ...row, status: "approved" })
    const list = rulesByProduct.get(rule.product_id) ?? []
    list.push(rule)
    rulesByProduct.set(rule.product_id, list)
  }

  const liabilityConfigs: LiabilityConfigView[] = params.liabilityRows
    .filter(
      (row) =>
        productSet.has(row.product_id) &&
        activeOn(row, params.date) &&
        ["approved", "superseded"].includes(row.status) &&
        row.legal_position === "confirmed" &&
        wasApprovedBy(row, params.date)
    )
    .map((row) => ({ ...mapLiability(row), status: "approved" }))

  const policies: PolicyView[] = params.policyRows
    .filter(
      (row) =>
        productSet.has(row.product_id) &&
        activeOn(row, params.date) &&
        ["approved", "superseded"].includes(row.status) &&
        wasApprovedBy(row, params.date)
    )
    .map((row) => ({ ...mapPolicy(row), status: "approved" }))

  return {
    components: params.components,
    componentsById: params.componentsById,
    applicabilityByProduct,
    rulesByProduct,
    liabilityConfigs,
    policies,
    accountsById: new Map(),
    windowsById: new Map(),
  }
}

/** Picks the liability configuration that applied at the business date. */
export function resolveHistoricalLiability(
  configs: Array<LiabilityConfigView & { approved_at?: string | null }>,
  componentId: string,
  productId: string,
  date: string
): LiabilityConfigView | null {
  const candidates = configs.filter(
    (config) =>
      config.component_id === componentId &&
      config.product_id === productId &&
      config.legal_position === "confirmed" &&
      activeOn(config, date) &&
      (config.status === "approved" || config.status === "superseded")
  )
  const approved = candidates
    .filter((config) => config.status === "approved")
    .sort((a, b) => b.version - a.version)
  if (approved.length > 0) return approved[0]
  const historical = candidates
    .filter(
      (config) =>
        config.status === "superseded" &&
        config.approved_at != null &&
        String(config.approved_at).slice(0, 10) <= date
    )
    .sort((a, b) => b.version - a.version)
  return historical[0] ?? null
}

function treatmentFor(
  classification: string,
  remittingParty: string | null,
  reviewTreatment: string
): { treatment: StatutoryTreatment; status: StatutoryLineStatus; issue: string | null } {
  if (reviewTreatment === "no_entry_required") {
    return { treatment: "no_entry_required", status: "no_entry", issue: null }
  }
  if (reviewTreatment === "supplier_borne") {
    return {
      treatment: remittingParty === "bidec" ? "bidec_remitted" : "no_entry_required",
      status: "supplier_borne",
      issue: null,
    }
  }
  if (classification === "statutory_tax" || classification === "statutory_levy") {
    if (remittingParty === "omc") {
      return { treatment: "omc_remittable", status: "ready", issue: null }
    }
    if (remittingParty === "bidec") {
      return { treatment: "bidec_remitted", status: "supplier_borne", issue: null }
    }
    return {
      treatment: "blocked",
      status: "blocked",
      issue: "The approved liability configuration does not identify an OMC or BIDEC remitter.",
    }
  }
  if (classification === "claim_recovery") {
    return { treatment: "claim_recovery", status: "no_entry", issue: null }
  }
  if (classification === "regulatory_margin" || classification === "commercial_margin") {
    return { treatment: "non_tax_margin", status: "no_entry", issue: null }
  }
  return {
    treatment: "blocked",
    status: "blocked",
    issue: `Unsupported component classification: ${classification}`,
  }
}

export async function loadStatutoryBuildContext(
  supabase: SupabaseClient,
  businessId: string,
  periodStart: string,
  periodEnd: string
): Promise<StatutoryBuildContext> {
  const { data: batchRows, error: batchError } = await supabase
    .from("petroleum_sales_batches")
    .select(
      "id, business_id, business_date, source_system, external_batch_id, external_version, currency_code, status, correction_of_batch_id, superseded_by_batch_id, npa_pricing_window_id, declared_net, payload_digest, record_count"
    )
    .eq("business_id", businessId)
    .gte("business_date", periodStart)
    .lte("business_date", periodEnd)
    .in("status", ["accepted", "superseded"])
    .order("business_date")
    .limit(1000)
  if (batchError) throw new Error(batchError.message)
  const rows = (batchRows ?? []) as Row[]
  const batchIds = rows.map((row) => row.id)
  const productIds = new Set<string>()

  const { data: lineRows, error: lineError } = batchIds.length
    ? await supabase
        .from("petroleum_sales_batch_lines")
        .select(
          "id, batch_id, line_no, product_id, unit, quantity, gross_sales, discounts, refunds, net_sales, transaction_classification, component_amounts, omc_product_code"
        )
        .in("batch_id", batchIds)
        .order("line_no")
        .limit(5000)
    : { data: [], error: null } as any
  if (lineError) throw new Error(lineError.message)
  const lines = (lineRows ?? []) as Row[]
  for (const line of lines) productIds.add(line.product_id)

  const { data: productRows } = productIds.size
    ? await supabase
        .from("petroleum_products")
        .select("id, code, name, unit")
        .in("id", Array.from(productIds))
    : { data: [] } as any
  const productById = new Map<string, Row>((productRows ?? []).map((row: Row) => [row.id, row]))

  const linesByBatch = new Map<string, BatchLineView[]>()
  for (const line of lines) {
    const product = productById.get(line.product_id)
    const view: BatchLineView = {
      id: line.id,
      line_no: Number(line.line_no),
      product_id: line.product_id,
      product_code: product?.code ?? "-",
      product_name: product?.name ?? "-",
      unit: line.unit,
      quantity: String(line.quantity),
      gross_sales: String(line.gross_sales),
      discounts: String(line.discounts),
      refunds: String(line.refunds),
      net_sales: String(line.net_sales),
      transaction_classification: line.transaction_classification,
      component_amounts: Array.isArray(line.component_amounts) ? line.component_amounts : null,
    }
    const list = linesByBatch.get(line.batch_id) ?? []
    list.push(view)
    linesByBatch.set(line.batch_id, list)
  }

  const batches: CalculationBatchView[] = rows.map((row) => ({
    id: row.id,
    business_id: row.business_id,
    business_date: row.business_date,
    source_system: row.source_system,
    external_batch_id: row.external_batch_id,
    external_version: Number(row.external_version),
    currency_code: row.currency_code,
    status: row.status,
    correction_of_batch_id: row.correction_of_batch_id ?? null,
    superseded_by_batch_id: row.superseded_by_batch_id ?? null,
    npa_pricing_window_id: row.npa_pricing_window_id ?? null,
    lines: linesByBatch.get(row.id) ?? [],
  }))
  const batchById = new Map(batches.map((batch) => [batch.id, batch]))

  const { data: reviewRows, error: reviewError } = await supabase
    .from("petroleum_batch_reviews")
    .select(
      "id, batch_id, review_kind, reverses_review_id, accounting_treatment, status, snapshot, snapshot_hash, journal_entry_id, posted_at, prepared_at"
    )
    .eq("business_id", businessId)
    .eq("subject_type", "sales_batch")
    .in("status", ["posted", "reversed"])
    .order("created_at", { ascending: false })
    .limit(1000)
  if (reviewError) throw new Error(reviewError.message)
  const reviews = (reviewRows ?? []) as Row[]
  const postedOriginalByBatch = new Map<string, Row>()
  const reversedOriginalByBatch = new Map<string, Row>()
  for (const review of reviews) {
    if (review.review_kind === "original" && review.status === "posted") {
      postedOriginalByBatch.set(review.batch_id, review)
    }
    if (review.review_kind === "original" && review.status === "reversed") {
      reversedOriginalByBatch.set(review.batch_id, review)
    }
  }

  const journalIds = Array.from(
    new Set(reviews.map((review) => review.journal_entry_id).filter(Boolean))
  )
  const { data: journalRows } = journalIds.length
    ? await supabase
        .from("journal_entries")
        .select("id, date, reference_type")
        .in("id", journalIds)
    : { data: [] } as any
  const journalEntries = (journalRows ?? []) as Row[]
  const { data: journalLineRows } = journalIds.length
    ? await supabase
        .from("journal_entry_lines")
        .select("id, journal_entry_id, account_id, debit, credit")
        .in("journal_entry_id", journalIds)
        .limit(5000)
    : { data: [] } as any
  const journalLines = (journalLineRows ?? []) as Row[]
  const { data: reversalRows } = journalIds.length
    ? await supabase
        .from("journal_entries")
        .select("id, reverses_entry_id")
        .in("reverses_entry_id", journalIds)
        .limit(2000)
    : { data: [] } as any
  const reversedJournalIds = new Set<string>(
    ((reversalRows ?? []) as Row[])
      .map((row) => row.reverses_entry_id)
      .filter(Boolean)
  )

  const productIdArray = Array.from(productIds)
  const { data: ruleRows } = productIdArray.length
    ? await supabase
        .from("petroleum_tax_rules")
        .select(
          `id, business_id, version, component_id, product_id, calculation_basis, basis_unit, rate_percent,
           fixed_amount, percentage_base, rounding_scale, rounding_method,
           effective_start_date, effective_end_date, override_of_rule_id, override_kind,
           status, source_id, pricing_window_id, legal_confirmation_required, approved_at,
           petroleum_reference_sources(id, issuing_authority, document_title, version_label)`
        )
        .in("product_id", productIdArray)
        .or(`business_id.is.null,business_id.eq.${businessId}`)
        .limit(5000)
    : { data: [] } as any
  const ruleViews = ((ruleRows ?? []) as Row[]).map(mapRule)
  const rulesById = new Map(ruleViews.map((rule) => [rule.id, rule]))

  const { data: applicabilityRows } = productIdArray.length
    ? await supabase
        .from("petroleum_product_levy_applicability")
        .select(
          "id, business_id, product_id, component_id, effective_start_date, effective_end_date, applicability, legal_position, status, approved_at"
        )
        .in("product_id", productIdArray)
        .or(`business_id.is.null,business_id.eq.${businessId}`)
        .limit(5000)
    : { data: [] } as any

  const { data: liabilityRows } = productIdArray.length
    ? await supabase
        .from("petroleum_tax_liability_configs")
        .select(
          "id, version, component_id, product_id, effective_start_date, effective_end_date, liable_party, collecting_party, remitting_party, payee_authority, tax_point, legal_position, status, approved_at"
        )
        .in("product_id", productIdArray)
        .limit(5000)
    : { data: [] } as any
  const liabilityConfigs = ((liabilityRows ?? []) as Row[]).map(mapLiability) as Array<
    LiabilityConfigView & { approved_at?: string | null }
  >
  for (const row of (liabilityRows ?? []) as Row[]) {
    const mapped = liabilityConfigs.find((config) => config.id === row.id)
    if (mapped) mapped.approved_at = row.approved_at ?? null
  }

  const { data: policyRows } = await supabase
    .from("petroleum_tax_business_policies")
    .select(
      "id, version, component_id, product_id, effective_start_date, effective_end_date, status, remitting_arrangement, liability_account_id, clearing_account_id, supplier_cost_treatment, recoverable_classification, revenue_cost_treatment, source_sale_recorded, revenue_treatment, sales_amount_basis, revenue_account_id, adjustment_debit_account_id, source_journal_reference, purchase_evidence_reference, approved_at"
    )
    .eq("business_id", businessId)
    .limit(5000)
  const policies = ((policyRows ?? []) as Row[]).map(mapPolicy)

  const { data: componentRows } = await supabase
    .from("petroleum_price_components")
    .select("id, code, name, classification")
  const components = ((componentRows ?? []) as Row[]).map((row) => ({
    id: row.id,
    code: row.code,
    name: row.name,
    classification: row.classification,
  })) as ComponentCatalogueView[]
  const componentsByCode = new Map(components.map((component) => [component.code.toUpperCase(), component]))
  const componentsById = new Map(components.map((component) => [component.id, component]))

  const { data: obligationRows } = await supabase
    .from("petroleum_statutory_obligation_configs")
    .select("*")
    .eq("business_id", businessId)
    .eq("status", "approved")
    .lte("effective_start_date", periodEnd)
    .gte("effective_end_date", periodStart)
    .limit(500)
  const obligationConfigs = (obligationRows ?? []) as Row[]

  const liveCalculationByBatch = new Map<string, BatchCalculation>()
  for (const batch of batches) {
    const historicalConfig = buildHistoricalConfiguration({
      date: batch.business_date,
      productIds: Array.from(new Set(batch.lines.map((line) => line.product_id))),
      components,
      componentsById,
      ruleRows: (ruleRows ?? []) as Row[],
      applicabilityRows: (applicabilityRows ?? []) as Row[],
      liabilityRows: (liabilityRows ?? []) as Row[],
      policyRows: (policyRows ?? []) as Row[],
    })
    liveCalculationByBatch.set(
      batch.id,
      calculateBatchComponents(batch, historicalConfig, { sourceSaleRecorded: false })
    )
  }

  return {
    batchById,
    batches,
    batchRows: rows,
    postedOriginalByBatch,
    reversedOriginalByBatch,
    reviews,
    rulesById,
    rulesByComponentProduct: ruleViews,
    ruleRows: (ruleRows ?? []) as Row[],
    liabilityConfigs,
    liabilityRows: (liabilityRows ?? []) as Row[],
    policies,
    policyRows: (policyRows ?? []) as Row[],
    obligationConfigs,
    componentsByCode,
    componentsById,
    journalEntries,
    journalLines,
    reversedJournalIds,
    liveCalculationByBatch,
  }
}

function sumComponentAmounts(line: BatchLineView, componentCode: string): string {
  if (!Array.isArray(line.component_amounts)) return "0.00"
  return sumAmounts(
    line.component_amounts
      .filter((entry) => String(entry.component_code).toUpperCase() === componentCode.toUpperCase())
      .map((entry) => entry.amount)
  )
}

function makeJournalRefs(review: Row, context: StatutoryBuildContext): StatutoryJournalRef[] {
  if (!review.journal_entry_id) return []
  const entry = context.journalEntries.find((item) => item.id === review.journal_entry_id)
  return [{
    journal_entry_id: review.journal_entry_id,
    reference_type: entry?.reference_type ?? null,
    date: entry?.date ?? null,
  }]
}

function lineFromPostedReview(params: {
  context: StatutoryBuildContext
  batch: CalculationBatchView
  review: Row
  rule: RuleView
  amount: string
  component: ComponentCatalogueView
}): StatutoryWorkpaperLine {
  const { context, batch, review, rule, amount, component } = params
  const product = batch.lines.find((line) => line.product_id === rule.product_id)
  const quantity = addDecimalStrings(
    batch.lines
      .filter((line) => line.product_id === rule.product_id)
      .map((line) => line.quantity),
    6
  )
  const sourceReported = sumAmounts(
    batch.lines
      .filter((line) => line.product_id === rule.product_id)
      .map((line) => sumComponentAmounts(line, component.code))
  )
  const liability = resolveHistoricalLiability(
    context.liabilityConfigs,
    rule.component_id,
    rule.product_id,
    batch.business_date
  )
  const mapped = treatmentFor(
    component.classification,
    liability?.remitting_party ?? null,
    review.accounting_treatment
  )
  const issues: string[] = []
  if (!liability) {
    issues.push("No approved liability configuration is effective on the batch business date.")
  }
  if (mapped.issue) issues.push(mapped.issue)

  let status: StatutoryLineStatus = mapped.status
  if (issues.length > 0 && status === "ready") status = "blocked"
  if (mapped.treatment === "omc_remittable" && !review.journal_entry_id) {
    status = "blocked"
    issues.push("The posted review has no journal entry; the liability is not recognised in the ledger.")
  }
  const journalReversed =
    review.journal_entry_id != null && context.reversedJournalIds.has(review.journal_entry_id)
  if (journalReversed) {
    status = "blocked"
    issues.push(
      "The posted review journal has a separate reversal entry; the recognised liability no longer exists in the ledger."
    )
  }
  const recognized =
    mapped.treatment === "omc_remittable" && review.journal_entry_id && !journalReversed
      ? amount
      : "0.00"
  const variance =
    mapped.treatment === "omc_remittable" ? subtractAmounts(amount, recognized) : "0.00"
  if (
    mapped.treatment === "omc_remittable" &&
    status !== "blocked" &&
    isMaterialAmount(variance)
  ) {
    status = "discrepancy"
    issues.push(
      `Calculated component ${amount} differs from the recognised liability ${recognized} by ${variance}.`
    )
  }

  return {
    component_id: rule.component_id,
    component_code: component.code,
    component_name: component.name,
    classification: component.classification,
    product_id: rule.product_id,
    product_code: product?.product_code ?? null,
    product_name: product?.product_name ?? null,
    quantity,
    unit: product?.unit ?? rule.basis_unit ?? null,
    rule_id: rule.id,
    rule_version: rule.version,
    calculation_basis: rule.calculation_basis,
    rate_percent: rule.rate_percent,
    fixed_amount: rule.fixed_amount,
    percentage_base: rule.percentage_base,
    rule_effective_start_date: rule.effective_start_date,
    rule_effective_end_date: rule.effective_end_date,
    source_id: rule.source_id,
    source_reference: rule.source
      ? `${rule.source.issuing_authority} — ${rule.source.document_title} (${rule.source.version_label})`
      : null,
    liable_party: liability?.liable_party ?? null,
    collecting_party: liability?.collecting_party ?? null,
    remitting_party: liability?.remitting_party ?? null,
    payee_authority: liability?.payee_authority ?? null,
    tax_point: liability?.tax_point ?? null,
    treatment: mapped.treatment,
    calculated_amount: amount,
    recognized_liability: recognized,
    source_reported_amount: sourceReported,
    variance,
    status,
    batch_refs: [{
      batch_id: batch.id,
      external_batch_id: batch.external_batch_id,
      business_date: batch.business_date,
      review_id: review.id,
      review_snapshot_hash: review.snapshot_hash ?? null,
      journal_entry_id: review.journal_entry_id ?? null,
    }],
    journal_refs: makeJournalRefs(review, context),
    issues,
  }
}

function linesFromPostedReview(
  context: StatutoryBuildContext,
  batch: CalculationBatchView,
  review: Row
): StatutoryWorkpaperLine[] {
  const components = Array.isArray(review.snapshot?.components) ? review.snapshot.components : []
  const byRule = new Map<string, string[]>()
  for (const component of components) {
    if (!component?.rule_id || component?.amount == null) continue
    const list = byRule.get(component.rule_id) ?? []
    list.push(String(component.amount))
    byRule.set(component.rule_id, list)
  }

  const lines: StatutoryWorkpaperLine[] = []
  for (const [ruleId, amounts] of byRule) {
    const rule = context.rulesById.get(ruleId)
    const componentCode = String(components.find((entry: Row) => entry.rule_id === ruleId)?.component_code ?? "")
    const component = rule
      ? context.componentsById.get(rule.component_id)
      : context.componentsByCode.get(componentCode.toUpperCase())
    if (!rule || !component) {
      const fallback = context.componentsByCode.get(componentCode.toUpperCase())
      if (fallback) {
        lines.push({
          component_id: fallback.id,
          component_code: fallback.code,
          component_name: fallback.name,
          classification: fallback.classification,
          product_id: null,
          product_code: null,
          product_name: null,
          quantity: "0.000000",
          unit: null,
          rule_id: ruleId,
          rule_version: null,
          calculation_basis: null,
          rate_percent: null,
          fixed_amount: null,
          percentage_base: null,
          rule_effective_start_date: null,
          rule_effective_end_date: null,
          source_id: null,
          source_reference: null,
          liable_party: null,
          collecting_party: null,
          remitting_party: null,
          payee_authority: null,
          tax_point: null,
          treatment: "blocked",
          calculated_amount: sumAmounts(amounts),
          recognized_liability: "0.00",
          source_reported_amount: "0.00",
          variance: "0.00",
          status: "blocked",
          batch_refs: [{
            batch_id: batch.id,
            external_batch_id: batch.external_batch_id,
            business_date: batch.business_date,
            review_id: review.id,
            review_snapshot_hash: review.snapshot_hash ?? null,
            journal_entry_id: review.journal_entry_id ?? null,
          }],
          journal_refs: makeJournalRefs(review, context),
          issues: ["The approved review references a rule that is no longer available; historical evidence is incomplete."],
        })
      }
      continue
    }
    lines.push(
      lineFromPostedReview({
        context,
        batch,
        review,
        rule,
        amount: sumAmounts(amounts),
        component,
      })
    )
  }
  return lines
}

function linesFromLiveCalculation(
  context: StatutoryBuildContext,
  batch: CalculationBatchView
): StatutoryWorkpaperLine[] {
  const calculation = context.liveCalculationByBatch.get(batch.id)
  if (!calculation) return []
  const lines: StatutoryWorkpaperLine[] = []
  for (const line of calculation.lines) {
    for (const component of line.components) {
      const catalogue = context.componentsByCode.get(component.component_code.toUpperCase())
      if (!catalogue) continue
      const issues = [
        "No posted Stage 06 review exists for this accepted batch; the amount is calculated but not recognised.",
        ...component.issues,
      ]
      let status: StatutoryLineStatus =
        component.status === "discrepancy" ? "discrepancy" : "unrecognized"
      if (component.status !== "ready" && component.status !== "discrepancy") status = "blocked"
      let treatment: StatutoryTreatment = "blocked"
      if (component.treatment === "omc_remits_liability") treatment = "omc_remittable"
      else if (component.treatment === "supplier_borne_bidec") treatment = "bidec_remitted"
      else if (component.treatment === "non_tax_margin") treatment = "non_tax_margin"
      else if (component.treatment === "claim_recovery") treatment = "claim_recovery"
      if (treatment !== "omc_remittable" && status === "unrecognized") status = "blocked"
      lines.push({
        component_id: catalogue.id,
        component_code: catalogue.code,
        component_name: catalogue.name,
        classification: catalogue.classification,
        product_id: line.line.product_id,
        product_code: line.line.product_code,
        product_name: line.line.product_name,
        quantity: line.line.quantity,
        unit: line.line.unit,
        rule_id: component.rule?.id ?? null,
        rule_version: component.rule?.version ?? null,
        calculation_basis: component.rule?.calculation_basis ?? null,
        rate_percent: component.rule?.rate_percent ?? null,
        fixed_amount: component.rule?.fixed_amount ?? null,
        percentage_base: component.rule?.percentage_base ?? null,
        rule_effective_start_date: component.rule?.effective_start_date ?? null,
        rule_effective_end_date: component.rule?.effective_end_date ?? null,
        source_id: null,
        source_reference: component.rule?.source
          ? `${component.rule.source.issuing_authority} — ${component.rule.source.document_title} (${component.rule.source.version_label})`
          : null,
        liable_party: component.liability?.liable_party ?? null,
        collecting_party: component.liability?.collecting_party ?? null,
        remitting_party: component.liability?.remitting_party ?? null,
        payee_authority: component.liability?.payee_authority ?? null,
        tax_point: component.liability?.tax_point ?? null,
        treatment,
        calculated_amount: component.calculated_amount ?? "0.00",
        recognized_liability: "0.00",
        source_reported_amount: component.reported_amount ?? "0.00",
        variance: component.calculated_amount ?? "0.00",
        status,
        batch_refs: [{
          batch_id: batch.id,
          external_batch_id: batch.external_batch_id,
          business_date: batch.business_date,
          review_id: null,
          review_snapshot_hash: null,
          journal_entry_id: null,
        }],
        journal_refs: [],
        issues,
      })
    }
  }
  return lines
}

function aggregateLines(lines: StatutoryWorkpaperLine[]): StatutoryWorkpaperLine[] {
  const map = new Map<string, StatutoryWorkpaperLine>()
  for (const line of lines) {
    const key = [
      line.component_id,
      line.product_id ?? "",
      line.treatment,
      line.rule_id ?? "",
      line.unit ?? "",
    ].join("|")
    const existing = map.get(key)
    if (!existing) {
      map.set(key, { ...line, batch_refs: [...line.batch_refs], journal_refs: [...line.journal_refs], issues: [...line.issues] })
      continue
    }
    existing.quantity = addDecimalStrings([existing.quantity, line.quantity], 6)
    existing.calculated_amount = sumAmounts([existing.calculated_amount, line.calculated_amount])
    existing.recognized_liability = sumAmounts([existing.recognized_liability, line.recognized_liability])
    existing.source_reported_amount = sumAmounts([existing.source_reported_amount, line.source_reported_amount])
    existing.variance = sumAmounts([existing.variance, line.variance])
    existing.batch_refs.push(...line.batch_refs)
    existing.journal_refs.push(...line.journal_refs)
    existing.issues.push(...line.issues)
    if (line.status === "blocked" || existing.status !== "blocked") {
      if (line.status === "blocked") existing.status = "blocked"
      else if (existing.status === "ready" && line.status !== "ready") existing.status = line.status
    }
  }
  const result = Array.from(map.values())
  for (const line of result) {
    line.batch_refs = line.batch_refs.sort((a, b) => a.batch_id.localeCompare(b.batch_id))
    line.journal_refs = Array.from(
      new Map(line.journal_refs.map((ref) => [ref.journal_entry_id, ref])).values()
    )
    line.issues = Array.from(new Set(line.issues))
    if (
      line.treatment === "omc_remittable" &&
      line.status !== "blocked" &&
      isMaterialAmount(line.variance)
    ) {
      line.status = "discrepancy"
    }
  }
  return result.sort((a, b) =>
    `${a.component_code}|${a.product_code ?? ""}|${a.treatment}`.localeCompare(
      `${b.component_code}|${b.product_code ?? ""}|${b.treatment}`
    )
  )
}

function resolveObligation(
  configs: Row[],
  componentId: string,
  periodStart: string,
  periodEnd: string
): Row | null {
  return (
    configs
      .filter(
        (config) =>
          config.component_id === componentId &&
          config.status === "approved" &&
          config.effective_start_date <= periodStart &&
          config.effective_end_date >= periodEnd
      )
      .sort((a, b) => Number(b.version) - Number(a.version))[0] ?? null
  )
}

export async function buildStatutoryWorkpaper(
  supabase: SupabaseClient,
  businessId: string,
  periodStart: string,
  periodEnd: string
): Promise<StatutoryWorkpaperPreview> {
  const context = await loadStatutoryBuildContext(supabase, businessId, periodStart, periodEnd)
  const missing: string[] = []
  const warnings: string[] = []
  const acceptedAll = context.batches.filter(
    (batch) => batch.status === "accepted" && !batch.superseded_by_batch_id
  )
  const accepted = acceptedAll.filter(
    (batch) => !context.reversedOriginalByBatch.has(batch.id)
  )
  const reversed = acceptedAll.filter((batch) =>
    context.reversedOriginalByBatch.has(batch.id)
  )
  const superseded = context.batches.filter(
    (batch) => batch.status === "superseded" || batch.superseded_by_batch_id != null
  )

  const allLines: StatutoryWorkpaperLine[] = []
  const differenceExplanations: string[] = []
  const postedBatchIds = new Set<string>()

  // Verify the posted journal's liability lines agree with the approved
  // component snapshot. This is a source-to-ledger control, not a new journal
  // reconciliation engine.
  for (const [batchId, review] of context.postedOriginalByBatch) {
    if (!review.journal_entry_id) continue
    const snapshotLines = Array.isArray(review.snapshot?.lines) ? review.snapshot.lines : []
    const liabilityAccounts = new Set(
      snapshotLines
        .filter((line: Row) => line.component_code != null && line.account_id != null)
        .map((line: Row) => line.account_id)
    )
    if (liabilityAccounts.size === 0) continue
    const journalTotal = sumAmounts(
      context.journalLines
        .filter(
          (line) =>
            line.journal_entry_id === review.journal_entry_id &&
            liabilityAccounts.has(line.account_id)
        )
        .map((line) => subtractAmounts(line.credit ?? 0, line.debit ?? 0))
    )
    const approvedTotal = sumAmounts(
      (Array.isArray(review.snapshot?.components) ? review.snapshot.components : []).map(
        (component: Row) => component.amount ?? 0
      )
    )
    if (isMaterialAmount(subtractAmounts(journalTotal, approvedTotal))) {
      missing.push(
        `Batch ${batchId}: posted journal liability total ${journalTotal} does not agree with the approved component total ${approvedTotal}.`
      )
      differenceExplanations.push(
        `Batch ${batchId}: approved component total ${approvedTotal} versus posted journal liability total ${journalTotal}.`
      )
    }
  }

  for (const batch of accepted) {
    const review = context.postedOriginalByBatch.get(batch.id)
    if (!review) {
      missing.push(
        `Batch ${batch.external_batch_id} (${batch.business_date}) has no posted Stage 06 review; its calculated components are not recognised liabilities.`
      )
      const liveCalculation = context.liveCalculationByBatch.get(batch.id)
      for (const lineCalculation of liveCalculation?.lines ?? []) {
        if (lineCalculation.components.length === 0) {
          missing.push(
            `Batch ${batch.external_batch_id} product ${lineCalculation.line.product_code}: ${
              lineCalculation.issues?.join(" ") ||
              "no approved rule applies to this product on the transaction date."
            }`
          )
        }
      }
      allLines.push(...linesFromLiveCalculation(context, batch))
      continue
    }
    postedBatchIds.add(batch.id)
    allLines.push(...linesFromPostedReview(context, batch, review))
  }

  for (const batch of superseded) {
    differenceExplanations.push(
      `Superseded batch ${batch.external_batch_id} (${batch.business_date}) is excluded from current-period totals and retained in history.`
    )
  }
  for (const batch of reversed) {
    differenceExplanations.push(
      `Batch ${batch.external_batch_id} (${batch.business_date}) has a posted reversal; its original and reversing journals net to zero and it is excluded from current-period totals.`
    )
  }

  const lines = aggregateLines(allLines)

  const sourceDeclared = sumAmounts(accepted.map((batch) => {
    const row = context.batchRows.find((item) => item.id === batch.id)
    return row?.declared_net ?? "0"
  }))
  const sourceLine = sumAmounts(
    accepted.flatMap((batch) => batch.lines.map((line) => line.net_sales))
  )
  const sourceVariance = subtractAmounts(sourceDeclared, sourceLine)
  if (isMaterialAmount(sourceVariance)) {
    missing.push(
      `Imported batch control total differs from its line total by ${sourceVariance}; investigate the source batch before approval.`
    )
    differenceExplanations.push(
      `Source control total ${sourceDeclared} versus line total ${sourceLine}; variance ${sourceVariance}.`
    )
  }

  const calculatedTotal = sumAmounts(
    lines
      .filter((line) => line.classification === "statutory_tax" || line.classification === "statutory_levy")
      .map((line) => line.calculated_amount)
  )
  const recognizedTotal = sumAmounts(lines.map((line) => line.recognized_liability))
  const omcRemittableTotal = sumAmounts(
    lines.filter((line) => line.treatment === "omc_remittable").map((line) => line.recognized_liability)
  )
  const supplierBorneTotal = sumAmounts(
    lines.filter((line) => line.treatment === "bidec_remitted").map((line) => line.calculated_amount)
  )
  const noEntryTotal = sumAmounts(
    lines
      .filter((line) => line.treatment === "no_entry_required" || line.treatment === "non_tax_margin")
      .map((line) => line.calculated_amount)
  )
  const postedDeclared = sumAmounts(
    accepted
      .filter((batch) => postedBatchIds.has(batch.id))
      .map((batch) => context.batchRows.find((item) => item.id === batch.id)?.declared_net ?? "0")
  )

  for (const line of lines) {
    if (line.status === "blocked" || line.status === "discrepancy" || line.status === "unrecognized") {
      missing.push(
        `${line.component_code}${line.product_code ? ` / ${line.product_code}` : ""}: ${line.issues.join(" ") || `line status ${line.status}`}`
      )
    }
    if (line.treatment === "omc_remittable" && isMaterialAmount(line.variance)) {
      differenceExplanations.push(
        `${line.component_code}${line.product_code ? ` / ${line.product_code}` : ""}: calculated ${line.calculated_amount}, recognised ${line.recognized_liability}, variance ${line.variance}.`
      )
    }
  }

  const statutoryLines = lines.filter(
    (line) => line.classification === "statutory_tax" || line.classification === "statutory_levy"
  )
  for (const line of statutoryLines) {
    const config = resolveObligation(
      context.obligationConfigs,
      line.component_id,
      periodStart,
      periodEnd
    )
    if (!config) {
      missing.push(
        `No approved statutory obligation configuration covers ${line.component_code} for this period; filing authority, frequency and due date cannot be confirmed.`
      )
    } else if (line.treatment === "omc_remittable" && config.responsible_entity !== "omc") {
      missing.push(
        `${line.component_code} is treated as OMC-remittable but the approved obligation names ${config.responsible_entity} as responsible.`
      )
    } else if (config.return_type === "internal_reconciliation") {
      warnings.push(
        `${line.component_code}: no verified official return format is configured; this workpaper is an internal reconciliation only.`
      )
    }
  }

  if (accepted.length === 0) {
    warnings.push("No accepted petroleum sales batches were found in this period.")
  }

  const snapshot = {
    schema_version: 1,
    business_id: businessId,
    period_start_date: periodStart,
    period_end_date: periodEnd,
    accepted_batches: accepted.map((batch) => ({
      id: batch.id,
      business_date: batch.business_date,
      external_batch_id: batch.external_batch_id,
      status: batch.status,
      declared_net: context.batchRows.find((row) => row.id === batch.id)?.declared_net ?? "0",
      payload_digest: context.batchRows.find((row) => row.id === batch.id)?.payload_digest ?? null,
    })),
    superseded_batches: superseded.map((batch) => ({
      id: batch.id,
      business_date: batch.business_date,
      external_batch_id: batch.external_batch_id,
      superseded_by_batch_id: batch.superseded_by_batch_id,
    })),
    reversed_batches: reversed.map((batch) => ({
      id: batch.id,
      business_date: batch.business_date,
      external_batch_id: batch.external_batch_id,
      reversal_review_id: context.reversedOriginalByBatch.get(batch.id)?.id ?? null,
    })),
    posted_reviews: context.reviews
      .filter((review) => review.status === "posted" || review.status === "reversed")
      .map((review) => ({
        id: review.id,
        batch_id: review.batch_id,
        review_kind: review.review_kind,
        status: review.status,
        snapshot_hash: review.snapshot_hash,
        journal_entry_id: review.journal_entry_id,
      })),
    rules: lines
      .filter((line) => line.rule_id)
      .map((line) => ({
        id: line.rule_id,
        version: line.rule_version,
        component_id: line.component_id,
        product_id: line.product_id,
        calculation_basis: line.calculation_basis,
        rate_percent: line.rate_percent,
        fixed_amount: line.fixed_amount,
        percentage_base: line.percentage_base,
        effective_start_date: line.rule_effective_start_date,
        effective_end_date: line.rule_effective_end_date,
      })),
    liabilities: lines.map((line) => ({
      component_id: line.component_id,
      product_id: line.product_id,
      liable_party: line.liable_party,
      collecting_party: line.collecting_party,
      remitting_party: line.remitting_party,
      payee_authority: line.payee_authority,
      tax_point: line.tax_point,
    })),
    obligations: statutoryLines.map((line) => {
      const config = resolveObligation(context.obligationConfigs, line.component_id, periodStart, periodEnd)
      return config
        ? {
            id: config.id,
            version: config.version,
            component_id: config.component_id,
            reporting_frequency: config.reporting_frequency,
            return_type: config.return_type,
            filing_authority: config.filing_authority,
            responsible_entity: config.responsible_entity,
            requires_filing: config.requires_filing,
            due_month_offset: config.due_month_offset,
            due_day_of_month: config.due_day_of_month,
            required_document_codes: config.required_document_codes,
            official_source_reference: config.official_source_reference,
            effective_start_date: config.effective_start_date,
            effective_end_date: config.effective_end_date,
          }
        : null
    }),
    journal_entries: context.journalEntries.map((entry) => ({
      id: entry.id,
      date: entry.date,
      reference_type: entry.reference_type,
    })),
    journal_lines: context.journalLines.map((line) => ({
      journal_entry_id: line.journal_entry_id,
      account_id: line.account_id,
      debit: line.debit,
      credit: line.credit,
    })),
    workpaper_lines: lines,
  }

  const reconciliation: StatutoryReconciliationSummary = {
    accepted_batches: accepted.length,
    superseded_batches: superseded.length,
    posted_batches: postedBatchIds.size,
    unposted_batches: accepted.length - postedBatchIds.size,
    source_declared_net: sourceDeclared,
    source_line_net: sourceLine,
    source_variance: sourceVariance,
    calculated_total: calculatedTotal,
    recognized_total: recognizedTotal,
    omc_remittable_total: omcRemittableTotal,
    supplier_borne_total: supplierBorneTotal,
    no_entry_required_total: noEntryTotal,
    posted_declared_net: postedDeclared,
    difference_explanations: Array.from(new Set(differenceExplanations)),
  }

  const sourceFingerprint = computeStatutoryFingerprint({
    business_id: businessId,
    period_start_date: periodStart,
    period_end_date: periodEnd,
    batches: accepted.map((batch) => {
      const row = context.batchRows.find((item) => item.id === batch.id)
      return {
        id: batch.id,
        business_date: batch.business_date,
        status: batch.status,
        declared_net: row?.declared_net ?? "0",
        payload_digest: row?.payload_digest ?? null,
        lines: batch.lines.map((line) => ({
          id: line.id,
          product_id: line.product_id,
          unit: line.unit,
          quantity: line.quantity,
          gross_sales: line.gross_sales,
          net_sales: line.net_sales,
          component_amounts: line.component_amounts,
        })),
      }
    }),
    reviews: context.reviews.map((review) => ({
      id: review.id,
      batch_id: review.batch_id,
      status: review.status,
      snapshot_hash: review.snapshot_hash,
      journal_entry_id: review.journal_entry_id,
    })),
    rules: snapshot.rules,
    liabilities: snapshot.liabilities,
    components: lines.map((line) => ({
      id: line.component_id,
      code: line.component_code,
      classification: line.classification,
    })),
    obligations: snapshot.obligations,
    journal_lines: snapshot.journal_lines,
    reversed_journals: Array.from(context.reversedJournalIds).sort(),
  })

  return {
    business_id: businessId,
    period_start_date: periodStart,
    period_end_date: periodEnd,
    status: missing.length === 0 ? "ready" : "incomplete",
    source_fingerprint: sourceFingerprint,
    calculated_total: calculatedTotal,
    recognized_total: recognizedTotal,
    omc_remittable_total: omcRemittableTotal,
    source_net_total: sourceDeclared,
    posted_net_total: postedDeclared,
    reconciliation,
    missing_info: Array.from(new Set(missing)),
    warnings: Array.from(new Set(warnings)),
    snapshot,
    lines,
  }
}
