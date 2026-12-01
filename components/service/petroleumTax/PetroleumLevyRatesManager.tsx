"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type {
  LevyRateRow,
  LevyRatesCatalogue,
  LevyRateStatus,
} from "@/lib/service/petroleumTax/levyRatesView"

/**
 * Levy Rates manager (Petroleum Tax module).
 *
 * Read-only users see approved rates and superseded history from the
 * RLS-scoped server snapshot. Platform administrators additionally get the
 * draft/pending workflow and the maker/checker actions. Nothing here
 * calculates levies or posts journals.
 */

const STATUS_STYLES: Record<LevyRateStatus, string> = {
  approved: "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200",
  pending_review: "bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200",
  draft: "bg-gray-200 text-gray-700 dark:bg-gray-700 dark:text-gray-200",
  unverified: "bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-200",
  superseded: "bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300",
}

const STATUS_LABELS: Record<LevyRateStatus, string> = {
  approved: "Approved",
  pending_review: "Pending approval",
  draft: "Draft",
  unverified: "Pending confirmation",
  superseded: "Historical",
}

function today() {
  return new Date().toISOString().slice(0, 10)
}

function formatRate(row: LevyRateRow) {
  if (row.fixed_amount != null) {
    return `${row.currency_code} ${row.fixed_amount} / ${row.unit ?? "unit"}`
  }
  if (row.rate_percent != null) return `${row.rate_percent}%`
  return "—"
}

