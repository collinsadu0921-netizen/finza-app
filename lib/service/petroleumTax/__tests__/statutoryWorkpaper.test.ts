/**
 * Stage 09 builder behaviour with synthetic Supabase rows. No statutory rate
 * is asserted; all amounts and dates are test data.
 */

import { describe, it, expect } from "@jest/globals"
import { buildStatutoryWorkpaper, resolveHistoricalLiability } from "../statutory/workpaper"
import type { LiabilityConfigView } from "../calculation/types"

type Row = Record<string, any>

class Query {
  filters: Array<(row: Row) => boolean> = []
  constructor(private table: string, private db: Record<string, Row[]>) {}
  select() { return this }
  eq(column: string, value: unknown) { this.filters.push((row) => row[column] === value); return this }
  in(column: string, values: unknown[]) { this.filters.push((row) => values.includes(row[column])); return this }
  gte(column: string, value: unknown) { this.filters.push((row) => row[column] >= value); return this }
  lte(column: string, value: unknown) { this.filters.push((row) => row[column] <= value); return this }
  is(column: string, value: unknown) { this.filters.push((row) => row[column] === value); return this }
  or(expression: string) {
    const clauses = expression.split(",")
    this.filters.push((row) =>
      clauses.some((clause) => {
        const [column, op, value] = clause.split(".")
        if (op === "is" && value === "null") return (row[column] ?? null) === null
        if (op === "eq") return row[column] === value
        return false
      })
    )
    return this
  }
  order() { return this }
  limit() { return this }
  rows() {
    return (this.db[this.table] ?? []).filter((row) => this.filters.every((filter) => filter(row)))
  }
  maybeSingle() {
    return Promise.resolve({ data: this.rows()[0] ?? null, error: null })
  }
  then(resolve: (value: { data: Row[]; error: null }) => unknown) {
    return Promise.resolve({ data: this.rows(), error: null }).then(resolve)
  }
}

function fakeSupabase(db: Record<string, Row[]>) {
  return {
    from(table: string) {
      return new Query(table, db)
    },
  }
}

const BUSINESS = "11111111-1111-1111-1111-111111111111"
const P1 = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1"
const P2 = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2"
const SPT = "dddddddd-dddd-dddd-dddd-ddddddddddd1"
const ESS = "dddddddd-dddd-dddd-dddd-ddddddddddd2"
const RULE_SPT_P1 = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee1"
const RULE_SPT_P2 = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee2"
const RULE_ESS_P1 = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee3"
const SOURCE = "cccccccc-cccc-cccc-cccc-ccccccccccc1"
const ACC_LIAB = "ffffffff-ffff-ffff-ffff-fffffffffff0"

function batch(id: string, external: string, status: string, declared: string, extra: Row = {}): Row {
  return {
    id,
    business_id: BUSINESS,
    business_date: "2026-01-15",
    source_system: "test",
    external_batch_id: external,
    external_version: 1,
    currency_code: "GHS",
    status,
    correction_of_batch_id: null,
    superseded_by_batch_id: null,
    npa_pricing_window_id: null,
    declared_net: declared,
    payload_digest: `digest-${id}`,
    record_count: 1,
    ...extra,
  }
}

function line(id: string, batchId: string, productId: string, net: string, quantity = "10"): Row {
  return {
    id,
    batch_id: batchId,
    line_no: 1,
    product_id: productId,
    unit: "litres",
    quantity,
    gross_sales: net,
    discounts: "0",
    refunds: "0",
    net_sales: net,
    transaction_classification: "sale",
    component_amounts: [],
  }
}

function review(id: string, batchId: string, status: string, treatment: string, components: Row[], journal: string | null): Row {
  return {
    id,
    batch_id: batchId,
    business_id: BUSINESS,
    subject_type: "sales_batch",
    review_kind: "original",
    reverses_review_id: null,
    accounting_treatment: treatment,
    status,
    snapshot: {
      components,
      lines: components.map((component) => ({
        account_id: ACC_LIAB,
        debit: "0.00",
        credit: String(component.amount),
        description: "Tax liability",
        component_code: component.component_code,
      })),
    },
    snapshot_hash: `hash-${id}`,
    journal_entry_id: journal,
    posted_at: "2026-01-20T00:00:00Z",
    prepared_at: "2026-01-19T00:00:00Z",
  }
}

