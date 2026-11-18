/**
 * Stage 08 migration guards — VAT classification/apportionment, GSL workpapers,
 * reuse of the existing VAT ledger and CIT, and no automatic posting.
 */

import { describe, it, expect } from "@jest/globals"
import { readFileSync } from "fs"
import { join } from "path"

const sql = readFileSync(
  join(process.cwd(), "supabase/migrations/712_petroleum_vat_gsl_cit.sql"),
  "utf8"
)

describe("Stage 08 VAT schema", () => {
  it("adds effective-dated product classification with legal references", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_vat_product_classifications/)
    expect(sql).toMatch(/vat_treatment TEXT NOT NULL CHECK/)
    expect(sql).toMatch(/legal_reference TEXT NOT NULL/)
    expect(sql).toMatch(/effective_start_date DATE NOT NULL/)
    expect(sql).toMatch(/status TEXT NOT NULL DEFAULT 'draft'/)
    expect(sql).toMatch(/EXCLUDE USING GIST/)
    expect(sql).toMatch(/WHERE \(status = 'approved'\)/)
    expect(sql).toMatch(/PETROLEUM_SELF_APPROVAL_NOT_ALLOWED/)
  })

  it("stores explicit input-tax attribution and duplicate-recognition evidence", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_vat_input_allocations/)
    expect(sql).toMatch(/attribution TEXT NOT NULL CHECK \(attribution IN \('direct_taxable', 'direct_exempt', 'common'\)\)/)
    expect(sql).toMatch(/evidence_reference TEXT NOT NULL/)
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_vat_supply_overrides/)
    expect(sql).toMatch(/already_recognized BOOLEAN/)
    expect(sql).toMatch(/recognized_reference/)
    expect(sql).toMatch(/evidence_reference/)
  })

  it("requires approved turnover bases and configurable thresholds/rounding", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_vat_turnover_bases/)
    expect(sql).toMatch(/taxable_turnover NUMERIC/)
    expect(sql).toMatch(/exempt_turnover NUMERIC/)
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_vat_apportionment_configs/)
    expect(sql).toMatch(/full_recovery_threshold_percent/)
    expect(sql).toMatch(/no_recovery_threshold_percent/)
    expect(sql).toMatch(/common_input_de_minimis/)
    expect(sql).toMatch(/official_source_reference TEXT NOT NULL/)
    expect(sql).toMatch(/rounding_scale SMALLINT/)
    expect(sql).toMatch(/rounding_method TEXT NOT NULL DEFAULT 'half_up'/)
  })

  it("builds a versioned workpaper with separate supply and input-tax bases", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_vat_workpapers/)
    expect(sql).toMatch(/taxable_petroleum_supplies/)
    expect(sql).toMatch(/exempt_petroleum_supplies/)
    expect(sql).toMatch(/zero_rated_petroleum_supplies/)
    expect(sql).toMatch(/already_recognized_supplies/)
    expect(sql).toMatch(/recoverable_input_tax/)
    expect(sql).toMatch(/non_deductible_input_tax/)
    expect(sql).toMatch(/existing_vat_output_tax/)
    expect(sql).toMatch(/existing_vat_input_tax/)
    expect(sql).toMatch(/missing_info JSONB/)
    expect(sql).toMatch(/calculation_hash TEXT/)
  })
})

