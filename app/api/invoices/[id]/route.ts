import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { resolveBusinessScopeForUser } from "@/lib/business"
import { getUserRole } from "@/lib/userRoles"
import { calculateTaxes, getLegacyTaxAmounts } from "@/lib/taxEngine"
import { legacyToCanonicalResult } from "@/lib/taxEngine/adapters"
import { deriveLegacyGhanaTaxAmounts, getTaxEngineCode } from "@/lib/taxEngine/helpers"
import { getGhanaEngineVersion } from "@/lib/taxEngine/jurisdictions/ghana-shared"
import { toTaxLinesJsonb } from "@/lib/taxEngine/serialize"
import {
  enrichGhanaTaxResultWithScheduleMetadata,
  fetchGhanaEvatLevyScheduleMetadataMap,
} from "@/lib/tax/ghanaTaxScheduleMetadata"
import { createAuditLog } from "@/lib/auditLog"
import { normalizeCountry } from "@/lib/payments/eligibility"
import { createReconciliationEngine } from "@/lib/accounting/reconciliation/engine-impl"
import { ReconciliationContext, ReconciliationStatus } from "@/lib/accounting/reconciliation/types"
import { logReconciliationMismatch } from "@/lib/accounting/reconciliation/mismatch-logger"
import { enforceServiceIndustryFinancialWrite } from "@/lib/serviceWorkspace/enforceServiceIndustryFinancialWrite"
import {
  mapInvoiceItemsForInsert,
  validateInvoiceLineMaterials,
} from "@/lib/invoices/validateInvoiceLineMaterials"
import {
  calculateInvoicePetroleumLine,
  hasConflictingProductIdentity,
  isPetroleumLevyResolved,
  toInvoicePetroleumItemColumns,
  type InvoicePetroleumVatClassification,
} from "@/lib/invoices/petroleumLevy"
import {
  hasDueSpt,
  isPetroleumVatTreatment,
  splitInvoiceLinesForPetroleumVat,
} from "@/lib/tax/petroleumVat"
import type { PetroleumLevyResult } from "@/lib/bills/petroleumLevy"
import {
  lineFulfilledQuantity,
  lineReturnedQuantity,
  remainingToFulfilQuantity,
  returnableQuantity,
} from "@/lib/invoices/invoiceMaterialReturnUi"

