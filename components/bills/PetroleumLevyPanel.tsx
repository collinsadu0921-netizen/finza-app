"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import {
  isPetroleumLevyResolvedClient,
  petroleumStatusClass,
  petroleumStatusLabel,
} from "./petroleumLevyDisplay"

export { isPetroleumLevyResolvedClient } from "./petroleumLevyDisplay"

export type PetroleumProductOption = {
  id: string
  code: string
  name: string
  unit: string
  omc_product_code?: string | null
}

export type PetroleumLineValue = {
  product_id: string | null
  treatment: "included" | "separate"
  supplier_amounts: Record<string, string>
}

export type PetroleumLevyComponentView = {
  component_code: string
  component_name: string
  fixed_amount: string | null
  rate_percent: string | null
  basis_unit: string | null
  calculated_amount: string | null
  supplier_reported_amount: string | null
  difference: string | null
  status: string
  issues: string[]
}

export type PetroleumLevyPreview = {
  status: string
  components: PetroleumLevyComponentView[]
  calculated_total: string | null
  supplier_reported_total: string | null
  difference_total: string | null
  payable_levy_total: string | null
  supplier_amounts_complete: boolean
  issues: string[]
  /** Tenant-approved treatment resolved for this product/date, when available. */
  vat_treatment?: string | null
}

