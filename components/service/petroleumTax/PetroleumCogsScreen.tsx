"use client"

import { useMemo, useState } from "react"
import { useRouter } from "next/navigation"

type PreviewRow = {
  sale_movement_id: string
  external_movement_id: string
  business_date: string
  product_id: string
  product_code: string
  product_name: string | null
  sale_quantity: string
  sale_status: string
  sales_batch_reference: string | null
  source_reference: string | null
  received_at: string
  policy_id: string | null
  policy_version: number | null
  policy_method: string | null
  billed_quantity: string
  purchased_cost: string
  active_received_quantity: string
  prior_cogs_quantity: string
  prior_cogs_value: string
  weighted_average_unit_cost: string
  calculated_cogs: string
  eligible: boolean
  ineligible_reason: string | null
  posting_id: string | null
  posting_status: string | null
  posting_cogs_amount: string | null
  posting_journal_entry_id: string | null
  posting_reversal_journal_entry_id: string | null
}

type Summary = {
  purchased_cost: string
  billed_quantity: string
  active_received_quantity: string
  received_cost: string
  cogs_posted_quantity: string
  cogs_posted_value: string
  in_transit_cost: string
  inventory_balance: string
  cogs_account_balance: string
}

type Policy = {
  id: string
  method: string
  version: number
  status: string
  effective_start_date: string
  effective_end_date: string | null
  approved_by: string | null
  approved_at: string | null
  notes: string | null
}

type Props = {
  businessId: string
  canWrite: boolean
  preview: PreviewRow[]
  summary: Summary | null
  policy: Policy | null
}

