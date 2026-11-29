/**
 * Stage 14 Fix 05 — resolve the approved SPT accounting policy for one
 * petroleum invoice line.
 *
 * The legal responsibility for SPT is configuration-driven:
 *  - `omc_remits`  → the OMC recognises an SPT payable on its customer invoice.
 *  - `bidec_remits` → SPT is accounted for upstream; the customer invoice keeps
 *    the levy disclosure but does not create an OMC SPT payable.
 *
 * A missing, ambiguous or incomplete approved policy fails closed. No rate,
 * liability or remitter is inferred from a product name or a client payload.
 */

import type { SupabaseClient } from "@supabase/supabase-js"

export type InvoiceSptRemittingArrangement = "omc_remits" | "bidec_remits"

export type InvoiceSptPolicy = {
  id: string
  version: number
  remittingArrangement: InvoiceSptRemittingArrangement
  liabilityAccountId: string | null
  effectiveStart: string
  effectiveEnd: string
}

export type InvoiceSptPolicyResult =
  | { ok: true; policy: InvoiceSptPolicy }
  | { ok: false; code: string; error: string; status: number }

function fail(status: number, code: string, error: string): InvoiceSptPolicyResult {
  return { ok: false, code, error, status }
}

export async function resolveInvoiceSptPolicy(
  supabase: SupabaseClient,
  businessId: string,
  productId: string,
  transactionDate: string,
  componentCode = "SPT"
): Promise<InvoiceSptPolicyResult> {
  const { data: component, error: componentError } = await supabase
    .from("petroleum_price_components")
    .select("id")
    .eq("code", componentCode.toUpperCase())
    .maybeSingle()

  if (componentError) {
    return fail(
      503,
      "PETROLEUM_SPT_COMPONENT_LOOKUP_FAILED",
      "The Special Petroleum Tax component could not be loaded."
    )
  }
  if (!component?.id) {
    return fail(
      422,
      "PETROLEUM_SPT_POLICY_UNRESOLVED",
      "No Special Petroleum Tax component is configured. An approved accounting policy is required before this invoice can be issued."
    )
  }

  const { data: policies, error: policyError } = await supabase
    .from("petroleum_tax_business_policies")
    .select(
      "id, version, remitting_arrangement, liability_account_id, effective_start_date, effective_end_date"
    )
    .eq("business_id", businessId)
    .eq("product_id", productId)
    .eq("component_id", component.id)
    .eq("status", "approved")
    .lte("effective_start_date", transactionDate)
    .gte("effective_end_date", transactionDate)
    .order("version", { ascending: false })

  if (policyError) {
    return fail(
      503,
      "PETROLEUM_SPT_POLICY_LOOKUP_FAILED",
      "The approved Special Petroleum Tax accounting policy could not be loaded."
    )
  }

  const rows = Array.isArray(policies) ? policies : []
  if (rows.length === 0) {
    return fail(
      422,
      "PETROLEUM_SPT_POLICY_UNRESOLVED",
      "No approved Special Petroleum Tax accounting policy covers this product and transaction date. The invoice cannot be issued until the policy is approved."
    )
  }
  if (rows.length > 1) {
    return fail(
      422,
      "PETROLEUM_SPT_POLICY_CONFLICT",
      "More than one approved Special Petroleum Tax accounting policy covers this product and transaction date. Resolve the configuration conflict before issuing the invoice."
    )
  }

  const row = rows[0] as Record<string, unknown>
  const arrangement = row.remitting_arrangement
  if (arrangement !== "omc_remits" && arrangement !== "bidec_remits") {
    return fail(
      422,
      "PETROLEUM_SPT_POLICY_UNRESOLVED",
      "The approved Special Petroleum Tax policy has no supported remitting arrangement."
    )
  }

  const liabilityAccountId =
    row.liability_account_id == null ? null : String(row.liability_account_id)
  if (arrangement === "omc_remits" && !liabilityAccountId) {
    return fail(
      422,
      "PETROLEUM_SPT_POLICY_UNRESOLVED",
      "The approved Special Petroleum Tax policy requires an SPT liability account before the invoice can be issued."
    )
  }

  return {
    ok: true,
    policy: {
      id: String(row.id),
      version: Number(row.version),
      remittingArrangement: arrangement,
      liabilityAccountId,
      effectiveStart: String(row.effective_start_date ?? "").slice(0, 10),
      effectiveEnd: String(row.effective_end_date ?? "").slice(0, 10),
    },
  }
}