describe("Stage 08 GSL and CIT integration", () => {
  it("stores approved GSL configuration without a hardcoded rate", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_gsl_configs/)
    expect(sql).toMatch(/basis TEXT NOT NULL DEFAULT 'accounting_profit'/)
    expect(sql).toMatch(/CHECK \(basis = 'accounting_profit'\)/)
    expect(sql).toMatch(/category TEXT NOT NULL DEFAULT 'A' CHECK \(BTRIM\(category\) = 'A'\)/)
    expect(sql).toMatch(/cit_deductible BOOLEAN NOT NULL DEFAULT FALSE CHECK \(cit_deductible = FALSE\)/)
    expect(sql).toMatch(/rate_percent NUMERIC\(9,4\) NOT NULL CHECK \(rate_percent > 0 AND rate_percent <= 100\)/)
    expect(sql).not.toMatch(/^\s*rate_percent\s+NUMERIC[^\n]*DEFAULT/im)
    expect(sql).toMatch(/official_source_reference TEXT NOT NULL/)
    expect(sql).toMatch(/cit_deductible BOOLEAN/)
    expect(sql).toMatch(/frequency TEXT NOT NULL CHECK/)
  })

  it("records payments/credits and quarterly/annual workpapers separately from CIT", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_gsl_payments/)
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS public\.petroleum_gsl_workpapers/)
    expect(sql).toMatch(/workpaper_kind TEXT NOT NULL CHECK/)
    expect(sql).toMatch(/prior_quarterly_provision/)
    expect(sql).toMatch(/payments_credits/)
    expect(sql).toMatch(/outstanding NUMERIC/)
    expect(sql).toMatch(/profit_source JSONB/)
  })

  it("reads existing CIT provisions/adjustments instead of creating a second calculator", () => {
    expect(sql).toMatch(/get_petroleum_cit_integration/)
    expect(sql).toMatch(/FROM public\.cit_provisions/)
    expect(sql).toMatch(/FROM public\.cit_adjustments/)
    expect(sql).toMatch(/suggested_cit_add_back/)
    expect(sql).toMatch(/posting_completeness/)
    expect(sql).not.toMatch(/calculateGhanaCit|cit_rate_code|GHANA_CIT_RATES/)
  })
})

