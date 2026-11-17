"use client"

import { useMemo, useState } from "react"
import { useRouter } from "next/navigation"
import type {
  FinancialAccountOption,
} from "@/lib/service/petroleumTax/financial/financialLoader"
import {
  FINANCIAL_EVENT_TYPES,
  financialEventDefinition,
  type DealerArrangement,
  type FinancialCategory,
  type FinancialConfigRow,
  type FinancialEventRow,
  type FinancialEventType,
  type FinancialReviewRow,
  type SettlementDirection,
  type SettlementType,
} from "@/lib/service/petroleumTax/financial/types"
import {
  financialOutstanding,
  formatFinancialAmount,
} from "@/lib/service/petroleumTax/financial/financialEvents"
import { addDecimalStrings } from "@/lib/service/petroleumTax/decimal"

type Props = {
  category: FinancialCategory
  businessId: string
  configs: FinancialConfigRow[]
  events: FinancialEventRow[]
  reviews: FinancialReviewRow[]
  accounts: FinancialAccountOption[]
}

const ARRANGEMENTS: Array<{ value: DealerArrangement; label: string }> = [
  { value: "company_owned", label: "Company-owned / company-operated" },
  { value: "dealer_operated", label: "Dealer-operated" },
  { value: "commission", label: "Commission arrangement" },
  { value: "independent", label: "Independent dealer" },
]

const TODAY = new Date().toISOString().slice(0, 10)
const YEAR_END = `${new Date().getUTCFullYear()}-12-31`

function statusClass(status: string): string {
  switch (status) {
    case "posted":
    case "settled":
    case "approved":
      return "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200"
    case "partially_settled":
      return "bg-sky-100 text-sky-800 dark:bg-sky-900/50 dark:text-sky-200"
    case "validated":
    case "pending_review":
      return "bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200"
    case "rejected":
    case "reversed":
      return "bg-rose-100 text-rose-800 dark:bg-rose-900/50 dark:text-rose-200"
    default:
      return "bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200"
  }
}

function accountLabel(accounts: FinancialAccountOption[], id: string): string {
  const account = accounts.find((item) => item.id === id)
  return account ? `${account.code} — ${account.name}` : id.slice(0, 8)
}

function currencyLabel(code: string): string {
  return code || "GHS"
}

