import { NextRequest, NextResponse } from "next/server"
import { getPetroleumTaxRuleAdminContext } from "@/lib/service/petroleumTax/ruleAdminAuth"
import { validatePetroleumLiabilityConfigInput } from "@/lib/service/petroleumTax/taxRuleValidation"
import { petroleumTaxRuleRpcErrorResponse } from "@/lib/service/petroleumTax/referenceDataApiHelpers"

/**
 * Platform-administrator maintenance of petroleum legal liability & remittance
 * configurations (Stage 03). Supports OMC-remits and BIDEC-remits without
 * assuming either applies universally. Unconfirmed legal positions (e.g.
 * under Customs Act 1179) are recorded as 'legal_confirmation_required' and
 * can never be approved.
 */
export async function GET() {
  try {
    const auth = await getPetroleumTaxRuleAdminContext()
    if (!auth.ok) return auth.response
    const { admin } = auth

    const { data: configs, error } = await admin
      .from("petroleum_tax_liability_configs")
      .select(
        `id, component_id, product_id, source_id, version,
         effective_start_date, effective_end_date,
         liable_party, collecting_party, remitting_party, payee_authority, tax_point,
         legal_position, notes, status,
         created_by, created_at, submitted_by, submitted_at, approved_by, approved_at,
         superseded_by_config_id, superseded_at,
         petroleum_price_components(code, name, classification),
         petroleum_products(code, name, unit),
         petroleum_reference_sources(id, issuing_authority, document_title, version_label)`
      )
      .order("created_at", { ascending: false })
    if (error) throw error

    return NextResponse.json({ liability_configs: configs ?? [] })
  } catch (err: any) {
    console.error("GET /api/service/petroleum-tax/admin/liability-configs error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await getPetroleumTaxRuleAdminContext()
    if (!auth.ok) return auth.response
    const { user, admin } = auth

    const body = await request.json().catch(() => null)
    const validated = validatePetroleumLiabilityConfigInput(body)
    if (!validated.ok) {
      return NextResponse.json({ error: validated.error }, { status: 400 })
    }
    const input = validated.value

    const { data, error } = await admin.rpc("upsert_petroleum_tax_liability_config", {
      p_config_id: input.config_id,
      p_component_id: input.component_id,
      p_product_id: input.product_id,
      p_source_id: input.source_id,
      p_effective_start_date: input.effective_start_date,
      p_effective_end_date: input.effective_end_date,
      p_liable_party: input.liable_party,
      p_collecting_party: input.collecting_party,
      p_remitting_party: input.remitting_party,
      p_payee_authority: input.payee_authority,
      p_tax_point: input.tax_point,
      p_legal_position: input.legal_position,
      p_notes: input.notes,
      p_submit_for_review: input.submit_for_review,
      p_performed_by: user.id,
    })

    if (error) {
      console.error("POST /api/service/petroleum-tax/admin/liability-configs error:", error)
      return petroleumTaxRuleRpcErrorResponse(error) ?? NextResponse.json({ error: "Internal error" }, { status: 500 })
    }

    const config = Array.isArray(data) ? data[0] : data
    if (!config) {
      return NextResponse.json({ error: "Internal error" }, { status: 500 })
    }
    return NextResponse.json({ liability_config: config }, { status: 201 })
  } catch (err: any) {
    console.error("POST /api/service/petroleum-tax/admin/liability-configs error:", err)
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 })
  }
}