describe("Stage 08 accounting and security guards", () => {
  it("does not post journals, file returns or modify existing financial records", () => {
    expect(sql).not.toMatch(/post_journal_entry/)
    expect(sql).not.toMatch(/INSERT INTO public\.journal_entries/i)
    expect(sql).not.toMatch(/UPDATE public\.(invoices|expenses|bills|vat_returns|cit_provisions|cit_adjustments)/i)
    expect(sql).not.toMatch(/DELETE FROM public\./)
    expect(sql).not.toMatch(/INSERT INTO public\.vat_returns|UPDATE public\.vat_returns/i)
  })

  it("never hardcodes a statutory VAT or GSL rate", () => {
    expect(sql).not.toMatch(/0\.15|0\.025|0\.0250|2\.5\s*%|15\s*%/)
    expect(sql).not.toMatch(/'2100'|'2110'|'2120'|'2130'|'1010'|'4000'/)
    expect(sql).not.toMatch(/growth.*rate.*default/i)
  })

  it("requires explicit source evidence and incomplete workpapers for missing data", () => {
    expect(sql).toMatch(/evidence_reference TEXT NOT NULL/)
    expect(sql).toMatch(/missing_info/)
    expect(sql).toMatch(/PETROLEUM_VAT_ALLOCATION_INVALID/)
    expect(sql).toMatch(/PETROLEUM_VAT_WORKPAPER_INVALID/)
    expect(sql).toMatch(/PETROLEUM_GSL_WORKPAPER_INVALID/)
    expect(sql).toMatch(/PETROLEUM_VAT_WORKPAPER_STALE/)
    expect(sql).toMatch(/PETROLEUM_GSL_WORKPAPER_STALE/)
  })

  it("uses the Stage 06-style actor guard, maker-checker and tenant RLS", () => {
    expect(sql).toMatch(/finza_assert_petroleum_compliance_actor/)
    expect(sql).toMatch(/PETROLEUM_ACTOR_FORBIDDEN/)
    expect(sql).toMatch(/prepared_by = p_approved_by/)
    expect(sql).toMatch(/created_by = p_approved_by/)
    expect(sql).toMatch(/ENABLE ROW LEVEL SECURITY/)
    expect(sql).toMatch(/finza_user_can_access_business/)
    expect(sql).toMatch(/REVOKE ALL ON TABLE public\.%I FROM anon, authenticated/)
  })

  it("grants every compliance RPC to service_role only", () => {
    for (const fn of [
      "upsert_petroleum_vat_product_classification",
      "approve_petroleum_vat_product_classification",
      "upsert_petroleum_vat_supply_override",
      "upsert_petroleum_vat_input_allocation",
      "upsert_petroleum_vat_turnover_base",
      "upsert_petroleum_vat_apportionment_config",
      "approve_petroleum_vat_apportionment_config",
      "build_petroleum_vat_workpaper",
      "approve_petroleum_vat_workpaper",
      "confirm_petroleum_vat_output_tax",
      "upsert_petroleum_gsl_config",
      "approve_petroleum_gsl_config",
      "record_petroleum_gsl_payment",
      "build_petroleum_gsl_workpaper",
      "approve_petroleum_gsl_workpaper",
      "get_petroleum_cit_integration",
      "get_petroleum_vat_return_reconciliation",
      "assert_petroleum_vat_return_reconciled",
    ]) {
      expect(sql).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\([^)]*\\) FROM PUBLIC, anon, authenticated`))
      expect(sql).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}\\([^)]*\\) TO service_role`))
    }
  })

  it("reconciles input tax to real source documents by component and excludes other debits", () => {
    expect(sql).toMatch(/je\.reference_type IN \('bill', 'expense'\)/)
    expect(sql).toMatch(/source_input_vat NUMERIC\(18,2\) NOT NULL DEFAULT 0/)
    expect(sql).toMatch(/source_input_nhil NUMERIC\(18,2\) NOT NULL DEFAULT 0/)
    expect(sql).toMatch(/source_input_getfund NUMERIC\(18,2\) NOT NULL DEFAULT 0/)
    expect(sql).toMatch(/source_input_covid NUMERIC\(18,2\) NOT NULL DEFAULT 0/)
    expect(sql).toMatch(/excluded_input_tax NUMERIC\(18,2\) NOT NULL DEFAULT 0/)
    expect(sql).toMatch(/input_difference_vat NUMERIC\(18,2\) NOT NULL DEFAULT 0/)
    expect(sql).toMatch(/Input VAT differs by %s from the eligible bill\/expense source debits/)
    expect(sql).toMatch(/COVID levy input tax is not applicable to this period/)
  })

  it("blocks approval of taxable supplies without confirmed output tax", () => {
    expect(sql).toMatch(/taxable_output_confirmed BOOLEAN NOT NULL DEFAULT FALSE/)
    expect(sql).toMatch(/taxable_output_reference TEXT/)
    expect(sql).toMatch(/taxable_output_evidence_reference TEXT/)
    expect(sql).toMatch(/PETROLEUM_VAT_OUTPUT_CONFIRMATION_REQUIRED/)
    expect(sql).toMatch(/PETROLEUM_VAT_OUTPUT_UNRECOGNIZED/)
    expect(sql).toMatch(/confirm_petroleum_vat_output_tax/)
  })

  it("reconciles the workpaper to the existing VAT return adjustment mechanism", () => {
    expect(sql).toMatch(/get_petroleum_vat_return_reconciliation/)
    expect(sql).toMatch(/assert_petroleum_vat_return_reconciled/)
    expect(sql).toMatch(/input_adjustment/)
    expect(sql).toMatch(/required_input_adjustment/)
    expect(sql).toMatch(/PETROLEUM_VAT_RETURN_NOT_RECONCILED/)
    expect(sql).toMatch(/source_fingerprint TEXT NOT NULL/)
    expect(sql).toMatch(/finza_petroleum_vat_source_fingerprint/)
    expect(sql).toMatch(/extract_tax_return_from_ledger/)
    expect(sql).toMatch(/ledger_input_tax/)
    expect(sql).toMatch(/return_output_difference/)
    expect(sql).not.toMatch(/total_input_tax, 0\) - COALESCE\(v_return\.input_adjustment/)
  })

  it("uses strict 5%/95% style boundaries from approved configuration", () => {
    expect(sql).toMatch(/v_ratio > v_config\.full_recovery_threshold_percent/)
    expect(sql).toMatch(/v_ratio < v_config\.no_recovery_threshold_percent/)
    expect(sql).not.toMatch(/v_ratio >= v_config\.full_recovery_threshold_percent/)
    expect(sql).not.toMatch(/v_ratio <= v_config\.no_recovery_threshold_percent/)
  })

  it("includes legacy CIT provisions without period_start", () => {
    expect(sql).toMatch(/p\.period_start IS NULL/)
    expect(sql).toMatch(/p\.fiscal_year = p_fiscal_year/)
    expect(sql).toMatch(/p\.period_label LIKE '%' \|\| p_fiscal_year::text \|\| '%'/)
  })

  it("scopes invalidation to the affected product, configuration or period", () => {
    expect(sql).toMatch(/finza_invalidate_vat_workpapers_classification/)
    expect(sql).toMatch(/l\.product_id = NEW\.product_id/)
    expect(sql).toMatch(/finza_invalidate_vat_workpapers_config/)
    expect(sql).toMatch(/w\.config_id = NEW\.id/)
    expect(sql).not.toMatch(/finza_invalidate_vat_workpapers_effective/)
  })
})
