"use client"

import { useMemo, useState } from "react"
import Link from "next/link"

type MovementRow = {
  id: string
  source_system: string
  external_movement_id: string
  external_version: number
  movement_type: string
  omc_product_code: string
  quantity: string
  unit: string
  business_date: string
  status: string
  match_status_reason: string | null
  matched_inventory_receipt_id: string | null
  matched_bill_id: string | null
  matched_bill_item_id: string | null
  supplier_bill_number: string | null
  sales_batch_reference: string | null
  received_at: string
  product_name: string | null
}

type RejectionRow = {
  id: string
  source_system: string
  external_movement_id: string | null
  external_version: number | null
  business_date: string | null
  errors: Array<{ code?: string; message?: string }>
  received_at: string
}

type ReceiptPosition = {
  billed_quantity: string
  received_quantity: string
  remaining_quantity: string
  active_receipt_count: number
}

type Props = {
  businessId: string
  movements: MovementRow[]
  billNumberById: Record<string, string>
  positions: Record<string, ReceiptPosition>
  rejections: RejectionRow[]
}

function quantity(value: string | number): string {
  return Number(value).toLocaleString("en-GB", { maximumFractionDigits: 6 })
}

function statusClass(status: string): string {
  if (status === "matched" || status === "recorded") {
    return "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200"
  }
  if (status === "unmatched") {
    return "bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200"
  }
  if (status === "reversed" || status === "superseded") {
    return "bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300"
  }
  if (status === "rejected") {
    return "bg-rose-100 text-rose-800 dark:bg-rose-900/50 dark:text-rose-200"
  }
  return "bg-sky-100 text-sky-800 dark:bg-sky-900/50 dark:text-sky-200"
}

function typeLabel(type: string): string {
  return type.charAt(0).toUpperCase() + type.slice(1)
}

