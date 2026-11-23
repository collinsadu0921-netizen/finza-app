/**
 * Petroleum tax calculation API (Stage 05).
 *
 * Auth, module gate, cross-tenant rejection, deterministic calculation and the
 * guarantee that the endpoint performs no accounting writes.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { GET } from "../route"
import { loadBatchForCalculation } from "@/lib/service/petroleumTax/calculation/loadBatchForCalculation"
import { loadCalculationConfiguration } from "@/lib/service/petroleumTax/calculation/resolveConfiguration"

jest.mock("@/lib/supabaseServer", () => ({
  createSupabaseServerClient: jest.fn(),
}))

jest.mock("@/lib/userRoles", () => ({
  getUserRole: jest.fn(),
}))

jest.mock("@/lib/service/petroleumTax/calculation/loadBatchForCalculation", () => ({
  loadBatchForCalculation: jest.fn(),
}))

jest.mock("@/lib/service/petroleumTax/calculation/resolveConfiguration", () => ({
  loadCalculationConfiguration: jest.fn(),
  selectApplicableApplicability: jest.requireActual(
    "@/lib/service/petroleumTax/calculation/resolveConfiguration"
  ).selectApplicableApplicability,
  selectApplicableRule: jest.requireActual(
    "@/lib/service/petroleumTax/calculation/resolveConfiguration"
  ).selectApplicableRule,
  selectLiabilityConfig: jest.requireActual(
    "@/lib/service/petroleumTax/calculation/resolveConfiguration"
  ).selectLiabilityConfig,
  selectPolicy: jest.requireActual(
    "@/lib/service/petroleumTax/calculation/resolveConfiguration"
  ).selectPolicy,
  isEffectiveOn: jest.requireActual(
    "@/lib/service/petroleumTax/calculation/resolveConfiguration"
  ).isEffectiveOn,
  resolveHistoricalWindow: jest.requireActual(
    "@/lib/service/petroleumTax/calculation/resolveConfiguration"
  ).resolveHistoricalWindow,
}))

import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { getUserRole } from "@/lib/userRoles"

const USER = "user-1111-1111-1111-111111111111"
const BIZ = "bbbbbbb0-0000-4000-8000-0000000000b1"
const OTHER_BIZ = "bbbbbbb0-0000-4000-8000-0000000000b2"
const BATCH = "batch-1"
const PRODUCT = "product-petrol"

function createMockSupabase(opts: { authenticated?: boolean; moduleEnabled?: boolean } = {}) {
  const { authenticated = true, moduleEnabled = true } = opts
  const from = jest.fn((table: string) => {
    if (table === "petroleum_tax_module_settings") {
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn().mockResolvedValue({ data: moduleEnabled ? { enabled: true } : null, error: null }),
      }
    }
    return {}
  })
  return {
    auth: {
      getUser: jest.fn().mockResolvedValue({
        data: { user: authenticated ? { id: USER } : null },
        error: null,
      }),
    },
    from,
    rpc: jest.fn(),
  }
}

function request(query: string) {
  return { url: `http://localhost/api/service/petroleum-tax/calculations?${query}` } as never
}

function mockCalculationDeps() {
  jest.mocked(loadBatchForCalculation).mockResolvedValue({
    id: BATCH,
    business_id: BIZ,
    business_date: "2026-06-15",
    source_system: "omc_system",
    external_batch_id: "OMC-1",
    external_version: 1,
    currency_code: "GHS",
    status: "accepted",
    correction_of_batch_id: null,
    superseded_by_batch_id: null,
    npa_pricing_window_id: null,
    lines: [
      {
        id: "line-1",
        line_no: 1,
        product_id: PRODUCT,
        product_code: "PETROL",
        product_name: "Petrol",
        unit: "litres",
        quantity: "1000.000000",
        gross_sales: "1200.00",
        discounts: "50.00",
        refunds: "0.00",
        net_sales: "1150.00",
        transaction_classification: "sale",
        component_amounts: null,
      },
    ],
  } as never)

  jest.mocked(loadCalculationConfiguration).mockResolvedValue({
    components: [{ id: "comp-spt", code: "SPT", name: "Synthetic SPT", classification: "statutory_tax" }],
    componentsById: new Map([["comp-spt", { id: "comp-spt", code: "SPT", name: "Synthetic SPT", classification: "statutory_tax" }]]),
    applicabilityByProduct: new Map([
      [
        PRODUCT,
        [
          {
            id: "app-1",
            product_id: PRODUCT,
            component_id: "comp-spt",
            effective_start_date: "2026-01-01",
            effective_end_date: "2026-12-31",
            applicability: "required",
            legal_position: "confirmed",
            status: "approved",
          },
        ],
      ],
    ]),
    rulesByProduct: new Map([
      [
        PRODUCT,
        [
          {
            id: "rule-1",
            version: 1,
            component_id: "comp-spt",
            product_id: PRODUCT,
            calculation_basis: "per_unit_fixed",
            basis_unit: "litres",
            rate_percent: null,
            fixed_amount: "0.18",
            percentage_base: null,
            rounding_scale: 2,
            rounding_method: "half_up",
            effective_start_date: "2026-01-01",
            effective_end_date: "2026-12-31",
            override_of_rule_id: null,
            override_kind: null,
            status: "approved",
            source_id: "s1",
            pricing_window_id: null,
            legal_confirmation_required: false,
            source: { id: "s1", issuing_authority: "SYNTHETIC (TEST ONLY)", document_title: "Synthetic", version_label: "1" },
          },
        ],
      ],
    ]),
    liabilityConfigs: [
      {
        id: "liability-1",
        version: 1,
        component_id: "comp-spt",
        product_id: PRODUCT,
        effective_start_date: "2026-01-01",
        effective_end_date: "2026-12-31",
        liable_party: "omc",
        collecting_party: "omc",
        remitting_party: "omc",
        payee_authority: "Synthetic Authority (TEST ONLY)",
        tax_point: "importation",
        legal_position: "confirmed",
        status: "approved",
      },
    ],
    policies: [
      {
        id: "policy-1",
        version: 1,
        component_id: "comp-spt",
        product_id: PRODUCT,
        effective_start_date: "2026-01-01",
        effective_end_date: "2026-12-31",
        status: "approved",
        remitting_arrangement: "omc_remits",
        liability_account_id: "acct-liab",
        clearing_account_id: "acct-clear",
        supplier_cost_treatment: "expense",
        recoverable_classification: "non_recoverable",
        revenue_cost_treatment: "cost",
        source_sale_recorded: false,
        revenue_treatment: "full_sale",
        sales_amount_basis: "tax_inclusive",
        revenue_account_id: "acct-rev",
        adjustment_debit_account_id: null,
        source_journal_reference: null,
        purchase_evidence_reference: null,
      },
    ],
    accountsById: new Map([
      ["acct-liab", { id: "acct-liab", code: "2250", name: "Liability" }],
      ["acct-clear", { id: "acct-clear", code: "1300", name: "Clearing" }],
      ["acct-rev", { id: "acct-rev", code: "4100", name: "Revenue" }],
    ]),
    windowsById: new Map(),
  } as never)
}

beforeEach(() => {
  jest.mocked(createSupabaseServerClient).mockReset()
  jest.mocked(getUserRole).mockReset()
  jest.mocked(loadBatchForCalculation).mockReset()
  jest.mocked(loadCalculationConfiguration).mockReset()
})

describe("GET /api/service/petroleum-tax/calculations", () => {
  it("returns 401 when unauthenticated", async () => {
    jest.mocked(createSupabaseServerClient).mockResolvedValue(
      createMockSupabase({ authenticated: false }) as never
    )
    const res = await GET(request(`business_id=${BIZ}&batch_id=${BATCH}`))
    expect(res.status).toBe(401)
  })

  it("returns 400 when business_id or batch_id is missing", async () => {
    jest.mocked(createSupabaseServerClient).mockResolvedValue(createMockSupabase() as never)
    expect((await GET(request(`business_id=${BIZ}`))).status).toBe(400)
    expect((await GET(request(`batch_id=${BATCH}`))).status).toBe(400)
  })

  it("rejects cross-tenant access (caller is not a member)", async () => {
    const supabase = createMockSupabase()
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    jest.mocked(getUserRole).mockResolvedValue(null as never)
    const res = await GET(request(`business_id=${OTHER_BIZ}&batch_id=${BATCH}`))
    expect(res.status).toBe(403)
    expect(loadBatchForCalculation).not.toHaveBeenCalled()
  })

  it("rejects a module-disabled business", async () => {
    jest.mocked(createSupabaseServerClient).mockResolvedValue(
      createMockSupabase({ moduleEnabled: false }) as never
    )
    jest.mocked(getUserRole).mockResolvedValue("owner" as never)
    const res = await GET(request(`business_id=${BIZ}&batch_id=${BATCH}`))
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe("MODULE_DISABLED")
  })

  it("returns 404 when the batch does not belong to the business", async () => {
    jest.mocked(createSupabaseServerClient).mockResolvedValue(createMockSupabase() as never)
    jest.mocked(getUserRole).mockResolvedValue("owner" as never)
    jest.mocked(loadBatchForCalculation).mockResolvedValue(null as never)
    const res = await GET(request(`business_id=${BIZ}&batch_id=${BATCH}`))
    expect(res.status).toBe(404)
  })

  it("returns a configuration-driven calculation with a balanced preview", async () => {
    const supabase = createMockSupabase()
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    jest.mocked(getUserRole).mockResolvedValue("accountant" as never)
    mockCalculationDeps()

    const res = await GET(request(`business_id=${BIZ}&batch_id=${BATCH}`))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.calculation.status).toBe("ready")
    expect(body.calculation.lines[0].components[0].calculated_amount).toBe("180.00")
    expect(body.calculation.journal_preview.balanced).toBe(true)
  })

  it("performs no accounting writes and never calls the ingestion RPC", async () => {
    const supabase = createMockSupabase()
    jest.mocked(createSupabaseServerClient).mockResolvedValue(supabase as never)
    jest.mocked(getUserRole).mockResolvedValue("owner" as never)
    mockCalculationDeps()

    await GET(request(`business_id=${BIZ}&batch_id=${BATCH}`))
    const touched = (supabase.from as jest.Mock).mock.calls.map((call) => call[0])
    for (const forbidden of ["journal_entries", "journal_entry_lines", "invoices", "petroleum_tax_rules"]) {
      expect(touched).not.toContain(forbidden)
    }
    expect(supabase.rpc).not.toHaveBeenCalled()
  })
})
