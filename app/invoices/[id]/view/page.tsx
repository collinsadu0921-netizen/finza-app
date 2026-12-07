"use client"

import { useState, useEffect, useCallback } from "react"
import { useRouter, useParams, usePathname, useSearchParams } from "next/navigation"
import { supabase } from "@/lib/supabaseClient"
import ProtectedLayout from "@/components/ProtectedLayout"

const FragmentWrapper = ({ children }: { children: React.ReactNode }) => <>{children}</>
import ActivityHistory from "@/components/ActivityHistory"
import Toast from "@/components/Toast"
import SendInvoiceModal from "@/components/invoices/SendInvoiceModal"
import SendMethodDropdown, { SendMethod } from "@/components/invoices/SendMethodDropdown"
import InvoicePreviewModal from "@/components/invoices/InvoicePreviewModal"
import AddPaymentModal from "@/components/invoices/AddPaymentModal"
import { getTaxLinesForDisplay, sumTaxLines } from "@/lib/taxes/readTaxLines"
import { normalizeCountry, getAllowedMethods, getMobileMoneyLabel } from "@/lib/payments/eligibility"
import { resolveCurrencyDisplay } from "@/lib/currency/resolveCurrencyDisplay"
import { useConfirm } from "@/components/ui/ConfirmProvider"
import { formatMoney } from "@/lib/money"

// FINZA Design System Components
import { StatusBadge } from "@/components/ui/StatusBadge"
import { getCurrentBusiness, getSelectedBusinessId, setSelectedBusinessId } from "@/lib/business"
import { buildServiceRoute } from "@/lib/service/routes"
import { buildWhatsAppLink } from "@/lib/communication/whatsappLink"
import { downloadInvoicePdfDocument } from "@/lib/invoices/downloadInvoicePdfClient"
import { PrepareEvatDraftCard } from "@/components/invoices/PrepareEvatDraftCard"
import { useServiceFinancialWrite } from "@/components/service/useServiceFinancialWrite"
import ServiceReadOnlyNotice from "@/components/service/ServiceReadOnlyNotice"
import { computeInvoiceCreditCapacity } from "@/lib/creditNotes/invoiceCreditCapacity"
import CustomerApprovalSection from "@/components/invoices/CustomerApprovalSection"
import { ExportButton } from "@/components/ui/ExportButton"
import {
  canShowReturnMaterialsAction,
  canShowUndoReturnAction,
  fulfilmentReturnableQuantity,
  lineFulfilledQuantity,
  lineReturnedGrossQuantity,
  lineReturnedQuantity,
  lineUndoReturnQuantity,
  normalizeFulfilments,
  normalizeReturns,
  remainingToFulfilQuantity,
  returnableQuantity,
  returnUndoableQuantity,
} from "@/lib/invoices/invoiceMaterialReturnUi"

type Invoice = {
  id: string
  business_id: string
  invoice_number: string
  issue_date: string
  due_date: string | null
  payment_terms: string | null
  notes: string | null
  footer_message: string | null
  currency_code: string
  currency_symbol: string
  subtotal: number
  nhil: number
  getfund: number
  covid: number
  vat: number
  total_tax: number
  total: number
  apply_taxes: boolean
  status: string
  customer_approval_status?: string | null
  customer_approval_note?: string | null
  customer_approval_method?: string | null
  customer_approved_at?: string | null
  customer_rejected_at?: string | null
  customer_approval_requested_at?: string | null
  public_token: string | null
  sent_at: string | null
  sent_via_method: string | null
  source_type: string | null
  source_id: string | null
  tax_lines?: any | null
  fx_rate?: number | null
  home_currency_code?: string | null
  wht_receivable_applicable?: boolean | null
  wht_receivable_amount?: number | null
  orders?: {
    id: string
    order_number: string | null
  } | null
  customers: {
    id: string
    name: string
    email: string | null
    phone: string | null
    whatsapp_phone: string | null
    address: string | null
  } | null
}

type Payment = {
  id: string
  amount: number
  date: string
  method: string
  reference: string | null
  notes: string | null
  public_token: string | null
  public_url?: string // Optional dynamic field
}

type InvoiceItem = {
  id: string
  description: string
  qty: number
  unit_price: number
  discount_amount: number
  line_subtotal: number
  material_id?: string | null
  material_inventory_source?: "direct_sale" | "job_usage" | "legacy_unclassified" | null
  job_material_usage_id?: string | null
  material_name?: string | null
  quantity_on_hand?: number | null
  fulfilled_quantity?: number
  returned_quantity?: number
  undo_return_quantity?: number
  net_returned_quantity?: number
  returnable_quantity?: number
  remaining_fulfil_quantity?: number
  petroleum_product_id?: string | null
  petroleum_product_code?: string | null
  petroleum_unit?: string | null
  petroleum_quantity?: string | null
  petroleum_charge_treatment?: string | null
  petroleum_calculation_status?: string | null
  petroleum_calculated_total?: string | null
  petroleum_levies?: Array<{
    component_code: string
    component_name?: string | null
    fixed_amount?: string | null
    rate_percent?: string | null
    basis_unit?: string | null
    calculated_amount?: string | null
    status?: string | null
  }> | null
  fulfilments?: Array<{
    id: string
    quantity: number
    quantity_returned?: number
    returned_gross_quantity?: number
    undo_return_quantity?: number
    net_returned_quantity?: number
    unit_cost?: number
    total_cost?: number
    status?: string
    created_at?: string
    journal_entry_id?: string | null
    returns?: Array<{
      id: string
      quantity: number
      quantity_undone?: number
      undoable_quantity?: number
      unit_cost?: number
      status?: string
      created_at?: string
    }>
  }>
  products_services?: { name?: string } | null
}

type ReturnableFulfilment = {
  fulfilment_id: string
  invoice_item_id: string
  material_name: string
  quantity: number
  quantity_returned: number
  returnable: number
  unit_cost: number | null
  status: string
  created_at: string | null
}

type UndoableReturn = {
  return_id: string
  fulfilment_id: string
  invoice_item_id: string
  material_name: string
  quantity: number
  quantity_undone: number
  undoable: number
  unit_cost: number | null
  status: string
  stock: number | null
  created_at: string | null
}

type BillableJobUsage = {
  id: string
  job_id: string
  material_id: string
  material_name: string | null
  material_unit: string | null
  quantity_used: number
  quantity_billed: number
  quantity_remaining_billable: number
  created_at: string
}

type FulfilLineDraft = {
  invoice_item_id: string
  description: string
  remaining: number
  stock: number | null
  quantity: number
}

type ClassifyPickerState = {
  itemId: string
  materialId: string
  step: "choose" | "pick_usage"
} | null

type CreditNote = {
  id: string
  invoice_id: string | null
  credit_number: string
  total: number
  date: string
  status: string
}