function money(value: string | number | null | undefined): string {
  return Number(value ?? 0).toLocaleString("en-GH", {
    style: "currency",
    currency: "GHS",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
}

function quantity(value: string | number | null | undefined): string {
  return Number(value ?? 0).toLocaleString("en-GB", { maximumFractionDigits: 6 })
}

function reasonLabel(reason: string | null): string {
  switch (reason) {
    case "SALE_NOT_ACTIVE":
      return "Sale not active"
    case "COSTING_POLICY_REQUIRED":
      return "Costing policy required"
    case "COST_BASIS_MISSING":
      return "Purchase cost missing"
    case "ALREADY_POSTED":
      return "COGS posted"
    case "PENDING_APPROVAL":
      return "Pending approval"
    case "INSUFFICIENT_RECEIVED":
      return "Insufficient confirmed fuel"
    case "INSUFFICIENT_INVENTORY":
      return "Insufficient inventory value"
    default:
      return reason ?? "—"
  }
}

function postingClass(status: string | null, eligible: boolean): string {
  if (status === "posted") {
    return "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200"
  }
  if (status === "pending_approval") {
    return "bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200"
  }
  if (status === "reversed") {
    return "bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300"
  }
  return eligible
    ? "bg-sky-100 text-sky-800 dark:bg-sky-900/50 dark:text-sky-200"
    : "bg-rose-100 text-rose-800 dark:bg-rose-900/50 dark:text-rose-200"
}

export default function PetroleumCogsScreen({
  businessId,
  canWrite,
  preview,
  summary,
  policy,
}: Props) {
  const router = useRouter()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const eligibleCount = useMemo(
    () => preview.filter((row) => row.eligible && row.sale_status === "recorded").length,
    [preview]
  )
  const pendingCount = useMemo(
    () => preview.filter((row) => row.posting_status === "pending_approval").length,
    [preview]
  )
  const postedCount = useMemo(
    () => preview.filter((row) => row.posting_status === "posted").length,
    [preview]
  )

  async function postJson(url: string, body: Record<string, unknown>) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
      throw new Error(data?.error || "The request failed.")
    }
    return data
  }

  async function runAction(id: string, action: () => Promise<void>) {
    setBusyId(id)
    setError(null)
    try {
      await action()
      router.refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : "The request failed.")
    } finally {
      setBusyId(null)
    }
  }

  async function createDraft(row: PreviewRow) {
    await runAction(`draft:${row.sale_movement_id}`, async () => {
      await postJson("/api/service/petroleum-tax/cogs/drafts", {
        business_id: businessId,
        sale_movement_id: row.sale_movement_id,
      })
    })
  }

  async function approve(row: PreviewRow) {
    if (!row.posting_id) return
    await runAction(`approve:${row.posting_id}`, async () => {
      await postJson(`/api/service/petroleum-tax/cogs/${row.posting_id}/approve`, {
        business_id: businessId,
      })
    })
  }

  async function reverse(row: PreviewRow) {
    if (!row.posting_id) return
    const reversalDate = window.prompt(
      "Reversal date (YYYY-MM-DD)",
      new Date().toISOString().slice(0, 10)
    )
    if (!reversalDate) return
    const reason = window.prompt(
      "Reversal reason (10-500 characters)",
      "Petroleum COGS reversal approved by management"
    )
    if (!reason) return
    await runAction(`reverse:${row.posting_id}`, async () => {
      await postJson(`/api/service/petroleum-tax/cogs/${row.posting_id}/reverse`, {
        business_id: businessId,
        reversal_date: reversalDate,
        reason,
      })
    })
  }

  async function setPolicy() {
    const effectiveStartDate = window.prompt(
      "Costing policy effective start date (YYYY-MM-DD)",
      "2026-01-01"
    )
    if (!effectiveStartDate) return
    await runAction("policy", async () => {
      await postJson("/api/service/petroleum-tax/cogs/policy", {
        business_id: businessId,
        effective_start_date: effectiveStartDate,
        notes: "Weighted-average petroleum costing policy",
      })
    })
  }

  return (
    <div className="space-y-6">
      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200">
          {error}
        </div>
      )}

      <div className="rounded-xl border border-sky-200 bg-sky-50 p-4 text-sm text-sky-900 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-200">
        <p className="font-semibold">Approval required before posting</p>
        <p className="mt-1">
          Drafts calculate the weighted-average cost of confirmed sales and do not touch the ledger.
          Approving a draft posts Dr 5010 Cost of Goods Sold - Petroleum and Cr 1460 Petroleum
          Inventory. Sales corrections awaiting review are excluded until resolved.
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <div className="rounded-xl border border-gray-200 bg-white p-4 shadow dark:border-gray-700 dark:bg-gray-800">
          <p className="text-xs text-gray-500 dark:text-gray-400">Purchased cost</p>
          <p className="text-lg font-semibold">{money(summary?.purchased_cost)}</p>
          <p className="text-xs text-gray-400">{quantity(summary?.billed_quantity)} L billed</p>
        </div>
        <div className="rounded-xl border border-gray-200 bg-white p-4 shadow dark:border-gray-700 dark:bg-gray-800">
          <p className="text-xs text-gray-500 dark:text-gray-400">Confirmed received cost</p>
          <p className="text-lg font-semibold">{money(summary?.received_cost)}</p>
          <p className="text-xs text-gray-400">
            {quantity(summary?.active_received_quantity)} L active
          </p>
        </div>
        <div className="rounded-xl border border-gray-200 bg-white p-4 shadow dark:border-gray-700 dark:bg-gray-800">
          <p className="text-xs text-gray-500 dark:text-gray-400">COGS posted</p>
          <p className="text-lg font-semibold">{money(summary?.cogs_posted_value)}</p>
          <p className="text-xs text-gray-400">
            {quantity(summary?.cogs_posted_quantity)} L released
          </p>
        </div>
        <div className="rounded-xl border border-gray-200 bg-white p-4 shadow dark:border-gray-700 dark:bg-gray-800">
          <p className="text-xs text-gray-500 dark:text-gray-400">1460 inventory balance</p>
          <p className="text-lg font-semibold">{money(summary?.inventory_balance)}</p>
          <p className="text-xs text-gray-400">Ledger balance</p>
        </div>
        <div className="rounded-xl border border-gray-200 bg-white p-4 shadow dark:border-gray-700 dark:bg-gray-800">
          <p className="text-xs text-gray-500 dark:text-gray-400">In-transit / unreceived</p>
          <p className="text-lg font-semibold">{money(summary?.in_transit_cost)}</p>
          <p className="text-xs text-gray-400">Billed but not confirmed received</p>
        </div>
      </div>

      <section className="rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
              Costing policy
            </h2>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              The method is an explicit, auditable business-level decision.
            </p>
          </div>
          {canWrite && (
            <button
              onClick={setPolicy}
              disabled={busyId === "policy"}
              className="rounded-lg border border-gray-300 px-3 py-2 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
            >
              {policy ? "Replace policy" : "Set weighted-average policy"}
            </button>
          )}
        </div>
        {policy ? (
          <div className="mt-4 grid gap-3 text-sm sm:grid-cols-4">
            <div>
              <p className="text-xs text-gray-500 dark:text-gray-400">Method</p>
              <p className="font-medium">{policy.method}</p>
            </div>
            <div>
              <p className="text-xs text-gray-500 dark:text-gray-400">Version</p>
              <p className="font-medium">{policy.version}</p>
            </div>
            <div>
              <p className="text-xs text-gray-500 dark:text-gray-400">Effective from</p>
              <p className="font-medium">{policy.effective_start_date}</p>
            </div>
            <div>
              <p className="text-xs text-gray-500 dark:text-gray-400">Approved</p>
              <p className="font-medium">
                {policy.approved_at
                  ? new Date(policy.approved_at).toLocaleString("en-GB")
                  : "—"}
              </p>
            </div>
          </div>
        ) : (
          <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
            No approved costing policy exists. COGS drafts cannot be created until a policy is set.
          </p>
        )}
      </section>

      <section className="rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
              Sales and calculated COGS
            </h2>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              Weighted-average acquisition cost from posted Supplier Bills; sales eligibility is
              limited to confirmed received fuel.
            </p>
          </div>
          <div className="flex gap-3 text-xs text-gray-500 dark:text-gray-400">
            <span>{eligibleCount} ready</span>
            <span>{pendingCount} pending</span>
            <span>{postedCount} posted</span>
          </div>
        </div>

        <div className="mt-4 overflow-x-auto">
          <table className="min-w-full text-left text-xs">
            <thead className="text-gray-500 dark:text-gray-400">
              <tr>
                <th className="py-2 pr-3">Sale date</th>
                <th className="py-2 pr-3">Sales evidence</th>
                <th className="py-2 pr-3">Product</th>
                <th className="py-2 pr-3 text-right">Sold</th>
                <th className="py-2 pr-3 text-right">Confirmed received</th>
                <th className="py-2 pr-3 text-right">Cost / L</th>
                <th className="py-2 pr-3 text-right">Calculated COGS</th>
                <th className="py-2 pr-3">Status</th>
                <th className="py-2 pr-3">Posting</th>
                <th className="py-2">Action</th>
              </tr>
            </thead>
            <tbody>
              {preview.length === 0 && (
                <tr>
                  <td colSpan={10} className="py-6 text-center text-gray-500">
                    No petroleum sales movements have been received.
                  </td>
                </tr>
              )}
              {preview.map((row) => {
                const actionKey = row.posting_id ?? row.sale_movement_id
                const activePosting =
                  row.posting_status === "posted" || row.posting_status === "pending_approval"
                const canCreateDraft =
                  canWrite && row.eligible && !activePosting && row.sale_status === "recorded"
                return (
                  <tr
                    key={row.sale_movement_id}
                    className="border-t border-gray-100 align-top dark:border-gray-700"
                  >
                    <td className="py-2 pr-3 whitespace-nowrap">{row.business_date}</td>
                    <td className="py-2 pr-3">
                      <div className="font-medium">{row.sales_batch_reference ?? row.product_code}</div>
                      <div className="text-gray-400 break-all">{row.external_movement_id}</div>
                      <div className="text-gray-400">Sale status: {row.sale_status}</div>
                    </td>
                    <td className="py-2 pr-3">
                      <div className="font-medium">{row.product_code}</div>
                      <div className="text-gray-400">{row.product_name ?? "—"}</div>
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums">
                      {quantity(row.sale_quantity)} L
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums">
                      {quantity(row.active_received_quantity)} L
                      <div className="text-gray-400">
                        of {quantity(row.billed_quantity)} L billed
                      </div>
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums">
                      {money(row.weighted_average_unit_cost)}
                    </td>
                    <td className="py-2 pr-3 text-right font-medium tabular-nums">
                      {money(row.calculated_cogs)}
                    </td>
                    <td className="py-2 pr-3">
                      <span
                        className={`inline-flex rounded-full px-2 py-0.5 font-medium ${postingClass(
                          row.posting_status,
                          row.eligible
                        )}`}
                      >
                        {row.posting_status === "posted"
                          ? "Posted"
                          : row.posting_status === "pending_approval"
                            ? "Pending approval"
                            : row.posting_status === "reversed"
                              ? "Reversed"
                              : row.eligible
                                ? "Ready"
                                : reasonLabel(row.ineligible_reason)}
                      </span>
                      {row.ineligible_reason &&
                        row.posting_status !== "posted" &&
                        row.posting_status !== "pending_approval" && (
                          <div className="mt-1 text-gray-400">
                            {reasonLabel(row.ineligible_reason)}
                          </div>
                        )}
                    </td>
                    <td className="py-2 pr-3">
                      {row.posting_id ? (
                        <div className="space-y-0.5">
                          <div>{money(row.posting_cogs_amount)}</div>
                          <div className="text-gray-400 break-all">
                            Journal: {row.posting_journal_entry_id ?? "—"}
                          </div>
                          {row.posting_reversal_journal_entry_id && (
                            <div className="text-gray-400 break-all">
                              Reversal: {row.posting_reversal_journal_entry_id}
                            </div>
                          )}
                        </div>
                      ) : (
                        <span className="text-gray-400">—</span>
                      )}
                    </td>
                    <td className="py-2">
                      <div className="flex flex-wrap gap-1">
                        {canCreateDraft && (
                          <button
                            onClick={() => createDraft(row)}
                            disabled={busyId === `draft:${row.sale_movement_id}`}
                            className="rounded border border-sky-300 px-2 py-1 text-[11px] font-medium text-sky-800 hover:bg-sky-50 disabled:opacity-50 dark:border-sky-800 dark:text-sky-200 dark:hover:bg-sky-950/40"
                          >
                            Calculate draft
                          </button>
                        )}
                        {canWrite && row.posting_status === "pending_approval" && (
                          <button
                            onClick={() => approve(row)}
                            disabled={busyId === `approve:${row.posting_id}`}
                            className="rounded border border-emerald-300 px-2 py-1 text-[11px] font-medium text-emerald-800 hover:bg-emerald-50 disabled:opacity-50 dark:border-emerald-800 dark:text-emerald-200 dark:hover:bg-emerald-950/40"
                          >
                            Approve &amp; post
                          </button>
                        )}
                        {canWrite && row.posting_status === "posted" && (
                          <button
                            onClick={() => reverse(row)}
                            disabled={busyId === `reverse:${row.posting_id}`}
                            className="rounded border border-rose-300 px-2 py-1 text-[11px] font-medium text-rose-800 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-800 dark:text-rose-200 dark:hover:bg-rose-950/40"
                          >
                            Reverse
                          </button>
                        )}
                        {!canWrite && <span className="text-gray-400">Read only</span>}
                        {canWrite &&
                          !canCreateDraft &&
                          row.posting_status !== "pending_approval" &&
                          row.posting_status !== "posted" && (
                            <span className="text-gray-400">—</span>
                          )}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <p className="mt-3 text-xs text-gray-400">
          Sales corrections awaiting review and reversed or superseded sales are excluded from
          accounting until resolved. A reversed COGS posting can be recalculated if the sale remains
          active.
        </p>
      </section>
    </div>
  )
}
