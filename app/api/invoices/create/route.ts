import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { resolveBusinessScopeForUser } from "@/lib/business"
import { getTaxEngineCode, deriveLegacyTaxColumnsFromTaxLines, getCanonicalTaxResultFromLineItems } from "@/lib/taxEngine/helpers"
import { toTaxLinesJsonb } from "@/lib/taxEngine/serialize"
import { createAuditLog } from "@/lib/auditLog"
import { assertBusinessNotArchived } from "@/lib/archivedBusiness"
import { getCurrencySymbol } from "@/lib/currency"
import { normalizeCountry } from "@/lib/payments/eligibility"
import { assertCountryCurrency } from "@/lib/countryCurrency"
import type { TaxEngineConfig } from "@/lib/taxEngine/types"
import {
  enrichGhanaTaxResultWithScheduleMetadata,
  fetchGhanaEvatLevyScheduleMetadataMap,
} from "@/lib/tax/ghanaTaxScheduleMetadata"
import { enforceServiceIndustryFinancialWrite } from "@/lib/serviceWorkspace/enforceServiceIndustryFinancialWrite"
import {
  calculateWHTForRate,
  getWHTRate,
} from "@/lib/wht"
import { voidRecordBusinessActivationEvent } from "@/lib/growth/recordBusinessActivationEvent"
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
import { splitInvoiceLinesForPetroleumVat } from "@/lib/tax/petroleumVat"
import type { PetroleumLevyResult } from "@/lib/bills/petroleumLevy"