export default function PetroleumLevyRatesManager({
  businessId,
  canManage,
  initialCatalogue,
}: {
  businessId: string
  canManage: boolean
  initialCatalogue: LevyRatesCatalogue
}) {
  const [data, setData] = useState<LevyRatesCatalogue>(initialCatalogue)
  const [loading, setLoading] = useState(false)
  const loadSeq = useRef(0)
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")
  const [saving, setSaving] = useState(false)
  const [editing, setEditing] = useState<{ ruleId: string | null; applicabilityId: string | null }>({
    ruleId: null,
    applicabilityId: null,
  })
  const [form, setForm] = useState({
    productId: initialCatalogue.products[0]?.id ?? "",
    componentId: initialCatalogue.components[0]?.id ?? "",
    sourceId: initialCatalogue.sources[0]?.id ?? "",
    fixedAmount: "",
    effectiveStart: today(),
    effectiveEnd: "9999-12-31",
    applicability: "required",
    notes: "",
  })
  const [activateTarget, setActivateTarget] = useState<
    { kind: "form" } | { kind: "row"; row: LevyRateRow } | null
  >(null)
  const [activateReason, setActivateReason] = useState("")

  const load = useCallback(async () => {
    if (!canManage) return
    const seq = ++loadSeq.current
    setLoading(true)
    setError("")
    try {
      const response = await fetch(
        `/api/service/petroleum-tax/levy-rates?business_id=${encodeURIComponent(businessId)}`,
        { cache: "no-store" }
      )
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error || "Could not load levy rates.")
      if (seq === loadSeq.current) setData(body as LevyRatesCatalogue)
    } catch (err) {
      if (seq === loadSeq.current) {
        setError(err instanceof Error ? err.message : "Could not load levy rates.")
      }
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [businessId, canManage])

  useEffect(() => {
    if (canManage) void load()
  }, [canManage, load])

  const sortedRates = useMemo(
    () =>
      [...data.rates].sort((a, b) => {
        const scopeA = a.business_id === businessId ? 0 : 1
        const scopeB = b.business_id === businessId ? 0 : 1
        if (scopeA !== scopeB) return scopeA - scopeB
        if (a.product !== b.product) return String(a.product).localeCompare(String(b.product))
        if (a.component !== b.component) return String(a.component).localeCompare(String(b.component))
        return b.effective_start_date.localeCompare(a.effective_start_date)
      }),
    [businessId, data.rates]
  )

  function resetForm() {
    setEditing({ ruleId: null, applicabilityId: null })
    setForm((current) => ({
      ...current,
      fixedAmount: "",
      effectiveStart: today(),
      effectiveEnd: "9999-12-31",
      applicability: "required",
      notes: "",
    }))
  }

  function loadDraft(row: LevyRateRow) {
    setEditing({ ruleId: row.rule_id, applicabilityId: row.applicability_id })
    setForm({
      productId: row.product_id,
      componentId: row.component_id,
      sourceId: row.source_id ?? data.sources[0]?.id ?? "",
      fixedAmount: row.fixed_amount ?? "",
      effectiveStart: row.effective_start_date,
      effectiveEnd: row.effective_end_date,
      applicability: row.applicability ?? "required",
      notes: row.notes ?? "",
    })
    setMessage(`Editing ${row.product ?? "rate"} ${row.component ?? ""}.`)
  }

  async function save() {
    setSaving(true)
    setError("")
    setMessage("")
    try {
      const response = await fetch("/api/service/petroleum-tax/levy-rates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...form,
          business_id: businessId,
          product_id: form.productId,
          component_id: form.componentId,
          source_id: form.sourceId,
          fixed_amount: form.fixedAmount,
          effective_start_date: form.effectiveStart,
          effective_end_date: form.effectiveEnd,
          submit_for_review: false,
          rule_id: editing.ruleId,
          applicability_id: editing.applicabilityId,
        }),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error || "Could not save the levy rate.")
      setMessage("Draft saved.")
      resetForm()
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the levy rate.")
    } finally {
      setSaving(false)
    }
  }

  function openFormActivation() {
    setError("")
    setMessage("")
    setActivateReason("")
    setActivateTarget({ kind: "form" })
  }

  function openRowActivation(row: LevyRateRow) {
    setError("")
    setMessage("")
    setActivateReason("")
    setActivateTarget({ kind: "row", row })
  }

  async function confirmActivation() {
    if (!activateTarget) return
    const reason = activateReason.trim()
    if (reason.length < 3) {
      setError("Enter a reason of at least 3 characters before activating.")
      return
    }

    setSaving(true)
    setError("")
    setMessage("")
    try {
      const payload =
        activateTarget.kind === "row"
          ? {
              business_id: businessId,
              rule_id: activateTarget.row.rule_id,
              applicability_id: activateTarget.row.applicability_id,
              reason,
            }
          : {
              ...form,
              business_id: businessId,
              product_id: form.productId,
              component_id: form.componentId,
              source_id: form.sourceId,
              fixed_amount: form.fixedAmount,
              effective_start_date: form.effectiveStart,
              effective_end_date: form.effectiveEnd,
              rule_id: editing.ruleId,
              applicability_id: editing.applicabilityId,
              reason,
            }

      const response = await fetch("/api/service/petroleum-tax/levy-rates/activate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error || "Could not activate the rate.")
      setMessage("Levy rate activated.")
      setActivateTarget(null)
      setActivateReason("")
      resetForm()
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not activate the rate.")
    } finally {
      setSaving(false)
    }
  }

  async function reject(row: LevyRateRow) {
    if (!row.rule_id || !row.applicability_id) return
    const reason = window.prompt("Reason for rejection (optional)") ?? ""
    setSaving(true)
    setError("")
    setMessage("")
    try {
      const response = await fetch("/api/service/petroleum-tax/levy-rates/reject", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          business_id: businessId,
          rule_id: row.rule_id,
          applicability_id: row.applicability_id,
          reason,
        }),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error || "Could not reject the rate.")
      setMessage("Rate returned to draft.")
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not reject the rate.")
    } finally {
      setSaving(false)
    }
  }

  const activationSummary =
    activateTarget?.kind === "row"
      ? {
          product: activateTarget.row.product ?? "—",
          productName: activateTarget.row.product_name ?? "",
          component: activateTarget.row.component ?? "—",
          componentName: activateTarget.row.component_name ?? "",
          rate: formatRate(activateTarget.row),
          start: activateTarget.row.effective_start_date,
          end: activateTarget.row.effective_end_date,
        }
      : activateTarget?.kind === "form"
        ? {
            product:
              data.products.find((product) => product.id === form.productId)?.code ?? "—",
            productName:
              data.products.find((product) => product.id === form.productId)?.name ?? "",
            component:
              data.components.find((component) => component.id === form.componentId)?.code ??
              "—",
            componentName:
              data.components.find((component) => component.id === form.componentId)?.name ?? "",
            rate: form.fixedAmount ? `GHS ${form.fixedAmount}` : "—",
            start: form.effectiveStart,
            end: form.effectiveEnd,
          }
        : null

  return (
    <div className="space-y-6">
      {canManage && (
        <section className="rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
                Add or update a levy rate
              </h2>
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                Changes apply only to this business. Save a draft, or save and activate with a
                reason. Activation records the previous and new rate; historical versions are
                preserved.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void load()}
              disabled={loading}
              className="rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
            >
              Refresh
            </button>
          </div>

          <form
            className="mt-4 grid gap-3 rounded-lg border border-gray-200 p-4 dark:border-gray-700 sm:grid-cols-2"
            onSubmit={(event) => {
              event.preventDefault()
              void save()
            }}
          >
            <label className="text-xs font-medium text-gray-700 dark:text-gray-300">
              Product
              <select
                className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
                value={form.productId}
                onChange={(event) => setForm({ ...form, productId: event.target.value })}
                required
              >
                {data.products.map((product) => (
                  <option key={product.id} value={product.id}>
                    {product.name} ({product.code})
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs font-medium text-gray-700 dark:text-gray-300">
              Levy
              <select
                className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
                value={form.componentId}
                onChange={(event) => setForm({ ...form, componentId: event.target.value })}
                required
              >
                {data.components.map((component) => (
                  <option key={component.id} value={component.id}>
                    {component.name} ({component.code})
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs font-medium text-gray-700 dark:text-gray-300">
              Rate (GH₵ per litre/kg)
              <input
                className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
                inputMode="decimal"
                value={form.fixedAmount}
                onChange={(event) => setForm({ ...form, fixedAmount: event.target.value })}
                placeholder="0.46"
                required
              />
            </label>
            <label className="text-xs font-medium text-gray-700 dark:text-gray-300">
              Applicability
              <select
                className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
                value={form.applicability}
                onChange={(event) => setForm({ ...form, applicability: event.target.value })}
              >
                <option value="required">Applicable — required</option>
                <option value="not_applicable">Not applicable</option>
                <option value="unverified">Pending confirmation</option>
              </select>
            </label>
            <label className="text-xs font-medium text-gray-700 dark:text-gray-300">
              Effective from
              <input
                type="date"
                className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
                value={form.effectiveStart}
                onChange={(event) => setForm({ ...form, effectiveStart: event.target.value })}
                required
              />
            </label>
            <label className="text-xs font-medium text-gray-700 dark:text-gray-300">
              Effective to
              <input
                type="date"
                className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
                value={form.effectiveEnd}
                onChange={(event) => setForm({ ...form, effectiveEnd: event.target.value })}
                required
              />
            </label>
            <label className="text-xs font-medium text-gray-700 dark:text-gray-300 sm:col-span-2">
              Supporting source
              <select
                className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
                value={form.sourceId}
                onChange={(event) => setForm({ ...form, sourceId: event.target.value })}
                required
              >
                <option value="">Select a recorded official source</option>
                {data.sources.map((source) => (
                  <option key={source.id} value={source.id}>
                    {source.issuing_authority} — {source.document_title}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs font-medium text-gray-700 dark:text-gray-300 sm:col-span-2">
              Notes / reference
              <input
                className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
                value={form.notes}
                onChange={(event) => setForm({ ...form, notes: event.target.value })}
                placeholder="Optional reference or reason"
              />
            </label>
            <div className="flex flex-wrap gap-2 sm:col-span-2">
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
              >
                Save draft
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={openFormActivation}
                className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60"
              >
                Save &amp; Activate
              </button>
              {(editing.ruleId || editing.applicabilityId) && (
                <button
                  type="button"
                  onClick={resetForm}
                  className="rounded-lg px-4 py-2 text-sm font-medium text-gray-500 hover:text-gray-700 dark:text-gray-400"
                >
                  Cancel edit
                </button>
              )}
            </div>
          </form>
        </section>
      )}

      <section className="rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
        <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Configured levy rates</h2>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
          Approved business rates override the platform baseline for this business's Supplier Bills
          and Customer Invoices by transaction date. Superseded rates remain for historical
          documents. {!canManage && "Read-only: the owner, an administrator or an accountant can manage rates."}
        </p>

        {error && (
          <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-200">
            {error}
          </p>
        )}
        {message && (
          <p className="mt-3 rounded-lg bg-green-50 px-3 py-2 text-sm text-green-700 dark:bg-green-950 dark:text-green-200">
            {message}
          </p>
        )}

        {loading ? (
          <p className="mt-4 text-sm text-gray-500">Loading levy rates…</p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="min-w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-xs uppercase tracking-wide text-gray-500 dark:border-gray-700 dark:text-gray-400">
                  <th className="py-2 pr-4">Product</th>
                  <th className="py-2 pr-4">Levy</th>
                  <th className="py-2 pr-4">Scope</th>
                  <th className="py-2 pr-4">Rate</th>
                  <th className="py-2 pr-4">Effective from</th>
                  <th className="py-2 pr-4">Effective to</th>
                  <th className="py-2 pr-4">Status</th>
                  {canManage && <th className="py-2">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {sortedRates.map((row) => (
                  <tr
                    key={row.id}
                    className="border-b border-gray-100 last:border-0 dark:border-gray-700"
                  >
                    <td className="py-2 pr-4">
                      <div className="font-medium text-gray-900 dark:text-gray-100">
                        {row.product ?? "—"}
                      </div>
                      <div className="text-xs text-gray-500 dark:text-gray-400">
                        {row.product_name}
                      </div>
                    </td>
                    <td className="py-2 pr-4">
                      <div className="text-gray-900 dark:text-gray-100">{row.component ?? "—"}</div>
                      <div className="text-xs text-gray-500 dark:text-gray-400">
                        {row.component_name}
                      </div>
                    </td>
                    <td className="py-2 pr-4">
                      <span className="text-xs font-medium text-gray-700 dark:text-gray-300">
                        {row.business_id === businessId ? "This business" : "Platform baseline"}
                      </span>
                    </td>
                    <td className="py-2 pr-4 font-medium text-gray-900 dark:text-gray-100">
                      {formatRate(row)}
                    </td>
                    <td className="py-2 pr-4 text-gray-600 dark:text-gray-400">
                      {row.effective_start_date}
                    </td>
                    <td className="py-2 pr-4 text-gray-600 dark:text-gray-400">
                      {row.effective_end_date}
                    </td>
                    <td className="py-2 pr-4">
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                          STATUS_STYLES[row.status] ?? STATUS_STYLES.draft
                        }`}
                      >
                        {STATUS_LABELS[row.status] ?? row.status}
                      </span>
                      {row.notes && (
                        <div className="mt-1 max-w-xs truncate text-xs text-gray-500 dark:text-gray-400">
                          {row.notes}
                        </div>
                      )}
                    </td>
                    {canManage && (
                      <td className="py-2">
                        <div className="flex flex-wrap gap-2">
                          {(row.status === "draft" || row.status === "unverified") &&
                            row.business_id === businessId &&
                            row.rule_id &&
                            row.applicability_id && (
                              <>
                                <button
                                  type="button"
                                  className="text-xs font-medium text-blue-700 hover:underline dark:text-blue-300"
                                  onClick={() => loadDraft(row)}
                                >
                                  Edit
                                </button>
                                <button
                                  type="button"
                                  disabled={saving}
                                  className="text-xs font-medium text-green-700 hover:underline disabled:opacity-60 dark:text-green-300"
                                  onClick={() => openRowActivation(row)}
                                >
                                  Activate
                                </button>
                              </>
                            )}
                          {row.status === "pending_review" &&
                            row.business_id === businessId &&
                            row.rule_id &&
                            row.applicability_id && (
                              <>
                                <button
                                  type="button"
                                  disabled={saving}
                                  className="text-xs font-medium text-green-700 hover:underline disabled:opacity-60 dark:text-green-300"
                                  onClick={() => openRowActivation(row)}
                                >
                                  Activate
                                </button>
                                <button
                                  type="button"
                                  disabled={saving}
                                  className="text-xs font-medium text-red-700 hover:underline disabled:opacity-60 dark:text-red-300"
                                  onClick={() => void reject(row)}
                                >
                                  Reject
                                </button>
                              </>
                            )}
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
            {sortedRates.length === 0 && (
              <p className="py-3 text-sm text-gray-500">No levy rates configured.</p>
            )}
          </div>
        )}
      </section>

      <section className="rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
        <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Change history</h2>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
          Activations for this business, including the previous and new rate and the recorded reason.
        </p>
        {data.audit.length === 0 ? (
          <p className="mt-3 text-sm text-gray-500">No activations recorded yet.</p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="min-w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-xs uppercase tracking-wide text-gray-500 dark:border-gray-700 dark:text-gray-400">
                  <th className="py-2 pr-4">Date</th>
                  <th className="py-2 pr-4">Product</th>
                  <th className="py-2 pr-4">Levy</th>
                  <th className="py-2 pr-4">Previous</th>
                  <th className="py-2 pr-4">New</th>
                  <th className="py-2 pr-4">Effective</th>
                  <th className="py-2 pr-4">Reason</th>
                  <th className="py-2">User</th>
                </tr>
              </thead>
              <tbody>
                {data.audit.map((entry) => {
                  const product = data.products.find((item) => item.id === entry.product_id)
                  const component = data.components.find((item) => item.id === entry.component_id)
                  return (
                    <tr key={entry.id} className="border-b border-gray-100 last:border-0 dark:border-gray-700">
                      <td className="py-2 pr-4 text-gray-600 dark:text-gray-400">
                        {new Date(entry.performed_at).toLocaleString()}
                      </td>
                      <td className="py-2 pr-4 font-medium text-gray-900 dark:text-gray-100">
                        {product?.code ?? "—"}
                      </td>
                      <td className="py-2 pr-4 text-gray-700 dark:text-gray-300">
                        {component?.code ?? "—"}
                      </td>
                      <td className="py-2 pr-4 text-gray-600 dark:text-gray-400">
                        {entry.previous_rate != null ? `GHS ${entry.previous_rate}` : "—"}
                      </td>
                      <td className="py-2 pr-4 font-medium text-gray-900 dark:text-gray-100">
                        GHS {entry.new_rate}
                      </td>
                      <td className="py-2 pr-4 text-gray-600 dark:text-gray-400">
                        {entry.effective_start_date} → {entry.effective_end_date}
                      </td>
                      <td className="py-2 pr-4 text-gray-600 dark:text-gray-400">{entry.reason}</td>
                      <td className="py-2 text-gray-600 dark:text-gray-400">
                        {entry.performed_by_email ?? "—"}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {activateTarget && activationSummary && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="activate-rate-title"
            className="w-full max-w-lg rounded-xl border border-gray-200 bg-white p-6 shadow-xl dark:border-gray-700 dark:bg-gray-800"
          >
            <h2 id="activate-rate-title" className="text-base font-semibold text-gray-900 dark:text-white">
              Confirm &amp; Activate
            </h2>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              This immediately activates the rate for this business. The previous rate is retained
              as history.
            </p>

            <dl className="mt-4 grid gap-2 rounded-lg border border-gray-200 p-4 text-sm dark:border-gray-700">
              <div className="flex justify-between gap-4">
                <dt className="text-gray-500 dark:text-gray-400">Product</dt>
                <dd className="font-medium text-gray-900 dark:text-gray-100">
                  {activationSummary.product}
                  {activationSummary.productName ? ` — ${activationSummary.productName}` : ""}
                </dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-gray-500 dark:text-gray-400">Levy</dt>
                <dd className="font-medium text-gray-900 dark:text-gray-100">
                  {activationSummary.component}
                  {activationSummary.componentName ? ` — ${activationSummary.componentName}` : ""}
                </dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-gray-500 dark:text-gray-400">Rate</dt>
                <dd className="font-medium text-gray-900 dark:text-gray-100">
                  {activationSummary.rate}
                </dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-gray-500 dark:text-gray-400">Effective</dt>
                <dd className="font-medium text-gray-900 dark:text-gray-100">
                  {activationSummary.start} → {activationSummary.end}
                </dd>
              </div>
            </dl>

            <label className="mt-4 block text-xs font-medium text-gray-700 dark:text-gray-300">
              Reason for change (required)
              <textarea
                className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
                rows={3}
                value={activateReason}
                onChange={(event) => setActivateReason(event.target.value)}
                placeholder="Explain why this rate is changing"
              />
            </label>

            {error && (
              <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-200">
                {error}
              </p>
            )}

            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={() => {
                  setActivateTarget(null)
                  setActivateReason("")
                }}
                className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={saving || activateReason.trim().length < 3}
                onClick={() => void confirmActivation()}
                className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60"
              >
                Confirm &amp; Activate
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