export default function InvoiceViewPage() {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const businessIdFromUrl =
    searchParams.get("business_id") ?? searchParams.get("businessId") ?? null
  const [resolvedBusinessId, setResolvedBusinessId] = useState<string | null>(businessIdFromUrl)
  const isUnderService = pathname?.startsWith("/service") ?? false
  const Wrapper = isUnderService ? FragmentWrapper : ProtectedLayout
  const params = useParams()
  const invoiceId = (params?.id as string) || ""

  useEffect(() => {
    setResolvedBusinessId(businessIdFromUrl ?? getSelectedBusinessId())
  }, [businessIdFromUrl])

  const invoiceApiSuffix =
    resolvedBusinessId != null
      ? `?business_id=${encodeURIComponent(resolvedBusinessId)}`
      : ""
  const { openConfirm } = useConfirm()
  const { readOnly, guardWriteAction } = useServiceFinancialWrite("invoices")

  const [loading, setLoading] = useState(true)
  const [invoice, setInvoice] = useState<Invoice | null>(null)
  const invoicesListHref = buildServiceRoute(
    "/service/invoices",
    resolvedBusinessId ?? invoice?.business_id ?? null
  )
  const [businessCountry, setBusinessCountry] = useState<string | null>(null)
  const [items, setItems] = useState<InvoiceItem[]>([])
  const [payments, setPayments] = useState<Payment[]>([])
  const [creditNotes, setCreditNotes] = useState<CreditNote[]>([])
  const [error, setError] = useState("")
  const [showPaymentModal, setShowPaymentModal] = useState(false)
  const [editingPayment, setEditingPayment] = useState<Payment | null>(null)
  const [showSendModal, setShowSendModal] = useState(false)
  const [sendModalVariant, setSendModalVariant] = useState<"send" | "resend">("send")
  const [showPreviewModal, setShowPreviewModal] = useState(false)
  const [downloadDocLoading, setDownloadDocLoading] = useState(false)
  const [sendMethod, setSendMethod] = useState<SendMethod>("whatsapp")
  const [toast, setToast] = useState<{ message: string; type: "success" | "error" | "info" } | null>(null)
  const [hasCheckedSendParam, setHasCheckedSendParam] = useState(false)
  const [reconcileResult, setReconcileResult] = useState<{
    status: string
    delta: number
    expectedBalance?: number
    ledgerBalance?: number
  } | null>(null)

  const [showFulfilModal, setShowFulfilModal] = useState(false)
  const [fulfilLines, setFulfilLines] = useState<FulfilLineDraft[]>([])
  const [fulfilSubmitting, setFulfilSubmitting] = useState(false)
  const [returnTarget, setReturnTarget] = useState<ReturnableFulfilment | null>(null)
  const [returnQty, setReturnQty] = useState(0)
  const [returnSubmitting, setReturnSubmitting] = useState(false)
  const [returnIdempotencyKey, setReturnIdempotencyKey] = useState<string | null>(null)
  const [undoTarget, setUndoTarget] = useState<UndoableReturn | null>(null)
  const [undoQty, setUndoQty] = useState(0)
  const [undoSubmitting, setUndoSubmitting] = useState(false)
  const [undoIdempotencyKey, setUndoIdempotencyKey] = useState<string | null>(null)
  const [undoReason, setUndoReason] = useState("")
  const [classifyPicker, setClassifyPicker] = useState<ClassifyPickerState>(null)
  const [classifyUsages, setClassifyUsages] = useState<BillableJobUsage[]>([])
  const [loadingClassifyUsages, setLoadingClassifyUsages] = useState(false)
  const [classifyUsagesError, setClassifyUsagesError] = useState("")
  const [classifyUsageId, setClassifyUsageId] = useState("")
  const [classifySubmitting, setClassifySubmitting] = useState(false)

  const loadInvoice = useCallback(async () => {
    try {
      setLoading(true)
      setError("")
      setReconcileResult(null)

      if (!invoiceId) {
        throw new Error("Invoice ID is missing")
      }

      // Invoice id is sufficient — API resolves tenant from the invoice row after access check.
      const response = await fetch(`/api/invoices/${invoiceId}`)

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}))

        if (response.status === 404) {
          throw new Error("We couldn't find this invoice. It may have been deleted or the link is incorrect.")
        } else if (response.status === 401 || response.status === 403) {
          throw new Error("You can't view this invoice. It may have been removed or you don't have access.")
        } else {
          const friendlyError = errorData.error || errorData.details || "We couldn't load this invoice. Please refresh or check your connection."
          throw new Error(friendlyError)
        }
      }

      const data = await response.json()

      if (!data.invoice) {
        throw new Error("Invoice data is missing from the response")
      }

      setInvoice(data.invoice)
      setItems(data.items || [])
      setPayments(data.payments || [])
      setCreditNotes(data.creditNotes || [])

      if (data.invoice?.business_id) {
        const actualBusinessId = data.invoice.business_id as string
        setResolvedBusinessId(actualBusinessId)
        setSelectedBusinessId(actualBusinessId)
        if (typeof window !== "undefined" && businessIdFromUrl !== actualBusinessId) {
          const url = new URL(window.location.href)
          url.searchParams.set("business_id", actualBusinessId)
          window.history.replaceState({}, "", `${url.pathname}${url.search}`)
        }
      }

      if (data.reconciliationWarning) {
        setReconcileResult({
          status: data.reconciliationWarning.status ?? "",
          delta: typeof data.reconciliationWarning.delta === "number" ? data.reconciliationWarning.delta : 0,
          expectedBalance: data.reconciliationWarning.expectedBalance,
          ledgerBalance: data.reconciliationWarning.ledgerBalance,
        })
      } else if (data.invoice?.business_id) {
        try {
          const recUrl = `/api/internal/reconcile/invoice?businessId=${encodeURIComponent(data.invoice.business_id)}&invoiceId=${encodeURIComponent(invoiceId)}&context=DISPLAY`
          const recRes = await fetch(recUrl)
          if (recRes.ok) {
            const rec = await recRes.json()
            setReconcileResult({
              status: rec.status ?? "",
              delta: typeof rec.delta === "number" ? rec.delta : 0,
              expectedBalance: rec.expectedBalance,
              ledgerBalance: rec.ledgerBalance,
            })
          }
        } catch {
          // Silent catch for recon failures
        }
      }

      if (data.invoice?.business_id) {
        const { data: businessDetails } = await supabase
          .from("businesses")
          .select("address_country")
          .eq("id", data.invoice.business_id)
          .single()
        setBusinessCountry(businessDetails?.address_country || null)
      }

      setLoading(false)
    } catch (err: any) {
      console.error("Error loading invoice:", err)
      setError(err.message || "We couldn't load this invoice. Please refresh or check your connection.")
      setLoading(false)
    }
  }, [invoiceId, businessIdFromUrl])

  useEffect(() => {
    if (invoiceId) {
      loadInvoice()
    }
  }, [invoiceId, loadInvoice])

  useEffect(() => {
    if (hasCheckedSendParam || !invoice || invoice.status !== "draft") return

    if (typeof window !== "undefined") {
      const searchParams = new URLSearchParams(window.location.search)
      if (searchParams.get("send") === "true") {
        setHasCheckedSendParam(true)
        setTimeout(() => {
          setShowSendModal(true)
          window.history.replaceState({}, "", window.location.pathname)
        }, 500)
      }
    }
  }, [invoice, hasCheckedSendParam])

  const handlePaymentAdded = () => {
    setShowPaymentModal(false)
    setToast({ message: "Payment added successfully!", type: "success" })
    loadInvoice()
  }

  const handlePaymentEdited = () => {
    setEditingPayment(null)
    setToast({ message: "Payment updated successfully!", type: "success" })
    loadInvoice()
  }

  const sendReceiptViaWhatsApp = (payment: Payment) => {
    if (!invoice || !invoice.customers) return

    const phone = invoice.customers.whatsapp_phone || invoice.customers.phone
    if (!phone) {
      setToast({ message: "Customer phone number not available", type: "info" })
      return
    }

    if (!payment.public_token) {
      setToast({ message: "Receipt link is not available. Cannot send via WhatsApp.", type: "error" })
      return
    }

    const receiptUrl = `${window.location.origin}/receipt-public/${payment.public_token}`
    const message = `Hello ${invoice.customers.name},

We've recorded a payment on Invoice ${invoice.invoice_number}.

View receipt:
${receiptUrl}

Thank you.`

    const result = buildWhatsAppLink(phone, message)
    if (!result.ok) {
      setToast({ message: result.error, type: "error" })
      return
    }
    window.open(result.whatsappUrl, "_blank", "noopener,noreferrer")
  }

  const currency = resolveCurrencyDisplay(invoice)

  const invoiceStatusLower = String(invoice?.status ?? "").toLowerCase()
  const canFulfilMaterials =
    !!invoice &&
    !readOnly &&
    !["draft", "cancelled", "void"].includes(invoiceStatusLower)

  const directSaleLinesToFulfil = items.filter(
    (item) =>
      item.material_id &&
      item.material_inventory_source === "direct_sale" &&
      Number(item.remaining_fulfil_quantity ?? 0) > 0
  )

  const openReturnModal = (target: ReturnableFulfilment) => {
    setReturnTarget(target)
    setReturnQty(target.returnable)
    setReturnIdempotencyKey(crypto.randomUUID())
  }

  const handleReturnSubmit = async () => {
    if (!invoice || !returnTarget || !returnIdempotencyKey) return
    const qty = Number(returnQty)
    if (!(qty > 0)) {
      setToast({ message: "Enter a quantity to return.", type: "error" })
      return
    }
    if (qty > returnTarget.returnable + 0.000001) {
      setToast({
        message: `You can return at most ${returnTarget.returnable}.`,
        type: "error",
      })
      return
    }
    try {
      setReturnSubmitting(true)
      const res = await fetch(`/api/invoices/${invoiceId}/return-materials`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          business_id: invoice.business_id,
          fulfilment_id: returnTarget.fulfilment_id,
          quantity: qty,
          idempotency_key: returnIdempotencyKey,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw new Error(
          typeof data.error === "string" ? data.error : "Failed to return materials"
        )
      }
      setReturnTarget(null)
      setReturnQty(0)
      setReturnIdempotencyKey(null)
      setToast({
        message: data.idempotent
          ? "Return already recorded (no duplicate stock change)."
          : "Material returned to stock. Customer invoice unchanged — create a credit note separately if needed.",
        type: "success",
      })
      loadInvoice()
    } catch (err: unknown) {
      setToast({
        message: err instanceof Error ? err.message : "Failed to return materials",
        type: "error",
      })
    } finally {
      setReturnSubmitting(false)
    }
  }

  const openUndoModal = (target: UndoableReturn) => {
    setUndoTarget(target)
    setUndoQty(target.undoable)
    setUndoReason("")
    setUndoIdempotencyKey(crypto.randomUUID())
  }

  const handleUndoSubmit = async () => {
    if (!invoice || !undoTarget || !undoIdempotencyKey) return
    const qty = Number(undoQty)
    if (!(qty > 0)) {
      setToast({ message: "Enter a quantity to undo.", type: "error" })
      return
    }
    if (qty > undoTarget.undoable + 0.000001) {
      setToast({
        message: `You can undo at most ${undoTarget.undoable}.`,
        type: "error",
      })
      return
    }
    if (
      undoTarget.stock != null &&
      qty > Number(undoTarget.stock) + 0.000001
    ) {
      setToast({
        message: `Insufficient stock. Available ${undoTarget.stock}; requested ${qty}.`,
        type: "error",
      })
      return
    }
    try {
      setUndoSubmitting(true)
      const res = await fetch(`/api/invoices/${invoiceId}/undo-material-return`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          business_id: invoice.business_id,
          return_id: undoTarget.return_id,
          quantity: qty,
          idempotency_key: undoIdempotencyKey,
          reason: undoReason.trim() || undefined,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw new Error(
          typeof data.error === "string" ? data.error : "Failed to undo material return"
        )
      }
      setUndoTarget(null)
      setUndoQty(0)
      setUndoReason("")
      setUndoIdempotencyKey(null)
      setToast({
        message: data.idempotent
          ? "Undo already recorded (no duplicate stock change)."
          : "Material return undone. Stock and material cost were updated.",
        type: "success",
      })
      loadInvoice()
    } catch (err: unknown) {
      setToast({
        message: err instanceof Error ? err.message : "Failed to undo material return",
        type: "error",
      })
    } finally {
      setUndoSubmitting(false)
    }
  }

  const openFulfilModal = () => {
    setFulfilLines(
      directSaleLinesToFulfil.map((item) => ({
        invoice_item_id: item.id,
        description: item.material_name || item.description || "Material",
        remaining: Number(item.remaining_fulfil_quantity ?? 0),
        stock: item.quantity_on_hand != null ? Number(item.quantity_on_hand) : null,
        quantity: Number(item.remaining_fulfil_quantity ?? 0),
      }))
    )
    setShowFulfilModal(true)
  }

  const handleFulfilSubmit = async () => {
    if (!invoice || fulfilLines.length === 0) return
    const lines = fulfilLines
      .filter((l) => l.quantity > 0)
      .map((l) => ({
        invoice_item_id: l.invoice_item_id,
        quantity: l.quantity,
      }))
    if (lines.length === 0) {
      setToast({ message: "Enter a quantity to fulfil.", type: "error" })
      return
    }
    try {
      setFulfilSubmitting(true)
      const res = await fetch(`/api/invoices/${invoiceId}/fulfil-materials`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          business_id: invoice.business_id,
          lines,
          idempotency_key: crypto.randomUUID(),
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || "Failed to fulfil materials")
      setShowFulfilModal(false)
      setFulfilLines([])
      setToast({ message: "Materials fulfilled successfully.", type: "success" })
      loadInvoice()
    } catch (err: unknown) {
      setToast({
        message: err instanceof Error ? err.message : "Failed to fulfil materials",
        type: "error",
      })
    } finally {
      setFulfilSubmitting(false)
    }
  }

  const fetchClassifyUsages = async (materialId: string) => {
    if (!invoice?.business_id || !invoice.customers?.id) {
      setClassifyUsagesError("Customer is required to classify job usage.")
      return
    }
    setLoadingClassifyUsages(true)
    setClassifyUsagesError("")
    try {
      const params = new URLSearchParams({
        business_id: invoice.business_id,
        customer_id: invoice.customers.id,
        material_id: materialId,
        exclude_invoice_id: invoiceId,
      })
      if (invoice.source_type === "job" && invoice.source_id) {
        params.set("job_id", invoice.source_id)
      }
      const res = await fetch(`/api/service/jobs/billable-material-usages?${params}`)
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || "Failed to load job usages")
      const usages = (data.usages ?? []) as BillableJobUsage[]
      setClassifyUsages(usages)
      if (usages.length === 0) {
        setClassifyUsagesError("No billable job usages found for this material.")
      }
    } catch (err: unknown) {
      setClassifyUsages([])
      setClassifyUsagesError(err instanceof Error ? err.message : "Failed to load job usages")
    } finally {
      setLoadingClassifyUsages(false)
    }
  }

  const handleClassifySource = async (
    itemId: string,
    source: "direct_sale" | "job_usage",
    usageId?: string
  ) => {
    if (!invoice) return
    try {
      setClassifySubmitting(true)
      const res = await fetch(
        `/api/invoices/${invoiceId}/items/${itemId}/material-source`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            business_id: invoice.business_id,
            material_inventory_source: source,
            ...(source === "job_usage" && usageId ? { job_material_usage_id: usageId } : {}),
          }),
        }
      )
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || "Failed to classify material source")
      setClassifyPicker(null)
      setClassifyUsages([])
      setClassifyUsageId("")
      setClassifyUsagesError("")
      setToast({ message: "Material source updated.", type: "success" })
      loadInvoice()
    } catch (err: unknown) {
      setToast({
        message: err instanceof Error ? err.message : "Failed to classify material source",
        type: "error",
      })
    } finally {
      setClassifySubmitting(false)
    }
  }

  const handleDeleteInvoice = () => {
    if (!guardWriteAction(() => {})) return
    openConfirm({
      title: "Delete draft invoice",
      description: "Are you sure you want to delete this draft invoice? This cannot be undone.",
      onConfirm: async () => {
        try {
          const response = await fetch(`/api/invoices/${invoiceId}${invoiceApiSuffix}`, { method: "DELETE" })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) {
            throw new Error(data.error || "Failed to delete invoice")
          }
          setToast({ message: "Invoice deleted", type: "success" })
          router.push(invoicesListHref)
        } catch (err: any) {
          setToast({ message: err.message || "Failed to delete invoice", type: "error" })
        }
      },
    })
  }

  const openPaymentReceipt = (payment: Payment, opts?: { savePdf?: boolean }) => {
    const tok = payment.public_token
    if (!tok) {
      setToast({ message: "Receipt link is not available for this payment yet.", type: "info" })
      return
    }
    const qs = opts?.savePdf ? "?savePdf=1" : ""
    window.open(
      `${window.location.origin}/receipt-public/${encodeURIComponent(tok)}${qs}`,
      "_blank",
      "noopener,noreferrer"
    )
  }

  // Format method helper for payment history
  const formatMethod = (method: string) => {
    const methods: Record<string, string> = {
      cash: "Cash",
      bank: "Bank Transfer",
      momo: "Mobile Money",
      card: "Card Payment",
      cheque: "Cheque",
      paystack: "Paystack",
      customer_credit: "Customer Credit",
      other: "Other",
    }
    return methods[method] || method
  }

  if (loading) {
    return (
      <Wrapper>
        <div className="p-8 flex items-center justify-center min-h-[50vh]">
          <div className="flex flex-col items-center gap-4">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-mj-slate-900"></div>
            <p className="text-mj-slate-500 font-medium animate-pulse">Loading Invoice...</p>
          </div>
        </div>
      </Wrapper>
    )
  }

  if (error || !invoice) {
    return (
      <Wrapper>
        <div className="min-h-screen bg-gray-50 dark:bg-gray-900 p-8">
          <div className="max-w-xl mx-auto bg-white dark:bg-gray-800 border border-red-100 dark:border-red-900 rounded-lg shadow-sm p-8 text-center">
            <div className="w-12 h-12 bg-red-50 dark:bg-red-900/20 rounded-full flex items-center justify-center mx-auto mb-4">
              <svg className="w-6 h-6 text-red-600 dark:text-red-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
              </svg>
            </div>
            <h2 className="text-xl font-bold text-gray-900 dark:text-white mb-2">
              Unable to Load Invoice
            </h2>
            <p className="text-gray-600 dark:text-gray-400 mb-6 text-sm">
              {error || "We encountered an issue retrieving this invoice."}
            </p>
            <button
              onClick={() => router.push(invoicesListHref)}
              className="bg-mj-slate-900 text-white px-6 py-2 rounded-md hover:bg-black font-medium transition-all text-sm"
            >
              Return to Invoices
            </button>
          </div>
        </div>
      </Wrapper>
    )
  }

  // Derived financials (invoice is defined: error/loading paths returned above)
  const totalPaid = payments.reduce((sum, p) => sum + Number(p.amount), 0)
  const totalCredits = creditNotes
    .filter((cn) => cn.status === "applied")
    .reduce((sum, cn) => sum + Number(cn.total), 0)
  const remainingBalance = Number(invoice.total || 0) - totalPaid - totalCredits

  const creditCapacity = computeInvoiceCreditCapacity(
    invoice.id,
    invoice,
    creditNotes.filter((cn) => cn.status === "applied").map((cn) => Number(cn.total))
  )

  const lineItemsGross = items.reduce((s, item) => s + Number(item.qty) * Number(item.unit_price), 0)
  const lineItemsDiscountTotal = items.reduce((s, item) => s + Number(item.discount_amount || 0), 0)
  const showLineDiscountSummary = lineItemsDiscountTotal > 0.005

  // Not useCallback: hooks must not run after conditional returns above.
  const handleDownloadInvoiceDocument = async () => {
    try {
      setDownloadDocLoading(true)
      await downloadInvoicePdfDocument(
        invoiceId,
        invoice.invoice_number,
        resolvedBusinessId
      )
    } catch (err: any) {
      setToast({
        message: err?.message || "Could not download invoice document.",
        type: "error",
      })
    } finally {
      setDownloadDocLoading(false)
    }
  }

  return (
    <Wrapper>
      <div className="min-h-screen bg-gray-50/50 dark:bg-gray-950 pb-20">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 py-8">

          {/* Top Navigation */}
          <div className="mb-5 print-hide">
            <button
              onClick={() => router.push(invoicesListHref)}
              className="group inline-flex items-center gap-2 text-sm font-medium text-slate-500 transition-colors hover:text-slate-900 dark:text-slate-400 dark:hover:text-white"
            >
              <svg className="h-4 w-4 transition-transform group-hover:-translate-x-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
              </svg>
              Back to Invoices
            </button>
          </div>

          {/* Header — card layout, single-line title, fused actions */}
          <div className="mb-8 rounded-2xl border border-slate-200/90 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900/40 print-hide">
            <div className="flex flex-col gap-6 p-5 sm:p-6 lg:flex-row lg:items-center lg:justify-between lg:gap-8">
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <div className="min-w-0 max-w-full overflow-x-auto sm:overflow-visible">
                    <h1 className="whitespace-nowrap text-2xl font-semibold tracking-tight text-slate-900 dark:text-white sm:text-3xl">
                      Invoice #{invoice.invoice_number || "Draft"}
                    </h1>
                  </div>
                  <StatusBadge status={invoice.status} className="shrink-0 px-2.5 py-0.5 text-xs font-medium" />
                </div>
                <p className="text-sm leading-relaxed text-slate-600 dark:text-slate-400">
                  <span className="text-slate-500 dark:text-slate-500">Issued to </span>
                  <span className="font-medium text-slate-800 dark:text-slate-200">
                    {invoice.customers?.name || "Unknown Customer"}
                  </span>
                  <span className="text-slate-500 dark:text-slate-500"> · </span>
                  {new Date(invoice.issue_date).toLocaleDateString("en-GH", { dateStyle: "long" })}
                  {invoice.sent_at && (
                    <>
                      <span className="text-slate-500 dark:text-slate-500"> · </span>
                      <span className="text-slate-600 dark:text-slate-400">
                        Sent{" "}
                        {new Date(invoice.sent_at).toLocaleDateString("en-GH", {
                          day: "numeric",
                          month: "short",
                          year: "numeric",
                        })}
                      </span>
                    </>
                  )}
                </p>
                <p className="text-[11px] tabular-nums text-slate-400 dark:text-slate-500">
                  Ref · {invoice.id.substring(0, 8)}…
                </p>
              </div>

              <div className="flex shrink-0 flex-col gap-3 sm:flex-row sm:flex-nowrap sm:items-center sm:justify-end">
                <div className="flex flex-1 flex-row flex-nowrap items-center gap-2 sm:flex-initial sm:justify-end">
                  {!readOnly && invoice.status === "draft" && (
                    <button
                      type="button"
                      onClick={() =>
                        router.push(
                          buildServiceRoute(
                            `/service/invoices/${invoiceId}/edit`,
                            resolvedBusinessId ?? invoice.business_id
                          )
                        )
                      }
                      className="inline-flex h-10 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-white px-3.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      Edit
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setShowPreviewModal(true)}
                    className="inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-3.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    <svg className="h-4 w-4 text-slate-400 dark:text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                    </svg>
                    Preview
                  </button>
                  {invoice.status !== "draft" && (
                    <ExportButton
                      variant="pdf"
                      onClick={handleDownloadInvoiceDocument}
                      disabled={downloadDocLoading}
                      className="h-10 px-3.5"
                    >
                      {downloadDocLoading ? "Preparing…" : "Download PDF"}
                    </ExportButton>
                  )}
                </div>

                {!readOnly && (
                <div className="flex w-full shrink-0 sm:w-auto">
                  {invoice.status === "draft" ? (
                    <div className="flex w-full rounded-xl border border-slate-200 shadow-sm dark:border-slate-600 sm:w-auto [&>div>button]:h-10 [&>div>button]:rounded-l-xl [&>div>button]:rounded-r-none [&>div>button]:border-0 [&>div>button]:border-r [&>div>button]:border-slate-200 dark:[&>div>button]:border-slate-600">
                      {/* No overflow-hidden: it clips SendMethodDropdown’s absolute menu; modal has no such wrapper so choices work there. */}
                      <SendMethodDropdown
                        value={sendMethod}
                        onChange={setSendMethod}
                        className="min-w-0 flex-1 sm:min-w-[10rem] sm:flex-initial"
                        showIssueAndDownloadOption
                      />
                      <button
                        type="button"
                        onClick={() => {
                          setSendModalVariant("send")
                          setShowSendModal(true)
                        }}
                        className="inline-flex h-10 shrink-0 items-center gap-2 rounded-r-xl rounded-l-none bg-slate-900 px-4 text-sm font-semibold text-white transition-colors hover:bg-slate-800 dark:bg-white dark:text-slate-900 dark:hover:bg-slate-100"
                      >
                        Send
                        <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14 5l7 7m0 0l-7 7m7-7H3" />
                        </svg>
                      </button>
                    </div>
                  ) : (
                    <div className="flex w-full flex-col gap-2 sm:flex-row sm:w-auto sm:items-stretch">
                      {remainingBalance > 0.01 ? (
                        <button
                          type="button"
                          onClick={() => setShowPaymentModal(true)}
                          className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-5 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-emerald-500 sm:w-auto"
                        >
                          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 6v6m0 0v6m0-6h6m-6 0H6" />
                          </svg>
                          Record payment
                        </button>
                      ) : (
                        <div className="inline-flex h-10 w-full items-center justify-center rounded-xl border border-emerald-200/80 bg-emerald-50 px-4 text-sm font-medium text-emerald-800 select-none dark:border-emerald-900/50 dark:bg-emerald-950/40 dark:text-emerald-300 sm:w-auto">
                          Paid in full
                        </div>
                      )}
                      {invoice.invoice_number &&
                        !["draft", "void", "cancelled"].includes(String(invoice.status || "").toLowerCase()) && (
                          <button
                            type="button"
                            onClick={() => {
                              setSendModalVariant("resend")
                              setShowSendModal(true)
                            }}
                            className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-4 text-sm font-semibold text-slate-800 shadow-sm transition-colors hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700 sm:w-auto"
                          >
                            Send again
                          </button>
                        )}
                    </div>
                  )}
                </div>
                )}
              </div>
            </div>
          </div>

          {readOnly && <ServiceReadOnlyNotice scope="invoices" className="mb-6" />}

          {/* Financial Position Bar — dashboard style (formatMoney, sans-serif) */}
          <div className="mb-8 flex flex-col sm:flex-row items-stretch sm:items-center gap-4 sm:gap-8 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-700 dark:bg-gray-800">
            <div className="flex flex-col">
              <span className="text-[10px] uppercase font-bold text-slate-400 tracking-wider mb-1">Total</span>
              <span className="text-2xl font-semibold tabular-nums text-slate-900 dark:text-gray-100">
                {formatMoney(Number(invoice.total), invoice.currency_code)}
              </span>
            </div>
            <div className="hidden sm:block text-slate-300 text-2xl font-light select-none">−</div>
            <div className="flex flex-col">
              <span className="text-[10px] uppercase font-bold text-emerald-600 tracking-wider mb-1">Paid</span>
              <span className="text-2xl font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                +{formatMoney(Number(totalPaid), invoice.currency_code)}
              </span>
            </div>
            {totalCredits > 0 && (
              <>
                <div className="hidden sm:block text-slate-300 text-2xl font-light select-none">−</div>
                <div className="flex flex-col">
                  <span className="text-[10px] uppercase font-bold text-amber-600 tracking-wider mb-1">Credits</span>
                  <span className="text-2xl font-semibold tabular-nums text-amber-600 dark:text-amber-500">
                    +{formatMoney(Number(totalCredits), invoice.currency_code)}
                  </span>
                </div>
              </>
            )}
            <div className="hidden sm:block text-slate-300 text-2xl font-light select-none">=</div>
            <div className="flex flex-col sm:border-l-2 border-slate-100 dark:border-slate-700 sm:pl-8 ml-auto sm:ml-0 pt-4 sm:pt-0 border-t sm:border-t-0 w-full sm:w-auto mt-2 sm:mt-0">
              <span className={`text-[10px] uppercase font-bold tracking-wider mb-1 ${remainingBalance > 0.01 ? "text-rose-600" : "text-emerald-600"}`}>
                {remainingBalance > 0.01 ? "Amount Due" : "Balance"}
              </span>
              <span className={`text-2xl font-semibold tabular-nums ${remainingBalance > 0.01 ? "text-rose-600 dark:text-rose-400" : "text-emerald-600 dark:text-emerald-400"}`}>
                {formatMoney(Number(remainingBalance), invoice.currency_code)}
              </span>
            </div>
          </div>

          {/* Reconciliation Warning (if any) */}
          {(reconcileResult?.status === "WARN" || reconcileResult?.status === "FAIL") && (
            <div className="mb-6 rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-amber-800 text-sm flex items-start gap-3">
              <svg className="w-5 h-5 text-amber-500 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" /></svg>
              <div>
                <p className="font-semibold">Ledger Discrepancy Detected</p>
                <div className="mt-1 opacity-90">
                  The displayed balance does not match the accounting ledger. <br />
                  Ledger: {formatMoney(Number(reconcileResult.ledgerBalance), invoice.currency_code)} vs Display: {formatMoney(Number(reconcileResult.expectedBalance), invoice.currency_code)}
                </div>
              </div>
            </div>
          )}

          {/* Main Content Layout */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">

            {/* Left Column: Invoice Document */}
            <div className="lg:col-span-2 space-y-8">

              {/* Line Items Table */}
              <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-slate-200 dark:border-slate-700 overflow-hidden">
                <div className="px-6 py-4 border-b border-slate-100 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-800 flex flex-wrap items-center justify-between gap-3">
                  <h3 className="text-sm font-semibold text-slate-800 dark:text-gray-200 uppercase tracking-wide">Line Items</h3>
                  <div className="flex flex-wrap items-center gap-2">
                    {canFulfilMaterials && directSaleLinesToFulfil.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          if (!guardWriteAction(() => {})) return
                          openFulfilModal()
                        }}
                        className="inline-flex h-9 items-center justify-center rounded-lg border border-slate-200 bg-white px-3.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                      >
                        Fulfil materials
                      </button>
                    )}
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-slate-50 dark:bg-gray-900/50 text-slate-500">
                      <tr>
                        <th className="px-6 py-3 text-left font-medium w-2/5">Description</th>
                        <th className="px-6 py-3 text-center font-medium">Qty</th>
                        <th className="px-6 py-3 text-right font-medium">Unit Price</th>
                        <th className="px-6 py-3 text-right font-medium">Discount</th>
                        <th className="px-6 py-3 text-right font-medium">Total</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-gray-700">
                      {items.map((item) => {
                        const isMaterial = !!item.material_id
                        const source = item.material_inventory_source
                        const ordered = Number(item.qty) || 0
                        const itemFulfilments = normalizeFulfilments(item.fulfilments)
                        const fulfilledFromRows = lineFulfilledQuantity(itemFulfilments)
                        const netReturnedFromRows = lineReturnedQuantity(itemFulfilments)
                        const returnedGrossFromRows = lineReturnedGrossQuantity(itemFulfilments)
                        const undoFromRows = lineUndoReturnQuantity(itemFulfilments)
                        const fulfilled =
                          itemFulfilments.length > 0
                            ? fulfilledFromRows
                            : Number(item.fulfilled_quantity ?? 0)
                        const returnedGross =
                          itemFulfilments.length > 0
                            ? returnedGrossFromRows
                            : Number(item.returned_quantity ?? 0)
                        const undoReturned =
                          itemFulfilments.length > 0
                            ? undoFromRows
                            : Number(item.undo_return_quantity ?? 0)
                        const netReturned =
                          itemFulfilments.length > 0
                            ? netReturnedFromRows
                            : Number(item.net_returned_quantity ?? item.returned_quantity ?? 0)
                        const returnable =
                          itemFulfilments.length > 0
                            ? returnableQuantity(fulfilled, netReturned)
                            : Number(
                                item.returnable_quantity ??
                                  returnableQuantity(fulfilled, netReturned)
                              )
                        const remaining =
                          source === "direct_sale"
                            ? remainingToFulfilQuantity(ordered, fulfilled)
                            : Number(item.remaining_fulfil_quantity ?? 0)
                        const stock = item.quantity_on_hand

                        return (
                        <tr key={item.id} className="hover:bg-slate-50/50 dark:hover:bg-gray-700/30 transition-colors">
                          <td className="px-6 py-4 text-slate-900 dark:text-gray-100">
                            <div className="font-medium">{item.products_services?.name || item.material_name || item.description || "Item"}</div>
                            {(item.products_services?.name || item.material_name) && item.description && item.description !== (item.products_services?.name || item.material_name) && (
                              <div className="text-slate-500 text-xs mt-0.5">{item.description}</div>
                            )}
                            {isMaterial && source === "direct_sale" && (
                              <div className="mt-2 space-y-2">
                                <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium bg-slate-100 text-slate-600 dark:bg-slate-700 dark:text-slate-300">
                                  Direct from stock
                                </span>
                                <div className="text-xs text-slate-500 tabular-nums">
                                  Ordered {ordered}
                                  {" · "}Fulfilled {fulfilled}
                                  {" · "}Returned {returnedGross}
                                  {" · "}Undo return {undoReturned}
                                  {" · "}Net returned {netReturned}
                                  {" · "}Returnable {returnable}
                                  {" · "}Remaining to fulfil {remaining}
                                  {stock != null && <>{" · "}Stock {Number(stock)}</>}
                                </div>
                                {itemFulfilments.length > 0 && (
                                  <div className="rounded-md border border-slate-200 dark:border-slate-600 bg-slate-50/80 dark:bg-slate-900/40 p-2 space-y-2">
                                    <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                                      Fulfilment history
                                    </div>
                                    {itemFulfilments.map((f) => {
                                      const fQty = Number(f.quantity) || 0
                                      const fNetRet =
                                        Number(
                                          f.net_returned_quantity != null
                                            ? f.net_returned_quantity
                                            : f.quantity_returned
                                        ) || 0
                                      const fReturnedGross =
                                        Number(f.returned_gross_quantity) ||
                                        normalizeReturns(f.returns).reduce(
                                          (s, r) => s + (Number(r.quantity) || 0),
                                          0
                                        )
                                      const fUndo =
                                        Number(f.undo_return_quantity) ||
                                        normalizeReturns(f.returns).reduce(
                                          (s, r) => s + (Number(r.quantity_undone) || 0),
                                          0
                                        )
                                      const fReturnable = fulfilmentReturnableQuantity({
                                        id: String(f.id),
                                        quantity: fQty,
                                        quantity_returned: fNetRet,
                                        net_returned_quantity: fNetRet,
                                        status: f.status,
                                      })
                                      const fStatus = String(f.status || "active")
                                      const canReturnThis = canShowReturnMaterialsAction({
                                        materialInventorySource: source,
                                        readOnly,
                                        invoiceStatus: invoiceStatusLower,
                                        fulfilment: {
                                          id: String(f.id),
                                          quantity: fQty,
                                          quantity_returned: fNetRet,
                                          net_returned_quantity: fNetRet,
                                          status: fStatus,
                                        },
                                      })
                                      const fReturns = normalizeReturns(f.returns)
                                      return (
                                        <div
                                          key={String(f.id)}
                                          className="space-y-2 text-xs"
                                        >
                                          <div className="flex flex-wrap items-start justify-between gap-2">
                                            <div className="space-y-0.5 tabular-nums text-slate-600 dark:text-slate-300">
                                              <div>
                                                Fulfilled {fQty}
                                                {" · "}Returned {fReturnedGross}
                                                {" · "}Undo return {fUndo}
                                                {" · "}Net returned {fNetRet}
                                                {" · "}Returnable {fReturnable}
                                              </div>
                                              <div className="text-slate-400">
                                                {f.created_at
                                                  ? new Date(f.created_at).toLocaleDateString()
                                                  : "—"}
                                                {" · "}
                                                {fStatus === "fully_returned"
                                                  ? "Fully returned"
                                                  : fReturnable > 0
                                                    ? "Returnable"
                                                    : "Active"}
                                                {!readOnly && f.unit_cost != null && (
                                                  <>
                                                    {" · "}Cost{" "}
                                                    {formatMoney(
                                                      Number(f.unit_cost),
                                                      invoice.currency_code
                                                    )}
                                                    /unit
                                                  </>
                                                )}
                                              </div>
                                            </div>
                                            {canReturnThis && (
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  if (!guardWriteAction(() => {})) return
                                                  openReturnModal({
                                                    fulfilment_id: String(f.id),
                                                    invoice_item_id: item.id,
                                                    material_name:
                                                      item.material_name ||
                                                      item.description ||
                                                      "Material",
                                                    quantity: fQty,
                                                    quantity_returned: fNetRet,
                                                    returnable: fReturnable,
                                                    unit_cost:
                                                      f.unit_cost != null
                                                        ? Number(f.unit_cost)
                                                        : null,
                                                    status: fStatus,
                                                    created_at: f.created_at ?? null,
                                                  })
                                                }}
                                                className="shrink-0 rounded border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-500 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                                              >
                                                Return materials
                                              </button>
                                            )}
                                          </div>
                                          {fReturns.length > 0 && (
                                            <div className="ml-1 space-y-1.5 border-l border-slate-200 pl-2 dark:border-slate-600">
                                              {fReturns.map((ret) => {
                                                const rQty = Number(ret.quantity) || 0
                                                const rUndone = Number(ret.quantity_undone) || 0
                                                const rUndoable = returnUndoableQuantity(ret)
                                                const rStatus = String(ret.status || "active")
                                                const canUndoThis = canShowUndoReturnAction({
                                                  materialInventorySource: source,
                                                  readOnly,
                                                  invoiceStatus: invoiceStatusLower,
                                                  returnRow: ret,
                                                })
                                                return (
                                                  <div
                                                    key={String(ret.id)}
                                                    className="flex flex-wrap items-start justify-between gap-2"
                                                  >
                                                    <div className="tabular-nums text-slate-500 dark:text-slate-400">
                                                      Return {rQty}
                                                      {" · "}Already undone {rUndone}
                                                      {" · "}Undoable {rUndoable}
                                                      {" · "}
                                                      {ret.created_at
                                                        ? new Date(ret.created_at).toLocaleDateString()
                                                        : "—"}
                                                      {rStatus === "fully_undone"
                                                        ? " · Fully undone"
                                                        : rStatus === "partially_undone"
                                                          ? " · Partially undone"
                                                          : ""}
                                                    </div>
                                                    {canUndoThis && (
                                                      <button
                                                        type="button"
                                                        onClick={() => {
                                                          if (!guardWriteAction(() => {})) return
                                                          openUndoModal({
                                                            return_id: String(ret.id),
                                                            fulfilment_id: String(f.id),
                                                            invoice_item_id: item.id,
                                                            material_name:
                                                              item.material_name ||
                                                              item.description ||
                                                              "Material",
                                                            quantity: rQty,
                                                            quantity_undone: rUndone,
                                                            undoable: rUndoable,
                                                            unit_cost:
                                                              ret.unit_cost != null
                                                                ? Number(ret.unit_cost)
                                                                : f.unit_cost != null
                                                                  ? Number(f.unit_cost)
                                                                  : null,
                                                            status: rStatus,
                                                            stock:
                                                              stock != null
                                                                ? Number(stock)
                                                                : null,
                                                            created_at: ret.created_at ?? null,
                                                          })
                                                        }}
                                                        className="shrink-0 rounded border border-amber-300 bg-white px-2 py-1 text-xs font-medium text-amber-800 hover:bg-amber-50 dark:border-amber-600 dark:bg-slate-800 dark:text-amber-200 dark:hover:bg-slate-700"
                                                      >
                                                        Undo return
                                                      </button>
                                                    )}
                                                  </div>
                                                )
                                              })}
                                            </div>
                                          )}
                                        </div>
                                      )
                                    })}
                                  </div>
                                )}
                              </div>
                            )}
                            {isMaterial && source === "job_usage" && (
                              <div className="mt-2">
                                <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium bg-violet-50 text-violet-700 dark:bg-violet-900/30 dark:text-violet-300">
                                  Already used on job — stock and COGS recorded
                                </span>
                              </div>
                            )}
                            {isMaterial && (!source || source === "legacy_unclassified") && (
                              <div className="mt-2 flex flex-wrap items-center gap-2">
                                <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium bg-amber-50 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
                                  Material source required
                                </span>
                                {!readOnly && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (!guardWriteAction(() => {})) return
                                      setClassifyPicker({
                                        itemId: item.id,
                                        materialId: String(item.material_id),
                                        step: "choose",
                                      })
                                      setClassifyUsages([])
                                      setClassifyUsageId("")
                                      setClassifyUsagesError("")
                                    }}
                                    className="text-xs font-medium text-blue-600 hover:text-blue-700 dark:text-blue-400"
                                  >
                                    Classify
                                  </button>
                                )}
                              </div>
                            )}
                          </td>
                          <td className="px-6 py-4 text-center text-slate-600 dark:text-gray-400 tabular-nums">{item.qty}</td>
                          <td className="px-6 py-4 text-right text-slate-600 dark:text-gray-400">
                            {formatMoney(Number(item.unit_price), invoice.currency_code)}
                          </td>
                          <td className="px-6 py-4 text-right text-slate-600 dark:text-gray-400 tabular-nums">
                            {Number(item.discount_amount) > 0
                              ? formatMoney(Number(item.discount_amount), invoice.currency_code)
                              : "—"}
                          </td>
                          <td className="px-6 py-4 text-right font-medium text-slate-900 dark:text-white">
                            {formatMoney(
                              item.line_subtotal != null
                                ? Number(item.line_subtotal)
                                : Number(item.qty) * Number(item.unit_price) - Number(item.discount_amount || 0),
                              invoice.currency_code
                            )}
                          </td>
                        </tr>
                        )
                      })}
                    </tbody>
                    <tfoot className="bg-slate-50 dark:bg-slate-800/80">
                      {/* Tax Breakdown Rows */}
                      {(() => {
                        if (!invoice.apply_taxes) return null;

                        let displayLines = getTaxLinesForDisplay(invoice.tax_lines)
                        // Fallback support (legacy)
                        if (displayLines.length === 0 && !invoice.tax_lines) {
                          const legacy = { NHIL: invoice.nhil, GETFUND: invoice.getfund, VAT: invoice.vat }
                          displayLines = Object.entries(legacy)
                            .filter(([_, v]) => Number(v) > 0)
                            .map(([code, amount]) => ({ code, amount: Number(amount) }))
                        }

                        const countryCode = businessCountry ? normalizeCountry(businessCountry) : null
                        const isGhana = countryCode === "GH"
                        // Filter VAT only for non-Ghana regions if needed
                        const toShow = isGhana ? displayLines : displayLines.filter(l => l.code === 'VAT')

                        return (
                          <>
                            {showLineDiscountSummary && (
                              <>
                                <tr className="border-t border-slate-200 dark:border-slate-700">
                                  <td colSpan={4} className="px-6 pt-4 text-right text-slate-500 text-xs uppercase font-medium">
                                    Gross amount
                                  </td>
                                  <td className="px-6 pt-4 text-right font-medium text-slate-900 dark:text-white tabular-nums">
                                    {formatMoney(lineItemsGross, invoice.currency_code)}
                                  </td>
                                </tr>
                                <tr>
                                  <td colSpan={4} className="px-6 py-1 text-right text-slate-500 text-xs uppercase font-medium">
                                    Discount
                                  </td>
                                  <td className="px-6 py-1 text-right text-sm font-medium text-rose-600 dark:text-rose-400 tabular-nums">
                                    −{formatMoney(lineItemsDiscountTotal, invoice.currency_code)}
                                  </td>
                                </tr>
                              </>
                            )}
                            <tr className={showLineDiscountSummary ? "" : "border-t border-slate-200 dark:border-slate-700"}>
                              <td colSpan={4} className="px-6 pt-4 text-right text-slate-500 text-xs uppercase font-medium">
                                {showLineDiscountSummary ? "Subtotal (excl. tax)" : "Subtotal"}
                              </td>
                              <td className="px-6 pt-4 text-right font-medium text-slate-900 dark:text-white">
                                {formatMoney(Number(invoice.subtotal ?? invoice.total), invoice.currency_code)}
                              </td>
                            </tr>
                            {toShow.map(tax => (
                              <tr key={tax.code}>
                                <td colSpan={4} className="px-6 py-1 text-right text-slate-400 text-xs uppercase font-medium">{tax.code}</td>
                                <td className="px-6 py-1 text-right text-slate-600 dark:text-slate-400 text-sm">
                                  {formatMoney(Number(tax.amount), invoice.currency_code)}
                                </td>
                              </tr>
                            ))}
                            <tr>
                              <td colSpan={4} className="px-6 py-4 text-right text-slate-900 dark:text-white font-bold text-sm uppercase">Total</td>
                              <td className="px-6 py-4 text-right text-lg font-bold border-t border-slate-200 dark:border-slate-700 mt-2">
                                {formatMoney(Number(invoice.total), invoice.currency_code)}
                              </td>
                            </tr>
                          </>
                        )
                      })()}

                      {/* If No Taxes, just total */}
                      {!invoice.apply_taxes && (
                        <>
                          {showLineDiscountSummary && (
                            <>
                              <tr className="border-t border-slate-200 dark:border-slate-700">
                                <td colSpan={4} className="px-6 pt-4 text-right text-slate-500 text-xs uppercase font-medium">
                                  Gross amount
                                </td>
                                <td className="px-6 pt-4 text-right font-medium text-slate-900 dark:text-white tabular-nums">
                                  {formatMoney(lineItemsGross, invoice.currency_code)}
                                </td>
                              </tr>
                              <tr>
                                <td colSpan={4} className="px-6 py-1 text-right text-slate-500 text-xs uppercase font-medium">
                                  Discount
                                </td>
                                <td className="px-6 py-1 text-right text-sm font-medium text-rose-600 dark:text-rose-400 tabular-nums">
                                  −{formatMoney(lineItemsDiscountTotal, invoice.currency_code)}
                                </td>
                              </tr>
                            </>
                          )}
                          <tr className="border-t border-slate-200 dark:border-slate-700">
                            <td colSpan={4} className="px-6 py-4 text-right text-slate-900 dark:text-white font-bold uppercase">Total</td>
                            <td className="px-6 py-4 text-right font-bold text-lg">
                              {formatMoney(Number(invoice.total), invoice.currency_code)}
                            </td>
                          </tr>
                        </>
                      )}
                    </tfoot>
                  </table>
                </div>
              </div>

              {/* Petroleum levy disclosure (Stage 14) */}
              {items.some((item) => item.petroleum_product_id) && (
                <div className="bg-white dark:bg-gray-800 rounded-lg border border-blue-100 dark:border-blue-900 p-6">
                  <h4 className="text-xs font-bold text-blue-700 dark:text-blue-300 uppercase tracking-widest mb-1">
                    Petroleum levies included in fuel price
                  </h4>
                  <p className="text-xs text-slate-500 dark:text-gray-400 mb-4">
                    These statutory levies are already included in the fuel selling price and
                    are disclosed for information only. They are not added to the invoice total.
                  </p>
                  <div className="space-y-4">
                    {items
                      .filter((item) => item.petroleum_product_id)
                      .map((item) => (
                        <div key={`petroleum-${item.id}`}>
                          <div className="flex flex-wrap items-center gap-2 text-sm">
                            <span className="font-semibold text-slate-800 dark:text-gray-100">
                              {item.petroleum_product_code ||
                                item.petroleum_product_id}
                            </span>
                            <span className="text-xs text-slate-500 dark:text-gray-400">
                              {item.petroleum_quantity ?? item.qty}{" "}
                              {item.petroleum_unit ?? ""}
                            </span>
                            <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700">
                              Included
                            </span>
                            {item.petroleum_calculation_status !== "ready" &&
                              item.petroleum_calculation_status !== "discrepancy" && (
                                <span className="inline-flex items-center rounded-full border border-red-200 bg-red-50 px-2 py-0.5 text-[10px] font-semibold text-red-700">
                                  {item.petroleum_calculation_status ===
                                  "legal_confirmation_required"
                                    ? "Legal confirmation required"
                                    : item.petroleum_calculation_status ===
                                        "configuration_missing"
                                      ? "Configuration missing"
                                      : "Blocked"}
                                </span>
                              )}
                          </div>
                          {Array.isArray(item.petroleum_levies) &&
                          item.petroleum_levies.length > 0 ? (
                            <table className="w-full mt-2 text-xs">
                              <thead>
                                <tr className="text-left text-slate-500 dark:text-gray-400">
                                  <th className="py-1 pr-3 font-medium">Levy</th>
                                  <th className="py-1 pr-3 text-right font-medium">Rate</th>
                                  <th className="py-1 text-right font-medium">Amount</th>
                                </tr>
                              </thead>
                              <tbody>
                                {item.petroleum_levies.map((levy) => {
                                  const rate =
                                    levy.fixed_amount != null
                                      ? `${formatMoney(Number(levy.fixed_amount), invoice.currency_code)}${levy.basis_unit ? ` / ${levy.basis_unit}` : ""}`
                                      : levy.rate_percent != null
                                        ? `${levy.rate_percent}%`
                                        : "—"
                                  return (
                                    <tr
                                      key={levy.component_code}
                                      className="border-t border-slate-100 dark:border-gray-700"
                                    >
                                      <td className="py-1 pr-3 text-slate-700 dark:text-gray-300">
                                        {levy.component_name || levy.component_code}
                                      </td>
                                      <td className="py-1 pr-3 text-right tabular-nums text-slate-600 dark:text-gray-400">
                                        {rate}
                                      </td>
                                      <td className="py-1 text-right tabular-nums text-slate-700 dark:text-gray-300">
                                        {levy.calculated_amount != null
                                          ? formatMoney(
                                              Number(levy.calculated_amount),
                                              invoice.currency_code
                                            )
                                          : "—"}
                                      </td>
                                    </tr>
                                  )
                                })}
                              </tbody>
                            </table>
                          ) : (
                            <p className="mt-1 text-xs text-slate-500 dark:text-gray-400">
                              No levy component applies under the approved configuration.
                            </p>
                          )}
                        </div>
                      ))}
                  </div>
                </div>
              )}

              {/* Notes */}
              {invoice.notes && (
                <div className="bg-slate-50 dark:bg-slate-900 rounded-lg p-6 border border-slate-100 dark:border-slate-800">
                  <h4 className="text-xs font-bold text-slate-400 uppercase tracking-widest mb-2">Notes</h4>
                  <p className="text-slate-600 dark:text-slate-400 text-sm leading-relaxed whitespace-pre-wrap">{invoice.notes}</p>
                </div>
              )}
            </div>

            {/* Right Column: Metadata & History */}
            <div className="space-y-6">

              {/* Quick Details Card */}
              <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-slate-200 dark:border-slate-700 p-5">
                <h3 className="text-xs font-bold text-slate-400 uppercase tracking-widest mb-4">Invoice Details</h3>
                <dl className="space-y-3 text-sm">
                  <div className="flex justify-between">
                    <dt className="text-slate-500">Issue Date</dt>
                    <dd className="font-medium text-slate-900 dark:text-white tabular-nums">{new Date(invoice.issue_date).toLocaleDateString("en-GH")}</dd>
                  </div>
                  {invoice.due_date && (
                    <div className="flex justify-between">
                      <dt className="text-slate-500">Due Date</dt>
                      <dd className="font-medium text-slate-900 dark:text-white tabular-nums">{new Date(invoice.due_date).toLocaleDateString("en-GH")}</dd>
                    </div>
                  )}
                  {invoice.payment_terms && (
                    <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between sm:gap-3">
                      <dt className="shrink-0 text-slate-500">Payment terms</dt>
                      <dd className="min-w-0 break-words text-sm font-medium text-slate-900 dark:text-white sm:max-w-[min(100%,18rem)] sm:text-right">
                        {invoice.payment_terms}
                      </dd>
                    </div>
                  )}
                  {invoice.source_type === "order" && invoice.orders && (
                    <div className="flex justify-between border-t border-slate-100 pt-3 mt-3">
                      <dt className="text-slate-500">Source Order</dt>
                      <dd className="font-medium text-blue-600">{invoice.orders.order_number || "View Order"}</dd>
                    </div>
                  )}
                </dl>
              </div>

              <CustomerApprovalSection
                invoice={invoice}
                readOnly={readOnly}
                onUpdated={loadInvoice}
              />

              <PrepareEvatDraftCard
                invoiceId={invoiceId}
                businessId={resolvedBusinessId ?? invoice.business_id}
                currencyCode={invoice.currency_code}
              />

              {/* Actions Panel (Secondary) */}
              <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-slate-200 dark:border-slate-700 p-5">
                <h3 className="text-xs font-bold text-slate-400 uppercase tracking-widest mb-4">Management</h3>
                <div className="space-y-2">
                  {!readOnly && !creditCapacity.isFullyCredited && (
                  <button
                    onClick={() => router.push(`/service/credit-notes/create?invoiceId=${invoice.id}`)}
                    className="w-full text-left px-3 py-2 text-sm text-slate-600 hover:bg-slate-50 hover:text-slate-900 rounded transition-colors"
                  >
                    Issue Credit Note
                    {creditCapacity.appliedCreditsTotal > 0 && (
                      <span className="block text-xs text-slate-400 mt-0.5">
                        Remaining creditable: {formatMoney(creditCapacity.remainingCreditable, invoice.currency_code)}
                      </span>
                    )}
                  </button>
                  )}
                  {!readOnly && creditCapacity.isFullyCredited && (
                    <p className="px-3 py-2 text-sm text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/20 rounded">
                      This invoice has already been fully credited. No further credit notes can be issued.
                    </p>
                  )}
                  {!readOnly && invoice.status === "draft" && (
                    <button
                      type="button"
                      onClick={handleDeleteInvoice}
                      className="w-full text-left px-3 py-2 text-sm text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-900/20 rounded transition-colors"
                    >
                      Delete Invoice
                    </button>
                  )}
                </div>
              </div>

              {/* Payment History List */}
              <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-slate-200 dark:border-slate-700 overflow-hidden">
                <div className="bg-slate-50 dark:bg-slate-800/50 px-5 py-3 border-b border-slate-200 dark:border-slate-700 flex justify-between items-center">
                  <h3 className="text-xs font-bold text-slate-500 uppercase tracking-widest">Payment History</h3>
                  {/* Only show 'Add' if there's balance */}
                  {remainingBalance > 0.01 && invoice.status !== 'draft' && !readOnly && (
                    <button
                      onClick={() => setShowPaymentModal(true)}
                      className="text-xs text-blue-600 font-medium hover:underline"
                    >
                      + Record
                    </button>
                  )}
                </div>

                {payments.length === 0 ? (
                  <div className="p-8 text-center text-slate-400 text-sm">
                    No payments recorded yet.
                  </div>
                ) : (
                  <ul className="divide-y divide-slate-100 dark:divide-slate-800">
                    {payments.map(payment => (
                      <li key={payment.id} className="p-4 hover:bg-slate-50 dark:hover:bg-gray-700/20 transition-colors">
                        <div className="flex justify-between items-start mb-1">
                          <span className="text-sm font-semibold text-emerald-600 dark:text-emerald-400">
                            +{formatMoney(Number(payment.amount), invoice.currency_code)}
                          </span>
                          <span className="text-xs text-slate-400 tabular-nums">
                            {new Date(payment.date).toLocaleDateString("en-GH", { year: '2-digit', month: '2-digit', day: '2-digit' })}
                          </span>
                        </div>
                        <div className="flex justify-between items-end">
                          <div className="text-xs text-slate-500">
                            {formatMethod(payment.method)}
                            {payment.reference && <span className="ml-1 opacity-70">#{payment.reference}</span>}
                          </div>
                          <div className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1">
                            <button
                              type="button"
                              onClick={() => openPaymentReceipt(payment)}
                              disabled={!payment.public_token}
                              className="text-[10px] uppercase font-bold text-slate-700 hover:text-slate-900 disabled:opacity-40 disabled:cursor-not-allowed"
                              title={payment.public_token ? "Open receipt in a new tab" : "Receipt link not available"}
                            >
                              View receipt
                            </button>
                            <button
                              type="button"
                              onClick={() => openPaymentReceipt(payment, { savePdf: true })}
                              disabled={!payment.public_token}
                              className="text-[10px] uppercase font-bold text-slate-700 hover:text-slate-900 disabled:opacity-40 disabled:cursor-not-allowed"
                              title={
                                payment.public_token
                                  ? "Opens receipt then print dialog — choose Save as PDF"
                                  : "Receipt link not available"
                              }
                            >
                              Print / Save as PDF
                            </button>
                            <button
                              type="button"
                              onClick={() => sendReceiptViaWhatsApp(payment)}
                              className="text-[10px] uppercase font-bold text-emerald-700 hover:text-emerald-800"
                              title="Send receipt link via WhatsApp"
                            >
                              WhatsApp
                            </button>
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

            </div>
          </div>
        </div>
      </div>

      {/* Modals */}
      {showPaymentModal && invoice.status !== "draft" && (
        <AddPaymentModal
          invoiceId={invoiceId}
          invoiceNumber={invoice.invoice_number}
          customerName={invoice.customers?.name || "Customer"}
          invoiceTotal={Number(invoice.total)}
          totalPaid={totalPaid}
          creditsApplied={totalCredits}
          currencySymbol={currency}
          businessCountry={businessCountry}
          invoiceFxRate={invoice.fx_rate ?? null}
          invoiceCurrencyCode={invoice.currency_code ?? null}
          homeCurrencyCode={invoice.home_currency_code ?? null}
          invoiceWhtApplicable={invoice.wht_receivable_applicable ?? false}
          invoiceWhtAmount={Number(invoice.wht_receivable_amount ?? 0)}
          onClose={() => setShowPaymentModal(false)}
          onSuccess={handlePaymentAdded}
        />
      )}

      {editingPayment && invoice.status !== "draft" && (
        <EditPaymentModal
          payment={editingPayment}
          invoiceId={invoiceId}
          onClose={() => setEditingPayment(null)}
          onSuccess={handlePaymentEdited}
        />
      )}

      {showPreviewModal && invoice && (
        <InvoicePreviewModal
          invoiceId={invoiceId}
          invoiceNumber={invoice.invoice_number}
          businessId={resolvedBusinessId}
          invoiceStatus={invoice.status}
          isOpen={showPreviewModal}
          onClose={() => setShowPreviewModal(false)}
        />
      )}

      {showSendModal && invoice && (
        <SendInvoiceModal
          businessId={invoice.business_id}
          variant={sendModalVariant}
          invoice={{
            ...invoice,
            public_token: invoice.public_token || "",
            customers: invoice.customers ? {
              ...invoice.customers,
              email: invoice.customers.email || undefined,
              phone: invoice.customers.phone || undefined,
              whatsapp_phone: invoice.customers.whatsapp_phone || undefined,
            } : null,
          }}
          invoiceId={invoiceId}
          defaultMethod={sendMethod}
          onClose={() => setShowSendModal(false)}
          onSuccess={(opts) => {
            setShowSendModal(false)
            setToast({
              message: opts?.issuedViaDownload
                ? "Invoice issued — document downloaded."
                : sendModalVariant === "resend"
                  ? "Invoice resent successfully."
                  : "Invoice sent successfully!",
              type: "success",
            })
            setTimeout(() => {
              loadInvoice()
            }, 500)
          }}
        />
      )}

      {returnTarget && invoice && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="absolute inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => {
              if (!returnSubmitting) {
                setReturnTarget(null)
                setReturnIdempotencyKey(null)
              }
            }}
          />
          <div
            className="relative bg-white dark:bg-gray-800 rounded-xl shadow-2xl max-w-lg w-full p-6 max-h-[90vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-bold mb-1 text-gray-900 dark:text-white">Return materials</h3>
            <p className="text-sm text-slate-500 mb-4">
              Return the physical material to stock. This reverses the material cost but does not
              change the customer invoice. Create a credit note separately when the customer
              balance also needs to be reduced.
            </p>
            <div className="rounded-lg border border-slate-200 dark:border-slate-600 p-3 space-y-1 text-sm">
              <div className="font-medium text-slate-900 dark:text-white">
                {returnTarget.material_name}
              </div>
              <div className="text-xs text-slate-500 tabular-nums">
                Fulfilled {returnTarget.quantity}
                {" · "}Already returned {returnTarget.quantity_returned}
                {" · "}Max returnable {returnTarget.returnable}
              </div>
              {!readOnly && returnTarget.unit_cost != null && (
                <div className="text-xs text-slate-400 tabular-nums">
                  Snapshotted cost{" "}
                  {formatMoney(returnTarget.unit_cost, invoice.currency_code)}
                  /unit (used for COGS reversal)
                </div>
              )}
            </div>
            <label className="block mt-4 text-xs font-medium text-slate-600 dark:text-slate-400">
              Quantity to return
            </label>
            <input
              type="number"
              min={0}
              max={returnTarget.returnable}
              step="any"
              value={returnQty}
              disabled={returnSubmitting}
              onChange={(e) => {
                const raw = Number(e.target.value)
                const qty = isNaN(raw)
                  ? 0
                  : Math.min(Math.max(0, raw), returnTarget.returnable)
                setReturnQty(qty)
              }}
              className="mt-1 w-full border border-slate-300 dark:border-slate-600 rounded-lg px-3 py-2 text-sm tabular-nums"
            />
            <p className="mt-3 text-xs text-slate-500">
              Stock will increase and material cost will reverse. This is separate from{" "}
              <span className="font-medium">Create credit note</span>.
            </p>
            <div className="flex gap-3 pt-5">
              <button
                type="button"
                disabled={returnSubmitting}
                onClick={() => {
                  setReturnTarget(null)
                  setReturnIdempotencyKey(null)
                }}
                className="flex-1 border border-gray-300 dark:border-gray-600 rounded-lg py-2 text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={returnSubmitting || !(returnQty > 0)}
                onClick={() => void handleReturnSubmit()}
                className="flex-1 bg-slate-900 text-white rounded-lg py-2 text-sm font-medium hover:bg-slate-800 dark:bg-white dark:text-slate-900 dark:hover:bg-slate-100 disabled:opacity-50 transition-colors"
              >
                {returnSubmitting ? "Returning…" : "Confirm return"}
              </button>
            </div>
          </div>
        </div>
      )}

      {undoTarget && invoice && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="absolute inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => {
              if (!undoSubmitting) {
                setUndoTarget(null)
                setUndoIdempotencyKey(null)
                setUndoReason("")
              }
            }}
          />
          <div
            className="relative bg-white dark:bg-gray-800 rounded-xl shadow-2xl max-w-lg w-full p-6 max-h-[90vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-bold mb-1 text-gray-900 dark:text-white">Undo return</h3>
            <p className="text-sm text-slate-500 mb-4">
              Undo this material return when the item was recorded as returned by mistake or was
              handed back to the customer. Stock will decrease again and the original material cost
              will be restored. This does not change the customer invoice or credit note.
            </p>
            <div className="rounded-lg border border-slate-200 dark:border-slate-600 p-3 space-y-1 text-sm">
              <div className="font-medium text-slate-900 dark:text-white">
                {undoTarget.material_name}
              </div>
              <div className="text-xs text-slate-500 tabular-nums">
                Original returned {undoTarget.quantity}
                {" · "}Already undone {undoTarget.quantity_undone}
                {" · "}Max undoable {undoTarget.undoable}
                {undoTarget.stock != null && <>{" · "}Available stock {undoTarget.stock}</>}
              </div>
              {!readOnly && undoTarget.unit_cost != null && (
                <div className="text-xs text-slate-400 tabular-nums">
                  Snapshotted cost{" "}
                  {formatMoney(undoTarget.unit_cost, invoice.currency_code)}
                  /unit (used to restore COGS)
                </div>
              )}
            </div>
            <label className="block mt-4 text-xs font-medium text-slate-600 dark:text-slate-400">
              Quantity to undo
            </label>
            <input
              type="number"
              min={0}
              max={undoTarget.undoable}
              step="any"
              value={undoQty}
              disabled={undoSubmitting}
              onChange={(e) => {
                const raw = Number(e.target.value)
                const qty = isNaN(raw)
                  ? 0
                  : Math.min(Math.max(0, raw), undoTarget.undoable)
                setUndoQty(qty)
              }}
              className="mt-1 w-full border border-slate-300 dark:border-slate-600 rounded-lg px-3 py-2 text-sm tabular-nums"
            />
            <label className="block mt-3 text-xs font-medium text-slate-600 dark:text-slate-400">
              Reason (optional)
            </label>
            <input
              type="text"
              value={undoReason}
              disabled={undoSubmitting}
              maxLength={500}
              onChange={(e) => setUndoReason(e.target.value)}
              className="mt-1 w-full border border-slate-300 dark:border-slate-600 rounded-lg px-3 py-2 text-sm"
              placeholder="e.g. Returned by mistake"
            />
            <p className="mt-3 text-xs text-slate-500">
              Stock will decrease and material cost will be restored. Customer balance, credit notes,
              and invoice revenue are unchanged.
            </p>
            <div className="flex gap-3 pt-5">
              <button
                type="button"
                disabled={undoSubmitting}
                onClick={() => {
                  setUndoTarget(null)
                  setUndoIdempotencyKey(null)
                  setUndoReason("")
                }}
                className="flex-1 border border-gray-300 dark:border-gray-600 rounded-lg py-2 text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={undoSubmitting || !(undoQty > 0)}
                onClick={() => void handleUndoSubmit()}
                className="flex-1 bg-amber-700 text-white rounded-lg py-2 text-sm font-medium hover:bg-amber-800 disabled:opacity-50 transition-colors"
              >
                {undoSubmitting ? "Undoing…" : "Confirm undo return"}
              </button>
            </div>
          </div>
        </div>
      )}

      {showFulfilModal && invoice && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="absolute inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => !fulfilSubmitting && setShowFulfilModal(false)}
          />
          <div
            className="relative bg-white dark:bg-gray-800 rounded-xl shadow-2xl max-w-lg w-full p-6 max-h-[90vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-bold mb-1 text-gray-900 dark:text-white">Fulfil materials</h3>
            <p className="text-sm text-slate-500 mb-4">
              Stock will reduce when you confirm fulfilment. Only direct-from-stock lines with remaining quantity are shown.
            </p>
            <div className="space-y-4">
              {fulfilLines.map((line, idx) => (
                <div key={line.invoice_item_id} className="rounded-lg border border-slate-200 dark:border-slate-600 p-3">
                  <div className="font-medium text-sm text-slate-900 dark:text-white">{line.description}</div>
                  <div className="text-xs text-slate-500 mt-1 tabular-nums">
                    Remaining {line.remaining}
                    {line.stock != null && <> · Available stock {line.stock}</>}
                  </div>
                  <label className="block mt-2 text-xs font-medium text-slate-600 dark:text-slate-400">
                    Quantity to fulfil
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={line.remaining}
                    step="any"
                    value={line.quantity}
                    onChange={(e) => {
                      const raw = Number(e.target.value)
                      const qty = isNaN(raw) ? 0 : Math.min(Math.max(0, raw), line.remaining)
                      setFulfilLines((prev) =>
                        prev.map((l, i) => (i === idx ? { ...l, quantity: qty } : l))
                      )
                    }}
                    className="mt-1 w-full border border-slate-300 dark:border-slate-600 rounded-lg px-3 py-2 text-sm tabular-nums"
                  />
                </div>
              ))}
            </div>
            <div className="flex gap-3 pt-5">
              <button
                type="button"
                disabled={fulfilSubmitting}
                onClick={() => setShowFulfilModal(false)}
                className="flex-1 border border-gray-300 dark:border-gray-600 rounded-lg py-2 text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={fulfilSubmitting}
                onClick={() => void handleFulfilSubmit()}
                className="flex-1 bg-slate-900 text-white rounded-lg py-2 text-sm font-medium hover:bg-slate-800 dark:bg-white dark:text-slate-900 dark:hover:bg-slate-100 disabled:opacity-50 transition-colors"
              >
                {fulfilSubmitting ? "Fulfilling…" : "Confirm fulfilment"}
              </button>
            </div>
          </div>
        </div>
      )}

      {classifyPicker && invoice && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div
            className="absolute inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => !classifySubmitting && setClassifyPicker(null)}
          />
          <div
            className="relative bg-white dark:bg-gray-800 rounded-xl shadow-2xl max-w-lg w-full p-6 max-h-[90vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            {classifyPicker.step === "choose" ? (
              <>
                <h3 className="text-lg font-bold mb-1 text-gray-900 dark:text-white">
                  Classify material source
                </h3>
                <p className="text-sm text-slate-500 mb-4">
                  How should this material line be treated?
                </p>
                <div className="space-y-3">
                  <button
                    type="button"
                    disabled={classifySubmitting}
                    onClick={() => void handleClassifySource(classifyPicker.itemId, "direct_sale")}
                    className="w-full text-left rounded-lg border border-slate-200 p-4 hover:bg-slate-50 transition-colors dark:border-slate-600 dark:hover:bg-slate-700/50 disabled:opacity-50"
                  >
                    <div className="font-semibold text-slate-900 dark:text-white">Sell directly from stock</div>
                    <p className="text-sm text-slate-500 mt-1">
                      Stock will reduce when you fulfil the material.
                    </p>
                  </button>
                  <button
                    type="button"
                    disabled={classifySubmitting}
                    onClick={() => {
                      setClassifyPicker((prev) =>
                        prev ? { ...prev, step: "pick_usage" } : null
                      )
                      void fetchClassifyUsages(classifyPicker.materialId)
                    }}
                    className="w-full text-left rounded-lg border border-slate-200 p-4 hover:bg-slate-50 transition-colors dark:border-slate-600 dark:hover:bg-slate-700/50 disabled:opacity-50"
                  >
                    <div className="font-semibold text-slate-900 dark:text-white">Already used on a job</div>
                    <p className="text-sm text-slate-500 mt-1">
                      Charge the customer without reducing stock again.
                    </p>
                  </button>
                </div>
                <button
                  type="button"
                  disabled={classifySubmitting}
                  onClick={() => setClassifyPicker(null)}
                  className="mt-4 w-full border border-gray-300 dark:border-gray-600 rounded-lg py-2 text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
                >
                  Cancel
                </button>
              </>
            ) : (
              <>
                <h3 className="text-lg font-bold mb-1 text-gray-900 dark:text-white">
                  Select job usage
                </h3>
                {loadingClassifyUsages && (
                  <p className="text-sm text-slate-500 py-4">Loading eligible usages…</p>
                )}
                {classifyUsagesError && (
                  <div className="text-red-600 text-sm bg-red-50 dark:bg-red-900/20 p-2 rounded mb-3">
                    {classifyUsagesError}
                  </div>
                )}
                {!loadingClassifyUsages && classifyUsages.length > 0 && (
                  <div className="space-y-2 max-h-64 overflow-y-auto">
                    {classifyUsages.map((usage) => (
                      <label
                        key={usage.id}
                        className={`flex items-start gap-3 rounded-lg border p-3 cursor-pointer transition-colors ${
                          classifyUsageId === usage.id
                            ? "border-blue-500 bg-blue-50/50 dark:bg-blue-900/20"
                            : "border-slate-200 hover:bg-slate-50 dark:border-slate-600"
                        }`}
                      >
                        <input
                          type="radio"
                          name="classify_usage"
                          value={usage.id}
                          checked={classifyUsageId === usage.id}
                          onChange={() => setClassifyUsageId(usage.id)}
                          className="mt-1"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-sm text-slate-900 dark:text-white">
                            {usage.material_name ?? "Material"}
                          </div>
                          <div className="text-xs text-slate-500 mt-0.5 tabular-nums">
                            Consumed {usage.quantity_used}
                            {usage.material_unit ? ` ${usage.material_unit}` : ""}
                            {" · "}Billed {usage.quantity_billed}
                            {" · "}Remaining {usage.quantity_remaining_billable}
                          </div>
                        </div>
                      </label>
                    ))}
                  </div>
                )}
                <div className="flex gap-3 pt-4">
                  <button
                    type="button"
                    disabled={classifySubmitting}
                    onClick={() => {
                      setClassifyPicker((prev) =>
                        prev ? { ...prev, step: "choose" } : null
                      )
                      setClassifyUsages([])
                      setClassifyUsageId("")
                      setClassifyUsagesError("")
                    }}
                    className="flex-1 border border-gray-300 dark:border-gray-600 rounded-lg py-2 text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
                  >
                    Back
                  </button>
                  <button
                    type="button"
                    disabled={classifySubmitting || !classifyUsageId}
                    onClick={() =>
                      void handleClassifySource(classifyPicker.itemId, "job_usage", classifyUsageId)
                    }
                    className="flex-1 bg-blue-600 text-white rounded-lg py-2 text-sm font-medium hover:bg-blue-700 disabled:opacity-50 transition-colors"
                  >
                    {classifySubmitting ? "Saving…" : "Confirm"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Toast Notification */}
      {toast && (
        <Toast
          message={toast.message}
          type={toast.type}
          onClose={() => setToast(null)}
        />
      )}
    </Wrapper>
  )
}

