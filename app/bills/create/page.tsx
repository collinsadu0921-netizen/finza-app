"use client"

import { useState, useEffect, useRef, useCallback } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { supabase } from "@/lib/supabaseClient"
import { getBusinessForUser, getCurrentBusiness } from "@/lib/business"
import { calculateGhanaTaxes, calculateGhanaTaxesFromLineItems, calculateBaseFromTotalIncludingTaxes } from "@/lib/ghanaTaxEngine"
import { splitBillLinesForPetroleumVat } from "@/lib/tax/petroleumVat"
import { getCurrencySymbol } from "@/lib/currency"
import { resolveCurrencyDisplay } from "@/lib/currency/resolveCurrencyDisplay"
import { normalizeCountry } from "@/lib/payments/eligibility"
import {
  GH_WHT_RATES,
  calculateWHTForRate,
  formatWHTRate,
  isResidentContractWhtCode,
} from "@/lib/wht"
import { readApiJson } from "@/lib/readApiJson"
import { hasMeaningfulReceiptSuggestions, scanErrorMessage, useReceiptScanner } from "@/lib/ocr/useReceiptScanner"
import BillSupplierSelector from "@/components/bills/BillSupplierSelector"
import PetroleumLevyPanel, {
  isPetroleumLevyResolvedClient,
  type PetroleumLineValue,
  type PetroleumProductOption,
} from "@/components/bills/PetroleumLevyPanel"

type LineItem = {
  id: string
  description: string
  qty: number
  unit_price: number
  discount_type: "amount" | "percent"
  discount_value: number
  /** Persisted/legacy amount stored on bill_items. Derived from discount_type/value in the UI. */
  discount_amount: number
  _rawDiscount?: string
  material_id: string | null
  petroleum_product_id: string | null
  petroleum_levy_treatment: "included" | "separate"
  petroleum_supplier_amounts: Record<string, string>
  petroleum_calculation_status?: string | null
  petroleum_levy_payable_total?: string | null
  petroleum_vat_treatment?: string | null
  petroleum_inventory?: boolean
}

const round2 = (value: number): number => Math.round((value || 0) * 100) / 100

const getDiscountAmount = (item: Pick<LineItem, "qty" | "unit_price" | "discount_type" | "discount_value">): number => {
  const gross = Math.max(0, (Number(item.qty) || 0) * (Number(item.unit_price) || 0))
  const rawDiscount = Number(item.discount_value) || 0
  if (rawDiscount <= 0 || gross <= 0) return 0

  const discount = item.discount_type === "percent"
    ? (gross * Math.min(100, Math.max(0, rawDiscount))) / 100
    : Math.max(0, rawDiscount)

  return round2(Math.min(discount, gross))
}

type Material = {
  id: string
  name: string
  unit: string | null
}

