"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import {
  petroleumStatusClass,
  petroleumStatusLabel,
} from "@/components/bills/petroleumLevyDisplay"

export type InvoicePetroleumPreview = {
  status: string
  product_code?: string
  product_name?: string
  unit?: string
  quantity?: string
  components?: Array<{
    component_code: string
    component_name?: string
    fixed_amount?: string | null
    rate_percent?: string | null
    basis_unit?: string | null
    calculated_amount?: string | null
    status?: string
  }>
  calculated_total?: string | null
  issues?: string[]
  vat_treatment?: "standard" | "zero_rated" | "exempt" | "out_of_scope" | null
}

/**
 * Informational petroleum levy disclosure for one invoice line.
 * Levies are included in the selling price and are never added to the total.
 */
export default function PetroleumInvoiceLine({
  businessId,
  productId,
  quantity,
  transactionDate,
  lineTotal,
  currencySymbol,
  onPreview,
}: {
  businessId: string
  productId: string
  quantity: number
  transactionDate: string
  lineTotal: number
  currencySymbol: string
  onPreview?: (preview: InvoicePetroleumPreview | null) => void
}) {
  const [preview, setPreview] = useState<InvoicePetroleumPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const requestId = useRef(0)
  const hasEmittedPreview = useRef(false)

  useEffect(() => {
    // Ignore the initial null preview so an already-saved draft keeps its
    // stored VAT treatment instead of briefly flipping petroleum lines to
    // taxable before the first preview response arrives.
    if (preview === null && !hasEmittedPreview.current) return
    hasEmittedPreview.current = true
    onPreview?.(preview)
  }, [preview, onPreview])

  useEffect(() => {
    if (!businessId || !productId || !(quantity > 0) || !transactionDate) {
      setPreview(null)
      setLoading(false)
      return
    }
    const id = ++requestId.current
    const timer = setTimeout(async () => {
      setLoading(true)
      setError("")
      try {
        const response = await fetch("/api/invoices/petroleum-levies", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            business_id: businessId,
            product_id: productId,
            quantity,
            transaction_date: transactionDate,
            line_total: lineTotal,
            treatment: "included",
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
            ? { ...data.petroleum, vat_treatment: data.vat_treatment ?? null }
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
  }, [businessId, productId, quantity, transactionDate, lineTotal])

  const components = useMemo(() => preview?.components ?? [], [preview])

  if (loading) {
    return <p className="text-xs text-slate-500">Calculating petroleum levies…</p>
  }
  if (error) {
    return <p className="text-xs text-red-600">{error}</p>
  }
  if (!preview) return null

  return (
    <div className="rounded-lg border border-blue-100 bg-blue-50/40 p-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-semibold text-slate-800">
          {preview.product_code || productId}
        </span>
        <span className="text-slate-500">
          {preview.quantity ?? quantity} {preview.unit ?? ""}
        </span>
        <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700">
          Included in price
        </span>
        <span
          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${petroleumStatusClass(
            preview.status
          )}`}
        >
          {petroleumStatusLabel(preview.status)}
        </span>
      </div>

      {components.length > 0 ? (
        <table className="mt-2 w-full text-xs">
          <thead>
            <tr className="text-left text-slate-500">
              <th className="py-1 pr-2 font-medium">Levy</th>
              <th className="py-1 pr-2 text-right font-medium">Rate</th>
              <th className="py-1 text-right font-medium">Amount</th>
            </tr>
          </thead>
          <tbody>
            {components.map((component) => {
              const rate =
                component.fixed_amount != null
                  ? `${currencySymbol}${component.fixed_amount}${component.basis_unit ? ` / ${component.basis_unit}` : ""}`
                  : component.rate_percent != null
                    ? `${component.rate_percent}%`
                    : "—"
              return (
                <tr key={component.component_code} className="border-t border-blue-100">
                  <td className="py-1 pr-2 text-slate-700">
                    {component.component_name || component.component_code}
                  </td>
                  <td className="py-1 pr-2 text-right tabular-nums text-slate-600">{rate}</td>
                  <td className="py-1 text-right tabular-nums text-slate-700">
                    {component.calculated_amount != null
                      ? `${currencySymbol}${component.calculated_amount}`
                      : "—"}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      ) : (
        <p className="mt-1 text-xs text-slate-500">
          No levy component applies under the approved configuration.
        </p>
      )}

      <p className="mt-2 text-[11px] text-slate-500">
        These levies are already included in the selling price and are not added to the
        invoice total.
      </p>
      {(preview.issues?.length ?? 0) > 0 && (
        <ul className="mt-1 space-y-0.5 text-[11px] text-amber-800">
          {preview.issues!.slice(0, 5).map((issue, index) => (
            <li key={index}>• {issue}</li>
          ))}
        </ul>
      )}
    </div>
  )
}