type InvoicePetroleumLine = {
  result: PetroleumLevyResult
  vat: InvoicePetroleumVatClassification
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Handle Next.js 16 params (can be Promise)
    const resolvedParams = await Promise.resolve(params)
    const invoiceId = resolvedParams.id

    if (!invoiceId) {
      return NextResponse.json(
        { error: "Invoice ID is required" },
        { status: 400 }
      )
    }

    const supabase = await createSupabaseServerClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const requestedBusinessId = new URL(request.url).searchParams.get("business_id")

    // Resolve invoice by id first — do not filter by selected/stale business context.
    const { data: invoiceCheck, error: checkError } = await supabase
      .from("invoices")
      .select("id, business_id, deleted_at")
      .eq("id", invoiceId)
      .maybeSingle()

    if (checkError) {
      console.error("Error checking invoice:", checkError)
      return NextResponse.json(
        { error: "Error checking invoice", details: checkError.message },
        { status: 500 }
      )
    }

    if (!invoiceCheck) {
      return NextResponse.json(
        { error: "Invoice not found" },
        { status: 404 }
      )
    }

    if (invoiceCheck.deleted_at) {
      return NextResponse.json(
        { error: "Invoice has been deleted" },
        { status: 404 }
      )
    }

    const invoiceBusinessId = invoiceCheck.business_id
    const role = await getUserRole(supabase, user.id, invoiceBusinessId)
    if (!role) {
      return NextResponse.json(
        { error: "Invoice not found" },
        { status: 404 }
      )
    }

    // Stale/wrong requested business_id is ignored when the user can access the invoice tenant.
    const scopedBusinessId = invoiceBusinessId
    if (
      requestedBusinessId &&
      requestedBusinessId.trim() !== invoiceBusinessId
    ) {
      console.info(
        "GET /api/invoices/[id]: ignoring stale business_id query param",
        { invoiceId, requestedBusinessId, invoiceBusinessId }
      )
    }

    const { data: invoice, error: invoiceError } = await supabase
      .from("invoices")
      .select(
        `
        *,
        customers (
          id,
          name,
          email,
          phone,
          whatsapp_phone,
          address,
          tin
        ),
        businesses (
          id,
          address_country
        )
      `
      )
      .eq("id", invoiceId)
      .eq("business_id", scopedBusinessId)
      .is("deleted_at", null)
      .single()

    if (invoiceError || !invoice) {
      console.error("Error fetching invoice:", invoiceError)
      return NextResponse.json(
        { error: "Invoice not found", details: invoiceError?.message },
        { status: 404 }
      )
    }

    // READ-TIME SAFETY NET: Auto-correct status if out of sync with ledger
    // Ledger reality (payments + credits) is the source of truth
    // Status is DERIVED, never authoritative
    // Include `paid` in this path: after payment reversal the row can still say "paid"
    // while payments are gone — the old guard skipped `paid` entirely, so the UI never healed.
    const skipRecalcStatuses = new Set(["draft", "cancelled", "void"])
    const paymentDerivedStatuses = new Set(["sent", "partially_paid", "partial", "paid", "overdue"])
    if (invoice && !skipRecalcStatuses.has(invoice.status) && paymentDerivedStatuses.has(invoice.status)) {
      await supabase.rpc("recalculate_invoice_status", { p_invoice_id: invoiceId })

      const { data: correctedInvoice } = await supabase
        .from("invoices")
        .select("status, paid_at")
        .eq("id", invoiceId)
        .single()

      if (correctedInvoice) {
        invoice.status = correctedInvoice.status
        invoice.paid_at = correctedInvoice.paid_at
      }
    }

    // If invoice was created from an order, fetch order details separately
    if (invoice.source_type === "order" && invoice.source_id) {
      const { data: orderData } = await supabase
        .from("orders")
        .select("id")
        .eq("id", invoice.source_id)
        .single()
      
      if (orderData) {
        // Add order reference to invoice object (orders table doesn't have order_number, so we generate it)
        ;(invoice as any).orders = {
          id: orderData.id,
          order_number: `ORD-${orderData.id.substring(0, 8).toUpperCase()}`,
        }
      }
    }

    const { data: items, error: itemsError } = await supabase
      .from("invoice_items")
      .select(
        `
        *,
        products_services (
          id,
          name,
          type
        )
      `
      )
      .eq("invoice_id", invoiceId)
      .order("created_at", { ascending: true })

    if (itemsError) {
      console.error("Error fetching invoice items:", itemsError)
    }

    // Get payments
    const { data: payments, error: paymentsError } = await supabase
      .from("payments")
      .select("*")
      .eq("invoice_id", invoiceId)
      .is("deleted_at", null)
      .order("date", { ascending: false })

    if (paymentsError) {
      console.error("Error fetching payments:", paymentsError)
    }

    // Get credit notes
    const { data: creditNotes, error: creditNotesError } = await supabase
      .from("credit_notes")
      .select("id, business_id, invoice_id, credit_number, date, reason, subtotal, nhil, getfund, covid, vat, total_tax, total, status, notes, public_token, created_at, updated_at, deleted_at, tax_lines, tax_engine_code, tax_engine_effective_from, tax_jurisdiction")
      .eq("invoice_id", invoiceId)
      .is("deleted_at", null)
      .order("date", { ascending: false })

    if (creditNotesError) {
      console.error("Error fetching credit notes:", creditNotesError)
    }

    // Read-only reconciliation for display: log mismatches, surface warning
    let reconciliationWarning: { status: string; expectedBalance: number; ledgerBalance: number; delta: number } | undefined
    if (invoice?.business_id) {
      try {
        const engine = createReconciliationEngine(supabase)
        const result = await engine.reconcileInvoice(
          { businessId: invoice.business_id, invoiceId },
          ReconciliationContext.DISPLAY
        )
        if (result.status !== ReconciliationStatus.OK) {
          logReconciliationMismatch(result)
          reconciliationWarning = {
            status: result.status,
            expectedBalance: Number(result.expectedBalance ?? 0),
            ledgerBalance: Number(result.ledgerBalance ?? 0),
            delta: Number(result.delta ?? 0),
          }
        }
      } catch (_err) {
        // Do not block or change response on reconcile failure
      }
    }

    // Enrich material lines with fulfilment / stock summary (read-only)
    let enrichedItems = items || []
    if (enrichedItems.length > 0) {
      const materialItemIds = enrichedItems
        .filter((it: { material_id?: string | null }) => it.material_id)
        .map((it: { id: string }) => it.id)

      if (materialItemIds.length > 0) {
        const materialIds = [
          ...new Set(
            enrichedItems
              .map((it: { material_id?: string | null }) => it.material_id)
              .filter(Boolean) as string[]
          ),
        ]

        const [fulfilmentsResult, stockResult] = await Promise.all([
          supabase
            .from("invoice_material_fulfilments")
            .select(
              "id, invoice_item_id, quantity, quantity_returned, unit_cost, total_cost, status, movement_id, journal_entry_id, created_at"
            )
            .eq("invoice_id", invoiceId)
            .in("invoice_item_id", materialItemIds)
            .order("created_at", { ascending: true }),
          materialIds.length
            ? supabase
                .from("service_material_inventory")
                .select("id, name, quantity_on_hand")
                .eq("business_id", scopedBusinessId)
                .in("id", materialIds)
            : Promise.resolve({
                data: [] as { id: string; name: string; quantity_on_hand: number }[],
                error: null,
              }),
        ])

        if (fulfilmentsResult.error) {
          console.error(
            "Error fetching invoice_material_fulfilments:",
            fulfilmentsResult.error
          )
        }
        if (stockResult.error) {
          console.error(
            "Error fetching service_material_inventory for invoice items:",
            stockResult.error
          )
        }

        const fulfilments = fulfilmentsResult.data
        const stockRows = stockResult.data
        const fulfilmentIds = (fulfilments ?? []).map((f) => f.id)

        const { data: returnRows, error: returnsError } =
          fulfilmentIds.length > 0
            ? await supabase
                .from("invoice_material_fulfilment_returns")
                .select(
                  "id, fulfilment_id, quantity, quantity_undone, unit_cost, total_cost, status, movement_id, journal_entry_id, created_at"
                )
                .in("fulfilment_id", fulfilmentIds)
                .order("created_at", { ascending: true })
            : { data: [], error: null }

        if (returnsError) {
          console.error(
            "Error fetching invoice_material_fulfilment_returns:",
            returnsError
          )
        }

        type EnrichedReturn = {
          id: string
          fulfilment_id: string
          quantity: number
          quantity_undone?: number | null
          unit_cost?: number | null
          total_cost?: number | null
          status?: string | null
          movement_id?: string | null
          journal_entry_id?: string | null
          created_at?: string | null
          undoable_quantity: number
        }
        type EnrichedFulfilment = {
          id: string
          invoice_item_id: string
          quantity: number
          quantity_returned?: number | null
          unit_cost?: number | null
          total_cost?: number | null
          status?: string | null
          movement_id?: string | null
          journal_entry_id?: string | null
          created_at?: string | null
          returned_gross_quantity: number
          undo_return_quantity: number
          net_returned_quantity: number
          returns: EnrichedReturn[]
        }

        const returnsByFulfilment = new Map<string, EnrichedReturn[]>()
        for (const r of returnRows ?? []) {
          const key = String(r.fulfilment_id)
          const list = returnsByFulfilment.get(key) ?? []
          list.push({
            ...r,
            undoable_quantity: Math.max(
              0,
              Math.round(
                ((Number(r.quantity) || 0) - (Number(r.quantity_undone) || 0)) * 10000
              ) / 10000
            ),
          })
          returnsByFulfilment.set(key, list)
        }

        const stockById = new Map(
          (stockRows ?? []).map((s) => [s.id, s])
        )
        const fulfilmentsByItem = new Map<string, EnrichedFulfilment[]>()
        for (const f of fulfilments ?? []) {
          const key = String(f.invoice_item_id)
          const list = fulfilmentsByItem.get(key) ?? []
          const returns = returnsByFulfilment.get(String(f.id)) ?? []
          const returnedGross = returns.reduce(
            (sum, row) => sum + (Number(row.quantity) || 0),
            0
          )
          const undoneTotal = returns.reduce(
            (sum, row) => sum + (Number(row.quantity_undone) || 0),
            0
          )
          list.push({
            ...f,
            returned_gross_quantity: Math.round(returnedGross * 10000) / 10000,
            undo_return_quantity: Math.round(undoneTotal * 10000) / 10000,
            net_returned_quantity: Number(f.quantity_returned) || 0,
            returns,
          })
          fulfilmentsByItem.set(key, list)
        }

        enrichedItems = enrichedItems.map((it: Record<string, unknown>) => {
          if (!it.material_id) return it
          const stock = stockById.get(String(it.material_id))
          const itemFulfilments = fulfilmentsByItem.get(String(it.id)) ?? []
          const fulfilledGross = lineFulfilledQuantity(itemFulfilments)
          // quantity_returned on fulfilment is net (returns − undos)
          const netReturned = lineReturnedQuantity(itemFulfilments)
          const returnedGross = itemFulfilments.reduce(
            (sum, f) =>
              sum + (Number((f as { returned_gross_quantity?: number }).returned_gross_quantity) || 0),
            0
          )
          const undoReturned = itemFulfilments.reduce(
            (sum, f) =>
              sum + (Number((f as { undo_return_quantity?: number }).undo_return_quantity) || 0),
            0
          )
          const ordered = Number(it.qty) || 0
          const source = String(it.material_inventory_source ?? "")
          return {
            ...it,
            material_name: stock?.name ?? null,
            quantity_on_hand: stock != null ? Number(stock.quantity_on_hand) : null,
            // Gross fulfilled — do not net out returns (returns are separate).
            fulfilled_quantity: fulfilledGross,
            returned_quantity: Math.round(returnedGross * 10000) / 10000,
            undo_return_quantity: Math.round(undoReturned * 10000) / 10000,
            net_returned_quantity: netReturned,
            returnable_quantity: returnableQuantity(fulfilledGross, netReturned),
            remaining_fulfil_quantity:
              source === "direct_sale"
                ? remainingToFulfilQuantity(ordered, fulfilledGross)
                : 0,
            fulfilments: itemFulfilments,
          }
        })
      }
    }

    const payload: Record<string, unknown> = {
      invoice,
      items: enrichedItems,
      payments: payments || [],
      creditNotes: creditNotes || [],
    }
    if (reconciliationWarning) (payload as any).reconciliationWarning = reconciliationWarning

    return NextResponse.json(payload)
  } catch (error: any) {
    console.error("Error fetching invoice:", error)
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 }
    )
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Handle Next.js 16 params (can be Promise)
    const resolvedParams = await Promise.resolve(params)
    const invoiceId = resolvedParams.id

    if (!invoiceId) {
      return NextResponse.json(
        { error: "Invoice ID is required", code: "MISSING_ID" },
        { status: 400 }
      )
    }

    const supabase = await createSupabaseServerClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const requestedBusinessId = new URL(request.url).searchParams.get("business_id")
    const body = await request.json()
    const bodyBusinessId =
      typeof body?.business_id === "string" ? body.business_id.trim() : ""
    const scope = await resolveBusinessScopeForUser(
      supabase,
      user.id,
      requestedBusinessId || bodyBusinessId || null
    )
    if (!scope.ok) {
      return NextResponse.json({ error: scope.error }, { status: scope.status })
    }
    const scopedBusinessId = scope.businessId

    const writeDenied = await enforceServiceIndustryFinancialWrite(
      supabase,
      user.id,
      scopedBusinessId,
      "starter"
    )
    if (writeDenied) return writeDenied

    const {
      customer_id,
      invoice_number,
      issue_date,
      due_date,
      payment_terms,
      notes,
      footer_message,
      items,
      apply_taxes,
      status,
    } = body

    const { data: existingInvoice } = await supabase
      .from("invoices")
      .select("id, business_id, status, sent_at, paid_at, apply_taxes, invoice_number, issue_date")
      .eq("id", invoiceId)
      .eq("business_id", scopedBusinessId)
      .single()

    if (!existingInvoice) {
      return NextResponse.json(
        { error: "Invoice not found", code: "NOT_FOUND" },
        { status: 404 }
      )
    }

    // Enforce invoice immutability: Invoices are immutable after issued
    const { canEditInvoice } = await import("@/lib/documentState")
    if (!canEditInvoice(existingInvoice.status as any)) {
      return NextResponse.json(
        {
          error: `Cannot edit invoice with status "${existingInvoice.status}". Invoices are immutable after being issued. Only draft invoices can be edited.`,
          code: "IMMUTABILITY",
          details: { message: "Invoice immutability enforced" },
        },
        { status: 400 }
      )
    }

    const businessId = existingInvoice.business_id

    // If updating items, recalculate taxes
    let updateData: any = {
      updated_at: new Date().toISOString(),
    }

    let materialValidationForItems: Awaited<ReturnType<typeof validateInvoiceLineMaterials>> | null =
      null

    const petroleumByIndex = new Map<number, InvoicePetroleumLine>()
    let petroleumUnresolved = false

    if (items && items.length > 0) {
      materialValidationForItems = await validateInvoiceLineMaterials(
        supabase,
        businessId,
        items,
        { excludeInvoiceId: invoiceId }
      )
      if (!materialValidationForItems.ok) {
        return NextResponse.json(
          { error: materialValidationForItems.error },
          { status: materialValidationForItems.status }
        )
      }

      const petroleumTransactionDate = String(
        issue_date ?? existingInvoice.issue_date ?? new Date().toISOString().split("T")[0]
      ).split("T")[0]

      for (let index = 0; index < items.length; index += 1) {
        const item = items[index] as Record<string, unknown>
        const petroleumProductId = String(item.petroleum_product_id ?? "").trim()
        if (!petroleumProductId) continue
        if (hasConflictingProductIdentity(item)) {
          return NextResponse.json(
            {
              error:
                "A line cannot combine a petroleum product with an ordinary product, service or material. Keep one authoritative product identity per line.",
              code: "PETROLEUM_IDENTITY_CONFLICT",
              item_index: index,
            },
            { status: 422 }
          )
        }
        if (
          item.petroleum_charge_treatment !== undefined &&
          item.petroleum_charge_treatment !== null &&
          item.petroleum_charge_treatment !== "included"
        ) {
          return NextResponse.json(
            {
              error:
                "Separately charging petroleum levies on a customer invoice is not enabled. No approved policy or accounting integration currently supports it.",
              code: "PETROLEUM_INVOICE_TREATMENT_UNVERIFIED",
            },
            { status: 422 }
          )
        }
        const lineTotal =
          Math.round(
            ((Number(item.qty) || 0) * (Number(item.unit_price) || 0) -
              (Number(item.discount_amount) || 0)) *
              100
          ) / 100
        const levied = await calculateInvoicePetroleumLine(supabase, businessId, {
          productId: petroleumProductId,
          quantity: item.qty as string | number,
          transactionDate: petroleumTransactionDate,
          lineTotal,
        })
        if (!levied.ok) {
          return NextResponse.json(
            { error: levied.error, code: levied.code, item_index: index },
            { status: levied.status }
          )
        }
        petroleumByIndex.set(index, { result: levied.value, vat: levied.vat })
      }
      petroleumUnresolved = Array.from(petroleumByIndex.values()).some(
        (entry) => !isPetroleumLevyResolved(entry.result.status)
      )
      if (
        petroleumUnresolved &&
        status !== undefined &&
        status !== "draft"
      ) {
        return NextResponse.json(
          {
            error:
              "This invoice has a petroleum levy line that is not verified. Keep it in draft until the statutory configuration is resolved.",
            code: "PETROLEUM_LEVY_UNRESOLVED",
            petroleum_issues: Array.from(petroleumByIndex.values()).flatMap(
              (entry) => entry.result.issues
            ),
          },
          { status: 422 }
        )
      }

      // Act 879 s.1(2): SPT is due on each OMC supply. No invoice-side SPT
      // posting or batch linkage exists, so issuance must fail closed rather
      // than credit the SPT-bearing price wholly to revenue.
      const petroleumSptDue = Array.from(petroleumByIndex.values()).some((entry) =>
        hasDueSpt(entry.result.components)
      )
      if (petroleumSptDue && status !== undefined && status !== "draft") {
        return NextResponse.json(
          {
            error:
              "Special Petroleum Tax is due on this petroleum supply, but no verified invoice-side SPT liability posting or approved batch linkage exists. Keep the invoice in draft until an approved SPT accounting policy and batch linkage are configured.",
            code: "PETROLEUM_SPT_ACCOUNTING_UNRESOLVED",
          },
          { status: 422 }
        )
      }

      // Prepare line items for tax calculation
      const lineItems = items.map((item: any) => ({
        quantity: Number(item.qty) || 0,
        unit_price: Number(item.unit_price) || 0,
        discount_amount: Number(item.discount_amount) || 0,
      }))

      const shouldApplyTaxes = apply_taxes !== undefined ? apply_taxes : existingInvoice.apply_taxes !== false

      // Determine effective date: use sent_at if invoice has been sent, otherwise use issue_date
      // When updating a draft that becomes sent, we'll use the new sent_at timestamp
      const effectiveDate = existingInvoice.sent_at
        ? existingInvoice.sent_at
        : (issue_date || (existingInvoice as any).issue_date || new Date().toISOString().split("T")[0])
      const effectiveDateStr = String(effectiveDate).split("T")[0]

      // The approved classification resolved for each petroleum line is the
      // only authority for its VAT treatment; product names are not used.
      const petroleumVatByIndex = new Map<number, string>()
      for (const [index, entry] of petroleumByIndex) {
        petroleumVatByIndex.set(index, entry.vat.treatment)
      }
      const { taxableLineItems, exemptSubtotal: exemptPetroleumSubtotal } =
        splitInvoiceLinesForPetroleumVat(lineItems, petroleumVatByIndex)

      // Get business country for tax calculation
      const { data: business } = await supabase
        .from("businesses")
        .select("address_country")
        .eq("id", businessId)
        .single()

      const countryCode = normalizeCountry(business?.address_country ?? "GH") ?? "GH"
      const taxEngineCode = getTaxEngineCode(countryCode)
      let baseSubtotal: number
      let invoiceTotal: number
      let legacyTaxAmounts: ReturnType<typeof getLegacyTaxAmounts>
      let taxCalculationResult: ReturnType<typeof calculateTaxes> | null = null

      if (shouldApplyTaxes) {
        // Calculate taxes using shared tax engine (tax-inclusive mode)
        taxCalculationResult = calculateTaxes(
          taxableLineItems,
          business?.address_country,
          effectiveDateStr,
          true // tax-inclusive pricing
        )

        baseSubtotal = taxCalculationResult.subtotal_excl_tax + exemptPetroleumSubtotal
        invoiceTotal = taxCalculationResult.total_incl_tax + exemptPetroleumSubtotal
        legacyTaxAmounts = getLegacyTaxAmounts(taxCalculationResult)

        // Derive legacy Ghana tax columns from tax_lines
        // CRITICAL: Only derive Ghana taxes if country is GH
        const isGhana = countryCode === "GH"
        const legacyGhanaTaxes = isGhana
          ? deriveLegacyGhanaTaxAmounts(taxCalculationResult.taxLines)
          : { nhil: 0, getfund: 0, covid: 0, vat: 0 }

        // Canonical tax_lines shape (same as invoice create): lines + meta + pricing_mode
        let canonicalForPersist = legacyToCanonicalResult(
          taxCalculationResult,
          {
            jurisdiction: countryCode,
            effectiveDate: effectiveDateStr,
            taxInclusive: true,
          },
          getGhanaEngineVersion
        )
        if (isGhana) {
          const scheduleMap = await fetchGhanaEvatLevyScheduleMetadataMap(supabase, {
            effectiveDate: effectiveDateStr,
          })
          canonicalForPersist = enrichGhanaTaxResultWithScheduleMetadata(canonicalForPersist, scheduleMap)
        }
        updateData.tax_lines = toTaxLinesJsonb(canonicalForPersist)
        updateData.tax_engine_code = taxEngineCode
        updateData.tax_engine_effective_from = effectiveDateStr
        updateData.tax_jurisdiction = countryCode
        
        // Store legacy columns (derived from tax_lines for backward compatibility)
        // CRITICAL: Only populate nhil/getfund/covid for GH businesses
        updateData.subtotal = baseSubtotal
        updateData.nhil = isGhana ? Math.round(legacyGhanaTaxes.nhil * 100) / 100 : 0
        updateData.getfund = isGhana ? Math.round(legacyGhanaTaxes.getfund * 100) / 100 : 0
        updateData.covid = isGhana ? Math.round(legacyGhanaTaxes.covid * 100) / 100 : 0
        updateData.vat = Math.round(legacyGhanaTaxes.vat * 100) / 100 // VAT may exist for other countries
        updateData.total_tax = legacyTaxAmounts.totalTax
        updateData.total = invoiceTotal
      } else {
        // No taxes applied
        const subtotal = lineItems.reduce((sum: number, item: any) => {
          const lineTotal = item.quantity * item.unit_price
          const discount = item.discount_amount || 0
          return sum + lineTotal - discount
        }, 0)

        baseSubtotal = subtotal
        invoiceTotal = subtotal
        legacyTaxAmounts = {
          nhil: 0,
          getfund: 0,
          covid: 0,
          vat: 0,
          totalTax: 0,
          grandTotal: subtotal,
        }
        
        // Clear tax columns when taxes are disabled
        updateData.tax_lines = null
        updateData.tax_engine_code = null
        updateData.tax_engine_effective_from = null
        updateData.tax_jurisdiction = null
        updateData.subtotal = baseSubtotal
        updateData.nhil = 0
        updateData.getfund = 0
        updateData.covid = 0
        updateData.vat = 0
        updateData.total_tax = 0
        updateData.total = invoiceTotal
      }
    }

    // Update invoice fields
    // Changing the invoice date without resubmitting lines would leave the
    // petroleum breakdown tied to the old supply date.
    if (
      issue_date !== undefined &&
      existingInvoice.issue_date != null &&
      String(issue_date) !== String(existingInvoice.issue_date) &&
      (items === undefined || items.length === 0)
    ) {
      const { data: datedPetroleumLines } = await supabase
        .from("invoice_items")
        .select("petroleum_product_id")
        .eq("invoice_id", invoiceId)
      const hasPetroleum = (
        Array.isArray(datedPetroleumLines) ? datedPetroleumLines : []
      ).some((row: { petroleum_product_id?: string | null }) => row.petroleum_product_id)
      if (hasPetroleum) {
        return NextResponse.json(
          {
            error:
              "Changing the invoice date requires resubmitting the petroleum lines so the levy disclosure can be recalculated.",
            code: "PETROLEUM_RECALC_REQUIRED",
          },
          { status: 422 }
        )
      }
    }

    // Issuing without resubmitting lines must still respect a levy that was
    // unresolved when the lines were last saved. The DB trigger is the final
    // backstop.
    if (
      (items === undefined || items.length === 0) &&
      status !== undefined &&
      status !== "draft"
    ) {
      const { data: storedPetroleumLines } = await supabase
        .from("invoice_items")
        .select(
          "petroleum_product_id, petroleum_calculation_status, petroleum_charge_treatment, petroleum_levies, petroleum_vat_classification_id, petroleum_vat_treatment"
        )
        .eq("invoice_id", invoiceId)
      const storedRows = Array.isArray(storedPetroleumLines) ? storedPetroleumLines : []
      const unresolved = storedRows.some(
        (row: {
          petroleum_calculation_status?: string | null
          petroleum_charge_treatment?: string | null
        }) =>
          !isPetroleumLevyResolved(row.petroleum_calculation_status) ||
          (row.petroleum_charge_treatment != null &&
            row.petroleum_charge_treatment !== "included")
      )
      if (unresolved) {
        return NextResponse.json(
          {
            error:
              "This invoice has a petroleum levy line that is not verified. Keep it in draft until the statutory configuration is resolved.",
            code: "PETROLEUM_LEVY_UNRESOLVED",
          },
          { status: 422 }
        )
      }
      const storedVatUnresolved = storedRows.some(
        (row: {
          petroleum_product_id?: string | null
          petroleum_vat_classification_id?: string | null
          petroleum_vat_treatment?: string | null
        }) =>
          row.petroleum_product_id != null &&
          (!row.petroleum_vat_classification_id ||
            !isPetroleumVatTreatment(row.petroleum_vat_treatment))
      )
      if (storedVatUnresolved) {
        return NextResponse.json(
          {
            error:
              "This invoice has a petroleum line without an approved VAT classification. Keep it in draft until the classification is configured.",
            code: "PETROLEUM_VAT_CLASSIFICATION_UNRESOLVED",
          },
          { status: 422 }
        )
      }
      const storedSptDue = storedRows.some((row: { petroleum_levies?: unknown }) =>
        hasDueSpt(row.petroleum_levies as any)
      )
      if (storedSptDue) {
        return NextResponse.json(
          {
            error:
              "Special Petroleum Tax is due on this petroleum supply, but no verified invoice-side SPT liability posting or approved batch linkage exists. Keep the invoice in draft until an approved SPT accounting policy and batch linkage are configured.",
            code: "PETROLEUM_SPT_ACCOUNTING_UNRESOLVED",
          },
          { status: 422 }
        )
      }
    }

    if (customer_id !== undefined) updateData.customer_id = customer_id
    
    // Invoice number is system-controlled - reject manual changes
    // If invoice was created from an order, invoice number is NEVER editable
    if (invoice_number) {
      // Check if invoice was created from an order
      const { data: invoiceWithSource } = await supabase
        .from("invoices")
        .select("source_type, source_id")
        .eq("id", invoiceId)
        .single()
      
      if (invoiceWithSource?.source_type === "order") {
        return NextResponse.json(
          { error: "Invoice numbers cannot be changed for invoices created from orders. Invoice numbers are system-generated and sequential.", code: "VALIDATION" },
          { status: 400 }
        )
      }
      
      // If invoice is draft and invoice_number is being provided, ignore it (system will assign on issue)
      if (existingInvoice.status !== "draft") {
        // If invoice is already issued, prevent any invoice number changes
        return NextResponse.json(
          { error: "Invoice numbers cannot be changed after the invoice is issued.", code: "VALIDATION" },
          { status: 400 }
        )
      }
      // For drafts, ignore the provided invoice_number - it will be assigned by system when status changes to "sent"
      console.warn("Manual invoice_number change ignored for draft invoice - system will assign when issued")
    }
    
    // INVARIANT 6: Assign invoice number when status changes from draft to sent
    // status = 'sent' ⇒ invoice_number MUST exist
    // AR contract guard: draft invoices should never already have invoice_number.
    if (status === "sent" && existingInvoice.status === "draft" && existingInvoice.invoice_number) {
      return NextResponse.json(
        { error: "Draft invoice has an unexpected invoice number. Cannot set status to 'sent' until data is corrected.", code: "VALIDATION" },
        { status: 400 }
      )
    }

    if (status === "sent" && existingInvoice.status === "draft" && !existingInvoice.invoice_number) {
      const { data: invoiceNumData } = await supabase.rpc("generate_invoice_number_with_settings", {
        business_uuid: existingInvoice.business_id,
      })
      if (invoiceNumData) {
        updateData.invoice_number = invoiceNumData
      } else {
        // INVARIANT 6: Fail loudly if invoice_number cannot be generated for sent status
        return NextResponse.json(
          { error: "Failed to generate invoice number. Cannot set status to 'sent' without invoice number.", code: "GENERATE_NUMBER_FAILED" },
          { status: 500 }
        )
      }
    }
    
    // INVARIANT 6: Validate sent invoices have invoice_number
    if (status === "sent" && !updateData.invoice_number && !existingInvoice.invoice_number) {
      return NextResponse.json(
        { error: "Invoice number is required for sent invoices. Cannot set status to 'sent' without invoice number.", code: "VALIDATION" },
        { status: 400 }
      )
    }

    // If status is changing to "sent", set sent_at timestamp (this is the tax effective date)
    if (status === "sent" && existingInvoice.status !== "sent") {
      updateData.sent_at = new Date().toISOString()
      // Note: When status changes to "sent", sent_at becomes the tax effective date
      // If items are being updated at the same time, tax recalculation should use this new sent_at date
    }
    
    if (issue_date) updateData.issue_date = issue_date
    if (due_date !== undefined) updateData.due_date = due_date
    if (payment_terms !== undefined) updateData.payment_terms = payment_terms
    if (notes !== undefined) updateData.notes = notes
    if (footer_message !== undefined) updateData.footer_message = footer_message
    if (apply_taxes !== undefined) updateData.apply_taxes = apply_taxes
    if (status) {
      updateData.status = status
      if (status === "sent" && !existingInvoice.sent_at) {
        updateData.sent_at = new Date().toISOString()
      }
      if (status === "paid" && !existingInvoice.paid_at) {
        updateData.paid_at = new Date().toISOString()
      }
    }

    const { data: invoice, error: invoiceError } = await supabase
      .from("invoices")
      .update(updateData)
      .eq("id", invoiceId)
      .select()
      .single()

    if (invoiceError) {
      console.error("Error updating invoice:", invoiceError)
      return NextResponse.json(
        {
          error: "Invoice could not be updated. Please check all fields and try again.",
          code: invoiceError.code,
          details: { message: invoiceError.message },
        },
        { status: 500 }
      )
    }

    // Update items if provided
    if (items && items.length > 0) {
      // Delete existing items
      await supabase.from("invoice_items").delete().eq("invoice_id", invoiceId)

      // product_service_id must reference products_services(id); invalid ids set to null
      const candidateIds = [
        ...new Set(
          items
            .map((item: any) => item.product_service_id || item.product_id)
            .filter(Boolean)
        ),
      ] as string[]
      let validProductServiceIds: Set<string> = new Set()
      if (candidateIds.length > 0) {
        const { data: validRows } = await supabase
          .from("products_services")
          .select("id")
          .in("id", candidateIds)
        if (validRows?.length) {
          validProductServiceIds = new Set(validRows.map((r) => r.id))
        }
      }

      const validMaterialIds =
        materialValidationForItems && materialValidationForItems.ok
          ? materialValidationForItems.validMaterialIds
          : new Set<string>()

      const invoiceItems = mapInvoiceItemsForInsert(
        invoiceId,
        items,
        validProductServiceIds,
        validMaterialIds
      ).map((row, index) => {
        const levied = petroleumByIndex.get(index)
        return levied
          ? {
              ...row,
              ...toInvoicePetroleumItemColumns(levied.result, levied.vat),
            }
          : row
      })

      const { error: itemsError } = await supabase
        .from("invoice_items")
        .insert(invoiceItems)

      if (itemsError) {
        console.error("Error updating invoice items:", itemsError)
        return NextResponse.json(
          {
            error: "Failed to update invoice line items.",
            code: itemsError.code,
            details: { message: itemsError.message },
          },
          { status: 500 }
        )
      }
    }

    // INVARIANT 6: Validate sent invoices have invoice_number (reload to ensure backend truth)
    let finalInvoice = invoice
    if (invoice.status === "sent" && !invoice.invoice_number) {
      // Reload from database to get latest state
      const { data: reloadedInvoice } = await supabase
        .from("invoices")
        .select("*")
        .eq("id", invoiceId)
        .single()
      
      if (reloadedInvoice && reloadedInvoice.status === "sent" && !reloadedInvoice.invoice_number) {
        return NextResponse.json(
          { error: "Invoice number is required for sent invoices. Status cannot be 'sent' without invoice_number.", code: "INVOICE_NUMBER_REQUIRED" },
          { status: 500 }
        )
      }
      
      if (reloadedInvoice) {
        finalInvoice = reloadedInvoice
      }
    }

    // Log audit entry
    await createAuditLog({
      businessId: businessId,
      userId: user?.id || null,
      actionType: "invoice.updated",
      entityType: "invoice",
      entityId: finalInvoice.id,
      oldValues: existingInvoice,
      newValues: finalInvoice,
      request,
    })

    return NextResponse.json({
      success: true,
      invoiceId: finalInvoice.id,
      invoice: finalInvoice,
    })
  } catch (error: any) {
    console.error("Error updating invoice:", error)
    return NextResponse.json(
      {
        error: "Invoice could not be updated. Please check all fields and try again.",
        code: "INTERNAL_ERROR",
        details: error?.message ?? (typeof error === "string" ? error : "Internal server error"),
      },
      { status: 500 }
    )
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Handle Next.js 16 params (can be Promise)
    const resolvedParams = await Promise.resolve(params)
    const invoiceId = resolvedParams.id

    if (!invoiceId) {
      return NextResponse.json(
        { error: "Invoice ID is required" },
        { status: 400 }
      )
    }

    const supabase = await createSupabaseServerClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const requestedBusinessId = new URL(request.url).searchParams.get("business_id")
    const scope = await resolveBusinessScopeForUser(supabase, user.id, requestedBusinessId)
    if (!scope.ok) {
      return NextResponse.json({ error: scope.error }, { status: scope.status })
    }
    const scopedBusinessId = scope.businessId

    const writeDenied = await enforceServiceIndustryFinancialWrite(
      supabase,
      user.id,
      scopedBusinessId,
      "starter"
    )
    if (writeDenied) return writeDenied

    const { data: existingInvoice } = await supabase
      .from("invoices")
      .select("id, status, business_id")
      .eq("id", invoiceId)
      .eq("business_id", scopedBusinessId)
      .single()

    if (!existingInvoice) {
      return NextResponse.json(
        { error: "Invoice not found" },
        { status: 404 }
      )
    }

    // Only allow deletion of draft invoices (soft delete)
    if (existingInvoice.status !== "draft") {
      return NextResponse.json(
        { error: "Only draft invoices can be deleted" },
        { status: 400 }
      )
    }

    // Posted invoices cannot be deleted, even if status is draft.
    const { data: journalEntry, error: journalEntryError } = await supabase
      .from("journal_entries")
      .select("id")
      .eq("business_id", scopedBusinessId)
      .eq("reference_type", "invoice")
      .eq("reference_id", invoiceId)
      .limit(1)
      .maybeSingle()

    if (journalEntryError) {
      console.error("Error checking journal entries:", journalEntryError)
      return NextResponse.json(
        { error: "Failed to verify invoice posting state" },
        { status: 500 }
      )
    }

    if (journalEntry) {
      return NextResponse.json(
        { error: "Posted invoices cannot be deleted" },
        { status: 400 }
      )
    }

    // Hard delete child items first (safe even if DB already cascades).
    const { error: deleteItemsError } = await supabase
      .from("invoice_items")
      .delete()
      .eq("invoice_id", invoiceId)

    if (deleteItemsError) {
      console.error("Error deleting invoice items:", deleteItemsError)
      return NextResponse.json(
        { error: deleteItemsError.message },
        { status: 500 }
      )
    }

    // Hard delete invoice (scoped to resolved business).
    const { error } = await supabase
      .from("invoices")
      .delete()
      .eq("id", invoiceId)
      .eq("business_id", scopedBusinessId)

    if (error) {
      console.error("Error deleting invoice:", error)
      return NextResponse.json(
        { error: error.message },
        { status: 500 }
      )
    }

    // Log audit entry
    try {
      await createAuditLog({
        businessId: scopedBusinessId,
        userId: user?.id || null,
        actionType: "invoice.deleted",
        entityType: "invoice",
        entityId: invoiceId,
        oldValues: existingInvoice,
        newValues: null,
        request,
        description: `Invoice ${invoiceId} deleted`,
      })
    } catch (auditError) {
      console.error("Error logging audit:", auditError)
    }

    return NextResponse.json({ success: true })
  } catch (error: any) {
    console.error("Error deleting invoice:", error)
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 }
    )
  }
}