export default function CreateBillPage() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const requestedBusinessId = searchParams.get("business_id")?.trim() || null
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const [businessId, setBusinessId] = useState("")
  const [supplierName, setSupplierName] = useState("")
  const [supplierPhone, setSupplierPhone] = useState("")
  const [supplierEmail, setSupplierEmail] = useState("")
  const [billNumber, setBillNumber] = useState("")
  const [issueDate, setIssueDate] = useState(new Date().toISOString().split("T")[0])
  const [dueDate, setDueDate] = useState("")
  const [notes, setNotes] = useState("")
  const [items, setItems] = useState<LineItem[]>([
    {
      id: Date.now().toString(),
      description: "",
      qty: 1,
      unit_price: 0,
      discount_type: "amount",
      discount_value: 0,
      discount_amount: 0,
      material_id: null,
      petroleum_product_id: null,
      petroleum_levy_treatment: "included",
      petroleum_supplier_amounts: {},
      petroleum_calculation_status: null,
      petroleum_inventory: true,
    },
  ])
  const [materials, setMaterials] = useState<Material[]>([])
  const [petroleumProducts, setPetroleumProducts] = useState<PetroleumProductOption[]>([])
  const [selectedSupplierId, setSelectedSupplierId] = useState("")
  const [applyTaxes, setApplyTaxes] = useState(true)
  const [applyWHT, setApplyWHT] = useState(false)
  const [whtRateCode, setWhtRateCode] = useState("GH_SVC_75")
  const [status, setStatus] = useState<"draft" | "open">("draft")
  const [businessCountry, setBusinessCountry] = useState<string | null>(null)
  const [currencySymbol, setCurrencySymbol] = useState<string>("")
  const [currencyCode, setCurrencyCode] = useState<string>("")

  // FX (foreign currency) settings
  const [fxEnabled, setFxEnabled] = useState(false)
  const [fxCurrencyCode, setFxCurrencyCode] = useState<string>("USD")
  const [fxRate, setFxRate] = useState<string>("")

  const displaySymbol = fxEnabled && fxCurrencyCode
    ? (getCurrencySymbol(fxCurrencyCode) || fxCurrencyCode)
    : currencySymbol

  // Import bill inventory linkage
  const [importInventoryEnabled, setImportInventoryEnabled] = useState(false)
  const [importMaterialId, setImportMaterialId] = useState<string>("")
  const [importQuantity, setImportQuantity] = useState<string>("1")

  // Import bill state
  const [isImportBill, setIsImportBill] = useState(false)
  const [importDescription, setImportDescription] = useState("")
  const [cifValue, setCifValue] = useState("")
  const [importDutyRate, setImportDutyRate] = useState(0.20)
  const [ecowasLevy, setEcowasLevy] = useState("")
  const [auLevy, setAuLevy] = useState("")
  const [eximLevy, setEximLevy] = useState("")
  const [silLevy, setSilLevy] = useState("")
  const [examinationFee, setExaminationFee] = useState("")
  const [clearingAgentFee, setClearingAgentFee] = useState("")
  const [landedCostAccount, setLandedCostAccount] = useState("5200")
  const [importLeviesManual, setImportLeviesManual] = useState(false)

  const [receiptFile, setReceiptFile] = useState<File | null>(null)
  const [receiptPreview, setReceiptPreview] = useState<string | null>(null)
  const [uploadedAttachmentPath, setUploadedAttachmentPath] = useState<string | null>(null)
  const [incomingDocumentId, setIncomingDocumentId] = useState<string | null>(null)
  const [ocrLoading, setOcrLoading] = useState(false)
  const [ocrError, setOcrError] = useState("")
  const scanner = useReceiptScanner()
  const [ocrSuggestions, setOcrSuggestions] = useState<{
    supplier_name?: string
    document_number?: string
    document_date?: string
    subtotal?: number
    total?: number
  } | null>(null)
  const [ocrSuggestedFields, setOcrSuggestedFields] = useState<{
    supplier_name?: boolean
    bill_number?: boolean
    issue_date?: boolean
    subtotal?: boolean
  }>({})

  useEffect(() => {
    loadBusiness()
    fetch("/api/service/materials/list")
      .then((r) => r.json())
      .then((d) => { if (d.materials) setMaterials(d.materials) })
      .catch(() => {})
  }, [requestedBusinessId])

  useEffect(() => {
    if (!businessId) return
    let cancelled = false
    fetch(`/api/bills/petroleum-products?business_id=${encodeURIComponent(businessId)}`)
      .then((response) => response.json())
      .then((data) => {
        if (cancelled) return
        setPetroleumProducts(Array.isArray(data.products) ? data.products : [])
      })
      .catch(() => {
        if (!cancelled) setPetroleumProducts([])
      })
    return () => {
      cancelled = true
    }
  }, [businessId])

  useEffect(() => {
    const dsn = searchParams.get("draft_supplier_name")
    if (dsn) setSupplierName(dsn)
    const dn = searchParams.get("draft_notes")
    if (dn) setNotes(dn)
    const did = searchParams.get("draft_issue_date")
    if (did && /^\d{4}-\d{2}-\d{2}$/.test(did)) setIssueDate(did)
    const dld = searchParams.get("draft_line_description")
    const dlp = searchParams.get("draft_line_unit_price")
    if (dld || dlp) {
      setItems((prev) => {
        if (!prev.length) return prev
        const first = { ...prev[0] }
        if (dld) first.description = dld
        if (dlp) {
          const p = Number(dlp)
          if (!Number.isNaN(p) && p >= 0) first.unit_price = p
        }
        first.discount_amount = getDiscountAmount(first)
        return [first, ...prev.slice(1)]
      })
    }
  }, [searchParams])

  const incomingPrefillKeyRef = useRef<string>("")
  const billAttachmentInputRef = useRef<HTMLInputElement>(null)

  const removeBillAttachment = useCallback(async () => {
    setOcrError("")
    if (receiptPreview?.startsWith("blob:")) {
      URL.revokeObjectURL(receiptPreview)
    }
    if (incomingDocumentId && businessId) {
      try {
        const res = await fetch(
          `/api/incoming-documents/${encodeURIComponent(incomingDocumentId)}?business_id=${encodeURIComponent(businessId)}`,
          { method: "DELETE" }
        )
        if (!res.ok && res.status !== 404) {
          const j = await res.json().catch(() => ({}))
          console.warn("Could not delete draft incoming document:", j?.error || res.status)
        }
      } catch (e) {
        console.warn("Could not delete draft incoming document:", e)
      }
    }
    setReceiptFile(null)
    setReceiptPreview(null)
    setUploadedAttachmentPath(null)
    setIncomingDocumentId(null)
    setOcrSuggestions(null)
    setOcrSuggestedFields({})
    setOcrLoading(false)
    if (billAttachmentInputRef.current) billAttachmentInputRef.current.value = ""
  }, [receiptPreview, incomingDocumentId, businessId])
  useEffect(() => {
    const fid = searchParams.get("from_incoming_doc")?.trim()
    if (!fid || !businessId) return
    const dedupeKey = `${businessId}:${fid}`
    if (incomingPrefillKeyRef.current === dedupeKey) return
    incomingPrefillKeyRef.current = dedupeKey
    let cancelled = false
    ;(async () => {
      const res = await fetch(
        `/api/incoming-documents/${encodeURIComponent(fid)}/effective-fields?business_id=${encodeURIComponent(businessId)}`
      )
      const j = (await res.json().catch(() => null)) as Record<string, unknown> | null
      if (cancelled || !res.ok || !j || typeof j.effective_fields !== "object" || j.effective_fields === null) return
      const ef = j.effective_fields as Record<string, unknown>
      setIncomingDocumentId(fid)
      const next: typeof ocrSuggestedFields = {}
      if (typeof ef.supplier_name === "string" && ef.supplier_name.trim()) {
        setSupplierName(ef.supplier_name.trim())
        next.supplier_name = true
      }
      if (typeof ef.document_number === "string" && ef.document_number.trim()) {
        setBillNumber(ef.document_number.trim())
        next.bill_number = true
      }
      if (ef.document_date != null && String(ef.document_date).trim()) {
        setIssueDate(String(ef.document_date))
        next.issue_date = true
      }
      const subtotalAmount =
        ef.subtotal != null && Number(ef.subtotal) > 0
          ? Number(ef.subtotal)
          : ef.total != null && Number(ef.total) > 0
            ? Number(ef.total)
            : null
      if (subtotalAmount != null) {
        setItems([
          {
            id: Date.now().toString(),
            description: "From receipt",
            qty: 1,
            unit_price: subtotalAmount,
            discount_type: "amount",
            discount_value: 0,
            discount_amount: 0,
            material_id: null,
            petroleum_product_id: null,
            petroleum_levy_treatment: "included",
            petroleum_supplier_amounts: {},
            petroleum_calculation_status: null,
            petroleum_inventory: true,
          },
        ])
        next.subtotal = true
      }
      setOcrSuggestedFields((prev) => ({ ...prev, ...next }))
    })()
    return () => {
      cancelled = true
    }
  }, [businessId, searchParams])

  const handleSupplierSelect = (
    supplierId: string,
    hydrate: { name: string; phone: string; email: string } | null
  ) => {
    setSelectedSupplierId(supplierId)
    if (hydrate) {
      setSupplierName(hydrate.name)
      setSupplierPhone(hydrate.phone)
      setSupplierEmail(hydrate.email)
      setOcrSuggestedFields((prev) => ({ ...prev, supplier_name: false }))
    }
  }

  const loadBusiness = async () => {
    try {
      const {
        data: { user },
      } = await supabase.auth.getUser()

      if (!user) return

      const requestedBusiness = requestedBusinessId
        ? await getBusinessForUser(supabase, user.id, requestedBusinessId)
        : null
      const business = requestedBusiness ?? (await getCurrentBusiness(supabase, user.id))
      if (!business) return

      setBusinessId(business.id)
      setBusinessCountry(business.address_country || null)

      // CRITICAL: Get currency symbol from currency code
      const businessCurrency = business.default_currency || null
      setCurrencyCode(businessCurrency || "")
      if (businessCurrency) {
        const symbol = getCurrencySymbol(businessCurrency)
        if (symbol) {
          setCurrencySymbol(symbol)
        } else {
          setError("Currency symbol not available. Please set your business currency in Business Profile settings.")
        }
      } else {
        setError("Business currency is required. Please set your business currency in Business Profile settings.")
      }
    } catch (err: any) {
      setError(err.message || "Failed to load business")
    }
  }

  const addItem = () => {
    setItems([
      ...items,
      {
        id: Date.now().toString(),
        description: "",
        qty: 1,
        unit_price: 0,
        discount_type: "amount",
        discount_value: 0,
        discount_amount: 0,
        material_id: null,
        petroleum_product_id: null,
        petroleum_levy_treatment: "included",
        petroleum_supplier_amounts: {},
        petroleum_calculation_status: null,
        petroleum_inventory: true,
      },
    ])
  }

  const removeItem = (id: string) => {
    if (items.length > 1) {
      setItems(items.filter((item) => item.id !== id))
    }
  }

  const updateItem = (id: string, field: keyof LineItem, value: any) => {
    setItems(
      items.map((item) => {
        if (item.id === id) {
          const updated: any = { ...item, [field]: value }
          if (field === "_rawDiscount") return updated
          if (field === "qty" || field === "unit_price" || field === "discount_value" || field === "discount_type") {
            if (field === "discount_value") updated._rawDiscount = String(value)
            updated.discount_amount = getDiscountAmount(updated)
          }
          return updated
        }
        return item
      })
    )
    if (field === "description" || field === "unit_price" || field === "qty") {
      setOcrSuggestedFields((prev) => ({ ...prev, subtotal: false }))
    }
  }

  const handleReceiptFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (file) {
      const prevIncoming = incomingDocumentId
      const bid = businessId
      if (prevIncoming && bid) {
        void fetch(
          `/api/incoming-documents/${encodeURIComponent(prevIncoming)}?business_id=${encodeURIComponent(bid)}`,
          { method: "DELETE" }
        ).catch(() => {})
      }
      setReceiptFile(file)
      setIncomingDocumentId(null)
      setOcrError("")
      setOcrSuggestions(null)
      setOcrSuggestedFields({})
      setUploadedAttachmentPath(null)
      if (file.type.startsWith("image/")) {
        setReceiptPreview((prev) => {
          if (prev?.startsWith("blob:")) URL.revokeObjectURL(prev)
          return null
        })
        const reader = new FileReader()
        reader.onloadend = () => setReceiptPreview(reader.result as string)
        reader.readAsDataURL(file)
      } else if (file.type === "application/pdf") {
        setReceiptPreview((prev) => {
          if (prev?.startsWith("blob:")) URL.revokeObjectURL(prev)
          return URL.createObjectURL(file)
        })
      } else {
        setReceiptPreview((prev) => {
          if (prev?.startsWith("blob:")) URL.revokeObjectURL(prev)
          return null
        })
      }
    }
  }

  const uploadReceipt = async (): Promise<{ publicUrl: string; storagePath: string } | null> => {
    if (!receiptFile || !businessId) return null
    try {
      const fileExt = receiptFile.name.split(".").pop() || "jpg"
      const storagePath = `bills/${businessId}/${Date.now()}.${fileExt}`
      const { error: uploadError } = await supabase.storage
        .from("receipts")
        .upload(storagePath, receiptFile)
      if (uploadError) {
        console.error("Upload error:", uploadError)
        return null
      }
      const { data: { publicUrl } } = supabase.storage.from("receipts").getPublicUrl(storagePath)
      return { publicUrl, storagePath }
    } catch (err) {
      console.error("Error uploading receipt:", err)
      return null
    }
  }

  const handleExtractFromReceipt = async () => {
    if (!receiptFile || !businessId) return
    const canExtract =
      receiptFile.type.startsWith("image/") || receiptFile.type === "application/pdf"
    if (!canExtract) {
      setOcrError("Use a JPG, PNG, WebP, or PDF receipt file.")
      return
    }
    setOcrError("")
    setOcrLoading(true)
    try {
      const uploaded = await uploadReceipt()
      if (!uploaded) {
        setOcrError("Could not upload receipt. Try again.")
        setOcrLoading(false)
        return
      }
      setUploadedAttachmentPath(uploaded.storagePath)

      const reg = await fetch("/api/incoming-documents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          business_id: businessId,
          storage_bucket: "receipts",
          storage_path: uploaded.storagePath,
          source_type: "bill_form_upload",
          document_kind: "supplier_bill_attachment",
          file_name: receiptFile?.name ?? null,
          mime_type: receiptFile?.type ?? null,
          file_size: receiptFile?.size ?? null,
        }),
      })
      const regParsed = await readApiJson<{ document_id?: string; error?: string }>(reg)
      if (!regParsed.ok) {
        setOcrError("Could not register receipt document (invalid response).")
        setOcrLoading(false)
        return
      }
      if (!reg.ok) {
        setOcrError(regParsed.data?.error || "Could not register receipt document.")
        setOcrLoading(false)
        return
      }
      const docId = regParsed.data?.document_id
      if (!docId) {
        setOcrError("Could not register receipt document.")
        setOcrLoading(false)
        return
      }
      setIncomingDocumentId(docId)

      let scanned: Awaited<ReturnType<typeof scanner.scan>> | null = null
      try {
        scanned = await scanner.scan(receiptFile)
      } catch (err: unknown) {
        setOcrError(scanErrorMessage(err))
        setOcrLoading(false)
        return
      }
      if (!scanned || !hasMeaningfulReceiptSuggestions(scanned)) {
        setOcrError("Couldn't read this receipt automatically. You can still enter the bill manually.")
        setOcrLoading(false)
        return
      }
      const s = scanned.suggestions
      setOcrSuggestions(s)
      const conf = scanned.confidence || {}
      const allLow = Object.keys(conf).length > 0 && Object.values(conf).every((c) => c === "LOW")
      if (allLow) setOcrError("Couldn't read this receipt automatically. You can still enter the bill manually.")
      if (scanned.warnings?.includes("ambiguous_date")) {
        setOcrError("The receipt date is unclear. Please check it before saving.")
      } else if (scanned.warnings?.includes("day_month_order_assumed")) {
        setOcrError("Date was read as day/month. Please confirm it.")
      }
      const next: typeof ocrSuggestedFields = {}
      if (s.supplier_name != null && String(s.supplier_name).trim()) {
        setSupplierName(String(s.supplier_name).trim())
        next.supplier_name = true
      }
      if (s.document_number != null && String(s.document_number).trim()) {
        setBillNumber(String(s.document_number).trim())
        next.bill_number = true
      }
      if (s.document_date != null) {
        setIssueDate(String(s.document_date))
        next.issue_date = true
      }
      // Map total → subtotal (tax-exclusive). Use subtotal when OCR provides it, else total as subtotal.
      const subtotalAmount = (s.subtotal != null && Number(s.subtotal) > 0)
        ? Number(s.subtotal)
        : (s.total != null && Number(s.total) > 0 ? Number(s.total) : null)
      if (subtotalAmount != null) {
        setItems([
          {
            id: Date.now().toString(),
            description: "From receipt",
            qty: 1,
            unit_price: subtotalAmount,
            discount_type: "amount",
            discount_value: 0,
            discount_amount: 0,
            material_id: null,
            petroleum_product_id: null,
            petroleum_levy_treatment: "included",
            petroleum_supplier_amounts: {},
            petroleum_calculation_status: null,
            petroleum_inventory: true,
          },
        ])
        next.subtotal = true
      }
      setOcrSuggestedFields(next)
    } catch (err: any) {
      setOcrError(err.message ?? "OCR failed")
    } finally {
      setOcrLoading(false)
    }
  }

  // Calculate totals
  // Only lines whose approved petroleum classification is taxable (and all
  // ordinary lines) enter the VAT pool. Exempt/zero-rated petroleum value is
  // added at face value. Separately charged petroleum levies are added once
  // after tax and never enter the VAT pool.
  const petroleumVatByIndex = new Map<number, string | null | undefined>(
    items.map((item, index) => [index, item.petroleum_vat_treatment ?? null])
  )
  const { taxableLines, exemptSubtotal } = splitBillLinesForPetroleumVat(
    items,
    petroleumVatByIndex
  )
  const taxablePool = taxableLines.reduce((sum, item) => {
    const lineTotal = (Number(item.qty) || 0) * (Number(item.unit_price) || 0)
    const discount = getDiscountAmount(item)
    return sum + lineTotal - discount
  }, 0)
  const allLinesPool = taxablePool + exemptSubtotal
  const totalLevyAddition = items.reduce(
    (sum, item) => sum + (Number(item.petroleum_levy_payable_total) || 0),
    0
  )
  const totalDiscount = items.reduce((sum, item) => sum + getDiscountAmount(item), 0)

  const taxResult = applyTaxes
    ? (() => {
        // Reverse-calculate: taxable pool includes taxes, so extract base amount
        const { baseAmount, taxBreakdown } = calculateBaseFromTotalIncludingTaxes(
          taxablePool,
          true
        )
        return {
          subtotalBeforeTax: baseAmount + exemptSubtotal + totalLevyAddition,
          nhil: taxBreakdown.nhil,
          getfund: taxBreakdown.getfund,
          covid: taxBreakdown.covid,
          vat: taxBreakdown.vat,
          totalTax: taxBreakdown.totalTax,
          grandTotal: allLinesPool + totalLevyAddition,
        }
      })()
    : {
        subtotalBeforeTax: allLinesPool + totalLevyAddition,
        nhil: 0,
        getfund: 0,
        covid: 0,
        vat: 0,
        totalTax: 0,
        grandTotal: allLinesPool + totalLevyAddition,
      }

  const currency = fxEnabled && fxCurrencyCode
    ? (getCurrencySymbol(fxCurrencyCode) || fxCurrencyCode)
    : resolveCurrencyDisplay({ currency_symbol: currencySymbol, currency_code: currencyCode })

  // Import bill calculations
  const cifNum   = Number(cifValue) || 0
  const dutyAmt  = Math.round(cifNum * importDutyRate * 100) / 100
  // Auto-calculate levies from CIF unless manually overridden
  const ecowasAmt    = importLeviesManual ? (Number(ecowasLevy) || 0) : Math.round(cifNum * 0.005 * 100) / 100
  const auAmt        = importLeviesManual ? (Number(auLevy) || 0)    : Math.round(cifNum * 0.002 * 100) / 100
  const eximAmt      = importLeviesManual ? (Number(eximLevy) || 0)  : Math.round(cifNum * 0.0075 * 100) / 100
  const silAmt       = importLeviesManual ? (Number(silLevy) || 0)   : Math.round(cifNum * 0.02 * 100) / 100
  const examAmt      = importLeviesManual ? (Number(examinationFee) || 0) : 0
  const clearingAmt  = Number(clearingAgentFee) || 0
  const vatBase      = cifNum + dutyAmt + ecowasAmt + auAmt + eximAmt + silAmt + examAmt
  const importTaxResult = applyTaxes
    ? calculateGhanaTaxes(vatBase)
    : { nhil: 0, getfund: 0, covid: 0, vat: 0, totalTax: 0, grandTotal: vatBase }
  const importGrandTotal = vatBase + (importTaxResult.totalTax ?? 0) + clearingAmt

  // Active tax result (standard or import)
  const activeTaxResult = isImportBill
    ? { ...importTaxResult, grandTotal: importGrandTotal }
    : taxResult

  // WHT: applied on pre-tax base — not on VAT/NHIL/GETFund (GRA: you don't withhold tax on tax).
  // For import bills the base is CIF + import duties + levies (vatBase), before VAT.
  // For standard bills the base is grandTotal minus the tax component.
  const whtBase = isImportBill
    ? vatBase
    : (activeTaxResult.grandTotal - (activeTaxResult.totalTax ?? 0))
  const whtBaseGhs =
    fxEnabled && fxRate ? whtBase * (Number(fxRate) || 0) : whtBase
  const selectedWHTRate =
    GH_WHT_RATES.find((r) => r.code === whtRateCode) ?? GH_WHT_RATES[0]
  const whtCalcResult = applyWHT
    ? calculateWHTForRate({
        baseAmount: whtBase,
        rate: selectedWHTRate.rate,
        code: selectedWHTRate.code,
        baseAmountGhs: whtBaseGhs,
      })
    : { whtAmount: 0, netPayable: activeTaxResult.grandTotal, thresholdMet: true }
  const whtThresholdReminder =
    applyWHT &&
    isResidentContractWhtCode(selectedWHTRate.code) &&
    !whtCalcResult.thresholdMet
  const whtCalc = {
    whtAmount: whtCalcResult.whtAmount,
    netPayable:
      Math.round((activeTaxResult.grandTotal - whtCalcResult.whtAmount) * 100) / 100,
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError("")

    if (!businessId) {
      setError("Business information not loaded. Please refresh the page.")
      return
    }

    if (!supplierName.trim()) {
      setError("Supplier name is required")
      return
    }

    if (!billNumber.trim()) {
      setError("Bill number is required")
      return
    }

    if (isImportBill) {
      if (!cifValue || Number(cifValue) <= 0) {
        setError("CIF value is required for import bills")
        return
      }
    } else {
      if (items.length === 0) {
        setError("Please add at least one item")
        return
      }
      for (let i = 0; i < items.length; i++) {
        const item = items[i]
        if (!item.description.trim()) {
          setError(`Item ${i + 1}: Description is required`)
          return
        }
        if (Number(item.qty) <= 0) {
          setError(`Item ${i + 1}: Quantity must be greater than 0`)
          return
        }
        if (Number(item.unit_price) < 0) {
          setError(`Item ${i + 1}: Unit price cannot be negative`)
          return
        }
      }
      if (status === "open") {
        const unresolved = items.find(
          (item) =>
            item.petroleum_product_id &&
            !isPetroleumLevyResolvedClient(item.petroleum_calculation_status)
        )
        if (unresolved) {
          setError(
            "A petroleum levy line is not verified. Save the bill as a draft until the statutory configuration is resolved."
          )
          return
        }
      }
    }

    if (fxEnabled && fxCurrencyCode && (!fxRate || parseFloat(fxRate) <= 0)) {
      setError(`Exchange rate is required for ${fxCurrencyCode} bills. Please enter the current rate.`)
      return
    }

    try {
      setLoading(true)

      let attachmentPath: string | null = uploadedAttachmentPath
      if (!attachmentPath && receiptFile) {
        const uploaded = await uploadReceipt()
        attachmentPath = uploaded ? uploaded.storagePath : null
      }

      const response = await fetch("/api/bills/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          business_id: businessId,
          supplier_id: selectedSupplierId || null,
          supplier_name: supplierName.trim(),
          supplier_phone: supplierPhone.trim() || null,
          supplier_email: supplierEmail.trim() || null,
          bill_number: billNumber.trim(),
          issue_date: issueDate,
          due_date: dueDate || null,
          notes: notes.trim() || null,
          apply_taxes: applyTaxes,
          apply_wht: applyWHT,
          wht_rate_code: applyWHT ? whtRateCode : null,
          wht_rate: applyWHT ? selectedWHTRate.rate : null,
          wht_amount: applyWHT ? whtCalc.whtAmount : 0,
          status,
          attachment_path: attachmentPath || null,
          ...(incomingDocumentId ? { incoming_document_id: incomingDocumentId } : {}),
          ...(fxEnabled && fxCurrencyCode && fxRate ? {
            currency_code: fxCurrencyCode,
            fx_rate: parseFloat(fxRate),
          } : {}),
          bill_type: isImportBill ? "import" : "standard",
          ...(isImportBill ? {
            import_description: importDescription.trim() || null,
            cif_value: cifNum,
            import_duty_rate: importDutyRate,
            import_duty_amount: dutyAmt,
            ecowas_levy: ecowasAmt,
            au_levy: auAmt,
            exim_levy: eximAmt,
            sil_levy: silAmt,
            examination_fee: examAmt,
            clearing_agent_fee: clearingAmt,
            landed_cost_account_code: landedCostAccount,
            material_id: importMaterialId || null,
            quantity: Number(importQuantity) || 1,
            items: [],
          } : {
            items: items.map((item) => ({
              description: item.description,
              qty: item.qty,
              unit_price: item.unit_price,
              discount_amount: getDiscountAmount(item),
              material_id: item.material_id || null,
              petroleum_product_id: item.petroleum_product_id || null,
              petroleum_levy_treatment: item.petroleum_levy_treatment,
              petroleum_inventory: item.petroleum_product_id
                ? item.petroleum_inventory !== false
                : false,
              petroleum_supplier_amounts: Object.entries(item.petroleum_supplier_amounts)
                .filter(([, amount]) => String(amount).trim() !== "")
                .map(([component_code, amount]) => ({ component_code, amount })),
            })),
          }),
        }),
      })

      const responseData = await response.json()

      if (!response.ok) {
        setError(responseData.error || "Failed to create bill")
        setLoading(false)
        return
      }

      if (!responseData.bill || !responseData.bill.id) {
        setError("Bill was created but no ID was returned. Please check the bills list.")
        setLoading(false)
        return
      }

      router.push(`/bills/${responseData.bill.id}/view`)
    } catch (err: any) {
      setError(err.message || "Failed to create bill")
      setLoading(false)
    }
  }

  return (
      <div className="min-h-screen bg-slate-50">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
          <div className="mb-8">
            <button
              onClick={() => router.back()}
              className="text-slate-500 hover:text-slate-800 mb-4 flex items-center gap-2 transition-colors"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
              </svg>
              Back
            </button>
            <h1 className="text-xl font-bold text-slate-900 mb-1">
              Create Supplier Bill
            </h1>
            <p className="text-sm text-slate-500">Record a new bill from a supplier</p>
          </div>

          {error && (
            <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-xl mb-6 text-sm">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-6">
            {/* Supplier Info */}
            <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6">
              <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-4">Supplier Information</h2>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div>
                  <BillSupplierSelector
                    businessId={businessId || null}
                    selectedSupplierId={selectedSupplierId}
                    onChange={handleSupplierSelect}
                    variant="create"
                  />
                </div>
                <div />
                <div>
                  <label className="block text-sm font-semibold text-slate-700 mb-2">
                    Supplier Name *
                    {ocrSuggestedFields.supplier_name && (
                      <span className="text-xs font-medium text-emerald-600 ml-2" title="Suggested by receipt OCR">
                        From receipt
                      </span>
                    )}
                  </label>
                  <input
                    type="text"
                    value={supplierName}
                    onChange={(e) => {
                      setSupplierName(e.target.value)
                      setOcrSuggestedFields((prev) => ({ ...prev, supplier_name: false }))
                    }}
                    required
                    className="border border-slate-200 rounded-lg px-4 py-2.5 text-sm focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full"
                    placeholder="Supplier company name"
                  />
                </div>
                <div>
                  <label className="block text-sm font-semibold text-slate-700 mb-2">
                    Bill Number *
                    {ocrSuggestedFields.bill_number && (
                      <span className="text-xs font-medium text-emerald-600 ml-2" title="Suggested by receipt OCR">
                        From receipt
                      </span>
                    )}
                  </label>
                  <input
                    type="text"
                    value={billNumber}
                    onChange={(e) => {
                      setBillNumber(e.target.value)
                      setOcrSuggestedFields((prev) => ({ ...prev, bill_number: false }))
                    }}
                    required
                    className="border border-slate-200 rounded-lg px-4 py-2.5 text-sm focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full"
                    placeholder="Bill/Invoice number from supplier"
                  />
                </div>
                <div>
                  <label className="block text-sm font-semibold text-slate-700 mb-2">
                    Supplier Phone (WhatsApp)
                  </label>
                  <input
                    type="tel"
                    value={supplierPhone}
                    onChange={(e) => setSupplierPhone(e.target.value)}
                    className="border border-slate-200 rounded-lg px-4 py-2.5 text-sm focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full"
                    placeholder="+233..."
                  />
                </div>
                <div>
                  <label className="block text-sm font-semibold text-slate-700 mb-2">
                    Supplier Email
                  </label>
                  <input
                    type="email"
                    value={supplierEmail}
                    onChange={(e) => setSupplierEmail(e.target.value)}
                    className="border border-slate-200 rounded-lg px-4 py-2.5 text-sm focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full"
                    placeholder="supplier@example.com"
                  />
                </div>
                <div>
                  <label className="block text-sm font-semibold text-slate-700 mb-2">
                    Issue Date *
                    {ocrSuggestedFields.issue_date && (
                      <span className="text-xs font-medium text-emerald-600 ml-2" title="Suggested by receipt OCR">
                        From receipt
                      </span>
                    )}
                  </label>
                  <input
                    type="date"
                    value={issueDate}
                    onChange={(e) => {
                      setIssueDate(e.target.value)
                      setOcrSuggestedFields((prev) => ({ ...prev, issue_date: false }))
                    }}
                    required
                    className="border border-slate-200 rounded-lg px-4 py-2.5 text-sm focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full"
                  />
                </div>
                <div>
                  <label className="block text-sm font-semibold text-slate-700 mb-2">
                    Due Date
                  </label>
                  <input
                    type="date"
                    value={dueDate}
                    onChange={(e) => setDueDate(e.target.value)}
                    className="border border-slate-200 rounded-lg px-4 py-2.5 text-sm focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full"
                  />
                </div>
              </div>

              {/* FX Currency Section */}
              <div className="mt-4">
                <div className="flex items-center gap-3 p-3 bg-slate-50 rounded-xl border border-slate-200">
                  <div className="flex-1">
                    <span className="text-sm font-medium text-slate-700">Bill in foreign currency?</span>
                    <p className="text-xs text-slate-500 mt-0.5">Supplier invoiced you in USD, EUR, GBP, etc. — booked in {currencyCode || "home currency"}</p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={fxEnabled}
                    onClick={() => setFxEnabled(!fxEnabled)}
                    className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-slate-400 focus:ring-offset-2 ${fxEnabled ? "bg-slate-800" : "bg-slate-200"}`}
                  >
                    <span className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${fxEnabled ? "translate-x-5" : "translate-x-0"}`} />
                  </button>
                </div>
                {fxEnabled && (
                  <div className="mt-3 grid grid-cols-2 gap-3 p-3 bg-slate-50 rounded-xl border border-slate-200">
                    <div>
                      <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">Bill Currency</label>
                      <select
                        value={fxCurrencyCode}
                        onChange={(e) => setFxCurrencyCode(e.target.value)}
                        className="border border-slate-200 text-sm rounded-md p-2 focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full"
                      >
                        <option value="USD">USD — US Dollar</option>
                        <option value="EUR">EUR — Euro</option>
                        <option value="GBP">GBP — British Pound</option>
                        <option value="KES">KES — Kenyan Shilling</option>
                        <option value="NGN">NGN — Nigerian Naira</option>
                        <option value="ZAR">ZAR — South African Rand</option>
                        <option value="CNY">CNY — Chinese Yuan</option>
                        <option value="INR">INR — Indian Rupee</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5">
                        Rate: 1 {fxCurrencyCode} = ? {currencyCode || "home"}
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="0.0001"
                        value={fxRate}
                        onChange={(e) => setFxRate(e.target.value)}
                        placeholder="e.g. 14.50"
                        className="border border-slate-200 text-sm rounded-md p-2 focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full"
                      />
                    </div>
                    {fxRate && !isNaN(parseFloat(fxRate)) && parseFloat(fxRate) > 0 && (
                      <p className="col-span-2 text-xs text-slate-600">
                        Amounts entered in {fxCurrencyCode}. Booked in {currencyCode} at rate {parseFloat(fxRate).toFixed(4)}.
                      </p>
                    )}
                  </div>
                )}
              </div>

              <div className="mt-4">
                <label className="block text-sm font-semibold text-slate-700 mb-2">
                  Notes
                </label>
                <textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  rows={3}
                  className="border border-slate-200 rounded-lg px-4 py-2.5 text-sm focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full"
                  placeholder="Additional notes about this bill"
                />
              </div>

              <div className="mt-4">
                <label className="block text-sm font-semibold text-slate-700 mb-2">
                  Receipt (Image/PDF)
                </label>
                <input
                  ref={billAttachmentInputRef}
                  type="file"
                  accept="image/*,.pdf"
                  onChange={handleReceiptFileChange}
                  className="border border-slate-200 rounded-lg px-4 py-2.5 text-sm focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full"
                />
                {(receiptFile || receiptPreview || uploadedAttachmentPath || incomingDocumentId) && (
                  <button
                    type="button"
                    onClick={() => void removeBillAttachment()}
                    className="mt-2 inline-flex items-center gap-2 self-start rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-sm font-medium text-rose-800 hover:bg-rose-100"
                  >
                    <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                    </svg>
                    Remove file
                  </button>
                )}
                {receiptFile &&
                  (receiptFile.type.startsWith("image/") || receiptFile.type === "application/pdf") && (
                  <div className="mt-3 flex flex-col gap-2">
                    <button
                      type="button"
                      onClick={handleExtractFromReceipt}
                      disabled={ocrLoading}
                      className="inline-flex items-center gap-2 self-start px-4 py-2 rounded-lg bg-slate-100 text-slate-700 hover:bg-slate-200 disabled:opacity-50 text-sm font-medium"
                    >
                      {ocrLoading ? (
                        <>
                          <svg className="animate-spin h-4 w-4" fill="none" viewBox="0 0 24 24">
                            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                          </svg>
                          {scanner.phase === "loading-model" ? "Loading receipt scanner…" : "Reading receipt…"}
                        </>
                      ) : (
                        <>
                          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                          </svg>
                          Extract from receipt
                        </>
                      )}
                    </button>
                    <p className="text-xs text-slate-500">
                      Pre-fills supplier, bill number, date, and total. Review and correct extraction, then click &quot;Create Bill&quot; to save.
                    </p>
                    {incomingDocumentId && businessId && (
                      <p className="text-xs text-slate-600">
                        <a
                          className="text-blue-700 underline"
                          href={`/service/incoming-documents/${encodeURIComponent(incomingDocumentId)}/review?business_id=${encodeURIComponent(businessId)}`}
                        >
                          Review and correct extraction
                        </a>
                      </p>
                    )}
                  </div>
                )}
                {ocrError && (
                  <p className="mt-2 text-sm text-amber-600" role="alert">
                    {ocrError}
                  </p>
                )}
                {receiptPreview && receiptFile?.type.startsWith("image/") && (
                  <div className="mt-4">
                    <img src={receiptPreview} alt="Receipt preview" className="max-w-xs rounded-xl border border-slate-200" />
                  </div>
                )}
                {receiptPreview && receiptFile?.type === "application/pdf" && (
                  <div className="mt-4 h-64 w-full max-w-md rounded-xl border border-slate-200 overflow-hidden bg-slate-50">
                    <iframe title="Receipt PDF preview" src={receiptPreview} className="w-full h-full" />
                  </div>
                )}
              </div>
            </div>

            {/* Items / Import Breakdown */}
            <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6">

              {/* Bill Type Toggle Header */}
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
                <div>
                  <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">
                    {isImportBill ? "Import / Customs Entry" : "Bill Items"}
                    {!isImportBill && ocrSuggestedFields.subtotal && (
                      <span className="text-xs font-medium text-emerald-600 ml-2">From receipt</span>
                    )}
                  </h2>
                  <p className="text-sm text-slate-500 mt-1">
                    {isImportBill
                      ? "Record CIF value, import duty, and port levies from customs entry"
                      : "Add line items as they appear on the supplier invoice"}
                  </p>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <span className={`text-sm font-medium ${!isImportBill ? "text-slate-800" : "text-slate-400"}`}>
                    Standard
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={isImportBill}
                    onClick={() => setIsImportBill(!isImportBill)}
                    title="Toggle import / customs bill"
                    className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 ${isImportBill ? "bg-indigo-600" : "bg-slate-200"}`}
                  >
                    <span className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${isImportBill ? "translate-x-5" : "translate-x-0"}`} />
                  </button>
                  <span className={`text-sm font-medium ${isImportBill ? "text-indigo-700" : "text-slate-400"}`}>
                    Import / Customs
                  </span>
                </div>
              </div>

              {isImportBill ? (
                /* ── IMPORT BREAKDOWN ─────────────────────────────────── */
                <div className="space-y-6">

                  {/* Import description */}
                  <div>
                    <label className="block text-sm font-semibold text-slate-700 mb-2">
                      Goods Description
                    </label>
                    <input
                      type="text"
                      value={importDescription}
                      onChange={(e) => setImportDescription(e.target.value)}
                      className="border border-slate-200 rounded-lg px-4 py-2.5 text-sm focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full"
                      placeholder="e.g. Samsung monitors × 20 — Electronics"
                    />
                  </div>

                  {/* Inventory material linkage */}
                  {materials.length > 0 && (
                    <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-4">
                      <div className="flex items-center justify-between mb-3">
                        <div>
                          <span className="text-sm font-semibold text-emerald-900">
                            Link to service material inventory
                          </span>
                          <p className="text-xs text-emerald-700 mt-0.5">
                            Posts landed cost to account 1450 and updates stock automatically
                          </p>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={importInventoryEnabled}
                          onClick={() => {
                            if (importInventoryEnabled) {
                              setImportInventoryEnabled(false)
                              setImportMaterialId("")
                            } else {
                              setImportInventoryEnabled(true)
                              setLandedCostAccount("1450")
                            }
                          }}
                          className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out ${importInventoryEnabled ? "bg-emerald-600" : "bg-slate-200"}`}
                        >
                          <span className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${importInventoryEnabled ? "translate-x-5" : "translate-x-0"}`} />
                        </button>
                      </div>
                      {importInventoryEnabled && (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                          <div>
                            <label className="block text-xs font-semibold text-emerald-800 mb-1">
                              Material *
                            </label>
                            <select
                              value={importMaterialId}
                              onChange={(e) => {
                                setImportMaterialId(e.target.value)
                                if (e.target.value) setLandedCostAccount("1450")
                              }}
                              className="w-full border border-emerald-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-emerald-500"
                            >
                              <option value="">— select material —</option>
                              {materials.map((m) => (
                                <option key={m.id} value={m.id}>{m.name}{m.unit ? ` (${m.unit})` : ""}</option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label className="block text-xs font-semibold text-emerald-800 mb-1">
                              Quantity imported
                            </label>
                            <input
                              type="number"
                              value={importQuantity}
                              onChange={(e) => setImportQuantity(e.target.value)}
                              min="0.001"
                              step="0.001"
                              className="w-full border border-emerald-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-emerald-500"
                              placeholder="1"
                            />
                            <p className="text-xs text-emerald-600 mt-1">
                              Unit cost = landed cost ÷ quantity (used for average cost)
                            </p>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* CIF value + Duty rate */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                    <div>
                      <label className="block text-sm font-semibold text-slate-700 mb-2">
                        CIF Value *{" "}
                        <span className="font-normal text-slate-500">(Cost + Insurance + Freight)</span>
                      </label>
                      <div className="relative">
                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 text-sm">{currency}</span>
                        <input
                          type="number"
                          value={cifValue}
                          onChange={(e) => setCifValue(e.target.value)}
                          min="0"
                          step="0.01"
                          required={isImportBill}
                          className="border border-slate-200 rounded-lg pl-10 pr-4 py-2.5 text-sm focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full"
                          placeholder="0.00"
                        />
                      </div>
                      <p className="text-xs text-slate-500 mt-1">Customs valuation base (from GRA / ICUMS assessment notice)</p>
                    </div>
                    <div>
                      <label className="block text-sm font-semibold text-slate-700 mb-2">
                        Import Duty Rate <span className="font-normal text-slate-500">(ECOWAS CET)</span>
                      </label>
                      <select
                        value={importDutyRate}
                        onChange={(e) => setImportDutyRate(Number(e.target.value))}
                        className="border border-slate-200 rounded-lg px-4 py-2.5 text-sm focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full"
                      >
                        <option value={0}>0% — Essential goods (medicine, seeds, agro inputs)</option>
                        <option value={0.05}>5% — Raw materials & capital goods</option>
                        <option value={0.10}>10% — Intermediate goods</option>
                        <option value={0.20}>20% — Consumer goods (most common)</option>
                        <option value={0.35}>35% — Sensitive goods (vehicles, beverages, etc.)</option>
                      </select>
                      <p className="text-xs text-slate-500 mt-1">
                        Duty amount: {currency}{dutyAmt.toFixed(2)}
                      </p>
                    </div>
                  </div>

                  {/* Port Levies */}
                  <div>
                    <div className="flex items-center justify-between mb-3">
                      <h3 className="text-sm font-semibold text-slate-700">Port Levies</h3>
                      <div className="flex items-center gap-2 text-xs text-slate-500">
                        <span className={!importLeviesManual ? "font-medium text-green-600" : ""}>Auto</span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={importLeviesManual}
                          onClick={() => setImportLeviesManual(!importLeviesManual)}
                          className={`relative inline-flex h-5 w-9 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out ${importLeviesManual ? "bg-indigo-500" : "bg-green-500"}`}
                        >
                          <span className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${importLeviesManual ? "translate-x-4" : "translate-x-0"}`} />
                        </button>
                        <span className={importLeviesManual ? "font-medium text-indigo-600" : ""}>Manual</span>
                      </div>
                    </div>

                    <div className="bg-indigo-50 rounded-lg p-4 space-y-4 border border-indigo-100">
                      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                        {/* ECOWAS */}
                        <div>
                          <label className="block text-xs font-semibold text-slate-600 mb-1">ECOWAS Levy (0.5%)</label>
                          {importLeviesManual ? (
                            <input
                              type="number"
                              value={ecowasLevy}
                              onChange={(e) => setEcowasLevy(e.target.value)}
                              min="0" step="0.01"
                              className="border border-slate-200 rounded px-2 py-1.5 text-sm w-full"
                              placeholder="0.00"
                            />
                          ) : (
                            <div className="px-2 py-1.5 text-sm text-slate-700 bg-white border border-slate-200 rounded">
                              {currency}{ecowasAmt.toFixed(2)}
                            </div>
                          )}
                        </div>
                        {/* AU */}
                        <div>
                          <label className="block text-xs font-semibold text-slate-600 mb-1">AU Levy (0.2%)</label>
                          {importLeviesManual ? (
                            <input
                              type="number"
                              value={auLevy}
                              onChange={(e) => setAuLevy(e.target.value)}
                              min="0" step="0.01"
                              className="border border-slate-200 rounded px-2 py-1.5 text-sm w-full"
                              placeholder="0.00"
                            />
                          ) : (
                            <div className="px-2 py-1.5 text-sm text-slate-700 bg-white border border-slate-200 rounded">
                              {currency}{auAmt.toFixed(2)}
                            </div>
                          )}
                        </div>
                        {/* EXIM */}
                        <div>
                          <label className="block text-xs font-semibold text-slate-600 mb-1">EXIM Levy (0.75%)</label>
                          {importLeviesManual ? (
                            <input
                              type="number"
                              value={eximLevy}
                              onChange={(e) => setEximLevy(e.target.value)}
                              min="0" step="0.01"
                              className="border border-slate-200 rounded px-2 py-1.5 text-sm w-full"
                              placeholder="0.00"
                            />
                          ) : (
                            <div className="px-2 py-1.5 text-sm text-slate-700 bg-white border border-slate-200 rounded">
                              {currency}{eximAmt.toFixed(2)}
                            </div>
                          )}
                        </div>
                        {/* SIL — most imports, exemptions apply */}
                        <div>
                          <label className="block text-xs font-semibold text-slate-600 mb-1">SIL (2% — most imports)</label>
                          {importLeviesManual ? (
                            <input
                              type="number"
                              value={silLevy}
                              onChange={(e) => setSilLevy(e.target.value)}
                              min="0" step="0.01"
                              className="border border-slate-200 rounded px-2 py-1.5 text-sm w-full"
                              placeholder="0.00"
                            />
                          ) : (
                            <div className="px-2 py-1.5 text-sm text-slate-700 bg-white border border-slate-200 rounded">
                              {currency}{silAmt.toFixed(2)}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-indigo-100">
                        {/* Examination fee */}
                        <div>
                          <label className="block text-xs font-semibold text-slate-600 mb-1">Examination Fee (1% — used goods)</label>
                          <input
                            type="number"
                            value={examinationFee}
                            onChange={(e) => { setImportLeviesManual(true); setExaminationFee(e.target.value) }}
                            min="0" step="0.01"
                            className="border border-slate-200 rounded px-2 py-1.5 text-sm w-full"
                            placeholder="0.00"
                          />
                        </div>
                        {/* Clearing agent */}
                        <div>
                          <label className="block text-xs font-semibold text-slate-600 mb-1">Clearing Agent Fee</label>
                          <div className="relative">
                            <span className="absolute left-2 top-1/2 -translate-y-1/2 text-slate-500 text-xs">{currency}</span>
                            <input
                              type="number"
                              value={clearingAgentFee}
                              onChange={(e) => setClearingAgentFee(e.target.value)}
                              min="0" step="0.01"
                              className="border border-slate-200 rounded pl-7 pr-2 py-1.5 text-sm w-full"
                              placeholder="0.00"
                            />
                          </div>
                          <p className="text-xs text-slate-500 mt-1">Posted to account 5220 (Clearing &amp; Forwarding)</p>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Landed cost account */}
                  <div>
                    <label className="block text-sm font-semibold text-slate-700 mb-2">
                      Post Landed Cost to Account
                    </label>
                    <select
                      value={landedCostAccount}
                      onChange={(e) => setLandedCostAccount(e.target.value)}
                      className="border border-slate-200 rounded-lg px-4 py-2.5 text-sm focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full"
                    >
                      <option value="1450">1450 — Service Materials Inventory (prevents double-counting)</option>
                      <option value="1200">1200 — Inventory (goods going into stock)</option>
                      <option value="1210">1210 — Import Goods &amp; Inventory (in-transit)</option>
                      <option value="5000">5000 — Cost of Goods Sold (COGS)</option>
                      <option value="5200">5200 — General Expenses (direct expense)</option>
                      <option value="5210">5210 — Import Duty &amp; Port Levies (expense)</option>
                    </select>
                    <p className="text-xs text-slate-500 mt-1">
                      Where to debit CIF + duty + port levies ({currency}{vatBase.toFixed(2)})
                    </p>
                  </div>

                  {/* Import cost breakdown summary */}
                  <div className="bg-indigo-50 rounded-lg p-4 border border-indigo-200">
                    <h4 className="text-sm font-semibold text-indigo-800 mb-3">📦 Landed Cost Summary</h4>
                    <div className="space-y-1.5 text-sm">
                      <div className="flex justify-between text-indigo-700">
                        <span>CIF Value:</span>
                        <span className="font-medium">{currency}{cifNum.toFixed(2)}</span>
                      </div>
                      <div className="flex justify-between text-indigo-700">
                        <span>Import Duty ({(importDutyRate * 100).toFixed(0)}%):</span>
                        <span className="font-medium">{currency}{dutyAmt.toFixed(2)}</span>
                      </div>
                      <div className="flex justify-between text-indigo-500 text-xs pl-2">
                        <span>ECOWAS Levy (0.5%):</span>
                        <span>{currency}{ecowasAmt.toFixed(2)}</span>
                      </div>
                      <div className="flex justify-between text-indigo-500 text-xs pl-2">
                        <span>AU Levy (0.2%):</span>
                        <span>{currency}{auAmt.toFixed(2)}</span>
                      </div>
                      <div className="flex justify-between text-indigo-500 text-xs pl-2">
                        <span>EXIM Levy (0.75%):</span>
                        <span>{currency}{eximAmt.toFixed(2)}</span>
                      </div>
                      <div className="flex justify-between text-indigo-500 text-xs pl-2">
                        <span>SIL (2%):</span>
                        <span>{currency}{silAmt.toFixed(2)}</span>
                      </div>
                      {examAmt > 0 && (
                        <div className="flex justify-between text-indigo-500 text-xs pl-2">
                          <span>Examination Fee (1%):</span>
                          <span>{currency}{examAmt.toFixed(2)}</span>
                        </div>
                      )}
                      <div className="flex justify-between font-bold text-indigo-900 pt-2 border-t border-indigo-200">
                        <span>VAT Base (CIF + Duty + Levies):</span>
                        <span>{currency}{vatBase.toFixed(2)}</span>
                      </div>
                      {clearingAmt > 0 && (
                        <div className="flex justify-between text-slate-500 text-xs pt-1">
                          <span>Clearing Agent Fee (separate — 5220):</span>
                          <span>{currency}{clearingAmt.toFixed(2)}</span>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                /* ── STANDARD ITEMS ───────────────────────────────────── */
                <div>
                  <div className="flex justify-end mb-4">
                    <button
                      type="button"
                      onClick={addItem}
                      className="bg-slate-800 text-white px-4 py-2 rounded-lg hover:bg-slate-700 font-medium text-sm transition-colors flex items-center gap-2"
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                      </svg>
                      Add Item
                    </button>
                  </div>

                  <div className="space-y-4">
                    {items.map((item) => (
                      <div key={item.id} className={`p-4 border rounded-lg ${item.material_id ? "border-emerald-300 bg-emerald-50/40" : "border-slate-200"}`}>
                        <div className="grid grid-cols-12 gap-4">
                          <div className="col-span-12 md:col-span-5">
                            <label className="block text-xs font-semibold text-slate-600 mb-1">Description</label>
                            <input
                              type="text"
                              value={item.description}
                              onChange={(e) => updateItem(item.id, "description", e.target.value)}
                              className="border border-slate-200 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full"
                              required={!isImportBill}
                            />
                          </div>
                          <div className="col-span-4 md:col-span-2">
                            <label className="block text-xs font-semibold text-slate-600 mb-1">Qty</label>
                            <input
                              type="number"
                              value={item.qty}
                              onChange={(e) => updateItem(item.id, "qty", Number(e.target.value) || 0)}
                              min="0"
                              step="0.01"
                              className="border border-slate-200 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full"
                              required={!isImportBill}
                            />
                          </div>
                          <div className="col-span-4 md:col-span-2">
                            <label className="block text-xs font-semibold text-slate-600 mb-1">Unit Price</label>
                            <input
                              type="number"
                              value={item.unit_price}
                              onChange={(e) => updateItem(item.id, "unit_price", Number(e.target.value) || 0)}
                              min="0"
                              step="0.01"
                              className="border border-slate-200 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full"
                              required={!isImportBill}
                            />
                          </div>
                          <div className="col-span-4 md:col-span-2">
                            <label className="block text-xs font-semibold text-slate-600 mb-1">Discount</label>
                            <div className="flex items-center gap-2">
                              <select
                                value={item.discount_type}
                                onChange={(e) => updateItem(item.id, "discount_type", e.target.value as any)}
                                className="w-20 border border-slate-200 rounded-lg px-2 py-2 text-sm focus:ring-2 focus:ring-slate-100 focus:border-slate-400"
                              >
                                <option value="amount">Amt</option>
                                <option value="percent">%</option>
                              </select>
                              <input
                                type="text"
                                inputMode="decimal"
                                value={item._rawDiscount ?? (item.discount_value === 0 ? "" : String(item.discount_value))}
                                onChange={(e) => updateItem(item.id, "discount_value", e.target.value)}
                                onBlur={() => updateItem(item.id, "_rawDiscount", undefined)}
                                placeholder={item.discount_type === "percent" ? "0" : "0.00"}
                                className="border border-slate-200 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full text-right tabular-nums"
                              />
                            </div>
                          </div>
                          <div className="col-span-12 md:col-span-1 flex items-end">
                            <button
                              type="button"
                              onClick={() => removeItem(item.id)}
                              className="text-red-600 hover:text-red-800 p-2"
                              disabled={items.length === 1}
                            >
                              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                              </svg>
                            </button>
                          </div>
                        </div>
                        {!isImportBill && petroleumProducts.length > 0 && (
                          <PetroleumLevyPanel
                            businessId={businessId}
                            products={petroleumProducts}
                            transactionDate={issueDate}
                            quantity={Number(item.qty) || 0}
                            lineTotal={
                              Math.round(
                                ((Number(item.qty) || 0) * (Number(item.unit_price) || 0) -
                                  getDiscountAmount(item)) *
                                  100
                              ) / 100
                            }
                            value={{
                              product_id: item.petroleum_product_id,
                              treatment: item.petroleum_levy_treatment,
                              supplier_amounts: item.petroleum_supplier_amounts,
                            }}
                            currencySymbol={displaySymbol}
                            onChange={(next, product) => {
                              setItems((prev) =>
                                prev.map((entry) =>
                                  entry.id === item.id
                                    ? {
                                        ...entry,
                                        petroleum_product_id: next.product_id,
                                        petroleum_levy_treatment: next.treatment,
                                        petroleum_supplier_amounts: next.supplier_amounts,
                                        petroleum_vat_treatment: null,
                                        petroleum_inventory: true,
                                        material_id: next.product_id ? null : entry.material_id,
                                        description:
                                          next.product_id &&
                                          product &&
                                          !entry.description.trim()
                                            ? product.name
                                            : entry.description,
                                      }
                                    : entry
                                )
                              )
                            }}
                            onPreview={(preview) => {
                              const status = preview?.status ?? null
                              const payable = preview?.payable_levy_total ?? null
                              const treatment = preview?.vat_treatment ?? null
                              setItems((prev) => {
                                const current = prev.find((entry) => entry.id === item.id)
                                if (
                                  !current ||
                                  (current.petroleum_calculation_status === status &&
                                    (current.petroleum_levy_payable_total ?? null) === payable &&
                                    (current.petroleum_vat_treatment ?? null) === treatment)
                                ) {
                                  return prev
                                }
                                return prev.map((entry) =>
                                  entry.id === item.id
                                    ? {
                                        ...entry,
                                        petroleum_calculation_status: status,
                                        petroleum_levy_payable_total: payable,
                                        petroleum_vat_treatment: treatment,
                                      }
                                    : entry
                                )
                              })
                            }}
                          />
                        )}
                        {item.petroleum_product_id && (
                          <label className="mt-2 flex items-start gap-2 text-xs text-slate-700">
                            <input
                              type="checkbox"
                              className="mt-0.5 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                              checked={item.petroleum_inventory !== false}
                              onChange={(e) =>
                                updateItem(item.id, "petroleum_inventory", e.target.checked)
                              }
                            />
                            <span>
                              Fuel purchased for resale — post to Petroleum Inventory (1460).
                              Uncheck for fuel consumed by the business or expensed under the
                              approved policy.
                            </span>
                          </label>
                        )}
                        {/* Per-line inventory toggle (only shown if business has materials) */}
                        {materials.length > 0 && !item.petroleum_product_id && (
                          <div className="mt-3 pt-3 border-t border-slate-100">
                            {item.material_id ? (
                              <div className="flex items-center gap-3 flex-wrap">
                                <span className="text-xs font-semibold text-emerald-700">Post to inventory:</span>
                                <select
                                  value={item.material_id}
                                  onChange={(e) => updateItem(item.id, "material_id", e.target.value || null)}
                                  className="text-xs border border-emerald-300 rounded px-2 py-1 focus:ring-1 focus:ring-emerald-500"
                                >
                                  <option value="">— remove —</option>
                                  {materials.map((m) => (
                                    <option key={m.id} value={m.id}>{m.name}{m.unit ? ` (${m.unit})` : ""}</option>
                                  ))}
                                </select>
                                <span className="text-xs text-emerald-600">
                                  Dr 1450 · stock updated when bill is posted
                                </span>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => updateItem(item.id, "material_id", materials[0]?.id ?? null)}
                                className="text-xs text-emerald-700 hover:text-emerald-900 flex items-center gap-1"
                              >
                                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                                </svg>
                                Post to inventory (avoid double-counting)
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Tax Toggle */}
              <div className="mt-6 pt-6 border-t border-slate-100">
                <div className="flex items-center justify-between">
                  <div className="flex-1">
                    <label className="text-sm font-medium text-slate-900">
                      Apply Ghana Taxes
                    </label>
                    <p className="text-xs text-slate-500 mt-1">
                      {isImportBill
                        ? "Apply NHIL (2.5%), GETFund (2.5%) and VAT (15%) on the VAT base"
                        : "Include NHIL, GETFund, and VAT (extracted from the tax-inclusive total)"}
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={applyTaxes}
                    onClick={() => setApplyTaxes(!applyTaxes)}
                    className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-slate-400 focus:ring-offset-2 ${applyTaxes ? "bg-slate-800" : "bg-slate-200"}`}
                  >
                    <span className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${applyTaxes ? "translate-x-5" : "translate-x-0"}`} />
                  </button>
                </div>
              </div>

              {/* WHT Toggle */}
              <div className="mt-4 pt-4 border-t border-slate-100">
                <div className="flex items-center justify-between">
                  <div className="flex-1">
                    <label className="text-sm font-medium text-slate-900">
                      Apply Withholding Tax (WHT)
                    </label>
                    <p className="text-xs text-slate-500 mt-1">
                      Deduct WHT at source and remit to GRA on supplier&apos;s behalf
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={applyWHT}
                    onClick={() => setApplyWHT(!applyWHT)}
                    className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-amber-500 focus:ring-offset-2 ${applyWHT ? "bg-amber-500" : "bg-slate-200"}`}
                  >
                    <span className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${applyWHT ? "translate-x-5" : "translate-x-0"}`} />
                  </button>
                </div>
                {applyWHT && (
                  <div className="mt-3">
                    <label className="block text-xs font-semibold text-slate-700 mb-1">WHT Rate</label>
                    <select
                      value={whtRateCode}
                      onChange={(e) => setWhtRateCode(e.target.value)}
                      className="border border-slate-200 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-slate-100 focus:border-slate-400 w-full"
                    >
                      {GH_WHT_RATES.map(r => (
                        <option key={r.code} value={r.code}>{r.name}</option>
                      ))}
                    </select>
                    <p className="mt-1 text-xs text-slate-500">{selectedWHTRate.description}</p>
                    {whtThresholdReminder && (
                      <p className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-2 py-1.5 text-xs text-amber-800">
                        Reminder: GRA&apos;s resident-contract threshold is GHS 2,000.
                        You can still apply WHT to this bill.
                      </p>
                    )}
                  </div>
                )}
              </div>

              {/* Totals Preview */}
              <div className="mt-6 pt-6 border-t-2 border-slate-200">
                <div className="flex justify-end">
                  <div className="w-80 space-y-3 bg-slate-50 rounded-xl border border-slate-200 p-5">
                    {isImportBill ? (
                      /* Import totals */
                      <>
                        <div className="flex justify-between items-center text-sm">
                          <span className="text-slate-700">VAT Base (landed cost):</span>
                          <span className="font-medium text-slate-800">{currency}{vatBase.toFixed(2)}</span>
                        </div>
                        {applyTaxes && (
                          <div className="space-y-1 pt-2 border-t border-slate-200">
                            <div className="flex justify-between items-center text-sm">
                              <span className="text-slate-700">NHIL (2.5%):</span>
                              <span className="text-slate-800">{currency}{Number(importTaxResult.nhil ?? 0).toFixed(2)}</span>
                            </div>
                            <div className="flex justify-between items-center text-sm">
                              <span className="text-slate-700">GETFund (2.5%):</span>
                              <span className="text-slate-800">{currency}{Number(importTaxResult.getfund ?? 0).toFixed(2)}</span>
                            </div>
                            <div className="flex justify-between items-center text-sm">
                              <span className="text-slate-700">VAT (15%):</span>
                              <span className="text-slate-800">{currency}{Number(importTaxResult.vat ?? 0).toFixed(2)}</span>
                            </div>
                            <div className="flex justify-between items-center pt-1 border-t border-slate-200">
                              <span className="text-slate-800 font-medium">Total Tax:</span>
                              <span className="font-semibold text-slate-800">{currency}{Number(importTaxResult.totalTax ?? 0).toFixed(2)}</span>
                            </div>
                          </div>
                        )}
                        {clearingAmt > 0 && (
                          <div className="flex justify-between items-center text-sm pt-1 border-t border-slate-200">
                            <span className="text-slate-700">Clearing Agent Fee:</span>
                            <span className="text-slate-800">{currency}{clearingAmt.toFixed(2)}</span>
                          </div>
                        )}
                      </>
                    ) : (
                      /* Standard totals */
                      <>
                        <div className="flex justify-between items-center">
                          <span className="text-slate-800 font-medium">
                            {applyTaxes ? "Subtotal (before tax):" : "Subtotal:"}
                          </span>
                          <span className="font-semibold text-slate-800 text-lg">{currency}{Number(taxResult.subtotalBeforeTax ?? 0).toFixed(2)}</span>
                        </div>
                        {totalDiscount > 0 && (
                          <div className="flex justify-between items-center text-sm text-slate-600">
                            <span>Discounts</span>
                            <span className="font-medium text-rose-600">−{currency}{totalDiscount.toFixed(2)}</span>
                          </div>
                        )}
                        {applyTaxes && (() => {
                          const countryCode = businessCountry ? normalizeCountry(businessCountry) : null
                          const isGhana = countryCode === "GH"
                          if (isGhana) {
                            return (
                              <>
                                <div className="space-y-1 pt-2 border-t border-slate-200">
                                  <div className="flex justify-between items-center text-sm">
                                    <span className="text-slate-700">NHIL (2.5%):</span>
                                    <span className="text-slate-800">{currency}{Number(taxResult.nhil ?? 0).toFixed(2)}</span>
                                  </div>
                                  <div className="flex justify-between items-center text-sm">
                                    <span className="text-slate-700">GETFund (2.5%):</span>
                                    <span className="text-slate-800">{currency}{Number(taxResult.getfund ?? 0).toFixed(2)}</span>
                                  </div>
                                  <div className="flex justify-between items-center text-sm">
                                    <span className="text-slate-700">VAT (15%):</span>
                                    <span className="text-slate-800">{currency}{Number(taxResult.vat ?? 0).toFixed(2)}</span>
                                  </div>
                                </div>
                                <div className="flex justify-between items-center pt-2 border-t border-slate-200">
                                  <span className="text-slate-800 font-medium">Total Tax:</span>
                                  <span className="font-semibold text-slate-800">{currency}{Number(taxResult.totalTax ?? 0).toFixed(2)}</span>
                                </div>
                              </>
                            )
                          } else {
                            return (
                              <div className="space-y-1 pt-2 border-t border-slate-200">
                                <div className="flex justify-between items-center text-sm">
                                  <span className="text-slate-700">VAT:</span>
                                  <span className="text-slate-800">{currency}{Number(taxResult.vat ?? 0).toFixed(2)}</span>
                                </div>
                                <div className="flex justify-between items-center pt-2 border-t border-slate-200">
                                  <span className="text-slate-800 font-medium">Total Tax:</span>
                                  <span className="font-semibold text-slate-800">{currency}{Number(taxResult.totalTax ?? 0).toFixed(2)}</span>
                                </div>
                              </div>
                            )
                          }
                        })()}
                      </>
                    )}

                    {/* Grand Total row — always shown */}
                    <div className="flex justify-between items-center pt-3 border-t-2 border-slate-800">
                      <span className="font-bold text-slate-900 text-lg">
                        {applyWHT ? "Gross Total:" : "Total:"}
                      </span>
                      <span className="font-bold text-slate-900 text-xl">
                        {currency}{Number(activeTaxResult.grandTotal ?? 0).toFixed(2)}
                      </span>
                    </div>

                    {applyWHT && (
                      <>
                        <div className="flex justify-between items-center text-sm pt-2 border-t border-amber-200">
                          <span className="text-amber-700 font-medium">
                            WHT Deduction ({formatWHTRate(selectedWHTRate.rate)}):
                          </span>
                          <span className="text-amber-700 font-semibold">
                            − {currency}{whtCalc.whtAmount.toFixed(2)}
                          </span>
                        </div>
                        <div className="flex justify-between items-center pt-2 border-t-2 border-amber-300">
                          <span className="text-amber-800 font-bold text-lg">Net to Supplier:</span>
                          <span className="font-bold text-amber-700 text-xl">
                            {currency}{whtCalc.netPayable.toFixed(2)}
                          </span>
                        </div>
                        <p className="text-xs text-amber-600 mt-1">
                          {currency}{whtCalc.whtAmount.toFixed(2)} WHT will be remitted to GRA
                        </p>
                      </>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* Status */}
            <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6">
              <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-4">Status</h2>
              <div className="flex gap-4">
                <label className="flex items-center cursor-pointer">
                  <input
                    type="radio"
                    name="status"
                    value="draft"
                    checked={status === "draft"}
                    onChange={(e) => setStatus(e.target.value as "draft" | "open")}
                    className="w-4 h-4 text-slate-800 border-slate-200 focus:ring-slate-400"
                  />
                  <span className="ml-2 text-sm font-medium text-slate-700">Save as Draft</span>
                </label>
                <label className="flex items-center cursor-pointer">
                  <input
                    type="radio"
                    name="status"
                    value="open"
                    checked={status === "open"}
                    onChange={(e) => setStatus(e.target.value as "draft" | "open")}
                    className="w-4 h-4 text-slate-800 border-slate-200 focus:ring-slate-400"
                  />
                  <span className="ml-2 text-sm font-medium text-slate-700">Mark as Open</span>
                </label>
              </div>
            </div>

            <div className="flex gap-4 pt-4">
              <button
                type="button"
                onClick={() => router.back()}
                className="flex-1 border border-slate-200 text-slate-700 px-6 py-3 rounded-lg hover:bg-slate-50 font-medium transition-colors"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={loading}
                className="flex-1 bg-slate-800 text-white px-6 py-3 rounded-lg hover:bg-slate-700 disabled:opacity-50 font-semibold transition-colors flex items-center justify-center gap-2"
              >
                {loading ? (
                  <>
                    <svg className="animate-spin h-5 w-5" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                    </svg>
                    Creating...
                  </>
                ) : (
                  "Create Bill"
                )}
              </button>
            </div>
          </form>
        </div>
      </div>
  )
}