export default function PetroleumFinancialScreen({
  category,
  businessId,
  configs,
  events,
  reviews,
  accounts,
}: Props) {
  const router = useRouter()
  const [tab, setTab] = useState<"events" | "configs">("events")
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [previouslyRecognized, setPreviouslyRecognized] = useState(false)
  const [settleFor, setSettleFor] = useState<FinancialEventRow | null>(null)

  const eventTypes = useMemo(
    () =>
      FINANCIAL_EVENT_TYPES.filter(
        (type) => financialEventDefinition(type)?.category === category
      ),
    [category]
  )

  const [eventForm, setEventForm] = useState({
    event_type: eventTypes[0] as FinancialEventType,
    dealer_arrangement: (category === "dealer" ? "dealer_operated" : "") as DealerArrangement,
    settlement_direction: "" as SettlementDirection,
    settlement_type: "payment" as SettlementType,
    counterparty: "",
    business_date: TODAY,
    amount: "",
    currency_code: "GHS",
    external_event_id: "",
    contract_reference: "",
    evidence_reference: "",
    adjustment_reference: "",
    parent_event_id: "",
    correction_of_event_id: "",
  })

  const [settleForm, setSettleForm] = useState({
    direction: "outbound" as SettlementDirection,
    settlement_type: "payment" as SettlementType,
    business_date: TODAY,
    amount: "",
    contract_reference: "",
    evidence_reference: "",
    adjustment_reference: "",
  })

  const [configForm, setConfigForm] = useState({
    event_type: eventTypes[0] as FinancialEventType,
    dealer_arrangement: (category === "dealer" ? "dealer_operated" : "") as DealerArrangement,
    settlement_direction: "" as SettlementDirection,
    settlement_type: "" as SettlementType,
    principal_agent: "" as "" | "principal" | "agent",
    revenue_presentation: "" as "" | "gross" | "net",
    debit_account_id: "",
    credit_account_id: "",
    requires_contract_reference: true,
    requires_evidence_reference: true,
    allow_over_settlement: false,
    effective_start_date: TODAY,
    effective_end_date: YEAR_END,
  })

  const selectedEventDefinition = financialEventDefinition(eventForm.event_type)
  const selectedConfigDefinition = financialEventDefinition(configForm.event_type)

  const postedEvents = useMemo(
    () => events.filter((event) => ["posted", "partially_settled"].includes(event.status)),
    [events]
  )

  const summary = useMemo(() => {
    const outstandingValues = events
      .filter(
        (event) =>
          ["posted", "partially_settled"].includes(event.status) &&
          !["uppf_settlement", "dealer_settlement"].includes(event.event_type)
      )
      .map((event) => financialOutstanding(event))
    const outstanding = addDecimalStrings(outstandingValues, 2)
    const pending = reviews.filter((review) => review.status === "pending_review").length
    const approved = reviews.filter((review) => review.status === "approved").length
    const posted = events.filter((event) => event.status === "posted").length
    return { outstanding, pending, approved, posted }
  }, [events, reviews])

  function reviewForEvent(eventId: string): {
    active: FinancialReviewRow | null
    original: FinancialReviewRow | null
  } {
    const eventReviews = reviews
      .filter((review) => review.financial_event_id === eventId)
      .sort((a, b) => (a.prepared_at < b.prepared_at ? 1 : -1))
    return {
      active:
        eventReviews.find((review) => ["pending_review", "approved"].includes(review.status)) ??
        null,
      original:
        eventReviews.find(
          (review) => review.review_kind === "original" && review.status === "posted"
        ) ?? null,
    }
  }

  async function callJson(url: string, body: unknown): Promise<any> {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
      throw new Error(data.error || "Request failed")
    }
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

  async function prepareReview(event: FinancialEventRow) {
    const definition = financialEventDefinition(event.event_type)
    const alreadyRecognized =
      definition?.isSettlement || definition?.isAdjustment ? false : previouslyRecognized
    await run("Review prepared. A different authorized user must approve it.", async () => {
      await callJson("/api/service/petroleum-tax/financial/actions", {
        action: "prepare",
        business_id: businessId,
        event_id: event.id,
        previously_recognized: alreadyRecognized,
      })
    })
  }

  async function approveReview(reviewId: string) {
    await run("Review approved.", async () => {
      await callJson("/api/service/petroleum-tax/financial/actions", {
        action: "approve",
        business_id: businessId,
        review_id: reviewId,
      })
    })
  }

  async function rejectReview(reviewId: string) {
    const reason = window.prompt("Rejection reason (3-500 characters)")
    if (!reason) return
    await run("Review rejected.", async () => {
      await callJson("/api/service/petroleum-tax/financial/actions", {
        action: "reject",
        business_id: businessId,
        review_id: reviewId,
        reason,
      })
    })
  }

  async function postReview(reviewId: string) {
    await run("Posted to the ledger.", async () => {
      await callJson("/api/service/petroleum-tax/financial/actions", {
        action: "post",
        business_id: businessId,
        review_id: reviewId,
      })
    })
  }

  async function reverseReview(reviewId: string) {
    const reason = window.prompt("Reversal reason (at least 5 characters)")
    if (!reason) return
    await run("Reversal review prepared. A different authorized user must approve it.", async () => {
      await callJson("/api/service/petroleum-tax/financial/actions", {
        action: "reverse",
        business_id: businessId,
        review_id: reviewId,
        reason,
      })
    })
  }

  async function submitEvent() {
    const definition = financialEventDefinition(eventForm.event_type)
    if (!definition) return
    await run("Financial document recorded. Prepare its review next.", async () => {
      await callJson("/api/service/petroleum-tax/financial/events", {
        business_id: businessId,
        external_event_id:
          eventForm.external_event_id.trim() ||
          `MANUAL-${category.toUpperCase()}-${Date.now()}`,
        external_version: 1,
        event_type: eventForm.event_type,
        dealer_arrangement: definition.requiresDealerArrangement
          ? eventForm.dealer_arrangement
          : "",
        settlement_direction: definition.isSettlement ? eventForm.settlement_direction : "",
        settlement_type: definition.isSettlement ? eventForm.settlement_type : "",
        counterparty: eventForm.counterparty,
        business_date: eventForm.business_date,
        currency_code: eventForm.currency_code,
        amount: eventForm.amount,
        contract_reference: eventForm.contract_reference || null,
        evidence_reference: eventForm.evidence_reference || null,
        adjustment_reference: eventForm.adjustment_reference || null,
        parent_event_id: definition.isSettlement ? eventForm.parent_event_id || null : null,
        correction_of_event_id: definition.isAdjustment
          ? eventForm.correction_of_event_id || null
          : null,
      })
    })
  }

  async function submitSettlement() {
    if (!settleFor) return
    await run("Settlement recorded and its review prepared. A different authorized user must approve it.", async () => {
      const created = await callJson("/api/service/petroleum-tax/financial/events", {
        business_id: businessId,
        external_event_id: `MANUAL-${category.toUpperCase()}-SET-${Date.now()}`,
        external_version: 1,
        event_type: `${category}_settlement`,
        dealer_arrangement: settleFor.dealer_arrangement,
        settlement_direction: settleForm.direction,
        settlement_type: settleForm.settlement_type,
        counterparty: settleFor.counterparty,
        business_date: settleForm.business_date,
        currency_code: settleFor.currency_code,
        amount: settleForm.amount,
        contract_reference: settleForm.contract_reference || settleFor.contract_reference || null,
        evidence_reference: settleForm.evidence_reference || null,
        adjustment_reference: settleForm.adjustment_reference || null,
        parent_event_id: settleFor.id,
        correction_of_event_id: null,
      })
      const eventId = created?.event?.event_id
      if (eventId) {
        await callJson("/api/service/petroleum-tax/financial/actions", {
          action: "prepare",
          business_id: businessId,
          event_id: eventId,
          previously_recognized: false,
        })
      }
      setSettleFor(null)
    })
  }

  async function submitConfig() {
    const definition = financialEventDefinition(configForm.event_type)
    if (!definition) return
    await run("Draft configuration saved. A different authorized user must approve it.", async () => {
      await callJson("/api/service/petroleum-tax/financial/configs", {
        action: "upsert",
        business_id: businessId,
        event_type: configForm.event_type,
        dealer_arrangement: definition.requiresDealerArrangement
          ? configForm.dealer_arrangement
          : "",
        settlement_direction: definition.isSettlement ? configForm.settlement_direction : "",
        settlement_type: definition.isSettlement ? configForm.settlement_type : "",
        principal_agent:
          configForm.event_type === "dealer_recognition" ? configForm.principal_agent : null,
        revenue_presentation:
          configForm.event_type === "dealer_recognition"
            ? configForm.revenue_presentation
            : null,
        debit_account_id: configForm.debit_account_id,
        credit_account_id: configForm.credit_account_id,
        requires_contract_reference: configForm.requires_contract_reference,
        requires_evidence_reference: configForm.requires_evidence_reference,
        allow_over_settlement: configForm.allow_over_settlement,
        effective_start_date: configForm.effective_start_date,
        effective_end_date: configForm.effective_end_date,
      })
    })
  }

  async function approveConfig(configId: string) {
    await run("Configuration approved.", async () => {
      await callJson("/api/service/petroleum-tax/financial/configs", {
        action: "approve",
        business_id: businessId,
        config_id: configId,
      })
    })
  }

  const inputClass =
    "w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 focus:border-sky-500 focus:outline-none dark:border-gray-600 dark:bg-gray-900 dark:text-white"
  const labelClass = "mb-1 block text-xs font-medium text-gray-600 dark:text-gray-300"
  const cardClass =
    "rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800"
  const buttonClass =
    "inline-flex items-center rounded-lg bg-sky-600 px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-sky-700 disabled:cursor-not-allowed disabled:opacity-60"
  const secondaryButtonClass =
    "inline-flex items-center rounded-lg border border-gray-300 px-3 py-2 text-xs font-medium text-gray-700 transition-colors hover:bg-gray-50 disabled:opacity-60 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-800"

  return (
    <div className="space-y-6">
      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200">
          {error}
        </div>
      )}
      {message && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200">
          {message}
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {[
          { label: "Outstanding", value: formatFinancialAmount(String(summary.outstanding)) },
          { label: "Posted documents", value: String(summary.posted) },
          { label: "Awaiting approval", value: String(summary.pending) },
          { label: "Approved, not posted", value: String(summary.approved) },
        ].map((card) => (
          <div key={card.label} className={cardClass}>
            <p className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">{card.label}</p>
            <p className="mt-2 text-2xl font-semibold text-gray-900 dark:text-white">{card.value}</p>
          </div>
        ))}
      </div>

      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => setTab("events")}
          className={tab === "events" ? buttonClass : secondaryButtonClass}
        >
          Financial documents
        </button>
        <button
          type="button"
          onClick={() => setTab("configs")}
          className={tab === "configs" ? buttonClass : secondaryButtonClass}
        >
          Accounting configurations
        </button>
      </div>

      {tab === "events" ? (
        <>
          <section className={cardClass}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
              Record a financial document
            </h2>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              Recording stores the validated source document only. Recognition requires an
              approved configuration, supporting evidence and the review/approval workflow.
            </p>
            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <div>
                <label className={labelClass}>Document type</label>
                <select
                  className={inputClass}
                  value={eventForm.event_type}
                  onChange={(e) =>
                    setEventForm({ ...eventForm, event_type: e.target.value as FinancialEventType })
                  }
                >
                  {eventTypes.map((type) => (
                    <option key={type} value={type}>
                      {financialEventDefinition(type)?.label}
                    </option>
                  ))}
                </select>
              </div>
              {selectedEventDefinition?.requiresDealerArrangement && (
                <div>
                  <label className={labelClass}>Dealer arrangement</label>
                  <select
                    className={inputClass}
                    value={eventForm.dealer_arrangement}
                    onChange={(e) =>
                      setEventForm({
                        ...eventForm,
                        dealer_arrangement: e.target.value as DealerArrangement,
                      })
                    }
                  >
                    {ARRANGEMENTS.map((item) => (
                      <option key={item.value} value={item.value}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div>
                <label className={labelClass}>Counterparty</label>
                <input
                  className={inputClass}
                  value={eventForm.counterparty}
                  onChange={(e) => setEventForm({ ...eventForm, counterparty: e.target.value })}
                />
              </div>
              <div>
                <label className={labelClass}>Business date</label>
                <input
                  type="date"
                  className={inputClass}
                  value={eventForm.business_date}
                  onChange={(e) => setEventForm({ ...eventForm, business_date: e.target.value })}
                />
              </div>
              <div>
                <label className={labelClass}>Declared amount</label>
                <input
                  className={inputClass}
                  inputMode="decimal"
                  placeholder="0.00"
                  value={eventForm.amount}
                  onChange={(e) => setEventForm({ ...eventForm, amount: e.target.value })}
                />
              </div>
              <div>
                <label className={labelClass}>Currency</label>
                <input
                  className={inputClass}
                  value={eventForm.currency_code}
                  onChange={(e) => setEventForm({ ...eventForm, currency_code: e.target.value.toUpperCase() })}
                />
              </div>
              <div>
                <label className={labelClass}>Contract / rule reference</label>
                <input
                  className={inputClass}
                  value={eventForm.contract_reference}
                  onChange={(e) => setEventForm({ ...eventForm, contract_reference: e.target.value })}
                />
              </div>
              <div>
                <label className={labelClass}>Supporting evidence reference</label>
                <input
                  className={inputClass}
                  value={eventForm.evidence_reference}
                  onChange={(e) => setEventForm({ ...eventForm, evidence_reference: e.target.value })}
                />
              </div>
              <div>
                <label className={labelClass}>External document id (optional)</label>
                <input
                  className={inputClass}
                  placeholder="Generated when blank"
                  value={eventForm.external_event_id}
                  onChange={(e) => setEventForm({ ...eventForm, external_event_id: e.target.value })}
                />
              </div>
              {selectedEventDefinition?.isSettlement && (
                <>
                  <div>
                    <label className={labelClass}>Settlement direction</label>
                    <select
                      className={inputClass}
                      value={eventForm.settlement_direction}
                      onChange={(e) =>
                        setEventForm({
                          ...eventForm,
                          settlement_direction: e.target.value as SettlementDirection,
                        })
                      }
                    >
                      <option value="">Select</option>
                      <option value="outbound">Outbound (pay)</option>
                      <option value="inbound">Inbound (receive)</option>
                    </select>
                  </div>
                  <div>
                    <label className={labelClass}>Settlement type</label>
                    <select
                      className={inputClass}
                      value={eventForm.settlement_type}
                      onChange={(e) =>
                        setEventForm({
                          ...eventForm,
                          settlement_type: e.target.value as SettlementType,
                        })
                      }
                    >
                      <option value="payment">Payment</option>
                      <option value="offset">Offset</option>
                    </select>
                  </div>
                  <div>
                    <label className={labelClass}>Original document</label>
                    <select
                      className={inputClass}
                      value={eventForm.parent_event_id}
                      onChange={(e) => setEventForm({ ...eventForm, parent_event_id: e.target.value })}
                    >
                      <option value="">Select posted document</option>
                      {postedEvents
                        .filter((event) =>
                          [
                            "uppf_contribution",
                            "uppf_claim",
                            "dealer_recognition",
                            "dealer_commission",
                          ].includes(event.event_type)
                        )
                        .map((event) => (
                          <option key={event.id} value={event.id}>
                            {event.external_event_id} — {formatFinancialAmount(event.declared_amount)}
                          </option>
                        ))}
                    </select>
                  </div>
                </>
              )}
              {selectedEventDefinition?.isAdjustment && (
                <div>
                  <label className={labelClass}>Corrected document</label>
                  <select
                    className={inputClass}
                    value={eventForm.correction_of_event_id}
                    onChange={(e) =>
                      setEventForm({ ...eventForm, correction_of_event_id: e.target.value })
                    }
                  >
                    <option value="">Select document</option>
                    {events
                      .filter(
                        (event) =>
                          !["uppf_settlement", "dealer_settlement"].includes(event.event_type) &&
                          ["posted", "partially_settled", "settled"].includes(event.status)
                      )
                      .map((event) => (
                        <option key={event.id} value={event.id}>
                          {event.external_event_id} — {formatFinancialAmount(event.declared_amount)}
                        </option>
                      ))}
                  </select>
                </div>
              )}
            </div>
            <button className={`${buttonClass} mt-4`} disabled={busy} onClick={submitEvent} type="button">
              Record document
            </button>
          </section>

          {settleFor && (
            <section className={cardClass}>
              <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
                Settle {settleFor.external_event_id}
              </h2>
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                Outstanding balance: {formatFinancialAmount(financialOutstanding(settleFor))}{" "}
                {currencyLabel(settleFor.currency_code)}
              </p>
              <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <div>
                  <label className={labelClass}>Direction</label>
                  <select
                    className={inputClass}
                    value={settleForm.direction}
                    onChange={(e) =>
                      setSettleForm({ ...settleForm, direction: e.target.value as SettlementDirection })
                    }
                  >
                    <option value="outbound">Outbound (pay)</option>
                    <option value="inbound">Inbound (receive)</option>
                  </select>
                </div>
                <div>
                  <label className={labelClass}>Type</label>
                  <select
                    className={inputClass}
                    value={settleForm.settlement_type}
                    onChange={(e) =>
                      setSettleForm({ ...settleForm, settlement_type: e.target.value as SettlementType })
                    }
                  >
                    <option value="payment">Payment</option>
                    <option value="offset">Offset</option>
                  </select>
                </div>
                <div>
                  <label className={labelClass}>Date</label>
                  <input
                    type="date"
                    className={inputClass}
                    value={settleForm.business_date}
                    onChange={(e) => setSettleForm({ ...settleForm, business_date: e.target.value })}
                  />
                </div>
                <div>
                  <label className={labelClass}>Amount</label>
                  <input
                    className={inputClass}
                    inputMode="decimal"
                    value={settleForm.amount}
                    onChange={(e) => setSettleForm({ ...settleForm, amount: e.target.value })}
                  />
                </div>
                <div>
                  <label className={labelClass}>Contract / rule reference</label>
                  <input
                    className={inputClass}
                    value={settleForm.contract_reference}
                    onChange={(e) =>
                      setSettleForm({ ...settleForm, contract_reference: e.target.value })
                    }
                  />
                </div>
                <div>
                  <label className={labelClass}>Evidence reference</label>
                  <input
                    className={inputClass}
                    value={settleForm.evidence_reference}
                    onChange={(e) => setSettleForm({ ...settleForm, evidence_reference: e.target.value })}
                  />
                </div>
                <div>
                  <label className={labelClass}>Offset / adjustment reference</label>
                  <input
                    className={inputClass}
                    value={settleForm.adjustment_reference}
                    onChange={(e) =>
                      setSettleForm({ ...settleForm, adjustment_reference: e.target.value })
                    }
                  />
                </div>
              </div>
              <div className="mt-4 flex gap-2">
                <button className={buttonClass} disabled={busy} onClick={submitSettlement} type="button">
                  Record and prepare settlement
                </button>
                <button className={secondaryButtonClass} onClick={() => setSettleFor(null)} type="button">
                  Cancel
                </button>
              </div>
            </section>
          )}

          <section className={cardClass}>
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
                Financial documents ({events.length})
              </h2>
              <label className="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-300">
                <input
                  type="checkbox"
                  checked={previouslyRecognized}
                  onChange={(e) => setPreviouslyRecognized(e.target.checked)}
                />
                Prepare as already recognised
              </label>
            </div>
            <div className="mt-4 overflow-x-auto">
              <table className="min-w-full text-left text-xs">
                <thead className="text-gray-500 dark:text-gray-400">
                  <tr>
                    <th className="py-2 pr-3">Date</th>
                    <th className="py-2 pr-3">Document</th>
                    <th className="py-2 pr-3">Counterparty</th>
                    <th className="py-2 pr-3 text-right">Amount</th>
                    <th className="py-2 pr-3 text-right">Outstanding</th>
                    <th className="py-2 pr-3">Status</th>
                    <th className="py-2 pr-3">Review</th>
                    <th className="py-2">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {events.length === 0 && (
                    <tr>
                      <td colSpan={8} className="py-6 text-center text-gray-500 dark:text-gray-400">
                        No financial documents recorded yet.
                      </td>
                    </tr>
                  )}
                  {events.map((event) => {
                    const definition = financialEventDefinition(event.event_type)
                    const { active, original } = reviewForEvent(event.id)
                    const label = active?.status ?? original?.status ?? "—"
                    return (
                      <tr key={event.id} className="border-t border-gray-100 dark:border-gray-700">
                        <td className="py-2 pr-3 whitespace-nowrap">{event.business_date}</td>
                        <td className="py-2 pr-3">
                          <div className="font-medium text-gray-900 dark:text-white">
                            {definition?.label ?? event.event_type}
                          </div>
                          <div className="text-gray-500 dark:text-gray-400">
                            {event.external_event_id}
                            {event.dealer_arrangement ? ` · ${event.dealer_arrangement}` : ""}
                            {event.settlement_direction ? ` · ${event.settlement_direction}` : ""}
                            {event.settlement_type ? ` · ${event.settlement_type}` : ""}
                            {event.contract_reference ? ` · contract ${event.contract_reference}` : ""}
                            {event.evidence_reference ? ` · evidence ${event.evidence_reference}` : ""}
                            {event.parent_event_id
                              ? ` · settles ${event.parent_event_id.slice(0, 8)}`
                              : ""}
                            {event.correction_of_event_id
                              ? ` · corrects ${event.correction_of_event_id.slice(0, 8)}`
                              : ""}
                            {event.journal_entry_id
                              ? ` · journal ${event.journal_entry_id.slice(0, 8)}`
                              : ""}
                          </div>
                        </td>
                        <td className="py-2 pr-3">{event.counterparty}</td>
                        <td className="py-2 pr-3 text-right">
                          {formatFinancialAmount(event.declared_amount)}{" "}
                          <span className="text-gray-400">{event.currency_code}</span>
                        </td>
                        <td className="py-2 pr-3 text-right">
                          {["uppf_settlement", "dealer_settlement"].includes(event.event_type)
                            ? "—"
                            : formatFinancialAmount(financialOutstanding(event))}
                        </td>
                        <td className="py-2 pr-3">
                          <span className={`inline-flex rounded-full px-2 py-0.5 font-medium ${statusClass(event.status)}`}>
                            {event.status.replace(/_/g, " ")}
                          </span>
                        </td>
                        <td className="py-2 pr-3">
                          <span className={`inline-flex rounded-full px-2 py-0.5 font-medium ${statusClass(label)}`}>
                            {label.replace(/_/g, " ")}
                          </span>
                        </td>
                        <td className="py-2">
                          <div className="flex flex-wrap gap-1">
                            {event.status === "validated" && !active && (
                              <button
                                className={buttonClass}
                                disabled={busy}
                                onClick={() => prepareReview(event)}
                                type="button"
                              >
                                Prepare review
                              </button>
                            )}
                            {active?.status === "pending_review" && (
                              <>
                                <button
                                  className={buttonClass}
                                  disabled={busy}
                                  onClick={() => approveReview(active.id)}
                                  type="button"
                                >
                                  Approve
                                </button>
                                <button
                                  className={secondaryButtonClass}
                                  disabled={busy}
                                  onClick={() => rejectReview(active.id)}
                                  type="button"
                                >
                                  Reject
                                </button>
                              </>
                            )}
                            {active?.status === "approved" && (
                              <button
                                className={buttonClass}
                                disabled={busy}
                                onClick={() => postReview(active.id)}
                                type="button"
                              >
                                Post
                              </button>
                            )}
                            {["posted", "partially_settled"].includes(event.status) &&
                              [
                                "uppf_contribution",
                                "uppf_claim",
                                "dealer_recognition",
                                "dealer_commission",
                              ].includes(event.event_type) && (
                                <button
                                  className={secondaryButtonClass}
                                  disabled={busy}
                                  onClick={() => {
                                    setSettleFor(event)
                                    setSettleForm({
                                      direction:
                                        event.event_type === "uppf_claim" ? "inbound" : "outbound",
                                      settlement_type: "payment",
                                      business_date: TODAY,
                                      amount: "",
                                      contract_reference: event.contract_reference ?? "",
                                      evidence_reference: "",
                                      adjustment_reference: "",
                                    })
                                  }}
                                  type="button"
                                >
                                  Settle
                                </button>
                              )}
                            {original && !reviews.some((review) => review.reverses_review_id === original.id) && (
                              <button
                                className={secondaryButtonClass}
                                disabled={busy}
                                onClick={() => reverseReview(original.id)}
                                type="button"
                              >
                                Reverse
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </>
      ) : (
        <>
          <section className={cardClass}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
              New accounting configuration
            </h2>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              Configurations are tenant-approved, effective-dated and require a different
              accounting user to approve them. Accounts come from this business&apos;s chart of
              accounts.
            </p>
            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <div>
                <label className={labelClass}>Document type</label>
                <select
                  className={inputClass}
                  value={configForm.event_type}
                  onChange={(e) =>
                    setConfigForm({ ...configForm, event_type: e.target.value as FinancialEventType })
                  }
                >
                  {eventTypes.map((type) => (
                    <option key={type} value={type}>
                      {financialEventDefinition(type)?.label}
                    </option>
                  ))}
                </select>
              </div>
              {selectedConfigDefinition?.requiresDealerArrangement && (
                <div>
                  <label className={labelClass}>Dealer arrangement</label>
                  <select
                    className={inputClass}
                    value={configForm.dealer_arrangement}
                    onChange={(e) =>
                      setConfigForm({
                        ...configForm,
                        dealer_arrangement: e.target.value as DealerArrangement,
                      })
                    }
                  >
                    {ARRANGEMENTS.map((item) => (
                      <option key={item.value} value={item.value}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {selectedConfigDefinition?.isSettlement && (
                <>
                  <div>
                    <label className={labelClass}>Settlement direction</label>
                    <select
                      className={inputClass}
                      value={configForm.settlement_direction}
                      onChange={(e) =>
                        setConfigForm({
                          ...configForm,
                          settlement_direction: e.target.value as SettlementDirection,
                        })
                      }
                    >
                      <option value="">Select</option>
                      <option value="outbound">Outbound (pay)</option>
                      <option value="inbound">Inbound (receive)</option>
                    </select>
                  </div>
                  <div>
                    <label className={labelClass}>Settlement type</label>
                    <select
                      className={inputClass}
                      value={configForm.settlement_type}
                      onChange={(e) =>
                        setConfigForm({
                          ...configForm,
                          settlement_type: e.target.value as SettlementType,
                        })
                      }
                    >
                      <option value="">Select</option>
                      <option value="payment">Payment</option>
                      <option value="offset">Offset</option>
                    </select>
                  </div>
                </>
              )}
              {configForm.event_type === "dealer_recognition" && (
                <>
                  <div>
                    <label className={labelClass}>Principal / agent</label>
                    <select
                      className={inputClass}
                      value={configForm.principal_agent}
                      onChange={(e) =>
                        setConfigForm({
                          ...configForm,
                          principal_agent: e.target.value as "" | "principal" | "agent",
                        })
                      }
                    >
                      <option value="">Select</option>
                      <option value="principal">Principal</option>
                      <option value="agent">Agent</option>
                    </select>
                  </div>
                  <div>
                    <label className={labelClass}>Revenue presentation</label>
                    <select
                      className={inputClass}
                      value={configForm.revenue_presentation}
                      onChange={(e) =>
                        setConfigForm({
                          ...configForm,
                          revenue_presentation: e.target.value as "" | "gross" | "net",
                        })
                      }
                    >
                      <option value="">Select</option>
                      <option value="gross">Gross</option>
                      <option value="net">Net</option>
                    </select>
                  </div>
                </>
              )}
              <div>
                <label className={labelClass}>Debit account</label>
                <select
                  className={inputClass}
                  value={configForm.debit_account_id}
                  onChange={(e) => setConfigForm({ ...configForm, debit_account_id: e.target.value })}
                >
                  <option value="">Select account</option>
                  {accounts.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.code} — {account.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelClass}>Credit account</label>
                <select
                  className={inputClass}
                  value={configForm.credit_account_id}
                  onChange={(e) => setConfigForm({ ...configForm, credit_account_id: e.target.value })}
                >
                  <option value="">Select account</option>
                  {accounts.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.code} — {account.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelClass}>Effective from</label>
                <input
                  type="date"
                  className={inputClass}
                  value={configForm.effective_start_date}
                  onChange={(e) =>
                    setConfigForm({ ...configForm, effective_start_date: e.target.value })
                  }
                />
              </div>
              <div>
                <label className={labelClass}>Effective to</label>
                <input
                  type="date"
                  className={inputClass}
                  value={configForm.effective_end_date}
                  onChange={(e) =>
                    setConfigForm({ ...configForm, effective_end_date: e.target.value })
                  }
                />
              </div>
            </div>
            <div className="mt-4 flex flex-wrap gap-4 text-xs text-gray-600 dark:text-gray-300">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={configForm.requires_contract_reference}
                  onChange={(e) =>
                    setConfigForm({ ...configForm, requires_contract_reference: e.target.checked })
                  }
                />
                Contract/rule reference required
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={configForm.requires_evidence_reference}
                  onChange={(e) =>
                    setConfigForm({ ...configForm, requires_evidence_reference: e.target.checked })
                  }
                />
                Supporting evidence required
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={configForm.allow_over_settlement}
                  onChange={(e) =>
                    setConfigForm({ ...configForm, allow_over_settlement: e.target.checked })
                  }
                />
                Allow supported over-settlement adjustment
              </label>
            </div>
            <button className={`${buttonClass} mt-4`} disabled={busy} onClick={submitConfig} type="button">
              Save draft configuration
            </button>
          </section>

          <section className={cardClass}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
              Configurations ({configs.length})
            </h2>
            <div className="mt-4 overflow-x-auto">
              <table className="min-w-full text-left text-xs">
                <thead className="text-gray-500 dark:text-gray-400">
                  <tr>
                    <th className="py-2 pr-3">Type</th>
                    <th className="py-2 pr-3">Scope</th>
                    <th className="py-2 pr-3">Debit</th>
                    <th className="py-2 pr-3">Credit</th>
                    <th className="py-2 pr-3">Effective</th>
                    <th className="py-2 pr-3">Version</th>
                    <th className="py-2 pr-3">Status</th>
                    <th className="py-2">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {configs.length === 0 && (
                    <tr>
                      <td colSpan={8} className="py-6 text-center text-gray-500 dark:text-gray-400">
                        No configurations for this area yet.
                      </td>
                    </tr>
                  )}
                  {configs.map((config) => {
                    const definition = financialEventDefinition(config.event_type)
                    return (
                      <tr key={config.id} className="border-t border-gray-100 dark:border-gray-700">
                        <td className="py-2 pr-3">
                          <div className="font-medium text-gray-900 dark:text-white">
                            {definition?.label ?? config.event_type}
                          </div>
                          <div className="text-gray-500 dark:text-gray-400">
                            {config.dealer_arrangement || "UPPF"}
                            {config.settlement_direction ? ` · ${config.settlement_direction}` : ""}
                            {config.settlement_type ? ` · ${config.settlement_type}` : ""}
                            {config.principal_agent ? ` · ${config.principal_agent}` : ""}
                            {config.revenue_presentation ? ` · ${config.revenue_presentation}` : ""}
                          </div>
                        </td>
                        <td className="py-2 pr-3">
                          {config.requires_contract_reference ? "Contract" : "No contract"}
                          {" · "}
                          {config.requires_evidence_reference ? "Evidence" : "No evidence"}
                          {config.allow_over_settlement ? " · Over-settlement" : ""}
                        </td>
                        <td className="py-2 pr-3">{accountLabel(accounts, config.debit_account_id)}</td>
                        <td className="py-2 pr-3">{accountLabel(accounts, config.credit_account_id)}</td>
                        <td className="py-2 pr-3 whitespace-nowrap">
                          {config.effective_start_date} → {config.effective_end_date}
                        </td>
                        <td className="py-2 pr-3">v{config.version}</td>
                        <td className="py-2 pr-3">
                          <span className={`inline-flex rounded-full px-2 py-0.5 font-medium ${statusClass(config.status)}`}>
                            {config.status}
                          </span>
                        </td>
                        <td className="py-2">
                          {config.status === "draft" && (
                            <button
                              className={buttonClass}
                              disabled={busy}
                              onClick={() => approveConfig(config.id)}
                              type="button"
                            >
                              Approve
                            </button>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  )
}
