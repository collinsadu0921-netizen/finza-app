"use client"

import { useEffect, useMemo, useState } from "react"
import { useRouter } from "next/navigation"
import type { ComplianceDataset } from "@/lib/service/petroleumTax/compliance/loader"
import { formatAmount } from "@/lib/service/petroleumTax/compliance/calculations"
import type {
  CitIntegrationView,
  GslConfig,
  VatApportionmentConfig,
  VatProductClassification,
  VatReturnReconciliation,
  VatWorkpaper,
} from "@/lib/service/petroleumTax/compliance/types"

type Props = {
  businessId: string
  dataset: ComplianceDataset
}

const TODAY = new Date().toISOString().slice(0, 10)
const YEAR = new Date().getUTCFullYear()
const TREATMENTS = [
  { value: "exempt", label: "Exempt" },
  { value: "zero_rated", label: "Zero-rated" },
  { value: "standard", label: "Standard-rated" },
  { value: "out_of_scope", label: "Out of scope" },
] as const

function statusClass(status: string): string {
  if (["approved", "posted", "active"].includes(status)) return "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200"
  if (["draft", "incomplete"].includes(status)) return "bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200"
  if (["superseded", "rejected"].includes(status)) return "bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300"
  return "bg-rose-100 text-rose-800 dark:bg-rose-900/50 dark:text-rose-200"
}