export default function PetroleumFuelMovementsScreen({
  businessId,
  movements,
  billNumberById,
  positions,
  rejections,
}: Props) {
  const [statusFilter, setStatusFilter] = useState("all")
  const [typeFilter, setTypeFilter] = useState("all")

  const filtered = useMemo(
    () =>
      movements.filter(
        (movement) =>
          (statusFilter === "all" || movement.status === statusFilter) &&
          (typeFilter === "all" || movement.movement_type === typeFilter)
      ),
    [movements, statusFilter, typeFilter]
  )

  const counts = useMemo(() => {
    const result: Record<string, number> = {
      total: movements.length,
      matched: 0,
      unmatched: 0,
      recorded: 0,
      reversed: 0,
      superseded: 0,
    }
    for (const movement of movements) {
      result[movement.status] = (result[movement.status] ?? 0) + 1
    }
    return result
  }, [movements])

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-sky-200 bg-sky-50 p-4 text-sm text-sky-900 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-200">
        <p className="font-semibold">Operational evidence only</p>
        <p className="mt-1">
          These are approved external fuel movements. Multiple approved receipts can cumulatively
          match one Stage 01 petroleum inventory receipt (one Supplier Bill line). Sales, returns,
          adjustments, reversals and corrections are recorded as evidence only. This screen does
          not post journals, create invoices, release inventory value or calculate COGS.
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <div className="rounded-xl border border-gray-200 bg-white p-4 shadow dark:border-gray-700 dark:bg-gray-800">
          <p className="text-xs text-gray-500 dark:text-gray-400">Movements</p>
          <p className="text-lg font-semibold">{counts.total}</p>
        </div>
        <div className="rounded-xl border border-gray-200 bg-white p-4 shadow dark:border-gray-700 dark:bg-gray-800">
          <p className="text-xs text-gray-500 dark:text-gray-400">Matched receipts</p>
          <p className="text-lg font-semibold">{counts.matched ?? 0}</p>
        </div>
        <div className="rounded-xl border border-gray-200 bg-white p-4 shadow dark:border-gray-700 dark:bg-gray-800">
          <p className="text-xs text-gray-500 dark:text-gray-400">Unmatched</p>
          <p className="text-lg font-semibold">{counts.unmatched ?? 0}</p>
        </div>
        <div className="rounded-xl border border-gray-200 bg-white p-4 shadow dark:border-gray-700 dark:bg-gray-800">
          <p className="text-xs text-gray-500 dark:text-gray-400">Recorded evidence</p>
          <p className="text-lg font-semibold">{counts.recorded ?? 0}</p>
        </div>
        <div className="rounded-xl border border-gray-200 bg-white p-4 shadow dark:border-gray-700 dark:bg-gray-800">
          <p className="text-xs text-gray-500 dark:text-gray-400">Reversed / superseded</p>
          <p className="text-lg font-semibold">
            {(counts.reversed ?? 0) + (counts.superseded ?? 0)}
          </p>
        </div>
      </div>

      <section className="rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
              External fuel movements
            </h2>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              Matching uses the supplier bill number + petroleum product and accumulates approved
              receipts against the Supplier Bill line quantity. Product names, amounts and dates
              alone never create a match.
            </p>
          </div>
          <div className="flex gap-2">
            <select
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value)}
              className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-xs dark:border-gray-600 dark:bg-gray-900 dark:text-white"
            >
              <option value="all">All statuses</option>
              <option value="matched">Matched</option>
              <option value="unmatched">Unmatched</option>
              <option value="recorded">Recorded</option>
              <option value="reversed">Reversed</option>
              <option value="superseded">Superseded</option>
            </select>
            <select
              value={typeFilter}
              onChange={(event) => setTypeFilter(event.target.value)}
              className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-xs dark:border-gray-600 dark:bg-gray-900 dark:text-white"
            >
              <option value="all">All types</option>
              <option value="receipt">Receipt</option>
              <option value="sale">Sale</option>
              <option value="return">Return</option>
              <option value="adjustment">Adjustment</option>
              <option value="reversal">Reversal</option>
              <option value="correction">Correction</option>
            </select>
          </div>
        </div>

        <div className="mt-4 overflow-x-auto">
          <table className="min-w-full text-left text-xs">
            <thead className="text-gray-500 dark:text-gray-400">
              <tr>
                <th className="py-2 pr-3">Received</th>
                <th className="py-2 pr-3">Source / external ID</th>
                <th className="py-2 pr-3">Type</th>
                <th className="py-2 pr-3">Product</th>
                <th className="py-2 pr-3 text-right">Quantity</th>
                <th className="py-2 pr-3">Billed / received / remaining</th>
                <th className="py-2 pr-3">Business date</th>
                <th className="py-2 pr-3">Status</th>
                <th className="py-2 pr-3">Match / reason</th>
                <th className="py-2">Financial link</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={10} className="py-6 text-center text-gray-500">
                    No fuel movements match the selected filters.
                  </td>
                </tr>
              )}
              {filtered.map((movement) => (
                <tr
                  key={movement.id}
                  className="border-t border-gray-100 align-top dark:border-gray-700"
                >
                  <td className="py-2 pr-3 whitespace-nowrap">
                    {new Date(movement.received_at).toLocaleString("en-GB")}
                  </td>
                  <td className="py-2 pr-3">
                    <div className="font-medium text-gray-800 dark:text-gray-100">
                      {movement.source_system}
                    </div>
                    <div className="text-gray-400">
                      {movement.external_movement_id} v{movement.external_version}
                    </div>
                  </td>
                  <td className="py-2 pr-3">{typeLabel(movement.movement_type)}</td>
                  <td className="py-2 pr-3">
                    <div className="font-medium">{movement.omc_product_code}</div>
                    <div className="text-gray-400">
                      {movement.product_name ?? movement.omc_product_code}
                    </div>
                  </td>
                  <td className="py-2 pr-3 text-right tabular-nums">
                    {Number(movement.quantity).toLocaleString("en-GB", {
                      maximumFractionDigits: 6,
                    })}{" "}
                    {movement.unit}
                  </td>
                  <td className="py-2 pr-3 tabular-nums">
                    {(() => {
                      const position = movement.matched_inventory_receipt_id
                        ? positions[movement.matched_inventory_receipt_id]
                        : undefined
                      if (!position) {
                        return <span className="text-gray-400">—</span>
                      }
                      const remaining = Number(position.remaining_quantity)
                      return (
                        <div className="space-y-0.5">
                          <div className="text-gray-500 dark:text-gray-400">
                            Billed {quantity(position.billed_quantity)}
                          </div>
                          <div>Received {quantity(position.received_quantity)}</div>
                          <div
                            className={
                              remaining <= 0
                                ? "font-medium text-emerald-700 dark:text-emerald-300"
                                : "font-medium text-amber-700 dark:text-amber-300"
                            }
                          >
                            Remaining {quantity(position.remaining_quantity)}
                          </div>
                        </div>
                      )
                    })()}
                  </td>
                  <td className="py-2 pr-3 whitespace-nowrap">{movement.business_date}</td>
                  <td className="py-2 pr-3">
                    <span
                      className={`inline-flex rounded-full px-2 py-0.5 font-medium ${statusClass(
                        movement.status
                      )}`}
                    >
                      {movement.status}
                    </span>
                  </td>
                  <td className="py-2 pr-3 max-w-[260px]">
                    <div>{movement.match_status_reason ?? "—"}</div>
                    {movement.supplier_bill_number && (
                      <div className="text-gray-400">
                        Bill ref: {movement.supplier_bill_number}
                      </div>
                    )}
                    {movement.sales_batch_reference && (
                      <div className="text-gray-400">
                        Sales ref: {movement.sales_batch_reference}
                      </div>
                    )}
                  </td>
                  <td className="py-2">
                    {movement.matched_bill_id ? (
                      <Link
                        href={`/bills/${movement.matched_bill_id}/view?business_id=${encodeURIComponent(
                          businessId
                        )}`}
                        className="text-sky-700 underline dark:text-sky-300"
                      >
                        {billNumberById[movement.matched_bill_id] ?? "Matched bill"}
                      </Link>
                    ) : movement.matched_inventory_receipt_id ? (
                      <span className="text-gray-500">
                        Receipt {movement.matched_inventory_receipt_id.slice(0, 8)}
                      </span>
                    ) : (
                      <span className="text-gray-400">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
        <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
          Recent rejected submissions
        </h2>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
          Rejected submissions never create a movement, journal or financial link.
        </p>
        <div className="mt-3 overflow-x-auto">
          <table className="min-w-full text-left text-xs">
            <thead className="text-gray-500 dark:text-gray-400">
              <tr>
                <th className="py-2 pr-3">Received</th>
                <th className="py-2 pr-3">Source / external ID</th>
                <th className="py-2 pr-3">Business date</th>
                <th className="py-2">Errors</th>
              </tr>
            </thead>
            <tbody>
              {rejections.length === 0 && (
                <tr>
                  <td colSpan={4} className="py-6 text-center text-gray-500">
                    No rejected submissions.
                  </td>
                </tr>
              )}
              {rejections.map((rejection) => (
                <tr
                  key={rejection.id}
                  className="border-t border-gray-100 dark:border-gray-700 align-top"
                >
                  <td className="py-2 pr-3 whitespace-nowrap">
                    {new Date(rejection.received_at).toLocaleString("en-GB")}
                  </td>
                  <td className="py-2 pr-3">
                    <div>{rejection.source_system}</div>
                    <div className="text-gray-400">
                      {rejection.external_movement_id ?? "unknown"}
                      {rejection.external_version != null
                        ? ` v${rejection.external_version}`
                        : ""}
                    </div>
                  </td>
                  <td className="py-2 pr-3">{rejection.business_date ?? "—"}</td>
                  <td className="py-2">
                    {(rejection.errors ?? []).map((error, index) => (
                      <div key={index} className="text-rose-700 dark:text-rose-300">
                        {error.code ? `${error.code}: ` : ""}
                        {error.message ?? ""}
                      </div>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}