function rule(id: string, componentId: string, productId: string): Row {
  return {
    id,
    version: 1,
    component_id: componentId,
    product_id: productId,
    calculation_basis: "per_unit_fixed",
    basis_unit: "litres",
    rate_percent: null,
    fixed_amount: "10.000000",
    percentage_base: null,
    rounding_scale: 2,
    rounding_method: "half_up",
    effective_start_date: "2026-01-01",
    effective_end_date: "2026-12-31",
    override_of_rule_id: null,
    override_kind: null,
    status: "approved",
    source_id: SOURCE,
    pricing_window_id: null,
    legal_confirmation_required: false,
    approved_at: "2025-12-01T00:00:00Z",
    petroleum_reference_sources: {
      id: SOURCE,
      issuing_authority: "GRA",
      document_title: "Test source",
      version_label: "v1",
    },
  }
}

function liability(id: string, componentId: string, productId: string, remitter: string): Row {
  return {
    id,
    version: 1,
    component_id: componentId,
    product_id: productId,
    effective_start_date: "2026-01-01",
    effective_end_date: "2026-12-31",
    liable_party: remitter,
    collecting_party: remitter,
    remitting_party: remitter,
    payee_authority: remitter === "omc" ? "GRA" : "NPA",
    tax_point: "first_sale",
    legal_position: "confirmed",
    status: "approved",
    approved_at: "2025-12-01T00:00:00Z",
  }
}

function policy(id: string, componentId: string, productId: string, accountId: string): Row {
  return {
    id,
    version: 1,
    component_id: componentId,
    product_id: productId,
    effective_start_date: "2026-01-01",
    effective_end_date: "2026-12-31",
    status: "approved",
    remitting_arrangement: componentId === SPT ? "omc_remits" : "bidec_remits",
    liability_account_id: accountId,
    clearing_account_id: null,
    supplier_cost_treatment: null,
    recoverable_classification: null,
    revenue_cost_treatment: null,
    source_sale_recorded: true,
    revenue_treatment: "adjustment_only",
    sales_amount_basis: "tax_inclusive",
    revenue_account_id: null,
    adjustment_debit_account_id: null,
    source_journal_reference: "SRC-1",
    purchase_evidence_reference: null,
    approved_at: "2025-12-01T00:00:00Z",
  }
}

function obligation(componentId: string, remitter: string): Row {
  return {
    id: `obligation-${componentId}`,
    business_id: BUSINESS,
    component_id: componentId,
    version: 1,
    reporting_frequency: "monthly",
    return_type: "internal_reconciliation",
    filing_authority: remitter === "omc" ? "GRA" : "NPA",
    responsible_entity: remitter,
    requires_filing: remitter === "omc",
    due_month_offset: 1,
    due_day_of_month: 21,
    required_document_codes: ["return"],
    official_source_reference: "Test source",
    effective_start_date: "2026-01-01",
    effective_end_date: "2026-12-31",
    status: "approved",
  }
}