export default function PetroleumTaxComplianceScreen({ businessId, dataset }: Props) {
  const router = useRouter()
  const [tab, setTab] = useState<"vat" | "gsl" | "cit">("vat")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  const [classificationForm, setClassificationForm] = useState({
    product_id: dataset.products[0]?.id ?? "",
    vat_treatment: "exempt",
    legal_reference: "",
    effective_start_date: `${YEAR}-01-01`,
    effective_end_date: `${YEAR}-12-31`,
  })
  const [overrideForm, setOverrideForm] = useState({
    batch_id: dataset.batches[0]?.id ?? "",
    already_recognized: true,
    recognized_reference: "",
    evidence_reference: "",
    note: "",
  })
  const [apportionmentForm, setApportionmentForm] = useState({
    rounding_scale: "2",
    full_recovery_threshold_percent: "",
    no_recovery_threshold_percent: "",
    common_input_de_minimis: "0",
    official_source_reference: "",
    effective_start_date: `${YEAR}-01-01`,
    effective_end_date: `${YEAR}-12-31`,
  })
  const [turnoverForm, setTurnoverForm] = useState({
    period_start_date: `${YEAR}-06-01`,
    period_end_date: `${YEAR}-06-30`,
    taxable_turnover: "",
    exempt_turnover: "",
    source_reference: "",
    evidence_reference: "",
  })
  const [allocationForm, setAllocationForm] = useState({
    period_start_date: `${YEAR}-06-01`,
    period_end_date: `${YEAR}-06-30`,
    source_type: "bill",
    source_reference: "",
    counterparty: "",
    vat_amount: "",
    nhil_amount: "",
    getfund_amount: "",
    covid_amount: "",
    attribution: "direct_taxable",
    evidence_reference: "",
  })
  const [vatPeriod, setVatPeriod] = useState({
    period_start_date: `${YEAR}-06-01`,
    period_end_date: `${YEAR}-06-30`,
  })
  const [outputConfirmForm, setOutputConfirmForm] = useState({
    workpaper_id: "",
    recognized_reference: "",
    evidence_reference: "",
  })
  const [vatReconciliation, setVatReconciliation] = useState<VatReturnReconciliation | null>(null)
  const [gslConfigForm, setGslConfigForm] = useState({
    levy_code: "GSL",
    label: "Growth and Sustainability Levy",
    basis: "accounting_profit",
    rate_percent: "",
    category: "A",
    frequency: "both",
    rounding_scale: "2",
    official_source_reference: "",
    cit_deductible: false,
    effective_start_date: `${YEAR}-01-01`,
    effective_end_date: `${YEAR}-12-31`,
  })
  const [gslPaymentForm, setGslPaymentForm] = useState({
    fiscal_year: String(YEAR),
    quarter: "1",
    payment_date: TODAY,
    entry_type: "payment",
    amount: "",
    reference: "",
    evidence_reference: "",
    notes: "",
  })
  const [gslBuildForm, setGslBuildForm] = useState({
    fiscal_year: String(YEAR),
    quarter: "1",
    adjustments: [{ label: "", amount: "", evidence_reference: "" }],
  })
  const [citYear, setCitYear] = useState(String(YEAR))
  const [citView, setCitView] = useState<CitIntegrationView | null>(null)
  const [citLink, setCitLink] = useState<string | null>(null)

  async function callJson(url: string, body: unknown): Promise<any> {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(data.error || "Request failed")
    return data
  }

  async function run(label: string, fn: () => Promise<void>) {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      await fn()
      setMessage(label)
      router.refresh()
    } catch (err: any) {
      setError(err?.message ?? "Request failed")
    } finally {
      setBusy(false)
    }
  }

  async function vatAction(action: string, extra: Record<string, unknown>) {
    await run("VAT compliance saved.", async () => {
      await callJson("/api/service/petroleum-tax/compliance/vat", {
        action,
        business_id: businessId,
        ...extra,
      })
    })
  }

  async function gslAction(action: string, extra: Record<string, unknown>) {
    await run("GSL compliance saved.", async () => {
      await callJson("/api/service/petroleum-tax/compliance/gsl", {
        action,
        business_id: businessId,
        ...extra,
      })
    })
  }

  async function loadCit() {
    setBusy(true)
    setError(null)
    try {
      const response = await fetch(
        `/api/service/petroleum-tax/compliance/cit?business_id=${encodeURIComponent(businessId)}&fiscal_year=${encodeURIComponent(citYear)}`
      )
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error || "CIT view failed")
      setCitView({ ...(data.cit as CitIntegrationView), financials: data.financials })
      setCitLink(data.existing_cit_url ?? null)
    } catch (err: any) {
      setError(err?.message ?? "CIT view failed")
    } finally {
      setBusy(false)
    }
  }

  async function loadVatReconciliation() {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const params = new URLSearchParams({
        business_id: businessId,
        period_start_date: vatPeriod.period_start_date,
        period_end_date: vatPeriod.period_end_date,
      })
      const response = await fetch(
        `/api/service/petroleum-tax/compliance/vat?${params.toString()}`
      )
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error || "VAT reconciliation failed")
      setVatReconciliation(data.reconciliation as VatReturnReconciliation)
    } catch (err: any) {
      setError(err?.message ?? "VAT reconciliation failed")
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (tab === "cit" && !citView) void loadCit()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab])

  const activeAllocations = useMemo(
    () => dataset.inputAllocations.filter((item) => item.status === "active"),
    [dataset.inputAllocations]
  )
  const activeTurnover = useMemo(
    () => dataset.turnoverBases.filter((item) => item.status === "active"),
    [dataset.turnoverBases]
  )
  const confirmableWorkpapers = useMemo(
    () =>
      dataset.vatWorkpapers.filter(
        (wp) =>
          wp.status === "draft" &&
          Number(wp.taxable_petroleum_supplies) > 0 &&
          !wp.taxable_output_confirmed
      ),
    [dataset.vatWorkpapers]
  )

  const inputClass =
    "w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 focus:border-sky-500 focus:outline-none dark:border-gray-600 dark:bg-gray-900 dark:text-white"
  const labelClass = "mb-1 block text-xs font-medium text-gray-600 dark:text-gray-300"
  const cardClass = "rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800"
  const buttonClass =
    "inline-flex items-center rounded-lg bg-sky-600 px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-sky-700 disabled:opacity-60"
  const secondaryButtonClass =
    "inline-flex items-center rounded-lg border border-gray-300 px-3 py-2 text-xs font-medium text-gray-700 transition-colors hover:bg-gray-50 disabled:opacity-60 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-800"

  return (
    <div className="space-y-6">
      {error && <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200">{error}</div>}
      {message && <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200">{message}</div>}

      <div className="flex gap-2">
        {(["vat", "gsl", "cit"] as const).map((item) => (
          <button key={item} type="button" onClick={() => setTab(item)} className={tab === item ? buttonClass : secondaryButtonClass}>
            {item === "vat" ? "VAT" : item === "gsl" ? "GSL" : "Corporate Income Tax"}
          </button>
        ))}
      </div>

      {tab === "vat" && (
        <>
          <section className={cardClass}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">VAT workpaper</h2>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              Uses the existing VAT ledger for output/input tax, classifies petroleum supplies under approved product rules, and apportions only explicitly attributed common input tax. Builds a reviewable workpaper; nothing is posted or filed.
            </p>
            <div className="mt-4 grid gap-3 sm:grid-cols-3">
              <div>
                <label className={labelClass}>Period start</label>
                <input type="date" className={inputClass} value={vatPeriod.period_start_date} onChange={(e) => setVatPeriod({ ...vatPeriod, period_start_date: e.target.value })} />
              </div>
              <div>
                <label className={labelClass}>Period end</label>
                <input type="date" className={inputClass} value={vatPeriod.period_end_date} onChange={(e) => setVatPeriod({ ...vatPeriod, period_end_date: e.target.value })} />
              </div>
              <div className="flex items-end">
                <button className={buttonClass} disabled={busy} type="button" onClick={() => vatAction("build_workpaper", vatPeriod)}>
                  Build workpaper
                </button>
              </div>
            </div>
            <div className="mt-4 overflow-x-auto">
              <table className="min-w-full text-left text-xs">
                <thead className="text-gray-500 dark:text-gray-400">
                  <tr><th className="py-2 pr-3">Period</th><th className="py-2 pr-3">Status</th><th className="py-2 pr-3 text-right">Taxable fuel</th><th className="py-2 pr-3 text-right">Exempt fuel</th><th className="py-2 pr-3 text-right">Zero-rated</th><th className="py-2 pr-3 text-right">Already recognised</th><th className="py-2 pr-3 text-right">Recoverable input</th><th className="py-2 pr-3 text-right">Non-deductible</th><th className="py-2 pr-3 text-right">Input variance</th><th className="py-2 pr-3">Output tax</th><th className="py-2 pr-3">Missing information</th><th className="py-2">Actions</th></tr>
                </thead>
                <tbody>
                  {dataset.vatWorkpapers.length === 0 && <tr><td colSpan={12} className="py-6 text-center text-gray-500">No VAT workpapers yet.</td></tr>}
                  {dataset.vatWorkpapers.map((wp: VatWorkpaper) => (
                    <tr key={wp.id} className="border-t border-gray-100 dark:border-gray-700">
                      <td className="py-2 pr-3 whitespace-nowrap">{wp.period_start_date} → {wp.period_end_date}<div className="text-gray-400">v{wp.version}</div></td>
                      <td className="py-2 pr-3"><span className={`inline-flex rounded-full px-2 py-0.5 font-medium ${statusClass(wp.status)}`}>{wp.status}</span></td>
                      <td className="py-2 pr-3 text-right">{formatAmount(wp.taxable_petroleum_supplies)}</td>
                      <td className="py-2 pr-3 text-right">{formatAmount(wp.exempt_petroleum_supplies)}</td>
                      <td className="py-2 pr-3 text-right">{formatAmount(wp.zero_rated_petroleum_supplies)}</td>
                      <td className="py-2 pr-3 text-right">{formatAmount(wp.already_recognized_supplies)}</td>
                      <td className="py-2 pr-3 text-right">{formatAmount(wp.recoverable_input_tax)}</td>
                      <td className="py-2 pr-3 text-right">{formatAmount(wp.non_deductible_input_tax)}</td>
                      <td className="py-2 pr-3 text-right">{formatAmount(
                        Number(wp.input_difference_vat) + Number(wp.input_difference_nhil) +
                        Number(wp.input_difference_getfund) + Number(wp.input_difference_covid)
                      )}</td>
                      <td className="py-2 pr-3 whitespace-nowrap">
                        {wp.taxable_output_confirmed
                          ? <span className="text-emerald-700 dark:text-emerald-300">Confirmed</span>
                          : Number(wp.taxable_petroleum_supplies) > 0
                            ? <span className="text-amber-700 dark:text-amber-300">Required</span>
                            : "n/a"}
                      </td>
                      <td className="py-2 pr-3 max-w-[240px]">{(wp.missing_info ?? []).map(String).join(" ") || "—"}</td>
                      <td className="py-2">
                        {wp.status === "draft" && <button className={buttonClass} disabled={busy} type="button" onClick={() => vatAction("approve_workpaper", { workpaper_id: wp.id })}>Approve</button>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className={cardClass}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Output-tax confirmation</h2>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              Taxable petroleum supplies may only be approved once the corresponding output tax is confirmed in the existing VAT ledger. This records a reference to that recognition; it never calculates or posts VAT.
            </p>
            {confirmableWorkpapers.length === 0 ? (
              <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">No draft taxable workpaper requires confirmation.</p>
            ) : (
              <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className="lg:col-span-2">
                  <label className={labelClass}>Workpaper</label>
                  <select className={inputClass} value={outputConfirmForm.workpaper_id} onChange={(e) => setOutputConfirmForm({ ...outputConfirmForm, workpaper_id: e.target.value })}>
                    <option value="">Select a draft workpaper</option>
                    {confirmableWorkpapers.map((wp) => (
                      <option key={wp.id} value={wp.id}>{wp.period_start_date} → {wp.period_end_date} v{wp.version}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={labelClass}>Recognised output-tax reference</label>
                  <input className={inputClass} value={outputConfirmForm.recognized_reference} onChange={(e) => setOutputConfirmForm({ ...outputConfirmForm, recognized_reference: e.target.value })} />
                </div>
                <div>
                  <label className={labelClass}>Evidence reference</label>
                  <input className={inputClass} value={outputConfirmForm.evidence_reference} onChange={(e) => setOutputConfirmForm({ ...outputConfirmForm, evidence_reference: e.target.value })} />
                </div>
                <div className="lg:col-span-4">
                  <button className={buttonClass} disabled={busy || !outputConfirmForm.workpaper_id} type="button" onClick={() => vatAction("confirm_output_tax", outputConfirmForm)}>Confirm output tax</button>
                </div>
              </div>
            )}
          </section>

          <section className={cardClass}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">VAT return reconciliation</h2>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              Compares the approved workpaper with the VAT return for the same period. Non-deductible input and excluded payment/reversal debits must be removed through the return&apos;s existing input adjustment before the return can be submitted.
            </p>
            <div className="mt-4 grid gap-3 sm:grid-cols-3">
              <div>
                <label className={labelClass}>Period start</label>
                <input type="date" className={inputClass} value={vatPeriod.period_start_date} onChange={(e) => setVatPeriod({ ...vatPeriod, period_start_date: e.target.value })} />
              </div>
              <div>
                <label className={labelClass}>Period end</label>
                <input type="date" className={inputClass} value={vatPeriod.period_end_date} onChange={(e) => setVatPeriod({ ...vatPeriod, period_end_date: e.target.value })} />
              </div>
              <div className="flex items-end">
                <button className={secondaryButtonClass} disabled={busy} type="button" onClick={() => void loadVatReconciliation()}>Check reconciliation</button>
              </div>
            </div>
            {vatReconciliation && (
              <div className="mt-4 space-y-2 text-xs">
                <p className={vatReconciliation.reconciled ? "text-emerald-700 dark:text-emerald-300" : "text-rose-700 dark:text-rose-300"}>
                  {vatReconciliation.reconciled ? "Reconciled." : "Not reconciled."}
                </p>
                <p>Required input adjustment: {formatAmount(vatReconciliation.differences.required_input_adjustment)}; recorded: {formatAmount(vatReconciliation.vat_return?.input_adjustment ?? 0)}.</p>
                <p>Input-tax difference: {formatAmount(vatReconciliation.differences.input_tax_difference)}; output-tax difference: {formatAmount(vatReconciliation.differences.output_tax_difference)}.</p>
                {vatReconciliation.blocking_reasons.length > 0 && (
                  <ul className="list-disc pl-5 text-rose-700 dark:text-rose-300">
                    {vatReconciliation.blocking_reasons.map((reason, index) => <li key={index}>{reason}</li>)}
                  </ul>
                )}
              </div>
            )}
          </section>

          <section className={cardClass}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Product VAT classification</h2>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Effective-dated, approved classification with a legal/source reference. Exempt fuel is never automatically charged VAT.</p>
            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              <div>
                <label className={labelClass}>Product</label>
                <select className={inputClass} value={classificationForm.product_id} onChange={(e) => setClassificationForm({ ...classificationForm, product_id: e.target.value })}>
                  {dataset.products.map((product) => <option key={product.id} value={product.id}>{product.code} — {product.name}</option>)}
                </select>
              </div>
              <div>
                <label className={labelClass}>Treatment</label>
                <select className={inputClass} value={classificationForm.vat_treatment} onChange={(e) => setClassificationForm({ ...classificationForm, vat_treatment: e.target.value })}>
                  {TREATMENTS.map((treatment) => <option key={treatment.value} value={treatment.value}>{treatment.label}</option>)}
                </select>
              </div>
              <div className="sm:col-span-2">
                <label className={labelClass}>Legal / official reference</label>
                <input className={inputClass} value={classificationForm.legal_reference} onChange={(e) => setClassificationForm({ ...classificationForm, legal_reference: e.target.value })} />
              </div>
              <div>
                <label className={labelClass}>Effective from</label>
                <input type="date" className={inputClass} value={classificationForm.effective_start_date} onChange={(e) => setClassificationForm({ ...classificationForm, effective_start_date: e.target.value })} />
              </div>
              <div>
                <label className={labelClass}>Effective to</label>
                <input type="date" className={inputClass} value={classificationForm.effective_end_date} onChange={(e) => setClassificationForm({ ...classificationForm, effective_end_date: e.target.value })} />
              </div>
            </div>
            <button className={`${buttonClass} mt-4`} disabled={busy} type="button" onClick={() => vatAction("upsert_product_classification", classificationForm)}>Save draft classification</button>
            <div className="mt-4 overflow-x-auto">
              <table className="min-w-full text-left text-xs">
                <thead className="text-gray-500 dark:text-gray-400"><tr><th className="py-2 pr-3">Product</th><th className="py-2 pr-3">Treatment</th><th className="py-2 pr-3">Effective</th><th className="py-2 pr-3">Version</th><th className="py-2 pr-3">Status</th><th className="py-2">Actions</th></tr></thead>
                <tbody>
                  {dataset.productClassifications.map((item: VatProductClassification) => (
                    <tr key={item.id} className="border-t border-gray-100 dark:border-gray-700">
                      <td className="py-2 pr-3">{dataset.products.find((p) => p.id === item.product_id)?.code ?? item.product_id.slice(0, 8)}</td>
                      <td className="py-2 pr-3">{item.vat_treatment}</td>
                      <td className="py-2 pr-3 whitespace-nowrap">{item.effective_start_date} → {item.effective_end_date}</td>
                      <td className="py-2 pr-3">v{item.version}</td>
                      <td className="py-2 pr-3"><span className={`inline-flex rounded-full px-2 py-0.5 font-medium ${statusClass(item.status)}`}>{item.status}</span></td>
                      <td className="py-2">{item.status === "draft" && <button className={buttonClass} disabled={busy} type="button" onClick={() => vatAction("approve_product_classification", { classification_id: item.id })}>Approve</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className={cardClass}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Duplicate-recognition control</h2>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Mark a batch already recognised through a Finza invoice so it is excluded from the petroleum VAT base.</p>
            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <label className={labelClass}>Batch</label>
                <select className={inputClass} value={overrideForm.batch_id} onChange={(e) => setOverrideForm({ ...overrideForm, batch_id: e.target.value })}>
                  {dataset.batches.map((batch) => <option key={batch.id} value={batch.id}>{batch.external_batch_id} — {batch.business_date}</option>)}
                </select>
              </div>
              <div>
                <label className={labelClass}>Already recognised?</label>
                <select className={inputClass} value={overrideForm.already_recognized ? "yes" : "no"} onChange={(e) => setOverrideForm({ ...overrideForm, already_recognized: e.target.value === "yes" })}>
                  <option value="yes">Yes — exclude from base</option>
                  <option value="no">No — classify normally</option>
                </select>
              </div>
              <div>
                <label className={labelClass}>Recognised source reference</label>
                <input className={inputClass} value={overrideForm.recognized_reference} onChange={(e) => setOverrideForm({ ...overrideForm, recognized_reference: e.target.value })} />
              </div>
              <div>
                <label className={labelClass}>Evidence reference</label>
                <input className={inputClass} value={overrideForm.evidence_reference} onChange={(e) => setOverrideForm({ ...overrideForm, evidence_reference: e.target.value })} />
              </div>
            </div>
            <button className={`${buttonClass} mt-4`} disabled={busy} type="button" onClick={() => vatAction("upsert_supply_override", overrideForm)}>Save override</button>
            <ul className="mt-4 space-y-1 text-xs text-gray-600 dark:text-gray-300">
              {dataset.supplyOverrides.map((override) => (
                <li key={override.id}>{dataset.batches.find((b) => b.id === override.batch_id)?.external_batch_id ?? override.batch_id.slice(0, 8)} — {override.already_recognized ? "recognised elsewhere" : "normal classification"}</li>
              ))}
            </ul>
          </section>

          <section className={cardClass}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Input-tax attribution and apportionment</h2>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Every input-tax source must be explicitly classified. Common input tax is apportioned only using approved turnover bases, thresholds and rounding.</p>
            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <label className={labelClass}>Period start</label>
                <input type="date" className={inputClass} value={allocationForm.period_start_date} onChange={(e) => setAllocationForm({ ...allocationForm, period_start_date: e.target.value })} />
              </div>
              <div>
                <label className={labelClass}>Period end</label>
                <input type="date" className={inputClass} value={allocationForm.period_end_date} onChange={(e) => setAllocationForm({ ...allocationForm, period_end_date: e.target.value })} />
              </div>
              <div>
                <label className={labelClass}>Attribution</label>
                <select className={inputClass} value={allocationForm.attribution} onChange={(e) => setAllocationForm({ ...allocationForm, attribution: e.target.value })}>
                  <option value="direct_taxable">Direct — taxable</option>
                  <option value="direct_exempt">Direct — exempt</option>
                  <option value="common">Common — apportion</option>
                </select>
              </div>
              <div>
                <label className={labelClass}>Source reference</label>
                <input className={inputClass} value={allocationForm.source_reference} onChange={(e) => setAllocationForm({ ...allocationForm, source_reference: e.target.value })} />
              </div>
              <div>
                <label className={labelClass}>VAT amount</label>
                <input className={inputClass} inputMode="decimal" value={allocationForm.vat_amount} onChange={(e) => setAllocationForm({ ...allocationForm, vat_amount: e.target.value })} />
              </div>
              <div>
                <label className={labelClass}>NHIL amount</label>
                <input className={inputClass} inputMode="decimal" value={allocationForm.nhil_amount} onChange={(e) => setAllocationForm({ ...allocationForm, nhil_amount: e.target.value })} />
              </div>
              <div>
                <label className={labelClass}>GETFund amount</label>
                <input className={inputClass} inputMode="decimal" value={allocationForm.getfund_amount} onChange={(e) => setAllocationForm({ ...allocationForm, getfund_amount: e.target.value })} />
              </div>
              <div>
                <label className={labelClass}>COVID amount</label>
                <input className={inputClass} inputMode="decimal" value={allocationForm.covid_amount} onChange={(e) => setAllocationForm({ ...allocationForm, covid_amount: e.target.value })} />
              </div>
              <div className="sm:col-span-2">
                <label className={labelClass}>Evidence reference</label>
                <input className={inputClass} value={allocationForm.evidence_reference} onChange={(e) => setAllocationForm({ ...allocationForm, evidence_reference: e.target.value })} />
              </div>
            </div>
            <button className={`${buttonClass} mt-4`} disabled={busy} type="button" onClick={() => vatAction("upsert_input_allocation", allocationForm)}>Save input-tax allocation</button>

            <div className="mt-6 grid gap-6 lg:grid-cols-2">
              <div>
                <h3 className="text-xs font-semibold uppercase text-gray-500 dark:text-gray-400">Active allocations</h3>
                <table className="mt-2 min-w-full text-left text-xs">
                  <thead className="text-gray-500 dark:text-gray-400"><tr><th className="py-1 pr-2">Source</th><th className="py-1 pr-2">Attribution</th><th className="py-1 pr-2 text-right">Total</th></tr></thead>
                  <tbody>
                    {activeAllocations.map((item) => (
                      <tr key={item.id} className="border-t border-gray-100 dark:border-gray-700">
                        <td className="py-1 pr-2">{item.source_reference}</td>
                        <td className="py-1 pr-2">{item.attribution}</td>
                        <td className="py-1 pr-2 text-right">{formatAmount(Number(item.vat_amount) + Number(item.nhil_amount) + Number(item.getfund_amount) + Number(item.covid_amount))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div>
                <h3 className="text-xs font-semibold uppercase text-gray-500 dark:text-gray-400">Turnover base</h3>
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  <input type="date" className={inputClass} value={turnoverForm.period_start_date} onChange={(e) => setTurnoverForm({ ...turnoverForm, period_start_date: e.target.value })} />
                  <input type="date" className={inputClass} value={turnoverForm.period_end_date} onChange={(e) => setTurnoverForm({ ...turnoverForm, period_end_date: e.target.value })} />
                  <input className={inputClass} placeholder="Taxable turnover" inputMode="decimal" value={turnoverForm.taxable_turnover} onChange={(e) => setTurnoverForm({ ...turnoverForm, taxable_turnover: e.target.value })} />
                  <input className={inputClass} placeholder="Exempt turnover" inputMode="decimal" value={turnoverForm.exempt_turnover} onChange={(e) => setTurnoverForm({ ...turnoverForm, exempt_turnover: e.target.value })} />
                  <input className={inputClass} placeholder="Source reference" value={turnoverForm.source_reference} onChange={(e) => setTurnoverForm({ ...turnoverForm, source_reference: e.target.value })} />
                  <input className={inputClass} placeholder="Evidence reference" value={turnoverForm.evidence_reference} onChange={(e) => setTurnoverForm({ ...turnoverForm, evidence_reference: e.target.value })} />
                </div>
                <button className={`${buttonClass} mt-2`} disabled={busy} type="button" onClick={() => vatAction("upsert_turnover_base", turnoverForm)}>Save turnover base</button>
                <ul className="mt-2 space-y-1 text-xs text-gray-500">
                  {activeTurnover.map((base) => <li key={base.id}>{base.period_start_date} → {base.period_end_date}: taxable {formatAmount(base.taxable_turnover)}, exempt {formatAmount(base.exempt_turnover)}</li>)}
                </ul>
              </div>
            </div>
          </section>

          <section className={cardClass}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Approved apportionment configuration</h2>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Thresholds, rounding and de-minimis are approved data with an official-source reference; they are never hardcoded.</p>
            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div><label className={labelClass}>Rounding scale</label><input className={inputClass} value={apportionmentForm.rounding_scale} onChange={(e) => setApportionmentForm({ ...apportionmentForm, rounding_scale: e.target.value })} /></div>
              <div><label className={labelClass}>Full-recovery % threshold</label><input className={inputClass} value={apportionmentForm.full_recovery_threshold_percent} onChange={(e) => setApportionmentForm({ ...apportionmentForm, full_recovery_threshold_percent: e.target.value })} /></div>
              <div><label className={labelClass}>No-recovery % threshold</label><input className={inputClass} value={apportionmentForm.no_recovery_threshold_percent} onChange={(e) => setApportionmentForm({ ...apportionmentForm, no_recovery_threshold_percent: e.target.value })} /></div>
              <div><label className={labelClass}>Common de-minimis</label><input className={inputClass} value={apportionmentForm.common_input_de_minimis} onChange={(e) => setApportionmentForm({ ...apportionmentForm, common_input_de_minimis: e.target.value })} /></div>
              <div className="sm:col-span-2"><label className={labelClass}>Official source reference</label><input className={inputClass} value={apportionmentForm.official_source_reference} onChange={(e) => setApportionmentForm({ ...apportionmentForm, official_source_reference: e.target.value })} /></div>
              <div><label className={labelClass}>Effective from</label><input type="date" className={inputClass} value={apportionmentForm.effective_start_date} onChange={(e) => setApportionmentForm({ ...apportionmentForm, effective_start_date: e.target.value })} /></div>
              <div><label className={labelClass}>Effective to</label><input type="date" className={inputClass} value={apportionmentForm.effective_end_date} onChange={(e) => setApportionmentForm({ ...apportionmentForm, effective_end_date: e.target.value })} /></div>
            </div>
            <button className={`${buttonClass} mt-4`} disabled={busy} type="button" onClick={() => vatAction("upsert_apportionment_config", apportionmentForm)}>Save draft configuration</button>
            <table className="mt-4 min-w-full text-left text-xs">
              <thead className="text-gray-500 dark:text-gray-400"><tr><th className="py-1 pr-2">Version</th><th className="py-1 pr-2">Thresholds</th><th className="py-1 pr-2">Rounding</th><th className="py-1 pr-2">Effective</th><th className="py-1 pr-2">Status</th><th className="py-1">Actions</th></tr></thead>
              <tbody>
                {dataset.apportionmentConfigs.map((config: VatApportionmentConfig) => (
                  <tr key={config.id} className="border-t border-gray-100 dark:border-gray-700">
                    <td className="py-1 pr-2">v{config.version}</td>
                    <td className="py-1 pr-2">{config.full_recovery_threshold_percent ?? "—"} / {config.no_recovery_threshold_percent ?? "—"}</td>
                    <td className="py-1 pr-2">{config.rounding_scale}</td>
                    <td className="py-1 pr-2">{config.effective_start_date} → {config.effective_end_date}</td>
                    <td className="py-1 pr-2"><span className={`inline-flex rounded-full px-2 py-0.5 font-medium ${statusClass(config.status)}`}>{config.status}</span></td>
                    <td className="py-1">{config.status === "draft" && <button className={buttonClass} disabled={busy} type="button" onClick={() => vatAction("approve_apportionment_config", { config_id: config.id })}>Approve</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </>
      )}

      {tab === "gsl" && (
        <>
          <section className={cardClass}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">GSL configuration</h2>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Act 1095 applies the levy to profit before tax for Category A (Oil Marketing Companies) and it is not deductible for CIT. Rate, frequency, rounding and effective dates remain approved data with an official-source reference.</p>
            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div><label className={labelClass}>Levy code</label><input className={inputClass} value={gslConfigForm.levy_code} onChange={(e) => setGslConfigForm({ ...gslConfigForm, levy_code: e.target.value })} /></div>
              <div><label className={labelClass}>Label</label><input className={inputClass} value={gslConfigForm.label} onChange={(e) => setGslConfigForm({ ...gslConfigForm, label: e.target.value })} /></div>
              <div><label className={labelClass}>Basis</label><input className={inputClass} value="Profit before tax" disabled readOnly /></div>
              <div><label className={labelClass}>Rate %</label><input className={inputClass} inputMode="decimal" value={gslConfigForm.rate_percent} onChange={(e) => setGslConfigForm({ ...gslConfigForm, rate_percent: e.target.value })} /></div>
              <div><label className={labelClass}>Category</label><input className={inputClass} value="A — Oil Marketing Company" disabled readOnly /></div>
              <div><label className={labelClass}>Frequency</label><select className={inputClass} value={gslConfigForm.frequency} onChange={(e) => setGslConfigForm({ ...gslConfigForm, frequency: e.target.value })}><option value="both">Quarterly and annual</option><option value="quarterly">Quarterly</option><option value="annual">Annual</option></select></div>
              <div><label className={labelClass}>Rounding scale</label><input className={inputClass} value={gslConfigForm.rounding_scale} onChange={(e) => setGslConfigForm({ ...gslConfigForm, rounding_scale: e.target.value })} /></div>
              <div><label className={labelClass}>CIT deductible?</label><input className={inputClass} value="No — add back in CIT" disabled readOnly /></div>
              <div className="sm:col-span-2"><label className={labelClass}>Official source reference</label><input className={inputClass} value={gslConfigForm.official_source_reference} onChange={(e) => setGslConfigForm({ ...gslConfigForm, official_source_reference: e.target.value })} /></div>
              <div><label className={labelClass}>Effective from</label><input type="date" className={inputClass} value={gslConfigForm.effective_start_date} onChange={(e) => setGslConfigForm({ ...gslConfigForm, effective_start_date: e.target.value })} /></div>
              <div><label className={labelClass}>Effective to</label><input type="date" className={inputClass} value={gslConfigForm.effective_end_date} onChange={(e) => setGslConfigForm({ ...gslConfigForm, effective_end_date: e.target.value })} /></div>
            </div>
            <button className={`${buttonClass} mt-4`} disabled={busy} type="button" onClick={() => gslAction("upsert_config", gslConfigForm)}>Save draft configuration</button>
            <table className="mt-4 min-w-full text-left text-xs">
              <thead className="text-gray-500 dark:text-gray-400"><tr><th className="py-1 pr-2">Code</th><th className="py-1 pr-2">Basis</th><th className="py-1 pr-2">Rate</th><th className="py-1 pr-2">Frequency</th><th className="py-1 pr-2">CIT deductible</th><th className="py-1 pr-2">Effective</th><th className="py-1 pr-2">Status</th><th className="py-1">Actions</th></tr></thead>
              <tbody>
                {dataset.gslConfigs.map((config: GslConfig) => (
                  <tr key={config.id} className="border-t border-gray-100 dark:border-gray-700">
                    <td className="py-1 pr-2">{config.levy_code} v{config.version}</td>
                    <td className="py-1 pr-2">{config.basis}</td>
                    <td className="py-1 pr-2">{config.rate_percent}%</td>
                    <td className="py-1 pr-2">{config.frequency}</td>
                    <td className="py-1 pr-2">{config.cit_deductible ? "Yes" : "No"}</td>
                    <td className="py-1 pr-2">{config.effective_start_date} → {config.effective_end_date}</td>
                    <td className="py-1 pr-2"><span className={`inline-flex rounded-full px-2 py-0.5 font-medium ${statusClass(config.status)}`}>{config.status}</span></td>
                    <td className="py-1">{config.status === "draft" && <button className={buttonClass} disabled={busy} type="button" onClick={() => gslAction("approve_config", { config_id: config.id })}>Approve</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <section className={cardClass}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Quarterly / annual GSL workpaper</h2>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">The profit basis is loaded from Finza's canonical P&amp;L. Adjustments require evidence. No posting or filing is performed.</p>
            <div className="mt-4 grid gap-3 sm:grid-cols-3">
              <div><label className={labelClass}>Fiscal year</label><input className={inputClass} value={gslBuildForm.fiscal_year} onChange={(e) => setGslBuildForm({ ...gslBuildForm, fiscal_year: e.target.value })} /></div>
              <div><label className={labelClass}>Period</label><select className={inputClass} value={gslBuildForm.quarter} onChange={(e) => setGslBuildForm({ ...gslBuildForm, quarter: e.target.value })}><option value="0">Annual true-up</option><option value="1">Q1</option><option value="2">Q2</option><option value="3">Q3</option><option value="4">Q4</option></select></div>
              <div className="flex items-end"><button className={buttonClass} disabled={busy} type="button" onClick={() => gslAction("build_workpaper", {
                fiscal_year: Number(gslBuildForm.fiscal_year),
                quarter: Number(gslBuildForm.quarter),
                adjustments: gslBuildForm.adjustments.filter((item) => item.label || item.amount || item.evidence_reference),
              })}>Build workpaper</button></div>
            </div>
            <div className="mt-3 space-y-2">
              {gslBuildForm.adjustments.map((adjustment, index) => (
                <div key={index} className="grid gap-2 sm:grid-cols-3">
                  <input className={inputClass} placeholder="Adjustment label" value={adjustment.label} onChange={(e) => {
                    const next = [...gslBuildForm.adjustments]; next[index] = { ...next[index], label: e.target.value }; setGslBuildForm({ ...gslBuildForm, adjustments: next })
                  }} />
                  <input className={inputClass} placeholder="Amount (signed)" value={adjustment.amount} onChange={(e) => {
                    const next = [...gslBuildForm.adjustments]; next[index] = { ...next[index], amount: e.target.value }; setGslBuildForm({ ...gslBuildForm, adjustments: next })
                  }} />
                  <input className={inputClass} placeholder="Evidence reference" value={adjustment.evidence_reference} onChange={(e) => {
                    const next = [...gslBuildForm.adjustments]; next[index] = { ...next[index], evidence_reference: e.target.value }; setGslBuildForm({ ...gslBuildForm, adjustments: next })
                  }} />
                </div>
              ))}
              <button className={secondaryButtonClass} type="button" onClick={() => setGslBuildForm({ ...gslBuildForm, adjustments: [...gslBuildForm.adjustments, { label: "", amount: "", evidence_reference: "" }] })}>Add adjustment</button>
            </div>
            <div className="mt-4 overflow-x-auto">
              <table className="min-w-full text-left text-xs">
                <thead className="text-gray-500 dark:text-gray-400"><tr><th className="py-1 pr-2">Period</th><th className="py-1 pr-2">Status</th><th className="py-1 pr-2 text-right">Profit basis</th><th className="py-1 pr-2 text-right">Adjustments</th><th className="py-1 pr-2 text-right">Provision</th><th className="py-1 pr-2 text-right">Prior quarterly</th><th className="py-1 pr-2 text-right">Payments/credits</th><th className="py-1 pr-2 text-right">Outstanding</th><th className="py-1 pr-2">Missing</th><th className="py-1">Actions</th></tr></thead>
                <tbody>
                  {dataset.gslWorkpapers.map((wp) => (
                    <tr key={wp.id} className="border-t border-gray-100 dark:border-gray-700">
                      <td className="py-1 pr-2">{wp.workpaper_kind === "annual" ? `FY ${wp.fiscal_year}` : `Q${wp.quarter} ${wp.fiscal_year}`} v{wp.version}</td>
                      <td className="py-1 pr-2"><span className={`inline-flex rounded-full px-2 py-0.5 font-medium ${statusClass(wp.status)}`}>{wp.status}</span></td>
                      <td className="py-1 pr-2 text-right">{formatAmount(wp.taxable_basis)}</td>
                      <td className="py-1 pr-2 text-right">{formatAmount(wp.adjustment_total)}</td>
                      <td className="py-1 pr-2 text-right">{formatAmount(wp.calculated_provision)}</td>
                      <td className="py-1 pr-2 text-right">{formatAmount(wp.prior_quarterly_provision)}</td>
                      <td className="py-1 pr-2 text-right">{formatAmount(wp.payments_credits)}</td>
                      <td className="py-1 pr-2 text-right">{formatAmount(wp.outstanding)}</td>
                      <td className="py-1 pr-2 max-w-[220px]">{(wp.missing_info ?? []).map(String).join(" ") || "—"}</td>
                      <td className="py-1">{wp.status === "draft" && <button className={buttonClass} disabled={busy} type="button" onClick={() => gslAction("approve_workpaper", { workpaper_id: wp.id })}>Approve</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className={cardClass}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Payments and credits</h2>
            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div><label className={labelClass}>Fiscal year</label><input className={inputClass} value={gslPaymentForm.fiscal_year} onChange={(e) => setGslPaymentForm({ ...gslPaymentForm, fiscal_year: e.target.value })} /></div>
              <div><label className={labelClass}>Quarter (0 = annual)</label><input className={inputClass} value={gslPaymentForm.quarter} onChange={(e) => setGslPaymentForm({ ...gslPaymentForm, quarter: e.target.value })} /></div>
              <div><label className={labelClass}>Date</label><input type="date" className={inputClass} value={gslPaymentForm.payment_date} onChange={(e) => setGslPaymentForm({ ...gslPaymentForm, payment_date: e.target.value })} /></div>
              <div><label className={labelClass}>Type</label><select className={inputClass} value={gslPaymentForm.entry_type} onChange={(e) => setGslPaymentForm({ ...gslPaymentForm, entry_type: e.target.value })}><option value="payment">Payment</option><option value="credit">Credit</option></select></div>
              <div><label className={labelClass}>Amount</label><input className={inputClass} value={gslPaymentForm.amount} onChange={(e) => setGslPaymentForm({ ...gslPaymentForm, amount: e.target.value })} /></div>
              <div><label className={labelClass}>Reference</label><input className={inputClass} value={gslPaymentForm.reference} onChange={(e) => setGslPaymentForm({ ...gslPaymentForm, reference: e.target.value })} /></div>
              <div><label className={labelClass}>Evidence</label><input className={inputClass} value={gslPaymentForm.evidence_reference} onChange={(e) => setGslPaymentForm({ ...gslPaymentForm, evidence_reference: e.target.value })} /></div>
            </div>
            <button className={`${buttonClass} mt-4`} disabled={busy} type="button" onClick={() => gslAction("record_payment", {
              fiscal_year: Number(gslPaymentForm.fiscal_year),
              quarter: Number(gslPaymentForm.quarter),
              payment_date: gslPaymentForm.payment_date,
              entry_type: gslPaymentForm.entry_type,
              amount: gslPaymentForm.amount,
              reference: gslPaymentForm.reference,
              evidence_reference: gslPaymentForm.evidence_reference,
              notes: gslPaymentForm.notes,
            })}>Record payment/credit</button>
            <ul className="mt-3 space-y-1 text-xs text-gray-600 dark:text-gray-300">
              {dataset.gslPayments.map((payment) => <li key={payment.id}>{payment.fiscal_year} Q{payment.quarter}: {payment.entry_type} {formatAmount(payment.amount)} — {payment.reference}</li>)}
            </ul>
          </section>
        </>
      )}

      {tab === "cit" && (
        <section className={cardClass}>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Corporate Income Tax integration</h2>
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Existing CIT provisions and adjustments remain authoritative. This view only adds petroleum posting completeness and the approved GSL add-back suggestion.</p>
            </div>
            <div className="flex items-end gap-2">
              <div><label className={labelClass}>Fiscal year</label><input className={inputClass} value={citYear} onChange={(e) => setCitYear(e.target.value)} /></div>
              <button className={buttonClass} disabled={busy} type="button" onClick={loadCit}>Refresh</button>
            </div>
          </div>
          {!citView && <p className="mt-4 text-sm text-gray-500">Load the CIT view to see the consolidated position.</p>}
          {citView && (
            <div className="mt-4 space-y-4">
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <div><p className="text-xs text-gray-500">Existing CIT provisions</p><p className="text-xl font-semibold">{formatAmount(citView.existing_cit.provision_total)}</p></div>
                <div><p className="text-xs text-gray-500">CIT adjustments</p><p className="text-xl font-semibold">{formatAmount(citView.existing_cit.adjustments_total)}</p></div>
                <div><p className="text-xs text-gray-500">GSL add-back suggestion</p><p className="text-xl font-semibold">{formatAmount(citView.gsl.suggested_cit_add_back)}</p></div>
                <div><p className="text-xs text-gray-500">Petroleum posting</p><p className="text-sm font-medium">{citView.posting_completeness.fully_posted ? "Fully posted" : `${citView.posting_completeness.unposted_batches} batch(es), ${citView.posting_completeness.unposted_financial_events} event(s) unposted`}</p></div>
              </div>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <div><p className="text-xs text-gray-500">Consolidated revenue</p><p className="text-lg font-medium">{citView.financials?.revenue == null ? "—" : formatAmount(citView.financials.revenue)}</p></div>
                <div><p className="text-xs text-gray-500">Consolidated expenses</p><p className="text-lg font-medium">{citView.financials?.expenses == null ? "—" : formatAmount(citView.financials.expenses)}</p></div>
                <div><p className="text-xs text-gray-500">Consolidated profit before tax</p><p className="text-lg font-medium">{citView.financials?.profit_before_tax == null ? "—" : formatAmount(citView.financials.profit_before_tax)}</p></div>
                <div><p className="text-xs text-gray-500">Petroleum revenue posted</p><p className="text-lg font-medium">{formatAmount(citView.petroleum_posted.revenue)}</p></div>
                <div><p className="text-xs text-gray-500">Petroleum expense posted</p><p className="text-lg font-medium">{formatAmount(citView.petroleum_posted.expense)}</p></div>
              </div>
              {citView.financials?.error && <p className="text-xs text-amber-700">P&amp;L financials unavailable: {citView.financials.error}</p>}
              {citView.provisional && <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">Provisional: unposted petroleum records exist. The CIT position may change after they are posted.</p>}
              {citLink && <a className="inline-flex text-sm font-medium text-sky-700 underline" href={citLink}>Open the existing CIT provision area</a>}
              <div>
                <h3 className="text-xs font-semibold uppercase text-gray-500">Existing provisions</h3>
                <table className="mt-2 min-w-full text-left text-xs">
                  <thead><tr><th className="py-1 pr-2">Period</th><th className="py-1 pr-2">Type</th><th className="py-1 pr-2 text-right">Chargeable income</th><th className="py-1 pr-2 text-right">CIT amount</th><th className="py-1 pr-2">Status</th></tr></thead>
                  <tbody>
                    {citView.existing_cit.provisions.map((provision) => (
                      <tr key={provision.id} className="border-t border-gray-100 dark:border-gray-700">
                        <td className="py-1 pr-2">
                          {provision.period_start
                            ? `${provision.period_start} → ${provision.period_end ?? "—"}`
                            : `${provision.period_label} (legacy)`}
                        </td>
                        <td className="py-1 pr-2">{provision.provision_type}</td>
                        <td className="py-1 pr-2 text-right">{formatAmount(provision.chargeable_income)}</td>
                        <td className="py-1 pr-2 text-right">{formatAmount(provision.cit_amount)}</td>
                        <td className="py-1 pr-2">{provision.status}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  )
}