export default function PetroleumLevyPanel({
  businessId,
  products,
  transactionDate,
  quantity,
  lineTotal,
  value,
  currencySymbol,
  onChange,
  onPreview,
}: {
  businessId: string
  products: PetroleumProductOption[]
  transactionDate: string
  quantity: number
  lineTotal: number
  value: PetroleumLineValue
  currencySymbol: string
  onChange: (next: PetroleumLineValue, product?: PetroleumProductOption) => void
  onPreview?: (preview: PetroleumLevyPreview | null) => void
}) {
  const [preview, setPreview] = useState<PetroleumLevyPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const requestId = useRef(0)

  const supplierKey = useMemo(
    () => JSON.stringify(value.supplier_amounts ?? {}),
    [value.supplier_amounts]
  )

  useEffect(() => {
    onPreview?.(preview)
  }, [preview, onPreview])

  useEffect(() => {
    if (!value.product_id || !businessId) {
      setPreview(null)
      setError("")
      setLoading(false)
      return
    }
    if (!(quantity > 0) || !transactionDate) {
      setPreview(null)
      setLoading(false)
      return
    }

    const id = ++requestId.current
    const timer = setTimeout(async () => {
      setLoading(true)
      setError("")
      try {
        const supplierAmounts = Object.entries(value.supplier_amounts ?? {})
          .filter(([, amount]) => String(amount).trim() !== "")
          .map(([component_code, amount]) => ({ component_code, amount }))
        const response = await fetch("/api/bills/petroleum-levies", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            business_id: businessId,
            product_id: value.product_id,
            quantity,
            transaction_date: transactionDate,
            treatment: value.treatment,
            line_total: lineTotal,
            supplier_amounts: supplierAmounts,
          }),
        })
        const data = await response.json().catch(() => ({}))
        if (id !== requestId.current) return
        if (!response.ok) {
          setPreview(null)
          setError(data.error || "Could not calculate petroleum levies.")
          return
        }
        setPreview(
          data.petroleum
            ? {
                ...data.petroleum,
                vat_treatment: data.vat?.treatment ?? null,
              }
            : null
        )
      } catch {
        if (id === requestId.current) {
          setPreview(null)
          setError("Could not calculate petroleum levies.")
        }
      } finally {
        if (id === requestId.current) setLoading(false)
      }
    }, 450)

    return () => clearTimeout(timer)
    // supplierKey intentionally tracks supplier amount edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [businessId, value.product_id, value.treatment, quantity, transactionDate, lineTotal, supplierKey])

  if (products.length === 0) return null

  const selected = products.find((product) => product.id === value.product_id) ?? null
  const status = preview?.status ?? null

  return (
    <div className="mt-3 rounded-lg border border-indigo-100 bg-indigo-50/50 p-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-[220px] flex-1">
          <label className="block text-xs font-semibold text-slate-600 mb-1">
            Petroleum product (optional)
          </label>
          <select
            value={value.product_id ?? ""}
            onChange={(event) => {
              const product = products.find((entry) => entry.id === event.target.value) ?? null
              onChange(
                {
                  product_id: product?.id ?? null,
                  treatment: value.treatment,
                  supplier_amounts: {},
                },
                product ?? undefined
              )
              setPreview(null)
            }}
            className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
          >
            <option value="">— none (ordinary bill line) —</option>
            {products.map((product) => (
              <option key={product.id} value={product.id}>
                {product.code} — {product.name} ({product.unit})
              </option>
            ))}
          </select>
        </div>

        {selected && (
          <>
            <div className="min-w-[190px]">
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                Levy treatment
              </label>
              <select
                value={value.treatment}
                onChange={(event) =>
                  onChange({
                    ...value,
                    treatment: event.target.value === "separate" ? "separate" : "included",
                  })
                }
                className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
              >
                <option value="included">Included in supplier price</option>
                <option value="separate">Separately charged by supplier</option>
              </select>
            </div>
            <div className="pb-2 text-xs text-slate-500">
              Unit: <span className="font-medium text-slate-700">{selected.unit}</span>
            </div>
          </>
        )}
      </div>

      {selected && (
        <p className="mt-2 text-xs text-slate-500">
          Enter the supplier&apos;s all-in line amount above. Finza calculates the statutory
          levies for reconciliation and never adds them to the bill total a second time.
        </p>
      )}

      {loading && <p className="mt-2 text-xs text-slate-500">Calculating levies…</p>}
      {error && <p className="mt-2 text-xs text-red-600">{error}</p>}

      {preview && !loading && !error && (
        <div className="mt-3 overflow-x-auto">
          <div className="mb-2 flex items-center gap-2">
            <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${petroleumStatusClass(status)}`}>
              {petroleumStatusLabel(status)}
            </span>
            {preview.calculated_total != null && (
              <span className="text-xs text-slate-600">
                Calculated levies: <span className="font-semibold">{currencySymbol}{preview.calculated_total}</span>
              </span>
            )}
            {preview.supplier_reported_total != null && (
              <span className="text-xs text-slate-600">
                Supplier: {currencySymbol}{preview.supplier_reported_total}
              </span>
            )}
            {preview.difference_total != null && preview.difference_total !== "0.00" && (
              <span className="text-xs font-medium text-amber-700">
                Difference: {currencySymbol}{preview.difference_total}
              </span>
            )}
            {preview.payable_levy_total != null && (
              <span className="text-xs font-medium text-indigo-700">
                Added to bill: {currencySymbol}{preview.payable_levy_total}
              </span>
            )}
          </div>

          {value.treatment === "separate" && preview.supplier_amounts_complete === false && (
            <p className="mb-2 rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] text-amber-800">
              Supplier-reported amounts are required for every levy before this bill can be
              opened or posted. Expected amounts are shown for reconciliation only.
            </p>
          )}

          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-slate-500">
                <th className="pb-1 pr-2 font-medium">Levy</th>
                <th className="pb-1 pr-2 font-medium">Rate</th>
                <th className="pb-1 pr-2 text-right font-medium">Calculated</th>
                <th className="pb-1 pr-2 text-right font-medium">Supplier</th>
                <th className="pb-1 pr-2 text-right font-medium">Difference</th>
                <th className="pb-1 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {preview.components.map((component) => {
                const rate =
                  component.fixed_amount != null
                    ? `${currencySymbol}${component.fixed_amount}${component.basis_unit ? ` / ${component.basis_unit}` : ""}`
                    : component.rate_percent != null
                      ? `${component.rate_percent}%`
                      : "—"
                return (
                  <tr key={component.component_code} className="border-t border-indigo-100 align-top">
                    <td className="py-1.5 pr-2">
                      <div className="font-medium text-slate-700">{component.component_code}</div>
                      <div className="text-[11px] text-slate-500">{component.component_name}</div>
                    </td>
                    <td className="py-1.5 pr-2 text-slate-600">{rate}</td>
                    <td className="py-1.5 pr-2 text-right tabular-nums text-slate-700">
                      {component.calculated_amount != null
                        ? `${currencySymbol}${component.calculated_amount}`
                        : "—"}
                    </td>
                    <td className="py-1.5 pr-2 text-right">
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={value.supplier_amounts[component.component_code] ?? ""}
                        onChange={(event) =>
                          onChange({
                            ...value,
                            supplier_amounts: {
                              ...value.supplier_amounts,
                              [component.component_code]: event.target.value,
                            },
                          })
                        }
                        placeholder="—"
                        className="w-24 rounded border border-slate-200 px-2 py-1 text-right text-xs tabular-nums"
                      />
                    </td>
                    <td className="py-1.5 pr-2 text-right tabular-nums text-slate-700">
                      {component.difference != null ? `${currencySymbol}${component.difference}` : "—"}
                    </td>
                    <td className="py-1.5">
                      <span className={`inline-flex rounded-full border px-1.5 py-0.5 text-[11px] ${petroleumStatusClass(component.status)}`}>
                        {petroleumStatusLabel(component.status)}
                      </span>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>

          {preview.issues.length > 0 && (
            <ul className="mt-2 space-y-0.5 text-[11px] text-amber-800">
              {preview.issues.slice(0, 6).map((issue, index) => (
                <li key={index}>• {issue}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