function database(): Record<string, Row[]> {
  return {
    petroleum_sales_batches: [
      batch("b1", "B-1", "accepted", "1000.00"),
      batch("b2", "B-2", "accepted", "500.00"),
      batch("b3", "B-3", "superseded", "300.00", { superseded_by_batch_id: "b6" }),
      batch("b4", "B-4", "accepted", "400.00"),
      batch("b5", "B-5", "accepted", "500.00"),
      batch("b6", "B-6", "accepted", "300.00", { correction_of_batch_id: "b3" }),
    ],
    petroleum_sales_batch_lines: [
      line("l1", "b1", P1, "1000.00"),
      line("l2", "b2", P1, "500.00"),
      line("l3", "b3", P1, "300.00"),
      line("l4", "b4", P1, "400.00"),
      line("l5", "b5", P2, "500.00"),
      line("l6", "b6", P1, "300.00"),
    ],
    petroleum_products: [
      { id: P1, code: "PMS", name: "Petrol", unit: "litres" },
      { id: P2, code: "AGO", name: "Diesel", unit: "litres" },
    ],
    petroleum_batch_reviews: [
      review("r1", "b1", "posted", "adjustment", [{ component_code: "SPT", rule_id: RULE_SPT_P1, rule_version: 1, amount: "100.00" }], "je1"),
      review("r2", "b2", "posted", "supplier_borne", [{ component_code: "ESSDRL", rule_id: RULE_ESS_P1, rule_version: 1, amount: "50.00" }], null),
      review("r4", "b4", "reversed", "adjustment", [{ component_code: "SPT", rule_id: RULE_SPT_P1, rule_version: 1, amount: "400.00" }], "je4"),
      review("r6", "b6", "posted", "adjustment", [{ component_code: "SPT", rule_id: RULE_SPT_P1, rule_version: 1, amount: "30.00" }], "je6"),
    ],
    journal_entries: [
      { id: "je1", date: "2026-01-15", reference_type: "petroleum_batch" },
      { id: "je4", date: "2026-01-16", reference_type: "petroleum_batch" },
      { id: "je6", date: "2026-01-17", reference_type: "petroleum_batch" },
    ],
    journal_entry_lines: [
      { id: "jl1", journal_entry_id: "je1", account_id: ACC_LIAB, debit: "0", credit: "100.00" },
      { id: "jl2", journal_entry_id: "je6", account_id: ACC_LIAB, debit: "0", credit: "30.00" },
    ],
    petroleum_tax_rules: [
      rule(RULE_SPT_P1, SPT, P1),
      rule(RULE_SPT_P2, SPT, P2),
      rule(RULE_ESS_P1, ESS, P1),
    ],
    petroleum_product_levy_applicability: [
      {
        id: "app-spt-p1",
        product_id: P1,
        component_id: SPT,
        effective_start_date: "2026-01-01",
        effective_end_date: "2026-12-31",
        applicability: "required",
        legal_position: "confirmed",
        status: "approved",
        approved_at: "2025-12-01T00:00:00Z",
      },
      {
        id: "app-spt-p2",
        product_id: P2,
        component_id: SPT,
        effective_start_date: "2026-01-01",
        effective_end_date: "2026-12-31",
        applicability: "required",
        legal_position: "confirmed",
        status: "approved",
        approved_at: "2025-12-01T00:00:00Z",
      },
      {
        id: "app-ess-p1",
        product_id: P1,
        component_id: ESS,
        effective_start_date: "2026-01-01",
        effective_end_date: "2026-12-31",
        applicability: "required",
        legal_position: "confirmed",
        status: "approved",
        approved_at: "2025-12-01T00:00:00Z",
      },
    ],
    petroleum_tax_liability_configs: [
      liability("liab-spt", SPT, P1, "omc"),
      liability("liab-spt-2", SPT, P2, "omc"),
      liability("liab-ess", ESS, P1, "bidec"),
    ],
    petroleum_tax_business_policies: [
      policy("pol-spt", SPT, P1, ACC_LIAB),
      policy("pol-spt-2", SPT, P2, ACC_LIAB),
      policy("pol-ess", ESS, P1, ACC_LIAB),
    ],
    petroleum_price_components: [
      { id: SPT, code: "SPT", name: "Special Petroleum Tax", classification: "statutory_tax" },
      { id: ESS, code: "ESSDRL", name: "Energy Sector Levy", classification: "statutory_levy" },
    ],
    petroleum_statutory_obligation_configs: [obligation(SPT, "omc"), obligation(ESS, "bidec")],
    accounts: [{ id: ACC_LIAB, code: "2100", name: "Petroleum tax payable", business_id: BUSINESS, deleted_at: null }],
  }
}

