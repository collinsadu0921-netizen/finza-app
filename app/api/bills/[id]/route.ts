import { NextRequest, NextResponse } from "next/server"
import { createSupabaseServerClient } from "@/lib/supabaseServer"
import { calculateGhanaTaxesFromLineItems, calculateBaseFromTotalIncludingTaxes } from "@/lib/ghanaTaxEngine"
import { createAuditLog } from "@/lib/auditLog"
import { billSupplierBalanceRemaining } from "@/lib/billBalance"
import {
  enforceServiceWorkspaceAccess,
  enforceServiceWorkspaceWriteAccess,
} from "@/lib/serviceWorkspace/enforceServiceWorkspaceAccess"
import { getCurrencySymbol } from "@/lib/currency"
import { resolveMaterialInventoryAccount } from "@/lib/bills/resolveMaterialInventoryAccount"
import { resolveBillSupplierLink } from "@/lib/bills/resolveBillSupplierLink"
import {
  calculateSupplierBillPetroleumLine,
  isPetroleumLevyResolved,
  toPetroleumBillItemColumns,
  type PetroleumLevyResult,
} from "@/lib/bills/petroleumLevy"
import type { PetroleumVatClassification } from "@/lib/tax/petroleumVatClassification"
import { splitBillLinesForPetroleumVat } from "@/lib/tax/petroleumVat"
import {
  resolveBillLinePetroleumInventory,
  type PetroleumInventoryDecision,
} from "@/lib/bills/petroleumInventory"
import { revalidatePetroleumBillEvidence } from "@/lib/bills/petroleumEvidenceRevalidation"

type BillPetroleumLine = {
  result: PetroleumLevyResult
  vat: PetroleumVatClassification
  inventory: PetroleumInventoryDecision
}

type HeaderDiscountRejection = {
  error: string
  code: "unsupported_bill_level_discount"
}