function EditPaymentModal({
  payment,
  invoiceId,
  onClose,
  onSuccess,
}: {
  payment: Payment
  invoiceId: string
  onClose: () => void
  onSuccess: () => void
}) {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const [formData, setFormData] = useState({
    amount: payment.amount.toString(),
    date: payment.date,
    method: payment.method,
    reference: payment.reference || "",
    notes: payment.notes || "",
  })

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const amount = Number(formData.amount)
    if (!amount || amount <= 0) {
      setError("Amount must be greater than 0")
      return
    }

    try {
      setLoading(true)
      const response = await fetch(`/api/payments/${payment.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(formData),
      })

      if (!response.ok) {
        throw new Error("Failed to update payment")
      }
      onSuccess()
    } catch (err: any) {
      setError(err.message || "Failed to update payment")
      setLoading(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-50 p-4">
      <div className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-md w-full p-6">
        <h2 className="text-lg font-bold mb-4">Edit Payment</h2>
        {error && <div className="bg-red-50 text-red-600 px-3 py-2 rounded mb-4 text-sm">{error}</div>}
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700">Amount</label>
            <input
              type="number" step="0.01"
              value={formData.amount}
              onChange={e => setFormData({ ...formData, amount: e.target.value })}
              className="w-full border border-gray-300 rounded px-3 py-2"
            />
          </div>
          {/* Simplified for brevity - full fields would go here */}
          <div className="flex gap-3 pt-2">
            <button type="button" onClick={onClose} className="flex-1 px-4 py-2 border rounded">Cancel</button>
            <button type="submit" disabled={loading} className="flex-1 px-4 py-2 bg-blue-600 text-white rounded hover:bg-blue-700">Save</button>
          </div>
        </form>
      </div>
    </div>
  )
}
