const STATUS_LABEL: Record<string, string> = {
  ready: "Verified",
  discrepancy: "Discrepancy",
  reconciliation_required: "Reconciliation required",
  configuration_missing: "Configuration missing",
  legal_confirmation_required: "Legal confirmation required",
  invalid_source: "Invalid source",
}

const STATUS_CLASS: Record<string, string> = {
  ready: "bg-emerald-50 text-emerald-700 border-emerald-200",
  discrepancy: "bg-amber-50 text-amber-800 border-amber-200",
  reconciliation_required: "bg-amber-50 text-amber-800 border-amber-200",
  configuration_missing: "bg-red-50 text-red-700 border-red-200",
  legal_confirmation_required: "bg-red-50 text-red-700 border-red-200",
  invalid_source: "bg-red-50 text-red-700 border-red-200",
}

export function petroleumStatusLabel(status: string | null | undefined): string {
  return STATUS_LABEL[status ?? ""] ?? "Not calculated"
}

export function petroleumStatusClass(status: string | null | undefined): string {
  return STATUS_CLASS[status ?? ""] ?? "bg-slate-100 text-slate-600 border-slate-200"
}

export function isPetroleumLevyResolvedClient(status: string | null | undefined): boolean {
  return status === "ready" || status === "discrepancy"
}

export function petroleumTreatmentLabel(
  treatment: string | null | undefined
): string {
  if (treatment === "included") return "Included in supplier price"
  if (treatment === "separate") return "Separately charged by supplier"
  return "—"
}

const VAT_TREATMENT_LABEL: Record<string, string> = {
  standard: "Standard-rated",
  zero_rated: "Zero-rated",
  exempt: "Exempt",
  out_of_scope: "Out of scope",
  taxable: "Taxable",
}

export function petroleumVatTreatmentLabel(
  treatment: string | null | undefined
): string {
  return VAT_TREATMENT_LABEL[treatment ?? ""] ?? "Not recorded"
}