/** Fail closed: omitted/null OK; zero OK; any non-zero or malformed header discount → reject. */
function rejectUnsupportedBillLevelDiscount(
  values: unknown[]
): HeaderDiscountRejection | null {
  const error =
    "unsupported_bill_level_discount: bill-level discounts are not supported; use line-level discount_amount on items"
  const code = "unsupported_bill_level_discount" as const

  for (const value of values) {
    if (value === undefined || value === null) continue

    if (typeof value === "number") {
      if (!Number.isFinite(value) || value !== 0) {
        return { error, code }
      }
      continue
    }

    if (typeof value === "string") {
      const trimmed = value.trim()
      if (trimmed === "") {
        return { error, code }
      }
      if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
        return { error, code }
      }
      const n = Number(trimmed)
      if (!Number.isFinite(n) || n !== 0) {
        return { error, code }
      }
      continue
    }

    return { error, code }
  }

  return null
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Handle Next.js 16 params (can be a Promise)
    const resolvedParams = await Promise.resolve(params)
    const billId = resolvedParams.id

    const supabase = await createSupabaseServerClient()
    const { data: { user } } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { data: bill, error } = await supabase
      .from("bills")
      .select("*, business_id")
      .eq("id", billId)
      .is("deleted_at", null)
      .maybeSingle()

    if (error || !bill) {
      return NextResponse.json(
        { error: "Bill not found" },
        { status: 404 }
      )
    }

    const billBusinessId = String(bill.business_id)

    const denied = await enforceServiceWorkspaceAccess({
      supabase, userId: user.id, businessId: billBusinessId, minTier: "professional",
    })
    if (denied) return denied

    // Get bill items
    const { data: items, error: itemsError } = await supabase
      .from("bill_items")
      .select("*")
      .eq("bill_id", billId)
      .order("created_at", { ascending: true })

    if (itemsError) {
      console.error("Error fetching bill items:", itemsError)
    }

    // Get bill payments
    const { data: payments, error: paymentsError } = await supabase
      .from("bill_payments")
      .select("*")
      .eq("bill_id", billId)
      .is("deleted_at", null)
      .order("date", { ascending: false })

    if (paymentsError) {
      console.error("Error fetching bill payments:", paymentsError)
    }

    const totalPaid = payments?.reduce((sum, p) => sum + Number(p.amount), 0) || 0
    const balance = billSupplierBalanceRemaining(
      Number(bill.total),
      bill.wht_applicable,
      bill.wht_amount,
      totalPaid
    )

    return NextResponse.json({
      bill,
      items: items || [],
      payments: payments || [],
      total_paid: totalPaid,
      balance,
    })
  } catch (error: any) {
    console.error("Error fetching bill:", error)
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
    // Handle Next.js 16 params (can be a Promise)
    const resolvedParams = await Promise.resolve(params)
    const billId = resolvedParams.id

    const supabase = await createSupabaseServerClient()
    const { data: { user } } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { data: existingBill, error: billLookupError } = await supabase
      .from("bills")
      .select("id, status, total, currency_code, fx_rate, business_id, issue_date")
      .eq("id", billId)
      .is("deleted_at", null)
      .maybeSingle()

    if (billLookupError || !existingBill) {
      return NextResponse.json(
        { error: "Bill not found" },
        { status: 404 }
      )
    }

    const billBusinessId = String(existingBill.business_id)

    const denied = await enforceServiceWorkspaceWriteAccess({
      supabase, userId: user.id, businessId: billBusinessId, minTier: "professional",
    })
    if (denied) return denied

    const body = await request.json()
    const {
      supplier_id,
      supplier_name,
      supplier_phone,
      supplier_email,
      bill_number,
      issue_date,
      due_date,
      notes,
      items,
      apply_taxes,
      status,
      attachment_path,
      // Import bill fields
      bill_type,
      import_description,
      cif_value,
      import_duty_rate,
      import_duty_amount,
      ecowas_levy,
      au_levy,
      exim_levy,
      sil_levy,
      examination_fee,
      clearing_agent_fee,
      landed_cost_account_code,
      currency_code: body_currency_code,
      fx_rate: body_fx_rate,
      material_id: body_material_id,
      quantity: body_import_quantity,
      discount_amount: header_discount_amount,
      bill_discount_amount,
    } = body

    const headerDiscountRejection = rejectUnsupportedBillLevelDiscount([
      header_discount_amount,
      bill_discount_amount,
    ])
    if (headerDiscountRejection) {
      return NextResponse.json(
        {
          error: headerDiscountRejection.error,
          code: headerDiscountRejection.code,
        },
        { status: 400 }
      )
    }

    if (existingBill.status !== "draft" && items !== undefined) {
      return NextResponse.json(
        {
          error:
            "Posted bill lines cannot be edited or replaced. Draft bills may still be edited.",
          code: "posted_bill_lines_locked",
        },
        { status: 409 }
      )
    }

    // Build update data
    let updateData: any = {
      updated_at: new Date().toISOString(),
    }

    const isImportBill = bill_type === "import"

    // Petroleum lines: recompute the levy breakdown from approved server-side
    // configuration whenever a draft bill's lines are replaced.
    const hasPetroleumItems =
      !isImportBill &&
      Array.isArray(items) &&
      items.some((item: Record<string, unknown>) =>
        String(item.petroleum_product_id ?? "").trim()
      )
    const replacingPetroleumLines = hasPetroleumItems
    let legacyPetroleumBasis = false
    if (replacingPetroleumLines) {
      const { data: existingPetroleumLines } = await supabase
        .from("bill_items")
        .select("petroleum_product_id, petroleum_pricing_basis_version")
        .eq("bill_id", billId)
      legacyPetroleumBasis = (
        Array.isArray(existingPetroleumLines) ? existingPetroleumLines : []
      ).some(
        (row: {
          petroleum_product_id?: string | null
          petroleum_pricing_basis_version?: number | null
        }) =>
          row.petroleum_product_id != null &&
          Number(row.petroleum_pricing_basis_version ?? 1) < 2
      )
      if (legacyPetroleumBasis && body.confirm_petroleum_price_basis !== true) {
        return NextResponse.json(
          {
            error:
              "This draft uses the earlier ambiguous petroleum price basis. Confirm whether the entered line price includes or excludes the separately charged levies before saving the recalculated lines.",
            code: "PETROLEUM_PRICE_BASIS_CONFIRMATION_REQUIRED",
          },
          { status: 422 }
        )
      }
    }

    const petroleumByIndex = new Map<number, BillPetroleumLine>()
    if (replacingPetroleumLines) {
      const effectiveDate = String(issue_date ?? existingBill.issue_date ?? "")
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index] as Record<string, unknown>
        const petroleumProductId = String(item.petroleum_product_id ?? "").trim()
        if (!petroleumProductId) {
          if (item.petroleum_inventory === true) {
            return NextResponse.json(
              {
                error:
                  "Petroleum inventory can only be selected on a line with a petroleum product.",
                code: "PETROLEUM_INVENTORY_REQUIRES_PRODUCT",
                item_index: index,
              },
              { status: 422 }
            )
          }
          continue
        }
        const lineTotal =
          Math.round(
            ((Number(item.qty) || 0) * (Number(item.unit_price) || 0) -
              (Number(item.discount_amount) || 0)) *
              100
          ) / 100
        if (String(item.material_id ?? "").trim()) {
          return NextResponse.json(
            {
              error:
                "A petroleum purchase line cannot also be linked to service-material inventory. Use Petroleum Inventory (1460) for fuel.",
              code: "PETROLEUM_INVENTORY_MATERIAL_CONFLICT",
              item_index: index,
            },
            { status: 422 }
          )
        }
        const levied = await calculateSupplierBillPetroleumLine(
          supabase,
          billBusinessId,
          {
            productId: petroleumProductId,
            quantity: item.qty as string | number,
            transactionDate: effectiveDate,
            treatment:
              item.petroleum_levy_treatment === "separate" ? "separate" : "included",
            supplierAmounts: Array.isArray(item.petroleum_supplier_amounts)
              ? (item.petroleum_supplier_amounts as Array<{
                  component_code: string
                  amount: string | number
                }>)
              : null,
            lineTotal,
          }
        )
        if (!levied.ok) {
          return NextResponse.json(
            { error: levied.error, code: levied.code, item_index: index },
            { status: levied.status }
          )
        }
        const inventoryDecision = await resolveBillLinePetroleumInventory(supabase, {
          businessId: billBusinessId,
          productId: petroleumProductId,
          transactionDate: effectiveDate,
          levyComponents: levied.value.components,
          requestedInventory: item.petroleum_inventory !== false,
        })
        if (!inventoryDecision.ok) {
          return NextResponse.json(
            {
              error: inventoryDecision.error,
              code: inventoryDecision.code,
              item_index: index,
            },
            { status: 422 }
          )
        }
        petroleumByIndex.set(index, {
          result: levied.value,
          vat: levied.vat,
          inventory: inventoryDecision.value,
        })
      }
    }

    const petroleumUnresolved = Array.from(petroleumByIndex.values()).some(
      (entry) => !isPetroleumLevyResolved(entry.result.status)
    )

    const levyAdditionByIndex = new Map<number, number>()
    for (const [index, entry] of petroleumByIndex) {
      if (entry.result.treatment === "separate" && entry.result.payable_levy_total != null) {
        levyAdditionByIndex.set(index, Number(entry.result.payable_levy_total) || 0)
      }
    }
    const totalLevyAddition =
      Math.round(
        Array.from(levyAdditionByIndex.values()).reduce((sum, value) => sum + value, 0) * 100
      ) / 100

    if (status !== undefined && status !== "draft" && petroleumUnresolved) {
      return NextResponse.json(
        {
          error:
            "This bill has a petroleum levy line that is not verified. Keep it in draft until the statutory configuration is resolved.",
          code: "PETROLEUM_LEVY_UNRESOLVED",
          petroleum_issues: Array.from(petroleumByIndex.values()).flatMap(
            (entry) => entry.result.issues
          ),
        },
        { status: 422 }
      )
    }

    // Opening a draft without resubmitting lines must still respect a levy
    // that was unresolved when the lines were last saved (DB trigger is the
    // final backstop).
    if (status !== undefined && status !== "draft" && items === undefined) {
      const { data: unresolvedLines } = await supabase
        .from("bill_items")
        .select("petroleum_calculation_status, petroleum_pricing_basis_version")
        .eq("bill_id", billId)
      const unresolved = (
        Array.isArray(unresolvedLines) ? unresolvedLines : []
      ).some(
        (row: {
          petroleum_calculation_status?: string | null
          petroleum_pricing_basis_version?: number | null
        }) =>
          !isPetroleumLevyResolved(row.petroleum_calculation_status) ||
          Number(row.petroleum_pricing_basis_version ?? 1) < 2
      )
      if (unresolved) {
        return NextResponse.json(
          {
            error:
              "This bill has a petroleum levy line that is not verified. Keep it in draft until the statutory configuration is resolved.",
            code: "PETROLEUM_LEVY_UNRESOLVED",
          },
          { status: 422 }
        )
      }

      const revalidation = await revalidatePetroleumBillEvidence(
        supabase,
        billBusinessId,
        billId,
        existingBill.issue_date
      )
      if (!revalidation.ok) {
        return NextResponse.json(
          { error: revalidation.error, code: revalidation.code },
          { status: revalidation.status }
        )
      }
    }

    // A date change without resubmitting lines would leave a breakdown tied to
    // the old business date. Require the lines to be resubmitted so the levy
    // calculation is recomputed for the new date.
    if (
      issue_date !== undefined &&
      existingBill.issue_date != null &&
      String(issue_date) !== String(existingBill.issue_date) &&
      items === undefined
    ) {
      const { data: petroleumLines } = await supabase
        .from("bill_items")
        .select("id")
        .eq("bill_id", billId)
        .not("petroleum_product_id", "is", null)
        .limit(1)
      if ((petroleumLines ?? []).length > 0) {
        return NextResponse.json(
          {
            error:
              "Changing the bill date requires resubmitting the petroleum lines so the levy calculation can be recalculated.",
            code: "PETROLEUM_RECALC_REQUIRED",
          },
          { status: 422 }
        )
      }
    }

    if (isImportBill) {
      // ── Import bill: forward-calculate taxes on the VAT base ──────────────
      const cifNum      = Number(cif_value)          || 0
      const dutyAmt     = Number(import_duty_amount) || 0
      const ecowasAmt   = Number(ecowas_levy)        || 0
      const auAmt       = Number(au_levy)            || 0
      const eximAmt     = Number(exim_levy)          || 0
      const silAmt      = Number(sil_levy)           || 0
      const examAmt     = Number(examination_fee)    || 0
      const clearingAmt = Number(clearing_agent_fee) || 0
      const vatBase     = Math.round((cifNum + dutyAmt + ecowasAmt + auAmt + eximAmt + silAmt + examAmt) * 100) / 100

      const applyGhanaTax = apply_taxes !== undefined ? apply_taxes : true
      let nhil = 0, getfund = 0, covid = 0, vat = 0, totalTax = 0

      if (applyGhanaTax) {
        const taxResult = calculateGhanaTaxesFromLineItems([
          { quantity: 1, unit_price: vatBase, discount_amount: 0 },
        ])
        nhil     = taxResult.nhil     ?? 0
        getfund  = taxResult.getfund  ?? 0
        covid    = taxResult.covid    ?? 0
        vat      = taxResult.vat      ?? 0
        totalTax = taxResult.totalTax ?? 0
      }

      const grandTotal = vatBase + totalTax + clearingAmt

      updateData.bill_type                = "import"
      updateData.import_description       = import_description ?? null
      updateData.cif_value                = cifNum
      updateData.import_duty_rate         = Number(import_duty_rate) || 0
      updateData.import_duty_amount       = dutyAmt
      updateData.ecowas_levy              = ecowasAmt
      updateData.au_levy                  = auAmt
      updateData.exim_levy                = eximAmt
      updateData.sil_levy                 = silAmt
      updateData.examination_fee          = examAmt
      updateData.clearing_agent_fee       = clearingAmt
      updateData.landed_cost_account_code = landed_cost_account_code ?? null
      updateData.subtotal                 = vatBase
      updateData.nhil                     = nhil
      updateData.getfund                  = getfund
      updateData.covid                    = covid
      updateData.vat                      = vat
      updateData.total_tax                = totalTax
      updateData.total                    = grandTotal

    } else if (items && items.length > 0) {
      // ── Standard bill: taxes apply only to the tax-inclusive taxable pool; ─
      // exempt/zero-rated petroleum value is added at face value and never
      // attracts VAT, NHIL or GETFund. Separately charged petroleum levies sit
      // outside that pool and are added once after tax.
      updateData.bill_type = "standard"

      const petroleumVatByIndex = new Map<number, string>()
      for (const [index, entry] of petroleumByIndex) {
        petroleumVatByIndex.set(index, entry.vat.treatment)
      }
      const { taxableLines, exemptSubtotal } = splitBillLinesForPetroleumVat(
        items,
        petroleumVatByIndex
      )
      const taxablePool = Math.round(taxableLines.reduce((sum: number, item: any) => {
        const lineTotal = (Number(item.qty) || 0) * (Number(item.unit_price) || 0)
        const discount = Number(item.discount_amount) || 0
        return sum + Math.round((lineTotal - discount) * 100) / 100
      }, 0) * 100) / 100

      let taxResult
      if (apply_taxes !== undefined ? apply_taxes : true) {
        const { baseAmount, taxBreakdown } = calculateBaseFromTotalIncludingTaxes(
          taxablePool,
          true
        )
        taxResult = {
          subtotalBeforeTax: Math.round((baseAmount + exemptSubtotal + totalLevyAddition) * 100) / 100,
          nhil: taxBreakdown.nhil,
          getfund: taxBreakdown.getfund,
          covid: taxBreakdown.covid,
          vat: taxBreakdown.vat,
          totalTax: taxBreakdown.totalTax,
          grandTotal: Math.round((taxablePool + exemptSubtotal + totalLevyAddition) * 100) / 100,
        }
      } else {
        taxResult = {
          subtotalBeforeTax: Math.round((taxablePool + exemptSubtotal + totalLevyAddition) * 100) / 100,
          nhil: 0,
          getfund: 0,
          covid: 0,
          vat: 0,
          totalTax: 0,
          grandTotal: Math.round((taxablePool + exemptSubtotal + totalLevyAddition) * 100) / 100,
        }
      }

      updateData.subtotal   = taxResult.subtotalBeforeTax
      updateData.nhil       = taxResult.nhil
      updateData.getfund    = taxResult.getfund
      updateData.covid      = taxResult.covid
      updateData.vat        = taxResult.vat
      updateData.total_tax  = taxResult.totalTax
      updateData.total      = taxResult.grandTotal
      updateData.material_id = null
      updateData.quantity = null
    }

    if (
      isImportBill &&
      Object.prototype.hasOwnProperty.call(body, "material_id")
    ) {
      const mid =
        body_material_id != null && String(body_material_id).trim() !== ""
          ? String(body_material_id).trim()
          : null
      updateData.material_id = mid
      updateData.quantity =
        mid != null ? Number(body_import_quantity) || 1 : null
    }

    if (Object.prototype.hasOwnProperty.call(body, "supplier_id")) {
      const supplierLink = await resolveBillSupplierLink(
        supabase,
        billBusinessId,
        supplier_id
      )
      if (!supplierLink.ok) {
        return NextResponse.json(
          { error: supplierLink.error },
          { status: supplierLink.status }
        )
      }
      updateData.supplier_id = supplierLink.supplier_id
      if (!supplier_name?.trim() && supplierLink.name) {
        updateData.supplier_name = supplierLink.name
      }
      if (supplier_phone === undefined && supplierLink.phone) {
        updateData.supplier_phone = supplierLink.phone
      }
      if (supplier_email === undefined && supplierLink.email) {
        updateData.supplier_email = supplierLink.email
      }
    }
    if (supplier_name     !== undefined) updateData.supplier_name  = supplier_name.trim()
    if (supplier_phone    !== undefined) updateData.supplier_phone = supplier_phone?.trim() || null
    if (supplier_email    !== undefined) updateData.supplier_email = supplier_email?.trim() || null
    if (bill_number       !== undefined) updateData.bill_number    = bill_number.trim()
    if (issue_date        !== undefined) updateData.issue_date     = issue_date
    if (due_date          !== undefined) updateData.due_date       = due_date || null
    if (notes             !== undefined) updateData.notes          = notes?.trim() || null
    if (status !== undefined) {
      const replacingLines = !isImportBill && Array.isArray(items) && items.length > 0
      // When lines are replaced, apply the status after the new lines exist so
      // the DB petroleum guard inspects the new calculation, not the old one.
      if (!replacingLines) updateData.status = status
    }
    if (attachment_path   !== undefined) updateData.attachment_path = attachment_path || null

    const touchFx =
      Object.prototype.hasOwnProperty.call(body, "currency_code") ||
      Object.prototype.hasOwnProperty.call(body, "fx_rate")

    if (touchFx) {
      const { data: bizProf } = await supabase
        .from("businesses")
        .select("default_currency")
        .eq("id", billBusinessId)
        .maybeSingle()

      const homeCurrencyCode = bizProf?.default_currency
      if (!homeCurrencyCode) {
        return NextResponse.json(
          {
            error:
              "Business currency is required. Please set it in Business Profile settings.",
          },
          { status: 400 }
        )
      }

      const nextCode =
        "currency_code" in body
          ? body_currency_code
            ? String(body_currency_code).trim()
            : null
          : existingBill.currency_code
      const nextRateRaw =
        "fx_rate" in body ? body_fx_rate : existingBill.fx_rate
      const nextRate =
        nextRateRaw != null && nextRateRaw !== ""
          ? Number(nextRateRaw)
          : null
      const isFxBill = !!(nextCode && nextCode !== homeCurrencyCode)
      if (isFxBill && (!nextRate || nextRate <= 0)) {
        return NextResponse.json(
          {
            error: `Exchange rate is required for ${nextCode} bills. Please enter the current rate.`,
          },
          { status: 400 }
        )
      }

      const effectiveTotal =
        updateData.total !== undefined
          ? Number(updateData.total)
          : Number(existingBill.total ?? 0)

      updateData.currency_code = isFxBill ? nextCode : null
      updateData.currency_symbol = isFxBill
        ? getCurrencySymbol(nextCode!) || nextCode
        : null
      updateData.fx_rate = isFxBill ? nextRate : null
      updateData.home_currency_code = isFxBill ? homeCurrencyCode : null
      updateData.home_currency_total =
        isFxBill && nextRate
          ? Math.round(effectiveTotal * nextRate * 100) / 100
          : null
    }

    let { data: bill, error } = await supabase
      .from("bills")
      .update(updateData)
      .eq("id", billId)
      .select()
      .single()

    if (error) {
      console.error("Error updating bill:", error)
      return NextResponse.json(
        { error: error.message },
        { status: 500 }
      )
    }

    // Update line items for draft standard bills only (posted lines locked above)
    if (
      existingBill.status === "draft" &&
      !isImportBill &&
      items &&
      items.length > 0
    ) {
      await supabase.from("bill_items").delete().eq("bill_id", billId)

      const hasMaterialLines = items.some(
        (item: any) =>
          item.material_id != null && String(item.material_id).trim() !== ""
      )
      let materialCoaId: string | null = null
      if (hasMaterialLines) {
        const resolved = await resolveMaterialInventoryAccount(
          supabase,
          billBusinessId
        )
        if (!resolved.ok) {
          return NextResponse.json(
            {
              error: resolved.error,
              code: resolved.code,
            },
            { status: 400 }
          )
        }
        materialCoaId = resolved.chartOfAccountsId
      }

      // bill_items.account_id → chart_of_accounts(id). Materials store CoA 1450.
      const billItems = items.map((item: any, index: number) => {
        const mid =
          item.material_id != null && String(item.material_id).trim() !== ""
            ? String(item.material_id).trim()
            : null
        const levied = petroleumByIndex.get(index)
        return {
          bill_id: billId,
          description: item.description || "",
          qty: Number(item.qty) || 0,
          unit_price: Number(item.unit_price) || 0,
          discount_amount: Number(item.discount_amount) || 0,
          line_subtotal:
            (Number(item.qty) || 0) * (Number(item.unit_price) || 0) -
            (Number(item.discount_amount) || 0) +
            (levyAdditionByIndex.get(index) || 0),
          material_id: mid,
          account_id: mid ? materialCoaId : item.account_id || null,
          petroleum_levies: [],
          petroleum_pricing_basis_version: 2,
          petroleum_supplier_amounts_complete: false,
          petroleum_inventory: false,
          petroleum_recoverable_levy_total: 0,
          petroleum_non_recoverable_levy_total: 0,
          petroleum_inventory_policy_snapshot: null,
          ...(levied
            ? {
                ...toPetroleumBillItemColumns(levied.result, levied.vat, {
                  pricingBasisVersion: 2,
                }),
                petroleum_inventory: levied.inventory.inventory,
                petroleum_recoverable_levy_total:
                  levied.inventory.recoverable_levy_total,
                petroleum_non_recoverable_levy_total:
                  levied.inventory.non_recoverable_levy_total,
                petroleum_inventory_policy_snapshot:
                  levied.inventory.policy_snapshot.length > 0
                    ? levied.inventory.policy_snapshot
                    : null,
              }
            : {}),
        }
      })

      const { error: levyItemsError } = await supabase
        .from("bill_items")
        .insert(billItems)
      if (levyItemsError) {
        console.error("Error replacing bill items:", levyItemsError)
        return NextResponse.json(
          { error: levyItemsError.message || "Failed to replace bill lines." },
          { status: 500 }
        )
      }
    }

    // Apply a requested status only after the new petroleum lines are stored.
    const replacingLines = !isImportBill && Array.isArray(items) && items.length > 0
    if (replacingLines && status !== undefined && status !== existingBill.status) {
      const { data: statusBill, error: statusError } = await supabase
        .from("bills")
        .update({ status })
        .eq("id", billId)
        .select()
        .single()
      if (statusError) {
        const unresolved = /PETROLEUM_LEVY_UNRESOLVED/.test(statusError.message)
        return NextResponse.json(
          {
            error: unresolved
              ? "This bill has a petroleum levy line that is not verified. Keep it in draft until the statutory configuration is resolved."
              : statusError.message,
            ...(unresolved ? { code: "PETROLEUM_LEVY_UNRESOLVED" } : {}),
          },
          { status: unresolved ? 422 : 500 }
        )
      }
      bill = statusBill
    }

    // Log audit entry
    try {
      if (bill) {
        await createAuditLog({
          businessId: billBusinessId,
          userId: user?.id || null,
          actionType: "bill.updated",
          entityType: "bill",
          entityId: billId,
          oldValues: existingBill,
          newValues: bill,
          request,
        })
      }
    } catch (auditError) {
      console.error("Error logging audit:", auditError)
    }

    if (
      bill &&
      (bill as { status?: string }).status === "open" &&
      (existingBill as { status?: string }).status !== "open"
    ) {
      const { waitUntil } = await import("@vercel/functions")
      const { fireAfterAccountingPost } = await import("@/lib/server/fireAfterAccountingPost")
      fireAfterAccountingPost({
        businessId: (bill as { business_id: string }).business_id,
        journalDate: (bill as { issue_date?: string }).issue_date,
        source: "bill_post",
        supabase,
        scheduleBackground: (p) => waitUntil(p),
      })
    }

    return NextResponse.json({ bill })
  } catch (error: any) {
    console.error("Error updating bill:", error)
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 }
    )
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Handle Next.js 16 params (can be a Promise)
    const resolvedParams = await Promise.resolve(params)
    const billId = resolvedParams.id

    const supabase = await createSupabaseServerClient()
    const { data: { user } } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { data: bill, error: billLookupError } = await supabase
      .from("bills")
      .select("status, business_id")
      .eq("id", billId)
      .is("deleted_at", null)
      .maybeSingle()

    if (billLookupError || !bill) {
      return NextResponse.json(
        { error: "Bill not found" },
        { status: 404 }
      )
    }

    const billBusinessId = String(bill.business_id)

    const denied = await enforceServiceWorkspaceWriteAccess({
      supabase, userId: user.id, businessId: billBusinessId, minTier: "professional",
    })
    if (denied) return denied

    if (bill.status !== "draft") {
      return NextResponse.json(
        { error: "Only draft bills can be deleted" },
        { status: 400 }
      )
    }

    // Soft delete
    const { error } = await supabase
      .from("bills")
      .update({ deleted_at: new Date().toISOString() })
      .eq("id", billId)
      .eq("business_id", billBusinessId)

    if (error) {
      console.error("Error deleting bill:", error)
      return NextResponse.json(
        { error: error.message },
        { status: 500 }
      )
    }

    // Log audit entry
    try {
      await createAuditLog({
        businessId: billBusinessId,
        userId: user?.id || null,
        actionType: "bill.deleted",
        entityType: "bill",
        entityId: billId,
        oldValues: bill,
        newValues: null,
        request,
        description: `Bill ${billId} deleted`,
      })
    } catch (auditError) {
      console.error("Error logging audit:", auditError)
    }

    return NextResponse.json({ message: "Bill deleted successfully" })
  } catch (error: any) {
    console.error("Error deleting bill:", error)
    return NextResponse.json(
      { error: error.message || "Internal server error" },
      { status: 500 }
    )
  }
}

