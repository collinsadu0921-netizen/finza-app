/**
 * Stage 09 read-side loader. It never recalculates tax; it composes stored
 * workpapers, lines, filings and payment evidence for the UI.
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import {
  calculateOutstanding,
  calculateStatutoryDueDate,
  filingStatusFromRecords,
  sumAmounts,
} from "./calculations"
import type {
  StatutoryComponentStatus,
  StatutoryFiling,
  StatutoryObligationConfig,
  StatutoryPayment,
  StatutoryWorkpaper,
  StatutoryWorkpaperLine,
  StatutoryWorkpaperView,
} from "./types"

type Row = Record<string, any>

export type StatutoryDataset = {
  components: Array<{ id: string; code: string; name: string; classification: string }>
  configs: StatutoryObligationConfig[]
  workpapers: StatutoryWorkpaperView[]
  payments: StatutoryPayment[]
}

function numberText(value: unknown): string {
  return value == null ? "0.00" : String(value)
}

function resolveConfig(
  configs: StatutoryObligationConfig[],
  componentId: string,
  periodStart: string,
  periodEnd: string
): StatutoryObligationConfig | null {
  return (
    configs
      .filter(
        (config) =>
          config.component_id === componentId &&
          config.status === "approved" &&
          config.effective_start_date <= periodStart &&
          config.effective_end_date >= periodEnd
      )
      .sort((a, b) => b.version - a.version)[0] ?? null
  )
}

export async function loadStatutoryDataset(
  supabase: SupabaseClient,
  businessId: string
): Promise<StatutoryDataset> {
  const [
    componentRes,
    configRes,
    workpaperRes,
    lineRes,
    filingRes,
    paymentRes,
    bankRes,
  ] = await Promise.all([
    supabase
      .from("petroleum_price_components")
      .select("id, code, name, classification")
      .order("code"),
    supabase
      .from("petroleum_statutory_obligation_configs")
      .select("*")
      .eq("business_id", businessId)
      .order("version", { ascending: false }),
    supabase
      .from("petroleum_statutory_workpapers")
      .select("*")
      .eq("business_id", businessId)
      .order("period_start_date", { ascending: false })
      .order("version", { ascending: false })
      .limit(200),
    supabase
      .from("petroleum_statutory_workpaper_lines")
      .select("*")
      .eq("business_id", businessId)
      .order("component_code")
      .limit(5000),
    supabase
      .from("petroleum_statutory_filings")
      .select("*")
      .eq("business_id", businessId)
      .order("version", { ascending: false })
      .limit(2000),
    supabase
      .from("petroleum_statutory_payments")
      .select("*")
      .eq("business_id", businessId)
      .order("payment_date", { ascending: false })
      .limit(5000),
    supabase
      .from("bank_transactions")
      .select("id, matches")
      .eq("business_id", businessId)
      .eq("status", "matched")
      .is("deleted_at", null)
      .limit(5000),
  ])

  const components = ((componentRes.data ?? []) as Row[]).map((row) => ({
    id: row.id,
    code: row.code,
    name: row.name,
    classification: row.classification,
  }))
  const configs = (configRes.data ?? []) as StatutoryObligationConfig[]
  const workpapers = (workpaperRes.data ?? []) as StatutoryWorkpaper[]
  const lines = (lineRes.data ?? []) as StatutoryWorkpaperLine[]
  const filings = (filingRes.data ?? []) as StatutoryFiling[]
  const payments = (paymentRes.data ?? []) as StatutoryPayment[]
  const bankMatches = (bankRes.data ?? []) as Array<{ matches?: unknown }>

  const bankMatchedJournalIds = new Set<string>()
  for (const bank of bankMatches) {
    if (bank.matches == null) continue
    const raw = JSON.stringify(bank.matches)
    for (const payment of payments) {
      if (payment.journal_entry_id && raw.includes(payment.journal_entry_id)) {
        bankMatchedJournalIds.add(payment.journal_entry_id)
      }
    }
  }

  const linesByWorkpaper = new Map<string, StatutoryWorkpaperLine[]>()
  for (const line of lines) {
    const key = line.workpaper_id
    if (!key) continue
    const list = linesByWorkpaper.get(key) ?? []
    list.push(line)
    linesByWorkpaper.set(key, list)
  }

  const views: StatutoryWorkpaperView[] = workpapers.map((workpaper) => {
    const workpaperLines = linesByWorkpaper.get(workpaper.id) ?? []
    const componentIds = Array.from(new Set(workpaperLines.map((line) => line.component_id)))
    const statuses: StatutoryComponentStatus[] = componentIds.map((componentId) => {
      const componentLines = workpaperLines.filter((line) => line.component_id === componentId)
      const component = components.find((item) => item.id === componentId)
      const calculated = sumAmounts(componentLines.map((line) => line.calculated_amount))
      const recognized = sumAmounts(componentLines.map((line) => line.recognized_liability))
      const componentFilings = filings
        .filter(
          (filing) =>
            filing.component_id === componentId &&
            filing.period_start_date === workpaper.period_start_date &&
            filing.period_end_date === workpaper.period_end_date
        )
        .sort((a, b) => b.version - a.version)
      const filing = componentFilings[0] ?? null
      const filingStatus = filingStatusFromRecords(componentFilings).status
      const filingAmount =
        filing && ["filed", "amendment_required", "amended"].includes(filing.status)
          ? numberText(filing.filed_amount)
          : "0.00"
      const componentPayments = payments.filter(
        (payment) =>
          payment.component_id === componentId &&
          payment.period_start_date === workpaper.period_start_date &&
          payment.period_end_date === workpaper.period_end_date
      )
      const base = filingAmount !== "0.00" ? filingAmount : recognized
      const outstanding = calculateOutstanding(
        base,
        componentPayments.map((payment) => ({
          entry_type: payment.entry_type,
          amount: payment.amount,
          journal_entry_id: payment.journal_entry_id,
        }))
      )
      const linkedIds = componentPayments
        .map((payment) => payment.journal_entry_id)
        .filter((id): id is string => Boolean(id))
      const paymentReconciled =
        linkedIds.length > 0 && linkedIds.every((id) => bankMatchedJournalIds.has(id))
      const config = resolveConfig(
        configs,
        componentId,
        workpaper.period_start_date,
        workpaper.period_end_date
      )
      const dueDate = config
        ? calculateStatutoryDueDate(workpaper.period_end_date, config)
        : null
      return {
        component_id: componentId,
        component_code: component?.code ?? componentLines[0]?.component_code ?? "-",
        component_name: component?.name ?? componentLines[0]?.component_name ?? "-",
        calculated_amount: calculated,
        recognized_liability: recognized,
        filed_amount: filingAmount,
        filing_status: filingStatus,
        filing_id: filing?.id ?? null,
        filing_reference: filing?.acknowledgement_reference ?? null,
        filing_date: filing?.filing_date ?? null,
        due_date: dueDate,
        paid_amount: outstanding.paid,
        linked_paid_amount: outstanding.linkedPaid,
        payment_reconciled: paymentReconciled,
        outstanding: outstanding.outstanding,
        payment_status:
          recognized === "0.00" && filingAmount === "0.00"
            ? "not_applicable"
            : outstanding.paymentStatus,
        required_document_codes: config?.required_document_codes ?? [],
        evidence_reference: filing?.evidence_reference ?? null,
        responsible_entity: config?.responsible_entity ?? null,
        return_type: config?.return_type ?? null,
      }
    })
    return { ...workpaper, lines: workpaperLines, components: statuses }
  })

  return { components, configs, workpapers: views, payments }
}
