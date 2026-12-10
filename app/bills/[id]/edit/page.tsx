"use client"

import { useState, useEffect } from "react"
import { useRouter, useParams, usePathname } from "next/navigation"
import { calculateGhanaTaxes, calculateBaseFromTotalIncludingTaxes } from "@/lib/ghanaTaxEngine"
import { splitBillLinesForPetroleumVat } from "@/lib/tax/petroleumVat"
import { getCurrencySymbol } from "@/lib/currency"
import { resolveCurrencyDisplay } from "@/lib/currency/resolveCurrencyDisplay"
import { normalizeCountry } from "@/lib/payments/eligibility"
import { supabase } from "@/lib/supabaseClient"
import { ServiceFinancialWritePageGuard } from "@/components/service/ServiceFinancialWritePageGuard"
import {
  billSupplierIdPayload,
  hydrateBillSupplierSelection,
} from "@/lib/bills/resolveBillSupplierLink"
import BillSupplierSelector from "@/components/bills/BillSupplierSelector"
import PetroleumLevyPanel, {
  isPetroleumLevyResolvedClient,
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
  petroleum_pricing_basis_version?: number | null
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

export default function EditBillPage() {
  const pathname = usePathname()
  const isUnderService = pathname?.startsWith("/service") ?? false
  if (isUnderService) {
    return (
      <ServiceFinancialWritePageGuard scope="bills" backHref="/service/bills">
        <EditBillPageContent />
      </ServiceFinancialWritePageGuard>
    )
  }
  return <EditBillPageContent />
}

function EditBillPageContent() {
  const router = useRouter()
  const params = useParams()
  const id = params.id as string

  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [businessId, setBusinessId] = useState("")
  const [selectedSupplierId, setSelectedSupplierId] = useState("")
  const [supplierName, setSupplierName] = useState("")
  const [supplierPhone, setSupplierPhone] = useState("")
  const [supplierEmail, setSupplierEmail] = useState("")
  const [billNumber, setBillNumber] = useState("")
  const [issueDate, setIssueDate] = useState("")
  const [dueDate, setDueDate] = useState("")
  const [notes, setNotes] = useState("")
  const [items, setItems] = useState<LineItem[]>([])
  const [applyTaxes, setApplyTaxes] = useState(true)
  const [status, setStatus] = useState<string>("draft")
  const [hasLegacyPetroleumLines, setHasLegacyPetroleumLines] = useState(false)
  const [confirmPetroleumPriceBasis, setConfirmPetroleumPriceBasis] = useState(false)
  const [businessCountry, setBusinessCountry] = useState<string | null>(null)
  const [currencyCode, setCurrencyCode] = useState<string>("")
  const [currencySymbol, setCurrencySymbol] = useState<string>("")
  const [fxEnabled, setFxEnabled] = useState(false)
  const [fxCurrencyCode, setFxCurrencyCode] = useState("USD")
  const [fxRate, setFxRate] = useState("")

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
  const [materials, setMaterials] = useState<Material[]>([])
  const [petroleumProducts, setPetroleumProducts] = useState<PetroleumProductOption[]>([])
  const [importInventoryEnabled, setImportInventoryEnabled] = useState(false)
  const [importMaterialId, setImportMaterialId] = useState("")
  const [importQuantity, setImportQuantity] = useState("1")

  useEffect(() => {
    loadBill()
  }, [id])

  useEffect(() => {
    fetch("/api/service/materials/list")
      .then((r) => r.json())
      .then((d) => {
        if (d.materials) setMaterials(d.materials)
      })
      .catch(() => {})
  }, [])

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

  const handleSupplierSelect = (
    supplierId: string,
    hydrate: { name: string; phone: string; email: string } | null
  ) => {
    setSelectedSupplierId(supplierId)
    if (hydrate) {
      setSupplierName(hydrate.name)
      setSupplierPhone(hydrate.phone)
      setSupplierEmail(hydrate.email)
    }
  }

  const loadBill = async () => {
    try {
      setLoading(true)
      const response = await fetch(`/api/bills/${id}`)

      if (!response.ok) {
        throw new Error("Failed to load bill")
      }

      const data = await response.json()
      const bill = data.bill

      if (bill.business_id) setBusinessId(bill.business_id)
      setSelectedSupplierId(hydrateBillSupplierSelection(bill.supplier_id))
      setSupplierName(bill.supplier_name || "")
      setSupplierPhone(bill.supplier_phone || "")
      setSupplierEmail(bill.supplier_email || "")
      setBillNumber(bill.bill_number || "")
      setIssueDate(bill.issue_date || "")
      setDueDate(bill.due_date || "")
      setNotes(bill.notes || "")
      setStatus(bill.status || "draft")
      setApplyTaxes(bill.nhil > 0 || bill.vat > 0 || bill.getfund > 0)

      // Detect import bill
      const importBill = bill.bill_type === "import"
      setIsImportBill(importBill)

      if (importBill) {
        if (bill.material_id) {
          setImportInventoryEnabled(true)
          setImportMaterialId(bill.material_id)
          setImportQuantity(
            bill.quantity != null ? String(bill.quantity) : "1"
          )
        } else {
          setImportInventoryEnabled(false)
          setImportMaterialId("")
          setImportQuantity("1")
        }
        // Populate import fields from stored bill data
        setCifValue(bill.cif_value != null ? String(bill.cif_value) : "")
        setImportDutyRate(bill.import_duty_rate != null ? Number(bill.import_duty_rate) : 0.20)
        setImportDescription(bill.import_description || "")
        setLandedCostAccount(bill.landed_cost_account_code || "5200")

        // Load stored levy values — user can adjust them; set manual mode
        const storedEcowas = bill.ecowas_levy != null ? String(bill.ecowas_levy) : ""
        const storedAu     = bill.au_levy     != null ? String(bill.au_levy)     : ""
        const storedExim   = bill.exim_levy   != null ? String(bill.exim_levy)   : ""
        const storedSil    = bill.sil_levy    != null ? String(bill.sil_levy)    : ""
        const storedExam   = bill.examination_fee   != null ? String(bill.examination_fee)   : ""
        const storedClearing = bill.clearing_agent_fee != null ? String(bill.clearing_agent_fee) : ""

        setEcowasLevy(storedEcowas)
        setAuLevy(storedAu)
        setEximLevy(storedExim)
        setSilLevy(storedSil)
        setExaminationFee(storedExam)
        setClearingAgentFee(storedClearing)

        // If any levy values are stored, enable manual mode to preserve them
        const hasStoredLevies = storedEcowas || storedAu || storedExim || storedSil || storedExam
        setImportLeviesManual(hasStoredLevies ? true : false)
      } else {
        // Standard bill — load line items
        if (data.items && data.items.length > 0) {
          const mappedItems: LineItem[] = data.items.map((item: any) => {
            const supplierAmounts: Record<string, string> = {}
            for (const component of Array.isArray(item.petroleum_levies)
              ? item.petroleum_levies
              : []) {
              if (component?.supplier_reported_amount != null) {
                supplierAmounts[component.component_code] = String(
                  component.supplier_reported_amount
                )
              }
            }
            return {
              id: item.id || Date.now().toString() + Math.random(),
              description: item.description || "",
              qty: Number(item.qty) || 0,
              unit_price: Number(item.unit_price) || 0,
              discount_type: "amount",
              discount_value: Number(item.discount_amount) || 0,
              discount_amount: Number(item.discount_amount) || 0,
              material_id: item.material_id || null,
              petroleum_product_id: item.petroleum_product_id || null,
              petroleum_levy_treatment:
                item.petroleum_levy_treatment === "separate" ? "separate" : "included",
              petroleum_supplier_amounts: supplierAmounts,
              petroleum_calculation_status:
                item.petroleum_calculation_status ?? null,
              petroleum_levy_payable_total:
                item.petroleum_payable_levy_total != null
                  ? String(item.petroleum_payable_levy_total)
                  : null,
              petroleum_vat_treatment: item.petroleum_vat_treatment ?? null,
              petroleum_inventory: item.petroleum_product_id
                ? item.petroleum_inventory !== false
                : false,
              petroleum_pricing_basis_version: Number(
                item.petroleum_pricing_basis_version ?? 1
              ),
            }
          })
          setItems(mappedItems)
          setHasLegacyPetroleumLines(
            mappedItems.some(
              (entry) =>
                entry.petroleum_product_id != null &&
                Number(entry.petroleum_pricing_basis_version ?? 1) < 2
            )
          )
        } else {
          setItems([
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
      }

      // Load business country and currency
      if (bill.business_id) {
        const { data: businessDetails } = await supabase
          .from("businesses")
          .select("address_country, default_currency")
          .eq("id", bill.business_id)
          .single()
        setBusinessCountry(businessDetails?.address_country || null)

        const businessCurrency = businessDetails?.default_currency || null
        setCurrencyCode(businessCurrency)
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

        const home = businessCurrency || ""
        if (
          bill.currency_code &&
          bill.fx_rate &&
          home &&
          bill.currency_code !== home
        ) {
          setFxEnabled(true)
          setFxCurrencyCode(bill.currency_code)
          setFxRate(String(bill.fx_rate))
        } else {
          setFxEnabled(false)
          setFxCurrencyCode("USD")
          setFxRate("")
        }
      }

      setLoading(false)
    } catch (err: any) {
      setError(err.message || "Failed to load bill")
      setLoading(false)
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

  const removeItem = (itemId: string) => {
    if (items.length > 1) {
      setItems(items.filter((item) => item.id !== itemId))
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
  }

  // ── Import calculations ────────────────────────────────────────────────────
  const cifNum  = Number(cifValue) || 0
  const dutyAmt = Math.round(cifNum * importDutyRate * 100) / 100
  const ecowasAmt   = importLeviesManual ? (Number(ecowasLevy)    || 0) : Math.round(cifNum * 0.005  * 100) / 100
  const auAmt       = importLeviesManual ? (Number(auLevy)        || 0) : Math.round(cifNum * 0.002  * 100) / 100
  const eximAmt     = importLeviesManual ? (Number(eximLevy)      || 0) : Math.round(cifNum * 0.0075 * 100) / 100
  const silAmt      = importLeviesManual ? (Number(silLevy)       || 0) : Math.round(cifNum * 0.02   * 100) / 100
  const examAmt     = Number(examinationFee) || 0
  const clearingAmt = Number(clearingAgentFee) || 0
  const vatBase     = Math.round((cifNum + dutyAmt + ecowasAmt + auAmt + eximAmt + silAmt + examAmt) * 100) / 100
  const importTaxResult = applyTaxes
    ? calculateGhanaTaxes(vatBase)
    : { nhil: 0, getfund: 0, covid: 0, vat: 0, totalTax: 0, grandTotal: vatBase }
  const importGrandTotal = vatBase + (importTaxResult.totalTax ?? 0) + clearingAmt

  // ── Standard calculations ──────────────────────────────────────────────────
  const petroleumVatByIndex = new Map<number, string | null | undefined>(
    items.map((item, index) => [index, item.petroleum_vat_treatment ?? null])
  )
  const { taxableLines, exemptSubtotal } = splitBillLinesForPetroleumVat(
    items,
    petroleumVatByIndex
  )
  const taxablePool = taxableLines.reduce((sum, item) => {
    const lineTotal = (Number(item.qty) || 0) * (Number(item.unit_price) || 0)
    const discount  = getDiscountAmount(item)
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

  const homeCurrencyDisplay = resolveCurrencyDisplay({
    currency_symbol: currencySymbol,
    currency_code: currencyCode,
  })
  const homeCodeForFx = currencyCode || ""
  const isDocForeign =
    fxEnabled &&
    !!fxCurrencyCode &&
    !!homeCodeForFx &&
    fxCurrencyCode !== homeCodeForFx
  const docCurrencyDisplay = isDocForeign
    ? getCurrencySymbol(fxCurrencyCode) || fxCurrencyCode
    : homeCurrencyDisplay
  const fxRateNum =
    fxRate && !Number.isNaN(parseFloat(fxRate)) ? parseFloat(fxRate) : 0
  const approxHomeGrand =
    isDocForeign && fxRateNum > 0
      ? Math.round(
          (isImportBill ? importGrandTotal : Number(taxResult.grandTotal ?? 0)) *
            fxRateNum *
            100
        ) / 100
      : null

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError("")

    if (!supplierName.trim()) {
      setError("Supplier name is required")
      return
    }

    if (!billNumber.trim()) {
      setError("Bill number is required")
      return
    }

    if (isDocForeign && (!fxRate || parseFloat(fxRate) <= 0)) {
      setError(
        `Exchange rate is required for ${fxCurrencyCode} bills. Please enter the current rate.`
      )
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
      if (status !== "draft") {
        const unresolved = items.find(
          (item) =>
            item.petroleum_product_id &&
            !isPetroleumLevyResolvedClient(item.petroleum_calculation_status)
        )
        if (unresolved) {
          setError(
            "A petroleum levy line is not verified. Keep the bill in draft until the statutory configuration is resolved."
          )
          return
        }
      }
    }

    try {
      setSaving(true)

      const body: any = {
        supplier_id: billSupplierIdPayload(selectedSupplierId),
        supplier_name: supplierName.trim(),
        supplier_phone: supplierPhone.trim() || null,
        supplier_email: supplierEmail.trim() || null,
        bill_number: billNumber.trim(),
        issue_date: issueDate,
        due_date: dueDate || null,
        notes: notes.trim() || null,
        apply_taxes: applyTaxes,
        status,
        confirm_petroleum_price_basis: confirmPetroleumPriceBasis,
        bill_type: isImportBill ? "import" : "standard",
        currency_code: isDocForeign ? fxCurrencyCode : null,
        fx_rate:
          isDocForeign && fxRate && parseFloat(fxRate) > 0
            ? parseFloat(fxRate)
            : null,
      }

      if (isImportBill) {
        body.import_description       = importDescription.trim() || null
        body.cif_value                = cifNum
        body.import_duty_rate         = importDutyRate
        body.import_duty_amount       = dutyAmt
        body.ecowas_levy              = ecowasAmt
        body.au_levy                  = auAmt
        body.exim_levy                = eximAmt
        body.sil_levy                 = silAmt
        body.examination_fee          = examAmt
        body.clearing_agent_fee       = clearingAmt
        body.landed_cost_account_code = landedCostAccount
        body.items                    = []
        body.material_id =
          importInventoryEnabled && importMaterialId
            ? importMaterialId
            : null
        body.quantity =
          importInventoryEnabled && importMaterialId
            ? Number(importQuantity) || 1
            : null
      } else {
        body.items = items.map((item) => ({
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
        }))
      }

      const response = await fetch(`/api/bills/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })

      if (!response.ok) {
        const errorData = await response.json()
        setError(errorData.error || "Failed to update bill")
        setSaving(false)
        return
      }

      router.push(`/bills/${id}/view`)
    } catch (err: any) {
      setError(err.message || "Failed to update bill")
      setSaving(false)
    }
  }

  if (loading) {
    return (
      <div className="p-6">
        <p>Loading...</p>
      </div>
    )
  }

  const countryCode = businessCountry ? normalizeCountry(businessCountry) : null
  const isGhana     = countryCode === "GH"

  return (
      <div className="min-h-screen bg-gradient-to-br from-gray-50 via-white to-gray-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
          <div className="mb-8">
            <button
              onClick={() => router.back()}
              className="text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white mb-4 flex items-center gap-2 transition-colors"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
              </svg>
              Back
            </button>
            <h1 className="text-4xl font-bold bg-gradient-to-r from-purple-600 to-pink-600 bg-clip-text text-transparent mb-2">
              Edit {isImportBill ? "Import Bill" : "Supplier Bill"}
            </h1>
            <p className="text-gray-600 dark:text-gray-400 text-lg">Update bill details</p>
          </div>

          {error && (
            <div className="bg-red-50 dark:bg-red-900/20 border-l-4 border-red-400 text-red-700 dark:text-red-400 px-4 py-3 rounded mb-6">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-6">
            {/* ── Supplier Info ─────────────────────────────────────────────── */}
            <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-lg p-6 border border-gray-100 dark:border-gray-700">
              <h2 className="text-xl font-bold text-gray-900 dark:text-white mb-4">Supplier Information</h2>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div>
                  <BillSupplierSelector
                    businessId={businessId || null}
                    selectedSupplierId={selectedSupplierId}
                    onChange={handleSupplierSelect}
                    variant="edit"
                  />
                </div>
                <div />
                <div>
                  <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                    Supplier Name *
                  </label>
                  <input
                    type="text"
                    value={supplierName}
                    onChange={(e) => setSupplierName(e.target.value)}
                    required
                    className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-4 py-3 focus:ring-2 focus:ring-purple-500 focus:border-purple-500 dark:bg-gray-700 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                    Bill Number *
                  </label>
                  <input
                    type="text"
                    value={billNumber}
                    onChange={(e) => setBillNumber(e.target.value)}
                    required
                    className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-4 py-3 focus:ring-2 focus:ring-purple-500 focus:border-purple-500 dark:bg-gray-700 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                    Supplier Phone (WhatsApp)
                  </label>
                  <input
                    type="tel"
                    value={supplierPhone}
                    onChange={(e) => setSupplierPhone(e.target.value)}
                    className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-4 py-3 focus:ring-2 focus:ring-purple-500 focus:border-purple-500 dark:bg-gray-700 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                    Supplier Email
                  </label>
                  <input
                    type="email"
                    value={supplierEmail}
                    onChange={(e) => setSupplierEmail(e.target.value)}
                    className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-4 py-3 focus:ring-2 focus:ring-purple-500 focus:border-purple-500 dark:bg-gray-700 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                    Issue Date *
                  </label>
                  <input
                    type="date"
                    value={issueDate}
                    onChange={(e) => setIssueDate(e.target.value)}
                    required
                    className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-4 py-3 focus:ring-2 focus:ring-purple-500 focus:border-purple-500 dark:bg-gray-700 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                    Due Date
                  </label>
                  <input
                    type="date"
                    value={dueDate}
                    onChange={(e) => setDueDate(e.target.value)}
                    className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-4 py-3 focus:ring-2 focus:ring-purple-500 focus:border-purple-500 dark:bg-gray-700 dark:text-white"
                  />
                </div>
              </div>
              <div className="mt-4">
                <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                  Notes
                </label>
                <textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  rows={3}
                  className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-4 py-3 focus:ring-2 focus:ring-purple-500 focus:border-purple-500 dark:bg-gray-700 dark:text-white"
                />
              </div>

              <div className="mt-6 pt-4 border-t border-gray-200 dark:border-gray-600">
                <div className="flex items-center gap-3 p-3 bg-gray-50 dark:bg-gray-700/40 rounded-xl border border-gray-200 dark:border-gray-600">
                  <div className="flex-1">
                    <span className="text-sm font-medium text-gray-800 dark:text-gray-200">
                      Bill in foreign currency?
                    </span>
                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                      Supplier invoiced you in USD, EUR, GBP, etc. — booked in{" "}
                      {currencyCode || "home currency"}
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={fxEnabled}
                    onClick={() => setFxEnabled(!fxEnabled)}
                    className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-purple-500 focus:ring-offset-2 ${fxEnabled ? "bg-purple-600" : "bg-gray-200 dark:bg-gray-600"}`}
                  >
                    <span
                      className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${fxEnabled ? "translate-x-5" : "translate-x-0"}`}
                    />
                  </button>
                </div>
                {fxEnabled && (
                  <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 bg-gray-50 dark:bg-gray-700/40 rounded-xl border border-gray-200 dark:border-gray-600">
                    <div>
                      <label className="block text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-1.5">
                        Bill currency
                      </label>
                      <select
                        value={fxCurrencyCode}
                        onChange={(e) => setFxCurrencyCode(e.target.value)}
                        className="w-full border border-gray-300 dark:border-gray-600 text-sm rounded-lg px-3 py-2 dark:bg-gray-700 dark:text-white"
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
                      <label className="block text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-1.5">
                        Rate: 1 {fxCurrencyCode} = ? {currencyCode || "home"}
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="0.0001"
                        value={fxRate}
                        onChange={(e) => setFxRate(e.target.value)}
                        placeholder="e.g. 14.50"
                        className="w-full border border-gray-300 dark:border-gray-600 text-sm rounded-lg px-3 py-2 dark:bg-gray-700 dark:text-white"
                      />
                    </div>
                    {fxRate &&
                      !Number.isNaN(parseFloat(fxRate)) &&
                      parseFloat(fxRate) > 0 && (
                        <p className="sm:col-span-2 text-xs text-gray-600 dark:text-gray-300">
                          Amounts entered in {fxCurrencyCode}. Booked in {currencyCode} at rate{" "}
                          {parseFloat(fxRate).toFixed(4)}.
                        </p>
                      )}
                  </div>
                )}
              </div>
            </div>

            {/* ── Items / Import Breakdown ───────────────────────────────────── */}
            <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-lg p-6 border border-gray-100 dark:border-gray-700">

              {/* Bill Type Toggle Header */}
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
                <div>
                  <h2 className="text-xl font-bold text-gray-900 dark:text-white">
                    {isImportBill ? "Import / Customs Entry" : "Bill Items"}
                  </h2>
                  <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
                    {isImportBill
                      ? "Edit CIF value, import duty, and port levies from customs entry"
                      : "Edit line items as they appear on the supplier invoice"}
                  </p>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <span className={`text-sm font-medium ${!isImportBill ? "text-purple-700 dark:text-purple-300" : "text-gray-400 dark:text-gray-500"}`}>
                    Standard
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={isImportBill}
                    onClick={() => setIsImportBill(!isImportBill)}
                    title="Toggle import / customs bill"
                    className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 ${isImportBill ? "bg-indigo-600" : "bg-gray-200 dark:bg-gray-600"}`}
                  >
                    <span className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${isImportBill ? "translate-x-5" : "translate-x-0"}`} />
                  </button>
                  <span className={`text-sm font-medium ${isImportBill ? "text-indigo-700 dark:text-indigo-300" : "text-gray-400 dark:text-gray-500"}`}>
                    Import / Customs
                  </span>
                </div>
              </div>

              {hasLegacyPetroleumLines && !isImportBill && (
                <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
                  <p className="font-semibold">
                    Petroleum price basis needs confirmation
                  </p>
                  <p className="mt-1 text-xs">
                    This draft was created before the included/separate price basis was made
                    explicit. Confirm that each petroleum line price follows its selected
                    treatment (included in the price, or excluding separately charged levies)
                    before the bill can be recalculated and finalized.
                  </p>
                  <label className="mt-2 flex items-start gap-2 text-xs font-medium">
                    <input
                      type="checkbox"
                      checked={confirmPetroleumPriceBasis}
                      onChange={(event) => setConfirmPetroleumPriceBasis(event.target.checked)}
                      className="mt-0.5"
                    />
                    I confirm the petroleum line price basis shown above.
                  </label>
                </div>
              )}

              {isImportBill ? (
                /* ── IMPORT BREAKDOWN ─────────────────────────────────── */
                <div className="space-y-6">

                  {/* Import description */}
                  <div>
                    <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                      Goods Description
                    </label>
                    <input
                      type="text"
                      value={importDescription}
                      onChange={(e) => setImportDescription(e.target.value)}
                      className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-4 py-3 focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 dark:bg-gray-700 dark:text-white"
                      placeholder="e.g. Samsung monitors × 20 — Electronics"
                    />
                  </div>

                  {materials.length > 0 && (
                    <div className="bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 rounded-lg p-4">
                      <div className="flex items-center justify-between mb-3">
                        <div>
                          <span className="text-sm font-semibold text-emerald-900 dark:text-emerald-200">
                            Link to service material inventory
                          </span>
                          <p className="text-xs text-emerald-800 dark:text-emerald-300/90 mt-0.5">
                            Posts landed cost to account 1450 and updates stock when the bill is posted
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
                          className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out ${importInventoryEnabled ? "bg-emerald-600" : "bg-gray-200 dark:bg-gray-600"}`}
                        >
                          <span
                            className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${importInventoryEnabled ? "translate-x-5" : "translate-x-0"}`}
                          />
                        </button>
                      </div>
                      {importInventoryEnabled && (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                          <div>
                            <label className="block text-xs font-semibold text-emerald-800 dark:text-emerald-300 mb-1">
                              Material *
                            </label>
                            <select
                              value={importMaterialId}
                              onChange={(e) => {
                                setImportMaterialId(e.target.value)
                                if (e.target.value) setLandedCostAccount("1450")
                              }}
                              className="w-full border border-emerald-300 dark:border-emerald-700 rounded-lg px-3 py-2 text-sm dark:bg-gray-800 dark:text-white focus:ring-2 focus:ring-emerald-500"
                            >
                              <option value="">— select material —</option>
                              {materials.map((m) => (
                                <option key={m.id} value={m.id}>
                                  {m.name}
                                  {m.unit ? ` (${m.unit})` : ""}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label className="block text-xs font-semibold text-emerald-800 dark:text-emerald-300 mb-1">
                              Quantity imported
                            </label>
                            <input
                              type="number"
                              value={importQuantity}
                              onChange={(e) => setImportQuantity(e.target.value)}
                              min="0.001"
                              step="0.001"
                              className="w-full border border-emerald-300 dark:border-emerald-700 rounded-lg px-3 py-2 text-sm dark:bg-gray-800 dark:text-white focus:ring-2 focus:ring-emerald-500"
                              placeholder="1"
                            />
                            <p className="text-xs text-emerald-700 dark:text-emerald-400 mt-1">
                              Unit cost = landed cost ÷ quantity (average cost)
                            </p>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* CIF value + Duty rate */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                    <div>
                      <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                        CIF Value *{" "}
                        <span className="font-normal text-gray-500">(Cost + Insurance + Freight)</span>
                      </label>
                      <div className="relative">
                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 text-sm">{docCurrencyDisplay}</span>
                        <input
                          type="number"
                          value={cifValue}
                          onChange={(e) => setCifValue(e.target.value)}
                          min="0"
                          step="0.01"
                          required={isImportBill}
                          className="w-full border border-gray-300 dark:border-gray-600 rounded-lg pl-10 pr-4 py-3 focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 dark:bg-gray-700 dark:text-white"
                          placeholder="0.00"
                        />
                      </div>
                      <p className="text-xs text-gray-500 mt-1">Customs valuation base (from GRA / ICUMS assessment notice)</p>
                    </div>
                    <div>
                      <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                        Import Duty Rate <span className="font-normal text-gray-500">(ECOWAS CET)</span>
                      </label>
                      <select
                        value={importDutyRate}
                        onChange={(e) => setImportDutyRate(Number(e.target.value))}
                        className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-4 py-3 focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 dark:bg-gray-700 dark:text-white"
                      >
                        <option value={0}>0% — Essential goods (medicine, seeds, agro inputs)</option>
                        <option value={0.05}>5% — Raw materials &amp; capital goods</option>
                        <option value={0.10}>10% — Intermediate goods</option>
                        <option value={0.20}>20% — Consumer goods (most common)</option>
                        <option value={0.35}>35% — Sensitive goods (vehicles, beverages, etc.)</option>
                      </select>
                      <p className="text-xs text-gray-500 mt-1">
                        Duty amount: {docCurrencyDisplay}{dutyAmt.toFixed(2)}
                      </p>
                    </div>
                  </div>

                  {/* Port Levies */}
                  <div>
                    <div className="flex items-center justify-between mb-3">
                      <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-300">Port Levies</h3>
                      <div className="flex items-center gap-2 text-xs text-gray-500">
                        <span className={!importLeviesManual ? "font-medium text-green-600 dark:text-green-400" : ""}>Auto</span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={importLeviesManual}
                          onClick={() => setImportLeviesManual(!importLeviesManual)}
                          className={`relative inline-flex h-5 w-9 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out ${importLeviesManual ? "bg-indigo-500" : "bg-green-500"}`}
                        >
                          <span className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${importLeviesManual ? "translate-x-4" : "translate-x-0"}`} />
                        </button>
                        <span className={importLeviesManual ? "font-medium text-indigo-600 dark:text-indigo-400" : ""}>Manual</span>
                      </div>
                    </div>

                    <div className="bg-indigo-50 dark:bg-indigo-900/20 rounded-lg p-4 space-y-4 border border-indigo-100 dark:border-indigo-800">
                      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                        {/* ECOWAS */}
                        <div>
                          <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-1">ECOWAS Levy (0.5%)</label>
                          {importLeviesManual ? (
                            <input
                              type="number"
                              value={ecowasLevy}
                              onChange={(e) => setEcowasLevy(e.target.value)}
                              min="0" step="0.01"
                              className="w-full border border-gray-300 dark:border-gray-600 rounded px-2 py-1.5 text-sm dark:bg-gray-700 dark:text-white"
                              placeholder="0.00"
                            />
                          ) : (
                            <div className="px-2 py-1.5 text-sm text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded">
                              {docCurrencyDisplay}{ecowasAmt.toFixed(2)}
                            </div>
                          )}
                        </div>
                        {/* AU */}
                        <div>
                          <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-1">AU Levy (0.2%)</label>
                          {importLeviesManual ? (
                            <input
                              type="number"
                              value={auLevy}
                              onChange={(e) => setAuLevy(e.target.value)}
                              min="0" step="0.01"
                              className="w-full border border-gray-300 dark:border-gray-600 rounded px-2 py-1.5 text-sm dark:bg-gray-700 dark:text-white"
                              placeholder="0.00"
                            />
                          ) : (
                            <div className="px-2 py-1.5 text-sm text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded">
                              {docCurrencyDisplay}{auAmt.toFixed(2)}
                            </div>
                          )}
                        </div>
                        {/* EXIM */}
                        <div>
                          <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-1">EXIM Levy (0.75%)</label>
                          {importLeviesManual ? (
                            <input
                              type="number"
                              value={eximLevy}
                              onChange={(e) => setEximLevy(e.target.value)}
                              min="0" step="0.01"
                              className="w-full border border-gray-300 dark:border-gray-600 rounded px-2 py-1.5 text-sm dark:bg-gray-700 dark:text-white"
                              placeholder="0.00"
                            />
                          ) : (
                            <div className="px-2 py-1.5 text-sm text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded">
                              {docCurrencyDisplay}{eximAmt.toFixed(2)}
                            </div>
                          )}
                        </div>
                        {/* SIL */}
                        <div>
                          <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-1">SIL (2% — most imports)</label>
                          {importLeviesManual ? (
                            <input
                              type="number"
                              value={silLevy}
                              onChange={(e) => setSilLevy(e.target.value)}
                              min="0" step="0.01"
                              className="w-full border border-gray-300 dark:border-gray-600 rounded px-2 py-1.5 text-sm dark:bg-gray-700 dark:text-white"
                              placeholder="0.00"
                            />
                          ) : (
                            <div className="px-2 py-1.5 text-sm text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded">
                              {docCurrencyDisplay}{silAmt.toFixed(2)}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-indigo-100 dark:border-indigo-700">
                        {/* Examination fee */}
                        <div>
                          <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-1">Examination Fee (1% — used goods)</label>
                          <input
                            type="number"
                            value={examinationFee}
                            onChange={(e) => { setImportLeviesManual(true); setExaminationFee(e.target.value) }}
                            min="0" step="0.01"
                            className="w-full border border-gray-300 dark:border-gray-600 rounded px-2 py-1.5 text-sm dark:bg-gray-700 dark:text-white"
                            placeholder="0.00"
                          />
                        </div>
                        {/* Clearing agent */}
                        <div>
                          <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-1">Clearing Agent Fee</label>
                          <div className="relative">
                            <span className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-500 text-xs">{docCurrencyDisplay}</span>
                            <input
                              type="number"
                              value={clearingAgentFee}
                              onChange={(e) => setClearingAgentFee(e.target.value)}
                              min="0" step="0.01"
                              className="w-full border border-gray-300 dark:border-gray-600 rounded pl-7 pr-2 py-1.5 text-sm dark:bg-gray-700 dark:text-white"
                              placeholder="0.00"
                            />
                          </div>
                          <p className="text-xs text-gray-500 mt-1">Posted to account 5220 (Clearing &amp; Forwarding)</p>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Landed cost account */}
                  <div>
                    <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                      Post Landed Cost to Account
                    </label>
                    <select
                      value={landedCostAccount}
                      onChange={(e) => setLandedCostAccount(e.target.value)}
                      className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-4 py-3 focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 dark:bg-gray-700 dark:text-white"
                    >
                      <option value="1200">1200 — Inventory (goods going into stock)</option>
                      <option value="1210">1210 — Import Goods &amp; Inventory (in-transit)</option>
                      <option value="5000">5000 — Cost of Goods Sold (COGS)</option>
                      <option value="5200">5200 — General Expenses (direct expense)</option>
                      <option value="5210">5210 — Import Duty &amp; Port Levies (expense)</option>
                    </select>
                    <p className="text-xs text-gray-500 mt-1">
                      Where to debit CIF + duty + port levies ({docCurrencyDisplay}{vatBase.toFixed(2)})
                    </p>
                  </div>

                  {/* Import cost breakdown summary */}
                  <div className="bg-indigo-50 dark:bg-indigo-900/20 rounded-lg p-4 border border-indigo-200 dark:border-indigo-700">
                    <h4 className="text-sm font-semibold text-indigo-900 dark:text-indigo-200 mb-3">📦 Landed Cost Summary</h4>
                    <div className="space-y-1.5 text-sm">
                      <div className="flex justify-between text-indigo-700 dark:text-indigo-300">
                        <span>CIF Value:</span>
                        <span className="font-medium">{docCurrencyDisplay}{cifNum.toFixed(2)}</span>
                      </div>
                      <div className="flex justify-between text-indigo-700 dark:text-indigo-300">
                        <span>Import Duty ({(importDutyRate * 100).toFixed(0)}%):</span>
                        <span className="font-medium">{docCurrencyDisplay}{dutyAmt.toFixed(2)}</span>
                      </div>
                      <div className="flex justify-between text-indigo-500 dark:text-indigo-400 text-xs pl-2">
                        <span>ECOWAS Levy (0.5%):</span>
                        <span>{docCurrencyDisplay}{ecowasAmt.toFixed(2)}</span>
                      </div>
                      <div className="flex justify-between text-indigo-500 dark:text-indigo-400 text-xs pl-2">
                        <span>AU Levy (0.2%):</span>
                        <span>{docCurrencyDisplay}{auAmt.toFixed(2)}</span>
                      </div>
                      <div className="flex justify-between text-indigo-500 dark:text-indigo-400 text-xs pl-2">
                        <span>EXIM Levy (0.75%):</span>
                        <span>{docCurrencyDisplay}{eximAmt.toFixed(2)}</span>
                      </div>
                      <div className="flex justify-between text-indigo-500 dark:text-indigo-400 text-xs pl-2">
                        <span>SIL (2%):</span>
                        <span>{docCurrencyDisplay}{silAmt.toFixed(2)}</span>
                      </div>
                      {examAmt > 0 && (
                        <div className="flex justify-between text-indigo-500 dark:text-indigo-400 text-xs pl-2">
                          <span>Examination Fee (1%):</span>
                          <span>{docCurrencyDisplay}{examAmt.toFixed(2)}</span>
                        </div>
                      )}
                      <div className="flex justify-between font-bold text-indigo-900 dark:text-indigo-100 pt-2 border-t border-indigo-200 dark:border-indigo-600">
                        <span>VAT Base (CIF + Duty + Levies):</span>
                        <span>{docCurrencyDisplay}{vatBase.toFixed(2)}</span>
                      </div>
                      {clearingAmt > 0 && (
                        <div className="flex justify-between text-gray-600 dark:text-gray-400 text-xs pt-1">
                          <span>Clearing Agent Fee (separate — 5220):</span>
                          <span>{docCurrencyDisplay}{clearingAmt.toFixed(2)}</span>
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
                      className="bg-purple-600 text-white px-4 py-2 rounded-lg hover:bg-purple-700 font-medium text-sm transition-colors flex items-center gap-2"
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                      </svg>
                      Add Item
                    </button>
                  </div>

                  <div className="space-y-4">
                    {items.map((item) => (
                      <div
                        key={item.id}
                        className={`p-4 border rounded-lg ${
                          item.material_id
                            ? "border-emerald-300 dark:border-emerald-700 bg-emerald-50/50 dark:bg-emerald-950/20"
                            : "border-gray-200 dark:border-gray-700"
                        }`}
                      >
                        <div className="grid grid-cols-12 gap-4">
                        <div className="col-span-12 md:col-span-5">
                          <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-1">Description</label>
                          <input
                            type="text"
                            value={item.description}
                            onChange={(e) => updateItem(item.id, "description", e.target.value)}
                            className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-purple-500 focus:border-purple-500 dark:bg-gray-700 dark:text-white"
                            required
                          />
                        </div>
                        <div className="col-span-4 md:col-span-2">
                          <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-1">Qty</label>
                          <input
                            type="number"
                            value={item.qty}
                            onChange={(e) => updateItem(item.id, "qty", Number(e.target.value) || 0)}
                            min="0"
                            step="0.01"
                            className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-purple-500 focus:border-purple-500 dark:bg-gray-700 dark:text-white"
                            required
                          />
                        </div>
                        <div className="col-span-4 md:col-span-2">
                          <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-1">Unit Price</label>
                          <input
                            type="number"
                            value={item.unit_price}
                            onChange={(e) => updateItem(item.id, "unit_price", Number(e.target.value) || 0)}
                            min="0"
                            step="0.01"
                            className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-purple-500 focus:border-purple-500 dark:bg-gray-700 dark:text-white"
                            required
                          />
                        </div>
                        <div className="col-span-4 md:col-span-2">
                          <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-1">Discount</label>
                          <div className="flex items-center gap-2">
                            <select
                              value={item.discount_type}
                              onChange={(e) => updateItem(item.id, "discount_type", e.target.value as any)}
                              className="w-20 border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 text-sm focus:ring-2 focus:ring-purple-500 focus:border-purple-500 dark:bg-gray-700 dark:text-white"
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
                              className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-purple-500 focus:border-purple-500 dark:bg-gray-700 dark:text-white text-right tabular-nums"
                            />
                          </div>
                        </div>
                        <div className="col-span-12 md:col-span-1 flex items-end">
                          <button
                            type="button"
                            onClick={() => removeItem(item.id)}
                            className="text-red-600 dark:text-red-400 hover:text-red-800 dark:hover:text-red-300 p-2"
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
                            currencySymbol={docCurrencyDisplay}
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
                          <label className="mt-2 flex items-start gap-2 text-xs text-gray-700 dark:text-gray-300">
                            <input
                              type="checkbox"
                              className="mt-0.5 h-4 w-4 rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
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
                        {materials.length > 0 && !item.petroleum_product_id && (
                          <div className="mt-3 pt-3 border-t border-gray-200 dark:border-gray-600">
                            {item.material_id ? (
                              <div className="flex flex-wrap items-center gap-3">
                                <span className="text-xs font-semibold text-emerald-800 dark:text-emerald-300">
                                  Post to inventory:
                                </span>
                                <select
                                  value={item.material_id}
                                  onChange={(e) =>
                                    updateItem(item.id, "material_id", e.target.value || null)
                                  }
                                  className="text-xs border border-emerald-300 dark:border-emerald-700 rounded-lg px-2 py-1.5 dark:bg-gray-800 dark:text-white focus:ring-2 focus:ring-emerald-500"
                                >
                                  <option value="">— remove —</option>
                                  {materials.map((m) => (
                                    <option key={m.id} value={m.id}>
                                      {m.name}
                                      {m.unit ? ` (${m.unit})` : ""}
                                    </option>
                                  ))}
                                </select>
                                <span className="text-xs text-emerald-700 dark:text-emerald-400">
                                  Dr 1450 · stock updated when bill is posted
                                </span>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() =>
                                  updateItem(
                                    item.id,
                                    "material_id",
                                    materials[0]?.id ?? null
                                  )
                                }
                                className="text-xs text-emerald-700 dark:text-emerald-400 hover:text-emerald-900 dark:hover:text-emerald-300 flex items-center gap-1"
                              >
                                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                                </svg>
                                Post to inventory (service materials)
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
              <div className="mt-6 pt-6 border-t border-gray-200 dark:border-gray-700">
                <div className="flex items-center justify-between">
                  <div className="flex-1">
                    <label className="text-sm font-medium text-gray-900 dark:text-gray-100">
                      Apply Ghana Taxes
                    </label>
                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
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
                    className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 ${applyTaxes ? "bg-blue-600" : "bg-gray-200 dark:bg-gray-600"}`}
                  >
                    <span className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${applyTaxes ? "translate-x-5" : "translate-x-0"}`} />
                  </button>
                </div>
              </div>

              {/* Totals Preview */}
              <div className="mt-6 pt-6 border-t-2 border-gray-300 dark:border-gray-600">
                <div className="flex justify-end">
                  <div className="w-80 space-y-3 bg-gradient-to-br from-purple-50 to-pink-50 dark:from-purple-900/20 dark:to-pink-900/20 rounded-lg p-5 border border-purple-200 dark:border-purple-700">
                    {isImportBill ? (
                      /* Import totals */
                      <>
                        <div className="flex justify-between items-center text-sm">
                          <span className="text-purple-800 dark:text-purple-300">VAT Base (landed cost):</span>
                          <span className="font-medium text-purple-900 dark:text-purple-200">{docCurrencyDisplay}{vatBase.toFixed(2)}</span>
                        </div>
                        {applyTaxes && isGhana && (
                          <div className="space-y-1 pt-2 border-t border-purple-200 dark:border-purple-500">
                            <div className="flex justify-between items-center text-sm">
                              <span className="text-purple-800 dark:text-purple-400">NHIL (2.5%):</span>
                              <span className="text-purple-900 dark:text-purple-300">{docCurrencyDisplay}{Number(importTaxResult.nhil ?? 0).toFixed(2)}</span>
                            </div>
                            <div className="flex justify-between items-center text-sm">
                              <span className="text-purple-800 dark:text-purple-400">GETFund (2.5%):</span>
                              <span className="text-purple-900 dark:text-purple-300">{docCurrencyDisplay}{Number(importTaxResult.getfund ?? 0).toFixed(2)}</span>
                            </div>
                            <div className="flex justify-between items-center text-sm">
                              <span className="text-purple-800 dark:text-purple-400">VAT (15%):</span>
                              <span className="text-purple-900 dark:text-purple-300">{docCurrencyDisplay}{Number(importTaxResult.vat ?? 0).toFixed(2)}</span>
                            </div>
                            <div className="flex justify-between items-center pt-2 border-t border-purple-200 dark:border-purple-500">
                              <span className="text-purple-900 dark:text-purple-300 font-medium">Total Tax:</span>
                              <span className="font-semibold text-purple-900 dark:text-purple-300">{docCurrencyDisplay}{Number(importTaxResult.totalTax ?? 0).toFixed(2)}</span>
                            </div>
                          </div>
                        )}
                        {clearingAmt > 0 && (
                          <div className="flex justify-between items-center text-sm text-gray-600 dark:text-gray-400">
                            <span>Clearing Agent Fee:</span>
                            <span>{docCurrencyDisplay}{clearingAmt.toFixed(2)}</span>
                          </div>
                        )}
                        <div className="flex justify-between items-center pt-3 border-t-2 border-purple-300 dark:border-purple-500">
                          <span className="text-purple-900 dark:text-purple-300 font-bold text-lg">Total:</span>
                          <span className="font-bold text-purple-600 dark:text-purple-400 text-xl">{docCurrencyDisplay}{importGrandTotal.toFixed(2)}</span>
                        </div>
                        {isDocForeign && approxHomeGrand != null && (
                          <p className="text-xs text-gray-500 dark:text-gray-400 mt-1 text-right">
                            ≈ {homeCurrencyDisplay}
                            {approxHomeGrand.toFixed(2)} in home currency
                            {fxRateNum > 0 && (
                              <span> (rate {fxRateNum.toFixed(4)})</span>
                            )}
                          </p>
                        )}
                      </>
                    ) : (
                      /* Standard totals */
                      <>
                        <div className="flex justify-between items-center">
                          <span className="text-purple-900 dark:text-purple-300 font-medium">
                            {applyTaxes ? "Subtotal (before tax):" : "Subtotal:"}
                          </span>
                          <span className="font-semibold text-purple-900 dark:text-purple-300 text-lg">{docCurrencyDisplay}{Number(taxResult.subtotalBeforeTax ?? 0).toFixed(2)}</span>
                        </div>
                        {totalDiscount > 0 && (
                          <div className="flex justify-between items-center text-sm text-purple-800 dark:text-purple-400">
                            <span>Discounts</span>
                            <span className="font-medium text-rose-600">−{docCurrencyDisplay}{totalDiscount.toFixed(2)}</span>
                          </div>
                        )}
                        {applyTaxes && isGhana && (
                          <>
                            <div className="space-y-1 pt-2 border-t border-purple-200 dark:border-purple-500">
                              <div className="flex justify-between items-center text-sm">
                                <span className="text-purple-800 dark:text-purple-400">NHIL (2.5%):</span>
                                <span className="text-purple-900 dark:text-purple-300">{docCurrencyDisplay}{Number(taxResult.nhil ?? 0).toFixed(2)}</span>
                              </div>
                              <div className="flex justify-between items-center text-sm">
                                <span className="text-purple-800 dark:text-purple-400">GETFund (2.5%):</span>
                                <span className="text-purple-900 dark:text-purple-300">{docCurrencyDisplay}{Number(taxResult.getfund ?? 0).toFixed(2)}</span>
                              </div>
                              <div className="flex justify-between items-center text-sm">
                                <span className="text-purple-800 dark:text-purple-400">VAT (15%):</span>
                                <span className="text-purple-900 dark:text-purple-300">{docCurrencyDisplay}{Number(taxResult.vat ?? 0).toFixed(2)}</span>
                              </div>
                            </div>
                            <div className="flex justify-between items-center pt-2 border-t border-purple-200 dark:border-purple-500">
                              <span className="text-purple-900 dark:text-purple-300 font-medium">Total Tax:</span>
                              <span className="font-semibold text-purple-900 dark:text-purple-300">{docCurrencyDisplay}{Number(taxResult.totalTax ?? 0).toFixed(2)}</span>
                            </div>
                          </>
                        )}
                        {applyTaxes && !isGhana && (
                          <div className="space-y-1 pt-2 border-t border-purple-200 dark:border-purple-500">
                            <div className="flex justify-between items-center text-sm">
                              <span className="text-purple-800 dark:text-purple-400">VAT:</span>
                              <span className="text-purple-900 dark:text-purple-300">{docCurrencyDisplay}{Number(taxResult.vat ?? 0).toFixed(2)}</span>
                            </div>
                            <div className="flex justify-between items-center pt-2 border-t border-purple-200 dark:border-purple-500">
                              <span className="text-purple-900 dark:text-purple-300 font-medium">Total Tax:</span>
                              <span className="font-semibold text-purple-900 dark:text-purple-300">{docCurrencyDisplay}{Number(taxResult.totalTax ?? 0).toFixed(2)}</span>
                            </div>
                          </div>
                        )}
                        <div className="flex justify-between items-center pt-3 border-t-2 border-purple-300 dark:border-purple-500">
                          <span className="text-purple-900 dark:text-purple-300 font-bold text-lg">Total:</span>
                          <span className="font-bold text-purple-600 dark:text-purple-400 text-xl">{docCurrencyDisplay}{Number(taxResult.grandTotal ?? 0).toFixed(2)}</span>
                        </div>
                        {isDocForeign && approxHomeGrand != null && (
                          <p className="text-xs text-gray-500 dark:text-gray-400 mt-1 text-right">
                            ≈ {homeCurrencyDisplay}
                            {approxHomeGrand.toFixed(2)} in home currency
                            {fxRateNum > 0 && (
                              <span> (rate {fxRateNum.toFixed(4)})</span>
                            )}
                          </p>
                        )}
                      </>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* ── Status ────────────────────────────────────────────────────── */}
            <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-lg p-6 border border-gray-100 dark:border-gray-700">
              <h2 className="text-xl font-bold text-gray-900 dark:text-white mb-4">Status</h2>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value)}
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-4 py-3 focus:ring-2 focus:ring-purple-500 focus:border-purple-500 dark:bg-gray-700 dark:text-white"
              >
                <option value="draft">Draft</option>
                <option value="open">Open</option>
                <option value="partially_paid">Partially Paid</option>
                <option value="paid">Paid</option>
                <option value="overdue">Overdue</option>
              </select>
            </div>

            <div className="flex gap-4 pt-4">
              <button
                type="button"
                onClick={() => router.back()}
                className="flex-1 bg-white dark:bg-gray-700 border-2 border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 px-6 py-3 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-600 font-medium transition-all"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="flex-1 bg-gradient-to-r from-purple-600 to-pink-600 text-white px-6 py-3 rounded-lg hover:from-purple-700 hover:to-pink-700 disabled:opacity-50 font-medium shadow-lg transition-all flex items-center justify-center gap-2"
              >
                {saving ? (
                  <>
                    <svg className="animate-spin h-5 w-5" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                    </svg>
                    Saving...
                  </>
                ) : (
                  "Update Bill"
                )}
              </button>
            </div>
          </form>
        </div>
      </div>
  )
}
