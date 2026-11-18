"use client"

import { useMemo, useState } from "react"
import { useRouter } from "next/navigation"
import { formatAmount } from "@/lib/service/petroleumTax/compliance/calculations"
import type { StatutoryDataset } from "@/lib/service/petroleumTax/statutory/loader"
import type {
  StatutoryComplianceLink,
  StatutoryWorkpaperPreview,
  StatutoryWorkpaperView,
} from "@/lib/service/petroleumTax/statutory/types"

type Props = {
  businessId: string
  dataset: StatutoryDataset
}

const TODAY = new Date().toISOString().slice(0, 10)
const YEAR = new Date().getUTCFullYear()
const MONTH = String(new Date().getUTCMonth() + 1).padStart(2, "0")
const MONTH_START = `${YEAR}-${MONTH}-01`
const MONTH_END = (() => {
  const last = new Date(Date.UTC(YEAR, Number(MONTH), 0)).getUTCDate()
  return `${YEAR}-${MONTH}-${String(last).padStart(2, "0")}`
})()

function statusClass(status: string): string {
  if (["approved", "filed", "settled", "ready"].includes(status)) {
    return "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200"
  }
  if (["draft", "pending_review", "partially_paid", "evidence_recorded", "amendment_required", "incomplete"].includes(status)) {
    return "bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200"
  }
  if (["superseded", "amended", "not_filed", "not_applicable"].includes(status)) {
    return "bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300"
  }
  return "bg-rose-100 text-rose-800 dark:bg-rose-900/50 dark:text-rose-200"
}