describe("statutory workpaper builder", () => {
  it("uses posted snapshots, excludes superseded/reversed batches and blocks unposted batches", async () => {
    const preview = await buildStatutoryWorkpaper(
      fakeSupabase(database()) as any,
      BUSINESS,
      "2026-01-01",
      "2026-01-31"
    )
    expect(preview.reconciliation.accepted_batches).toBe(4)
    expect(preview.reconciliation.superseded_batches).toBe(1)
    expect(preview.reconciliation.posted_batches).toBe(3)
    expect(preview.reconciliation.unposted_batches).toBe(1)
    expect(preview.missing_info.join(" ")).toContain("no posted Stage 06 review")
    expect(preview.snapshot.reversed_batches).toHaveLength(1)
  })

  it("keeps BIDEC-remitted components out of the OMC payable", async () => {
    const preview = await buildStatutoryWorkpaper(
      fakeSupabase(database()) as any,
      BUSINESS,
      "2026-01-01",
      "2026-01-31"
    )
    const ess = preview.lines.find((line) => line.component_code === "ESSDRL")
    expect(ess?.treatment).toBe("bidec_remitted")
    expect(ess?.recognized_liability).toBe("0.00")
    expect(preview.omc_remittable_total).toBe("130.00")
    expect(preview.reconciliation.supplier_borne_total).toBe("50.00")
  })

  it("uses the approved snapshot amount and journal as the recognised liability", async () => {
    const preview = await buildStatutoryWorkpaper(
      fakeSupabase(database()) as any,
      BUSINESS,
      "2026-01-01",
      "2026-01-31"
    )
    const spt = preview.lines.filter((line) => line.component_code === "SPT" && line.product_code === "PMS")
    expect(spt).toHaveLength(1)
    expect(spt[0].calculated_amount).toBe("130.00")
    expect(spt[0].recognized_liability).toBe("130.00")
    expect(spt[0].journal_refs.map((ref) => ref.journal_entry_id).sort()).toEqual(["je1", "je6"])
  })

  it("detects a separate reversal of a posted review journal", async () => {
    const db = database()
    db.petroleum_sales_batches.push(batch("b7", "B-7", "accepted", "700.00"))
    db.petroleum_sales_batch_lines.push(line("l7", "b7", P1, "700.00"))
    db.petroleum_batch_reviews.push(
      review("r7", "b7", "posted", "adjustment", [
        { component_code: "SPT", rule_id: RULE_SPT_P1, rule_version: 1, amount: "70.00" },
      ], "je7")
    )
    db.journal_entries.push(
      { id: "je7", date: "2026-01-18", reference_type: "petroleum_batch" },
      { id: "je8", date: "2026-01-19", reference_type: "reversal", reverses_entry_id: "je7" }
    )
    db.journal_entry_lines.push(
      { id: "jl7", journal_entry_id: "je7", account_id: ACC_LIAB, debit: "0", credit: "70.00" }
    )
    const preview = await buildStatutoryWorkpaper(
      fakeSupabase(db) as any,
      BUSINESS,
      "2026-01-01",
      "2026-01-31"
    )
    const spt = preview.lines.find((line) => line.component_code === "SPT" && line.product_code === "PMS")
    expect(spt?.status).toBe("blocked")
    expect(spt?.issues.join(" ")).toContain("separate reversal entry")
    expect(preview.missing_info.join(" ")).toContain("separate reversal entry")
  })

  it("respects an approved no-entry-required review", async () => {
    const db = database()
    const p3 = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb3"
    const r3 = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee4"
    db.petroleum_products.push({ id: p3, code: "LPG", name: "LPG", unit: "kilograms" })
    db.petroleum_sales_batches.push(batch("b8", "B-8", "accepted", "400.00"))
    db.petroleum_sales_batch_lines.push(line("l8", "b8", p3, "400.00", "40"))
    db.petroleum_batch_reviews.push(
      review("r8", "b8", "posted", "no_entry_required", [
        { component_code: "SPT", rule_id: r3, rule_version: 1, amount: "40.00" },
      ], null)
    )
    db.petroleum_tax_rules.push(rule(r3, SPT, p3))
    db.petroleum_tax_liability_configs.push(liability("liab-spt-3", SPT, p3, "omc"))
    db.petroleum_tax_business_policies.push(policy("pol-spt-3", SPT, p3, ACC_LIAB))
    const preview = await buildStatutoryWorkpaper(
      fakeSupabase(db) as any,
      BUSINESS,
      "2026-01-01",
      "2026-01-31"
    )
    const noEntryLine = preview.lines.find((item) => item.product_id === p3)
    expect(noEntryLine?.treatment).toBe("no_entry_required")
    expect(noEntryLine?.status).toBe("no_entry")
    expect(noEntryLine?.recognized_liability).toBe("0.00")
    expect(noEntryLine?.issues).toHaveLength(0)
  })

  it("blocks statutory lines without approved obligation configuration", async () => {
    const db = database()
    db.petroleum_statutory_obligation_configs = []
    const preview = await buildStatutoryWorkpaper(
      fakeSupabase(db) as any,
      BUSINESS,
      "2026-01-01",
      "2026-01-31"
    )
    expect(preview.missing_info.join(" ")).toContain(
      "No approved statutory obligation configuration"
    )
    expect(preview.status).toBe("incomplete")
  })

  it("does not substitute a later-approved retroactive rule for a historical batch", async () => {
    const db = database()
    const laterRule = rule("eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee9", SPT, P2)
    laterRule.version = 2
    laterRule.fixed_amount = "99.000000"
    laterRule.approved_at = "2026-06-01T00:00:00Z"
    db.petroleum_tax_rules.push(laterRule)
    const preview = await buildStatutoryWorkpaper(
      fakeSupabase(db) as any,
      BUSINESS,
      "2026-01-01",
      "2026-01-31"
    )
    const historical = preview.lines.find(
      (line) => line.component_code === "SPT" && line.product_code === "AGO"
    )
    expect(historical?.rule_version).toBe(1)
    expect(historical?.calculated_amount).toBe("100.00")
  })

  it("blocks a historical batch when no rule was approved by its transaction date", async () => {
    const db = database()
    for (const row of db.petroleum_tax_rules) {
      if (row.product_id === P2) row.approved_at = "2026-06-01T00:00:00Z"
    }
    const preview = await buildStatutoryWorkpaper(
      fakeSupabase(db) as any,
      BUSINESS,
      "2026-01-01",
      "2026-01-31"
    )
    expect(preview.missing_info.join(" ")).toContain("SPT is required for AGO")
    expect(preview.missing_info.join(" ")).toContain("no approved rule is effective")
  })

  it("blocks when the posted journal liability does not agree with the approved snapshot", async () => {
    const db = database()
    const line = db.journal_entry_lines.find((entry) => entry.journal_entry_id === "je1")
    if (!line) throw new Error("fixture missing")
    line.credit = "90.00"
    const preview = await buildStatutoryWorkpaper(
      fakeSupabase(db) as any,
      BUSINESS,
      "2026-01-01",
      "2026-01-31"
    )
    expect(preview.missing_info.join(" ")).toContain("does not agree with the approved component total")
  })

  it("resolves the historical liability configuration effective on the date", () => {
    const configs: Array<LiabilityConfigView & { approved_at?: string | null }> = [
      {
        id: "old",
        version: 1,
        component_id: SPT,
        product_id: P1,
        effective_start_date: "2026-01-01",
        effective_end_date: "2026-12-31",
        liable_party: "omc",
        collecting_party: "omc",
        remitting_party: "omc",
        payee_authority: "GRA",
        tax_point: "first_sale",
        legal_position: "confirmed",
        status: "superseded",
        approved_at: "2025-12-01T00:00:00Z",
      },
    ]
    expect(resolveHistoricalLiability(configs, SPT, P1, "2026-06-15")?.id).toBe("old")
    expect(resolveHistoricalLiability(configs, SPT, P1, "2025-06-15")).toBeNull()
  })
})