type InvoicePetroleumLine = {
  result: PetroleumLevyResult
  vat: InvoicePetroleumVatClassification
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 })
    }

    const requestedBusinessId = request.nextUrl.searchParams.get("business_id")
    const bodyBusinessId =
      typeof body.business_id === "string" ? body.business_id.trim() : ""
    const scope = await resolveBusinessScopeForUser(
      supabase,
      user.id,
      requestedBusinessId || bodyBusinessId || null
    )
    if (!scope.ok) {
      return NextResponse.json({ error: scope.error }, { status: scope.status })
    }

    const business_id = scope.businessId

    const writeDenied = await enforceServiceIndustryFinancialWrite(
      supabase,
      user.id,
      business_id,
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
      apply_taxes = true,
      currency_code, // FX currency for this document (e.g. "USD"). Defaults to business home currency.
      currency_symbol, // Optional override symbol
      fx_rate,         // Exchange rate: 1 unit of currency_code = fx_rate units of home currency
      status = "draft", // Allow status to be passed (defaults to draft)
      // WHT suffered — when a customer is required by GRA to withhold tax from payment
      wht_receivable_applicable = false,
      wht_receivable_rate = null,
      wht_receivable_rate_code = null,
      wht_receivable_amount = 0,
    } = body

    // Validate required fields (business comes from session)
    if (!issue_date || !items || items.length === 0) {
      return NextResponse.json(
        { error: "Missing required fields" },
        { status: 400 }
      )
    }
    if (wht_receivable_applicable && !wht_receivable_rate_code) {
      return NextResponse.json(
        {
          error: "Select a WHT category before applying withholding tax.",
          code: "WHT_CATEGORY_REQUIRED",
        },
        { status: 400 }
      )
    }

    // Tenant isolation: the selected customer must belong to the invoice business.
    const scopedCustomerId =
      customer_id != null ? String(customer_id).trim() : ""
    if (scopedCustomerId) {
      const { data: scopedCustomer, error: customerScopeError } = await supabase
        .from("customers")
        .select("id")
        .eq("id", scopedCustomerId)
        .eq("business_id", business_id)
        .is("deleted_at", null)
        .maybeSingle()

      if (customerScopeError || !scopedCustomer) {
        return NextResponse.json(
          {
            error: "The selected customer does not belong to this business.",
            code: "CUSTOMER_TENANT_MISMATCH",
          },
          { status: 400 }
        )
      }
    }

    const materialValidationEarly = await validateInvoiceLineMaterials(
      supabase,
      business_id,
      items
    )
    if (!materialValidationEarly.ok) {
      return NextResponse.json(
        { error: materialValidationEarly.error },
        { status: materialValidationEarly.status }
      )
    }

    // Invoice number is system-controlled: only assign when status is "sent"
    // For draft invoices, invoice_number will be null until the invoice is issued
    let finalInvoiceNumber: string | null = null
    
    // Only generate invoice number if status is "sent" (invoice is being issued)
    // Reject any manually provided invoice_number to enforce system control
    if (invoice_number) {
      console.warn("Manual invoice_number provided but ignored - invoice numbers are system-controlled")
    }
    
    if (status === "sent") {
      // Generate invoice number when invoice is issued
      const { data: invoiceNumData } = await supabase.rpc("generate_invoice_number_with_settings", {
        business_uuid: business_id,
      })
      finalInvoiceNumber = invoiceNumData || null
      if (!finalInvoiceNumber) {
        return NextResponse.json(
          { error: "Failed to generate invoice number. Please try again." },
          { status: 500 }
        )
      }
    }

    // Get business profile for currency/country (session business already resolved)
    const { data: businessProfile } = await supabase
      .from("businesses")
      .select("address_country, default_currency")
      .eq("id", business_id)
      .single()

    try {
      await assertBusinessNotArchived(supabase, business_id)
    } catch (e: any) {
      return NextResponse.json(
        { error: e?.message || "Business is archived" },
        { status: 403 }
      )
    }

    // BLOCK invoice creation if business country is missing (no silent fallback)
    if (!businessProfile?.address_country) {
      return NextResponse.json(
        { 
          success: false,
          error: "Business country is required. Please set your business country in Business Profile settings.",
          message: "Country required for tax calculation"
        },
        { status: 400 }
      )
    }

    // Validate home currency (business.default_currency) against country — always required
    const homeCurrencyCode = businessProfile?.default_currency
    if (!homeCurrencyCode) {
      return NextResponse.json(
        {
          success: false,
          error: "Business currency is required. Please set your default currency in Business Profile settings.",
          message: "Currency required for invoice creation"
        },
        { status: 400 }
      )
    }

    const countryCode = normalizeCountry(businessProfile!.address_country)
    try {
      assertCountryCurrency(countryCode, homeCurrencyCode)
    } catch (error: any) {
      return NextResponse.json(
        {
          success: false,
          error: error.message || "Currency does not match business country.",
          message: error.message || "Currency-country mismatch"
        },
        { status: 400 }
      )
    }

    // Invoice currency: may be a foreign currency (FX) or the home currency
    const invoiceCurrencyCode = currency_code || homeCurrencyCode
    const isFxInvoice = invoiceCurrencyCode.toUpperCase() !== homeCurrencyCode.toUpperCase()

    // FX rate is required when invoicing in a foreign currency
    const parsedFxRate = fx_rate ? Number(fx_rate) : null
    if (isFxInvoice && (!parsedFxRate || parsedFxRate <= 0)) {
      return NextResponse.json(
        {
          success: false,
          error: `Exchange rate is required when invoicing in ${invoiceCurrencyCode}. Please provide the rate (e.g. 1 ${invoiceCurrencyCode} = X ${homeCurrencyCode}).`,
          message: "FX rate required for foreign currency invoice",
        },
        { status: 400 }
      )
    }

    // Map currency code to symbol
    const invoiceCurrencySymbol = currency_symbol || getCurrencySymbol(invoiceCurrencyCode)
    if (!invoiceCurrencySymbol) {
      return NextResponse.json(
        {
          success: false,
          error: "Currency symbol could not be determined. Please verify your currency code is valid.",
          message: "Invalid currency code"
        },
        { status: 400 }
      )
    }

    // Keep legacy variable names for the rest of the route
    const businessCurrencyCode = invoiceCurrencyCode
    const businessCurrencySymbol = invoiceCurrencySymbol

    const { data: invoiceSettings } = await supabase
      .from("invoice_settings")
      .select("*")
      .eq("business_id", business_id)
      .maybeSingle()

    // Calculate due date if not provided
    let finalDueDate = due_date
    if (!finalDueDate && issue_date && invoiceSettings?.due_days_default) {
      const issueDate = new Date(issue_date)
      issueDate.setDate(issueDate.getDate() + invoiceSettings.due_days_default)
      finalDueDate = issueDate.toISOString().split("T")[0]
    }

    // Use default payment terms and footer if not provided
    const finalPaymentTerms = payment_terms || invoiceSettings?.default_payment_terms || null
    const finalFooterMessage = footer_message || invoiceSettings?.default_footer_message || null

    // Petroleum lines: statutory disclosure only. Levies are treated as
    // included in the commercial selling price and never change the total.
    // Calculated before tax so the VAT exemption can be applied to their value.
    const petroleumByIndex = new Map<number, InvoicePetroleumLine>()
    if (Array.isArray(items)) {
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index] as Record<string, unknown>
        const petroleumProductId = String(item.petroleum_product_id ?? "").trim()
        if (!petroleumProductId) continue
        if (hasConflictingProductIdentity(item)) {
          return NextResponse.json(
            {
              success: false,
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
              success: false,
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
        const levied = await calculateInvoicePetroleumLine(supabase, business_id, {
          productId: petroleumProductId,
          quantity: item.qty as string | number,
          transactionDate: issue_date,
          lineTotal,
        })
        if (!levied.ok) {
          return NextResponse.json(
            {
              success: false,
              error: levied.error,
              code: levied.code,
              item_index: index,
            },
            { status: levied.status }
          )
        }
        petroleumByIndex.set(index, { result: levied.value, vat: levied.vat })
      }
    }
    const petroleumUnresolved = Array.from(petroleumByIndex.values()).some(
      (entry) => !isPetroleumLevyResolved(entry.result.status)
    )
    if ((status || "draft") !== "draft" && petroleumUnresolved) {
      return NextResponse.json(
        {
          success: false,
          error:
            "This invoice has a petroleum levy line that is not verified. Save it as a draft until the statutory configuration is resolved.",
          code: "PETROLEUM_LEVY_UNRESOLVED",
          petroleum_issues: Array.from(petroleumByIndex.values()).flatMap(
            (entry) => entry.result.issues
          ),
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

    // Validate line items
    for (const item of lineItems) {
      if (isNaN(item.quantity) || item.quantity < 0 || 
          isNaN(item.unit_price) || item.unit_price < 0 || 
          isNaN(item.discount_amount) || item.discount_amount < 0) {
        console.error("Invalid line item values:", item)
        return NextResponse.json(
          { 
            success: false,
            error: "Invalid line items. Please check quantities and prices.",
            message: "Line item validation failed"
          },
          { status: 400 }
        )
      }
    }

    // Determine effective date: Draft uses issue_date, Sent uses sent_at (current date)
    // Note: effectiveDate should be YYYY-MM-DD format for tax engine
    const effectiveDateForCalculation = status === "sent" 
      ? new Date().toISOString().split('T')[0]
      : (issue_date || new Date().toISOString().split('T')[0])

    // Run the existing tax engine only on the taxable lines. The treatment
    // comes exclusively from the approved, effective-dated classification
    // resolved above; product names and client payloads are not authoritative.
    const petroleumVatByIndex = new Map<number, string>()
    for (const [index, entry] of petroleumByIndex) {
      petroleumVatByIndex.set(index, entry.vat.treatment)
    }
    const { taxableLineItems, exemptSubtotal: exemptPetroleumSubtotal } =
      splitInvoiceLinesForPetroleumVat(lineItems, petroleumVatByIndex)

    // Calculate taxes using canonical tax engine (tax-inclusive mode)
    const jurisdiction = countryCode
    if (!jurisdiction) {
      return NextResponse.json({ error: "Jurisdiction required", message: "Business country could not be resolved for tax calculation." }, { status: 400 })
    }
    const taxEngineCode = getTaxEngineCode(jurisdiction)
    let taxResult: import('@/lib/taxEngine/types').TaxResult | null = null
    let baseSubtotal: number
    let invoiceTotal: number
    let legacyTaxColumns: { nhil: number; getfund: number; covid: number; vat: number }
    
    if (apply_taxes) {
      // Use canonical tax engine
      const config: TaxEngineConfig = {
        jurisdiction,
        effectiveDate: effectiveDateForCalculation,
        taxInclusive: true, // Invoices always use tax-inclusive pricing
      }
      
      taxResult = getCanonicalTaxResultFromLineItems(taxableLineItems, config)

      // Phase 2A: attach GRA levy schedule metadata to lines (GH only); never changes amounts or totals.
      if (jurisdiction === "GH") {
        const scheduleMap = await fetchGhanaEvatLevyScheduleMetadataMap(supabase, {
          effectiveDate: effectiveDateForCalculation,
        })
        taxResult = enrichGhanaTaxResultWithScheduleMetadata(taxResult, scheduleMap)
      }

      // Persist canonical values (rounded to 2dp). The exempt petroleum value
      // is added at face value because no VAT/NHIL/GETFund applies to it.
      baseSubtotal =
        Math.round((taxResult.base_amount + exemptPetroleumSubtotal) * 100) / 100
      invoiceTotal =
        Math.round((taxResult.total_amount + exemptPetroleumSubtotal) * 100) / 100

      // Derive legacy columns from canonical tax lines (no rate logic, no cutoff logic, no country branching)
      legacyTaxColumns = deriveLegacyTaxColumnsFromTaxLines(taxResult.lines)
    } else {
      // No taxes applied. Round each line contribution before accumulating to
      // prevent float noise in multi-item totals (e.g. 0.1 + 0.2 = 0.30000000000000004).
      const subtotal = lineItems.reduce((sum: number, item: any) => {
        const lineTotal = item.quantity * item.unit_price
        const discount = item.discount_amount || 0
        return sum + Math.round((lineTotal - discount) * 100) / 100
      }, 0)

      baseSubtotal = Math.round(subtotal * 100) / 100
      invoiceTotal = Math.round(subtotal * 100) / 100
      legacyTaxColumns = { nhil: 0, getfund: 0, covid: 0, vat: 0 }
    }
    
    // Validate calculated values
    if (isNaN(baseSubtotal) || baseSubtotal < 0 || isNaN(invoiceTotal) || invoiceTotal < 0) {
      console.error("Invalid tax calculation:", { baseSubtotal, invoiceTotal, taxResult })
      return NextResponse.json(
        { 
          success: false,
          error: "Invalid tax calculation. Please check line items and try again.",
          message: "Tax calculation error"
        },
        { status: 400 }
      )
    }

    // Validate legacy tax columns
    for (const [key, value] of Object.entries(legacyTaxColumns)) {
      if (isNaN(value) || value < 0) {
        console.error(`Invalid ${key} calculated:`, value)
        return NextResponse.json(
          { 
            success: false,
            error: `Invalid ${key} calculated. Please check tax settings and try again.`,
            message: "Tax calculation error"
          },
          { status: 400 }
        )
      }
    }

    // Server-authoritative customer WHT: calculate on the pre-tax invoice
    // subtotal, not the VAT-inclusive total. The client amount is not trusted.
    const whtCode = wht_receivable_applicable
      ? wht_receivable_rate_code || null
      : null
    const knownWhtRate = whtCode ? getWHTRate(whtCode) : undefined
    const effectiveWhtRate = wht_receivable_applicable
      ? knownWhtRate?.rate ?? (Number(wht_receivable_rate) || 0)
      : 0
    const whtBaseGhs =
      isFxInvoice && parsedFxRate
        ? baseSubtotal * parsedFxRate
        : baseSubtotal
    const whtCalculation =
      wht_receivable_applicable && effectiveWhtRate > 0
        ? calculateWHTForRate({
            baseAmount: baseSubtotal,
            rate: effectiveWhtRate,
            code: whtCode,
            baseAmountGhs: whtBaseGhs,
          })
        : { whtAmount: 0, thresholdMet: true }

    // The GHS 2,000 resident-contract threshold is informational only. The
    // tenant may apply WHT to any document, including below the threshold.

    // Generate public token
    let publicToken: string
    try {
      const { data: tokenData } = await supabase.rpc("generate_public_token")
      publicToken = tokenData || Buffer.from(`${business_id}-${Date.now()}`).toString("base64url")
    } catch (tokenError) {
      // Fallback if RPC function doesn't exist
      publicToken = Buffer.from(`${business_id}-${Date.now()}`).toString("base64url")
    }

    // Prepare invoice data with validated numeric values
    // Persist canonical tax values directly from TaxResult
    const hasPetroleumLines = petroleumByIndex.size > 0
    const invoiceData: any = {
      business_id,
      customer_id: customer_id || null,
      invoice_number: finalInvoiceNumber,
      issue_date,
      due_date: finalDueDate || null,
      payment_terms: finalPaymentTerms,
      notes: notes || null,
      footer_message: finalFooterMessage,
      currency_code: businessCurrencyCode,
      currency_symbol: businessCurrencySymbol,
      fx_rate: isFxInvoice ? parsedFxRate : null,
      home_currency_code: isFxInvoice ? homeCurrencyCode : null,
      home_currency_total: isFxInvoice && parsedFxRate
        ? Math.round(invoiceTotal * parsedFxRate * 100) / 100
        : null,
      // Canonical tax values from TaxResult (already rounded to 2dp)
      subtotal: baseSubtotal, // result.base_amount
      total_tax: taxResult ? Math.round(taxResult.total_tax * 100) / 100 : 0, // result.total_tax
      total: invoiceTotal, // result.total_amount
      apply_taxes,
      status: hasPetroleumLines && (status || "draft") !== "draft" ? "draft" : status || "draft",
      public_token: publicToken,
      // Canonical tax_lines JSONB (source of truth)
      tax_lines: taxResult ? toTaxLinesJsonb(taxResult) : null,
      tax_engine_code: apply_taxes ? taxEngineCode : null,
      tax_engine_effective_from: apply_taxes ? effectiveDateForCalculation : null, // issue_date for drafts, sent_at date for sent
      tax_jurisdiction: apply_taxes ? jurisdiction : null,
      // Legacy columns derived from tax_lines (no Ghana-specific logic)
      nhil: apply_taxes ? Math.round(legacyTaxColumns.nhil * 100) / 100 : 0,
      getfund: apply_taxes ? Math.round(legacyTaxColumns.getfund * 100) / 100 : 0,
      covid: apply_taxes ? Math.round(legacyTaxColumns.covid * 100) / 100 : 0,
      vat: apply_taxes ? Math.round(legacyTaxColumns.vat * 100) / 100 : 0,
      // WHT suffered by this company (customer withholds from payment)
      wht_receivable_applicable: wht_receivable_applicable || false,
      wht_receivable_rate: wht_receivable_applicable ? effectiveWhtRate || null : null,
      wht_receivable_amount: wht_receivable_applicable
        ? whtCalculation.whtAmount
        : 0,
    }

    // If status is "sent", set sent_at timestamp (this is the tax effective date).
    // Petroleum invoices are inserted as draft first so the levy lines exist
    // before the finalization trigger runs; sent_at is set on the later issue.
    if (status === "sent" && !hasPetroleumLines) {
      invoiceData.sent_at = new Date().toISOString()
      // tax_engine_effective_from is already set to effectiveDateForCalculation (sent_at date when status is "sent")
    }

    // Create invoice
    let { data: invoice, error: invoiceError } = await supabase
      .from("invoices")
      .insert(invoiceData)
      .select()
      .single()

    if (invoiceError) {
      console.error("Error creating invoice:", invoiceError)
      console.error("Invoice data attempted:", JSON.stringify(invoiceData, null, 2))
      
      // Extract error information safely
      const errorInfo = {
        message: invoiceError.message || "Unknown database error",
        code: invoiceError.code || null,
        details: invoiceError.details || null,
        hint: invoiceError.hint || null,
      }
      
      console.error("Error details:", errorInfo)
      
      // Check for specific error types and provide user-friendly messages
      let userFriendlyError = "Invoice could not be saved. Please check all fields and try again."
      let userFriendlyMessage = errorInfo.message

      // Handle duplicate invoice number error
      if (errorInfo.code === "23505" && errorInfo.message?.includes("idx_invoices_business_invoice_number")) {
        userFriendlyError = "This invoice number already exists. Please use a different invoice number."
        userFriendlyMessage = `Invoice number "${invoiceData.invoice_number}" is already in use for this business. Please choose a different number.`
      }

      // Handle period-lock errors from accounting period trigger
      const msg = errorInfo.message ?? ""
      if (
        msg.includes("Accounting period is locked") ||
        msg.includes("Accounting period is soft-closed") ||
        msg.includes("period is locked") ||
        msg.includes("period is soft-closed") ||
        msg.includes("Cannot post") ||
        msg.includes("period is closed")
      ) {
        return NextResponse.json(
          {
            success: false,
            error: "This accounting period is locked or closed. Please open the period before creating invoices.",
            message: msg,
            code: "PERIOD_CLOSED",
          },
          { status: 400 }
        )
      }
      
      // Build response with all available error information
      const errorResponse: any = {
        success: false,
        error: userFriendlyError,
        message: userFriendlyMessage,
      }
      
      // Add optional fields only if they exist
      if (errorInfo.code) errorResponse.code = errorInfo.code
      if (errorInfo.details) errorResponse.details = errorInfo.details
      if (errorInfo.hint) errorResponse.hint = errorInfo.hint
      
      // In development, include additional debugging info
      if (process.env.NODE_ENV === "development") {
        errorResponse.debug = {
          errorObject: {
            message: invoiceError.message,
            code: invoiceError.code,
            details: invoiceError.details,
            hint: invoiceError.hint,
          },
          invoiceData: invoiceData
        }
      }
      
      console.error("Returning error response to client:", JSON.stringify(errorResponse, null, 2))
      return NextResponse.json(errorResponse, { status: 500 })
    }

    // Create invoice items
    // product_service_id must reference products_services(id); if the client sent a product_id from
    // the products table (or an invalid id), set to null to avoid FK violation.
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

    const materialValidation = materialValidationEarly

    const invoiceItems = mapInvoiceItemsForInsert(
      invoice.id,
      items,
      validProductServiceIds,
      materialValidation.validMaterialIds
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
      console.error("Error creating invoice items:", itemsError)
      // Delete the invoice if items fail
      await supabase.from("invoices").delete().eq("id", invoice.id)
      return NextResponse.json(
        { 
          success: false,
          error: "Invoice items could not be saved. Please check all item fields and try again.",
          message: itemsError.message
        },
        { status: 500 }
      )
    }

    // Petroleum invoices are inserted as draft, then finalized after the levy
    // lines exist so the deferred finalization guard inspects the completed bill.
    if (hasPetroleumLines && (status || "draft") !== "draft") {
      const issueUpdate: Record<string, unknown> = { status }
      if (status === "sent" || status === "paid") {
        issueUpdate.sent_at = new Date().toISOString()
      }
      if (status === "paid") {
        issueUpdate.paid_at = new Date().toISOString()
      }
      const { data: issuedInvoice, error: issueError } = await supabase
        .from("invoices")
        .update(issueUpdate)
        .eq("id", invoice.id)
        .select()
        .single()
      if (issueError) {
        const unresolved = /PETROLEUM_LEVY_UNRESOLVED/.test(issueError.message)
        await supabase.from("invoices").delete().eq("id", invoice.id)
        return NextResponse.json(
          {
            success: false,
            error: unresolved
              ? "This invoice has a petroleum levy line that is not verified. Save it as a draft until the statutory configuration is resolved."
              : issueError.message,
            ...(unresolved ? { code: "PETROLEUM_LEVY_UNRESOLVED" } : {}),
          },
          { status: unresolved ? 422 : 500 }
        )
      }
      invoice = issuedInvoice
    }

    // Log audit entry
    await createAuditLog({
      businessId: business_id,
      userId: user?.id || null,
      actionType: "invoice.created",
      entityType: "invoice",
      entityId: invoice.id,
      oldValues: null,
      newValues: invoice,
      request,
    })

    voidRecordBusinessActivationEvent(supabase, {
      businessId: business_id,
      eventName: "invoice_created",
      metadata: { invoice_id: invoice.id, status: invoice.status },
    })

    // Return success response with invoice ID and full invoice object
    return NextResponse.json(
      {
        success: true,
        invoiceId: invoice.id,
        invoice: invoice,
        ...(petroleumUnresolved
          ? {
              petroleum_unresolved: true,
              petroleum_issues: Array.from(petroleumByIndex.values()).flatMap(
                (entry) => entry.result.issues
              ),
            }
          : {}),
      },
      { status: 201 }
    )
  } catch (error: any) {
    console.error("Error in invoice creation:", error)
    console.error("Error stack:", error.stack)
    console.error("Error details:", {
      message: error.message,
      name: error.name,
      cause: error.cause,
      toString: error.toString(),
    })
    
    // Safely extract error message
    const errorMessage = error?.message || error?.toString() || "Internal server error"
    
    // Build error response object
    const errorResponse: any = {
      success: false,
      error: "Invoice could not be created. Please check all fields and try again.",
      message: errorMessage,
    }
    
    // Add development details
    if (process.env.NODE_ENV === "development") {
      errorResponse.debug = {
        errorMessage: errorMessage,
        errorType: error?.name || typeof error,
        errorString: error?.toString() || String(error),
        stack: error?.stack?.split("\n").slice(0, 10).join("\n") || null,
      }
    }
    
    console.error("Returning error response:", JSON.stringify(errorResponse, null, 2))
    
    try {
      return NextResponse.json(errorResponse, { status: 500 })
    } catch (responseError: any) {
      console.error("CRITICAL: Failed to create error response:", responseError)
      // Fallback: return a simple text response
      return new NextResponse(
        JSON.stringify({
          success: false,
          error: "Invoice could not be created",
          message: errorMessage
        }),
        { 
          status: 500,
          headers: { "Content-Type": "application/json" }
        }
      )
    }
  }
}