export default function PetroleumTaxReturnsScreen({ businessId, dataset }: Props) {
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [period, setPeriod] = useState({ period_start_date: MONTH_START, period_end_date: MONTH_END })
  const [preview, setPreview] = useState<StatutoryWorkpaperPreview | null>(null)
  const [linked, setLinked] = useState<StatutoryComplianceLink | null>(null)
  const [selectedId, setSelectedId] = useState<string>("")
  const [filingMode, setFilingMode] = useState<"record" | "amend">("record")
  const [filingForm, setFilingForm] = useState({
    workpaper_id: "",
    component_id: "",
    filed_amount: "",
    filing_date: TODAY,
    acknowledgement_reference: "",
    filing_authority: "",
    evidence_reference: "",
    notes: "",
    filing_id: "",
  })
  const [paymentForm, setPaymentForm] = useState({
    workpaper_id: "",
    filing_id: "",
    component_id: "",
    entry_type: "payment",
    amount: "",
    payment_date: TODAY,
    reference: "",
    evidence_reference: "",
    journal_entry_id: "",
  })
  const [configForm, setConfigForm] = useState({
    component_id: dataset.components[0]?.id ?? "",
    reporting_frequency: "",
    return_type: "internal_reconciliation",
    filing_authority: "",
    responsible_entity: "",
    requires_filing: "",
    due_month_offset: "",
    due_day_of_month: "",
    required_document_codes: "",
    official_source_reference: "",
    effective_start_date: `${YEAR}-01-01`,
    effective_end_date: `${YEAR}-12-31`,
  })

  const selected = useMemo(
    () => dataset.workpapers.find((workpaper) => workpaper.id === selectedId) ?? null,
    [dataset.workpapers, selectedId]
  )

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

  async function loadPreview() {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const params = new URLSearchParams({
        business_id: businessId,
        period_start_date: period.period_start_date,
        period_end_date: period.period_end_date,
      })
      const response = await fetch(`/api/service/petroleum-tax/returns?${params.toString()}`)
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error || "Reconciliation preview failed")
      setPreview(data.workpaper as StatutoryWorkpaperPreview)
      setLinked(data.linked_compliance as StatutoryComplianceLink)
    } catch (err: any) {
      setError(err?.message ?? "Reconciliation preview failed")
    } finally {
      setBusy(false)
    }
  }

  async function action(name: string, extra: Record<string, unknown>, success: string) {
    await run(success, async () => {
      await callJson("/api/service/petroleum-tax/returns", {
        action: name,
        business_id: businessId,
        ...extra,
      })
    })
  }

  function selectWorkpaper(workpaper: StatutoryWorkpaperView) {
    setSelectedId(workpaper.id)
    const firstComponent = workpaper.components.find((item) => Number(item.recognized_liability) > 0)
    setFilingForm({
      ...filingForm,
      workpaper_id: workpaper.id,
      component_id: firstComponent?.component_id ?? "",
      filed_amount: firstComponent ? formatAmount(firstComponent.recognized_liability) : "",
      filing_id: firstComponent?.filing_id ?? "",
      filing_authority: "",
    })
    setPaymentForm({
      ...paymentForm,
      workpaper_id: workpaper.id,
      component_id: firstComponent?.component_id ?? "",
      filing_id: firstComponent?.filing_id ?? "",
    })
  }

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

      <section className={cardClass}>
        <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Period overview</h2>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
          Builds a read-only preview from imported batches, posted Stage 06 reviews and the approved Stage 05 rules. Nothing is persisted until you explicitly build a draft.
        </p>
        <div className="mt-4 grid gap-3 sm:grid-cols-4">
          <div>
            <label className={labelClass}>Period start</label>
            <input type="date" className={inputClass} value={period.period_start_date} onChange={(e) => setPeriod({ ...period, period_start_date: e.target.value })} />
          </div>
          <div>
            <label className={labelClass}>Period end</label>
            <input type="date" className={inputClass} value={period.period_end_date} onChange={(e) => setPeriod({ ...period, period_end_date: e.target.value })} />
          </div>
          <div className="flex items-end">
            <button className={secondaryButtonClass} disabled={busy} type="button" onClick={() => void loadPreview()}>
              Preview reconciliation
            </button>
          </div>
          <div className="flex items-end">
            <button
              className={buttonClass}
              disabled={busy || !preview}
              type="button"
              onClick={() => action("build_workpaper", {
                period_start_date: period.period_start_date,
                period_end_date: period.period_end_date,
              }, "Statutory workpaper saved as a draft.")}
            >
              Build draft workpaper
            </button>
          </div>
        </div>

        {preview && (
          <div className="mt-5 space-y-4">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              <div><p className="text-xs text-gray-500">Accepted batches</p><p className="text-lg font-semibold">{preview.reconciliation.accepted_batches}</p></div>
              <div><p className="text-xs text-gray-500">Posted reviews</p><p className="text-lg font-semibold">{preview.reconciliation.posted_batches}</p></div>
              <div><p className="text-xs text-gray-500">Calculated</p><p className="text-lg font-semibold">{formatAmount(preview.calculated_total)}</p></div>
              <div><p className="text-xs text-gray-500">Recognised liability</p><p className="text-lg font-semibold">{formatAmount(preview.recognized_total)}</p></div>
              <div><p className="text-xs text-gray-500">OMC remittable</p><p className="text-lg font-semibold">{formatAmount(preview.omc_remittable_total)}</p></div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 text-xs">
              <p>Source control total: <strong>{formatAmount(preview.reconciliation.source_declared_net)}</strong></p>
              <p>Source line total: <strong>{formatAmount(preview.reconciliation.source_line_net)}</strong></p>
              <p>Source variance: <strong>{formatAmount(preview.reconciliation.source_variance)}</strong></p>
              <p>Posted source total: <strong>{formatAmount(preview.reconciliation.posted_declared_net)}</strong></p>
            </div>
            {preview.reconciliation.difference_explanations.length > 0 && (
              <ul className="list-disc space-y-1 pl-5 text-xs text-gray-600 dark:text-gray-300">
                {preview.reconciliation.difference_explanations.map((item, index) => <li key={index}>{item}</li>)}
              </ul>
            )}
            {preview.missing_info.length > 0 && (
              <div className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200">
                <p className="font-semibold">Approval is blocked until these are resolved:</p>
                <ul className="mt-1 list-disc space-y-1 pl-5">
                  {preview.missing_info.map((item, index) => <li key={index}>{item}</li>)}
                </ul>
              </div>
            )}
            {preview.warnings.length > 0 && (
              <ul className="list-disc space-y-1 pl-5 text-xs text-amber-700 dark:text-amber-300">
                {preview.warnings.map((item, index) => <li key={index}>{item}</li>)}
              </ul>
            )}
          </div>
        )}
      </section>

      {linked && (
        <section className={cardClass}>
          <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Linked VAT, GSL and CIT</h2>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Stage 08 remains the source of VAT/GSL workpapers and the existing CIT area remains authoritative. This page only links to them.</p>
          <div className="mt-4 grid gap-4 sm:grid-cols-3 text-xs">
            <div className="rounded-lg border border-gray-200 p-3 dark:border-gray-700">
              <p className="font-semibold text-gray-800 dark:text-gray-100">VAT workpaper</p>
              <p className="mt-1">Status: {linked.vat.status ?? "not built"}</p>
              <p>Reconciled: {linked.vat.reconciled == null ? "not checked" : linked.vat.reconciled ? "yes" : "no"}</p>
              <p>Non-deductible input: {linked.vat.non_deductible_input_tax == null ? "—" : formatAmount(linked.vat.non_deductible_input_tax)}</p>
              <a className="mt-2 inline-flex text-sky-700 underline dark:text-sky-300" href={`/service/petroleum-tax/compliance?business_id=${encodeURIComponent(businessId)}`}>Open VAT/GSL compliance</a>
            </div>
            <div className="rounded-lg border border-gray-200 p-3 dark:border-gray-700">
              <p className="font-semibold text-gray-800 dark:text-gray-100">GSL workpaper</p>
              <p className="mt-1">Status: {linked.gsl.status ?? "not built"}</p>
              <p>Provision: {linked.gsl.calculated_provision == null ? "—" : formatAmount(linked.gsl.calculated_provision)}</p>
              <p>Outstanding: {linked.gsl.outstanding == null ? "—" : formatAmount(linked.gsl.outstanding)}</p>
            </div>
            <div className="rounded-lg border border-gray-200 p-3 dark:border-gray-700">
              <p className="font-semibold text-gray-800 dark:text-gray-100">CIT</p>
              <p className="mt-1">Existing CIT provisions remain authoritative.</p>
              <a className="mt-2 inline-flex text-sky-700 underline dark:text-sky-300" href={linked.cit_url}>Open existing CIT area</a>
            </div>
          </div>
        </section>
      )}

      <section className={cardClass}>
        <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Statutory workpapers</h2>
        <div className="mt-4 overflow-x-auto">
          <table className="min-w-full text-left text-xs">
            <thead className="text-gray-500 dark:text-gray-400">
              <tr>
                <th className="py-2 pr-3">Period</th><th className="py-2 pr-3">Status</th>
                <th className="py-2 pr-3 text-right">Calculated</th>
                <th className="py-2 pr-3 text-right">Recognised</th>
                <th className="py-2 pr-3 text-right">OMC remittable</th>
                <th className="py-2 pr-3">Missing</th><th className="py-2">Actions</th>
              </tr>
            </thead>
            <tbody>
              {dataset.workpapers.length === 0 && <tr><td colSpan={7} className="py-6 text-center text-gray-500">No statutory workpapers yet.</td></tr>}
              {dataset.workpapers.map((workpaper) => (
                <tr key={workpaper.id} className="border-t border-gray-100 dark:border-gray-700">
                  <td className="py-2 pr-3 whitespace-nowrap">{workpaper.period_start_date} → {workpaper.period_end_date}<div className="text-gray-400">v{workpaper.version}</div></td>
                  <td className="py-2 pr-3"><span className={`inline-flex rounded-full px-2 py-0.5 font-medium ${statusClass(workpaper.status)}`}>{workpaper.status}</span></td>
                  <td className="py-2 pr-3 text-right">{formatAmount(workpaper.calculated_total)}</td>
                  <td className="py-2 pr-3 text-right">{formatAmount(workpaper.recognized_total)}</td>
                  <td className="py-2 pr-3 text-right">{formatAmount(workpaper.omc_remittable_total)}</td>
                  <td className="py-2 pr-3 max-w-[280px]">{(workpaper.missing_info ?? []).join(" ") || "—"}</td>
                  <td className="py-2 space-x-2 whitespace-nowrap">
                    <button className={secondaryButtonClass} type="button" onClick={() => selectWorkpaper(workpaper)}>Open</button>
                    {workpaper.status === "draft" && <button className={buttonClass} disabled={busy} type="button" onClick={() => action("submit_workpaper", { workpaper_id: workpaper.id }, "Workpaper submitted for review.")}>Submit</button>}
                    {workpaper.status === "pending_review" && <button className={buttonClass} disabled={busy} type="button" onClick={() => action("approve_workpaper", { workpaper_id: workpaper.id }, "Workpaper approved.")}>Approve</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {selected && (
        <>
          <section className={cardClass}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Component reconciliation — {selected.period_start_date} → {selected.period_end_date}</h2>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Calculated amounts, recognised liabilities and variances. Superseded batches are retained in history but excluded from current totals.</p>
            <div className="mt-4 overflow-x-auto">
              <table className="min-w-full text-left text-xs">
                <thead className="text-gray-500 dark:text-gray-400">
                  <tr>
                    <th className="py-2 pr-3">Component / product</th><th className="py-2 pr-3">Quantity</th>
                    <th className="py-2 pr-3">Rule</th><th className="py-2 pr-3">Rate</th>
                    <th className="py-2 pr-3 text-right">Calculated</th><th className="py-2 pr-3 text-right">Recognised</th>
                    <th className="py-2 pr-3 text-right">Variance</th><th className="py-2 pr-3">Liability / treatment</th>
                    <th className="py-2 pr-3">Source / journal trace</th><th className="py-2">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {selected.lines.map((line) => (
                    <tr key={`${line.component_id}-${line.product_id}-${line.treatment}-${line.rule_id}`} className="border-t border-gray-100 dark:border-gray-700 align-top">
                      <td className="py-2 pr-3">{line.component_code}{line.product_code ? ` / ${line.product_code}` : ""}<div className="text-gray-400">{line.component_name}</div></td>
                      <td className="py-2 pr-3">{line.quantity} {line.unit ?? ""}</td>
                      <td className="py-2 pr-3">v{line.rule_version ?? "—"}<div className="text-gray-400">{line.rule_effective_start_date ?? "—"} → {line.rule_effective_end_date ?? "—"}</div></td>
                      <td className="py-2 pr-3">{line.rate_percent != null ? `${line.rate_percent}%` : line.fixed_amount != null ? line.fixed_amount : "—"}</td>
                      <td className="py-2 pr-3 text-right">{formatAmount(line.calculated_amount)}</td>
                      <td className="py-2 pr-3 text-right">{formatAmount(line.recognized_liability)}</td>
                      <td className="py-2 pr-3 text-right">{formatAmount(line.variance)}</td>
                      <td className="py-2 pr-3">{line.treatment}<div className="text-gray-400">{line.remitting_party ?? "—"} → {line.payee_authority ?? "—"}</div></td>
                      <td className="py-2 pr-3">
                        <div className="text-gray-400">{line.batch_refs.map((ref) => ref.external_batch_id).join(", ") || "—"}</div>
                        <div className="text-gray-400">{line.journal_refs.map((ref) => ref.journal_entry_id.slice(0, 8)).join(", ") || "—"}</div>
                        {line.source_reference && <div className="text-gray-400">{line.source_reference}</div>}
                      </td>
                      <td className="py-2">{line.status}{line.issues.length > 0 && <div className="mt-1 max-w-[240px] text-rose-700 dark:text-rose-300">{line.issues.join(" ")}</div>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className={cardClass}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Filing &amp; payment tracking</h2>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Filing and payment are separate states. Recording an acknowledgement never changes the ledger; link an existing payment journal instead of recording a duplicate.</p>
            <div className="mt-4 overflow-x-auto">
              <table className="min-w-full text-left text-xs">
                <thead className="text-gray-500 dark:text-gray-400">
                  <tr><th className="py-2 pr-3">Component</th><th className="py-2 pr-3">Due date</th><th className="py-2 pr-3">Filing</th><th className="py-2 pr-3 text-right">Filed</th><th className="py-2 pr-3 text-right">Evidence paid</th><th className="py-2 pr-3 text-right">Linked payment</th><th className="py-2 pr-3 text-right">Outstanding</th><th className="py-2 pr-3">Payment</th><th className="py-2">Actions</th></tr>
                </thead>
                <tbody>
                  {selected.components.map((component) => (
                    <tr key={component.component_id} className="border-t border-gray-100 dark:border-gray-700">
                      <td className="py-2 pr-3">{component.component_code}<div className="text-gray-400">{component.component_name}</div></td>
                      <td className="py-2 pr-3">{component.due_date ?? "—"}</td>
                      <td className="py-2 pr-3">{component.filing_status}{component.filing_reference && <div className="text-gray-400">{component.filing_reference}</div>}</td>
                      <td className="py-2 pr-3 text-right">{formatAmount(component.filed_amount)}</td>
                      <td className="py-2 pr-3 text-right">{formatAmount(component.paid_amount)}</td>
                      <td className="py-2 pr-3 text-right">{formatAmount(component.linked_paid_amount)}</td>
                      <td className="py-2 pr-3 text-right">{formatAmount(component.outstanding)}</td>
                      <td className="py-2 pr-3">{component.payment_status}{component.linked_paid_amount !== "0.00" && <div className="text-gray-400">{component.payment_reconciled ? "bank reconciled" : "journal linked, not bank reconciled"}</div>}</td>
                      <td className="py-2 space-x-2 whitespace-nowrap">
                        {component.filing_id ? (
                          <>
                            <button className={secondaryButtonClass} type="button" disabled={busy} onClick={() => {
                              setFilingMode("amend")
                              setFilingForm({
                                ...filingForm,
                                workpaper_id: selected.id,
                                component_id: component.component_id,
                                filed_amount: formatAmount(component.filed_amount),
                                filing_id: component.filing_id ?? "",
                                acknowledgement_reference: component.filing_reference ?? "",
                              })
                            }}>Amend</button>
                            <button className={secondaryButtonClass} type="button" disabled={busy} onClick={() => {
                              if (!filingForm.evidence_reference.trim()) {
                                setError("Enter an evidence reference in the filing form before marking the filing for amendment.")
                                return
                              }
                              void action("mark_amendment_required", {
                                filing_id: component.filing_id,
                                evidence_reference: filingForm.evidence_reference,
                                notes: filingForm.notes || "Amendment required",
                              }, "Filing marked for amendment.")
                            }}>Amend required</button>
                          </>
                        ) : (
                          <button className={secondaryButtonClass} type="button" disabled={busy} onClick={() => {
                            setFilingMode("record")
                            setFilingForm({
                              ...filingForm,
                              workpaper_id: selected.id,
                              component_id: component.component_id,
                              filed_amount: formatAmount(component.recognized_liability),
                              filing_id: "",
                            })
                          }}>Record filing</button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div><label className={labelClass}>Component</label>
                <select className={inputClass} value={filingForm.component_id} onChange={(e) => setFilingForm({ ...filingForm, component_id: e.target.value })}>
                  <option value="">Select</option>
                  {selected.components.map((component) => <option key={component.component_id} value={component.component_id}>{component.component_code}</option>)}
                </select>
              </div>
              <div><label className={labelClass}>Filed amount</label><input className={inputClass} inputMode="decimal" value={filingForm.filed_amount} onChange={(e) => setFilingForm({ ...filingForm, filed_amount: e.target.value })} /></div>
              <div><label className={labelClass}>Filing date</label><input type="date" className={inputClass} value={filingForm.filing_date} onChange={(e) => setFilingForm({ ...filingForm, filing_date: e.target.value })} /></div>
              <div><label className={labelClass}>Filing authority</label><input className={inputClass} value={filingForm.filing_authority} onChange={(e) => setFilingForm({ ...filingForm, filing_authority: e.target.value })} /></div>
              <div><label className={labelClass}>Acknowledgement reference</label><input className={inputClass} value={filingForm.acknowledgement_reference} onChange={(e) => setFilingForm({ ...filingForm, acknowledgement_reference: e.target.value })} /></div>
              <div><label className={labelClass}>Evidence reference</label><input className={inputClass} value={filingForm.evidence_reference} onChange={(e) => setFilingForm({ ...filingForm, evidence_reference: e.target.value })} /></div>
              <div className="sm:col-span-2"><label className={labelClass}>Notes</label><input className={inputClass} value={filingForm.notes} onChange={(e) => setFilingForm({ ...filingForm, notes: e.target.value })} /></div>
              <div className="lg:col-span-4">
                <button className={buttonClass} disabled={busy} type="button" onClick={() => action(
                  filingMode === "amend" ? "amend_filing" : "record_filing",
                  filingMode === "amend"
                    ? { filing_id: filingForm.filing_id, filed_amount: filingForm.filed_amount, filing_date: filingForm.filing_date, acknowledgement_reference: filingForm.acknowledgement_reference, filing_authority: filingForm.filing_authority, evidence_reference: filingForm.evidence_reference, notes: filingForm.notes }
                    : { workpaper_id: selected.id, component_id: filingForm.component_id, filed_amount: filingForm.filed_amount, filing_date: filingForm.filing_date, acknowledgement_reference: filingForm.acknowledgement_reference, filing_authority: filingForm.filing_authority, evidence_reference: filingForm.evidence_reference, notes: filingForm.notes },
                  filingMode === "amend" ? "Filing amendment recorded." : "Filing evidence recorded."
                )}>
                  {filingMode === "amend" ? "Save amendment" : "Record filing evidence"}
                </button>
              </div>
            </div>

            <h3 className="mt-6 text-xs font-semibold uppercase text-gray-500 dark:text-gray-400">Payment / credit evidence</h3>
            <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div><label className={labelClass}>Component</label>
                <select className={inputClass} value={paymentForm.component_id} onChange={(e) => setPaymentForm({ ...paymentForm, component_id: e.target.value })}>
                  <option value="">Select</option>
                  {selected.components.map((component) => <option key={component.component_id} value={component.component_id}>{component.component_code}</option>)}
                </select>
              </div>
              <div><label className={labelClass}>Type</label><select className={inputClass} value={paymentForm.entry_type} onChange={(e) => setPaymentForm({ ...paymentForm, entry_type: e.target.value })}><option value="payment">Payment</option><option value="credit">Credit</option><option value="adjustment">Adjustment</option></select></div>
              <div><label className={labelClass}>Amount (signed for adjustment)</label><input className={inputClass} value={paymentForm.amount} onChange={(e) => setPaymentForm({ ...paymentForm, amount: e.target.value })} /></div>
              <div><label className={labelClass}>Payment date</label><input type="date" className={inputClass} value={paymentForm.payment_date} onChange={(e) => setPaymentForm({ ...paymentForm, payment_date: e.target.value })} /></div>
              <div><label className={labelClass}>Reference</label><input className={inputClass} value={paymentForm.reference} onChange={(e) => setPaymentForm({ ...paymentForm, reference: e.target.value })} /></div>
              <div><label className={labelClass}>Evidence reference</label><input className={inputClass} value={paymentForm.evidence_reference} onChange={(e) => setPaymentForm({ ...paymentForm, evidence_reference: e.target.value })} /></div>
              <div><label className={labelClass}>Existing journal ID (optional)</label><input className={inputClass} value={paymentForm.journal_entry_id} onChange={(e) => setPaymentForm({ ...paymentForm, journal_entry_id: e.target.value })} /></div>
              <div className="flex items-end"><button className={buttonClass} disabled={busy} type="button" onClick={() => action("record_payment", {
                workpaper_id: selected.id,
                filing_id: paymentForm.filing_id || null,
                component_id: paymentForm.component_id,
                entry_type: paymentForm.entry_type,
                amount: paymentForm.amount,
                payment_date: paymentForm.payment_date,
                reference: paymentForm.reference,
                evidence_reference: paymentForm.evidence_reference,
                journal_entry_id: paymentForm.journal_entry_id || null,
              }, "Payment/credit evidence recorded.")}>Record payment evidence</button></div>
            </div>

            <div className="mt-4 overflow-x-auto">
              <table className="min-w-full text-left text-xs">
                <thead><tr><th className="py-1 pr-2">Date</th><th className="py-1 pr-2">Component</th><th className="py-1 pr-2">Type</th><th className="py-1 pr-2 text-right">Amount</th><th className="py-1 pr-2">Reference</th><th className="py-1 pr-2">Journal</th><th className="py-1">Evidence</th></tr></thead>
                <tbody>
                  {dataset.payments.filter((payment) => payment.period_start_date === selected.period_start_date && payment.period_end_date === selected.period_end_date).map((payment) => (
                    <tr key={payment.id} className="border-t border-gray-100 dark:border-gray-700">
                      <td className="py-1 pr-2">{payment.payment_date}</td>
                      <td className="py-1 pr-2">{dataset.components.find((component) => component.id === payment.component_id)?.code ?? payment.component_id.slice(0, 8)}</td>
                      <td className="py-1 pr-2">{payment.entry_type}</td>
                      <td className="py-1 pr-2 text-right">{formatAmount(payment.amount)}</td>
                      <td className="py-1 pr-2">{payment.reference}</td>
                      <td className="py-1 pr-2">{payment.journal_entry_id ? payment.journal_entry_id.slice(0, 8) : "—"}</td>
                      <td className="py-1">{payment.evidence_reference}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}

      <section className={cardClass}>
        <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Approved obligation configuration</h2>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Frequency, return type, authority, responsible entity, due-date rule and required documents come from approved configuration with an official source. A return is labelled internal unless the official format is verified.</p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div><label className={labelClass}>Component</label>
            <select className={inputClass} value={configForm.component_id} onChange={(e) => setConfigForm({ ...configForm, component_id: e.target.value })}>
              {dataset.components.map((component) => <option key={component.id} value={component.id}>{component.code} — {component.name}</option>)}
            </select>
          </div>
          <div><label className={labelClass}>Frequency</label><select className={inputClass} value={configForm.reporting_frequency} onChange={(e) => setConfigForm({ ...configForm, reporting_frequency: e.target.value })}><option value="">Select</option><option value="monthly">Monthly</option><option value="quarterly">Quarterly</option><option value="annual">Annual</option></select></div>
          <div><label className={labelClass}>Return type</label><select className={inputClass} value={configForm.return_type} onChange={(e) => setConfigForm({ ...configForm, return_type: e.target.value })}><option value="internal_reconciliation">Internal reconciliation</option><option value="statutory_return">Verified statutory return</option></select></div>
          <div><label className={labelClass}>Filing authority</label><input className={inputClass} value={configForm.filing_authority} onChange={(e) => setConfigForm({ ...configForm, filing_authority: e.target.value })} /></div>
          <div><label className={labelClass}>Responsible entity</label><select className={inputClass} value={configForm.responsible_entity} onChange={(e) => setConfigForm({ ...configForm, responsible_entity: e.target.value })}><option value="">Select</option><option value="omc">OMC</option><option value="bidec">BIDEC</option><option value="marketer">Marketer</option><option value="dealer">Dealer</option><option value="importer">Importer</option><option value="other">Other</option></select></div>
          <div><label className={labelClass}>Due month offset</label><input className={inputClass} value={configForm.due_month_offset} onChange={(e) => setConfigForm({ ...configForm, due_month_offset: e.target.value })} /></div>
          <div><label className={labelClass}>Due day</label><input className={inputClass} value={configForm.due_day_of_month} onChange={(e) => setConfigForm({ ...configForm, due_day_of_month: e.target.value })} /></div>
          <div><label className={labelClass}>Requires filing</label><select className={inputClass} value={configForm.requires_filing} onChange={(e) => setConfigForm({ ...configForm, requires_filing: e.target.value })}><option value="">Select</option><option value="yes">Yes</option><option value="no">No</option></select></div>
          <div><label className={labelClass}>Required documents (comma-separated)</label><input className={inputClass} value={configForm.required_document_codes} onChange={(e) => setConfigForm({ ...configForm, required_document_codes: e.target.value })} /></div>
          <div className="sm:col-span-2"><label className={labelClass}>Official source reference</label><input className={inputClass} value={configForm.official_source_reference} onChange={(e) => setConfigForm({ ...configForm, official_source_reference: e.target.value })} /></div>
          <div><label className={labelClass}>Effective from</label><input type="date" className={inputClass} value={configForm.effective_start_date} onChange={(e) => setConfigForm({ ...configForm, effective_start_date: e.target.value })} /></div>
          <div><label className={labelClass}>Effective to</label><input type="date" className={inputClass} value={configForm.effective_end_date} onChange={(e) => setConfigForm({ ...configForm, effective_end_date: e.target.value })} /></div>
        </div>
        <button className={`${buttonClass} mt-4`} disabled={busy || !configForm.component_id} type="button" onClick={() => action("upsert_config", {
          ...configForm,
          requires_filing:
            configForm.requires_filing === "yes"
              ? true
              : configForm.requires_filing === "no"
                ? false
                : null,
          due_month_offset: configForm.due_month_offset === "" ? null : Number(configForm.due_month_offset),
          due_day_of_month: configForm.due_day_of_month === "" ? null : Number(configForm.due_day_of_month),
          required_document_codes: configForm.required_document_codes.split(",").map((item) => item.trim()).filter(Boolean),
        }, "Obligation configuration saved as a draft.")}>Save draft configuration</button>

        <div className="mt-4 overflow-x-auto">
          <table className="min-w-full text-left text-xs">
            <thead className="text-gray-500 dark:text-gray-400"><tr><th className="py-1 pr-2">Component</th><th className="py-1 pr-2">Frequency</th><th className="py-1 pr-2">Return</th><th className="py-1 pr-2">Entity</th><th className="py-1 pr-2">Due</th><th className="py-1 pr-2">Effective</th><th className="py-1 pr-2">Status</th><th className="py-1">Actions</th></tr></thead>
            <tbody>
              {dataset.configs.map((config) => (
                <tr key={config.id} className="border-t border-gray-100 dark:border-gray-700">
                  <td className="py-1 pr-2">{dataset.components.find((component) => component.id === config.component_id)?.code ?? config.component_id.slice(0, 8)} v{config.version}</td>
                  <td className="py-1 pr-2">{config.reporting_frequency}</td>
                  <td className="py-1 pr-2">{config.return_type}</td>
                  <td className="py-1 pr-2">{config.responsible_entity}</td>
                  <td className="py-1 pr-2">+{config.due_month_offset}m day {config.due_day_of_month}</td>
                  <td className="py-1 pr-2">{config.effective_start_date} → {config.effective_end_date}</td>
                  <td className="py-1 pr-2"><span className={`inline-flex rounded-full px-2 py-0.5 font-medium ${statusClass(config.status)}`}>{config.status}</span></td>
                  <td className="py-1">{config.status === "draft" && <button className={buttonClass} disabled={busy} type="button" onClick={() => action("approve_config", { config_id: config.id }, "Obligation configuration approved.")}>Approve</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}
