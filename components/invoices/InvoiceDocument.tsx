"use client"

/**
 * Shared invoice document layout — matches the create invoice page design.
 * Used by the public invoice page (and can be used by preview when fed the same data).
 * Design tokens: slate palette, StatusBadge, same typography and spacing as app/invoices/new.
 */

import BusinessLogoDisplay from "@/components/BusinessLogoDisplay"
import { StatusBadge } from "@/components/ui/StatusBadge"
import { formatMoney } from "@/lib/money"
import { formatWHTRate } from "@/lib/wht"
import { getGhanaLegacyView, sumTaxLines } from "@/lib/taxes/readTaxLines"
import {
  showTenantBankPaymentCard,
  showTenantMomoPaymentCard,
} from "@/lib/invoices/invoicePaymentDetailsDisplay"

function formatInvoiceNumberForHeader(num: string): string {
  const s = (num || "").trim()
  return s.startsWith("#") ? s.slice(1).trim() : s
}

export type InvoiceDocumentInvoice = {
  id: string
  invoice_number: string
  issue_date: string
  due_date: string | null
  payment_terms: string | null
  notes: string | null
  footer_message: string | null
  currency_code: string
  currency_symbol: string
  subtotal: number
  total_tax?: number | null
  total: number
  status: string
  apply_taxes: boolean
  tax_lines?: unknown
  nhil?: number
  getfund?: number
  vat?: number
  /** Matches invoice PDF / buildInvoicePreviewHtml (FinancialDocument totals). */
  wht_receivable_applicable?: boolean | null
  wht_receivable_rate?: number | null
  wht_receivable_amount?: number | null
  customers: {
    name: string
    email: string | null
    phone: string | null
    address: string | null
  } | null
}

export type InvoiceDocumentBusiness = {
  legal_name: string | null
  trading_name: string | null
  address_street?: string | null
  address_city?: string | null
  address_region?: string | null
  address_country?: string | null
  address?: string | null
  phone: string | null
  email: string | null
  website: string | null
  tin: string | null
  logo_url: string | null
}

export type InvoiceDocumentItem = {
  description?: string | null
  qty?: number | null
  unit_price?: number | null
  discount_amount?: number | null
  line_subtotal?: number | null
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
}

export type InvoiceDocumentSettings = {
  show_tax_breakdown?: boolean
  show_business_tin?: boolean
  bank_name?: string | null
  /** Invoice client-facing only — shown when set. */
  bank_branch?: string | null
  bank_swift?: string | null
  bank_iban?: string | null
  bank_account_name?: string | null
  bank_account_number?: string | null
  momo_provider?: string | null
  momo_name?: string | null
  momo_number?: string | null
}

export type InvoiceDocumentProps = {
  invoice: InvoiceDocumentInvoice
  business: InvoiceDocumentBusiness | null
  items: InvoiceDocumentItem[]
  settings?: InvoiceDocumentSettings | null
  /** Optional class for the root container (e.g. print overrides) */
  className?: string
  /**
   * Override the status shown in the badge.
   * Use this on client-facing pages to show a friendlier label
   * (e.g. "payment_pending" instead of the internal "sent").
   */
  displayStatus?: string
  /** Sentence-case label for the badge (colour still follows `displayStatus ?? invoice.status`). */
  statusBadgeLabel?: string
  /** Highlights balance due near payment details (customer-facing links / print). */
  balanceDueHighlight?: {
    balanceDue: number
    currencyCode: string
    dueDate: string | null
  }
  /** Anchor for in-page navigation (e.g. public toolbar "View invoice"). */
  documentDomId?: string
  /**
   * Brand colour from invoice settings — renders a top accent strip.
   * Defaults to slate-900 (#0f172a).
   */
  brandColor?: string
}

function formatDate(dateString: string) {
  return new Date(dateString).toLocaleDateString("en-GB", {
    year: "numeric",
    month: "short",
    day: "numeric",
  })
}

export function InvoiceDocument({
  invoice,
  business,
  items,
  settings,
  className = "",
  displayStatus,
  statusBadgeLabel,
  balanceDueHighlight,
  documentDomId,
  brandColor = "#0f172a",
}: InvoiceDocumentProps) {
  const businessName = business?.trading_name || business?.legal_name || "Business"
  const businessAddress =
    business?.address ||
    [business?.address_street, business?.address_city, business?.address_region, business?.address_country]
      .filter(Boolean)
      .join(", ")

  const legacyTaxAmounts = invoice.tax_lines
    ? getGhanaLegacyView(invoice.tax_lines as any)
    : {
        nhil: invoice.nhil ?? 0,
        getfund: invoice.getfund ?? 0,
        vat: invoice.vat ?? 0,
      }
  const totalTax =
    invoice.total_tax ?? (invoice.tax_lines ? sumTaxLines(invoice.tax_lines as any) : 0)
  const showTaxBreakdown =
    invoice.apply_taxes && (settings?.show_tax_breakdown !== false) && totalTax > 0

  const lineItemsGross = items.reduce(
    (s, item) => s + Number(item.qty ?? 0) * Number(item.unit_price ?? 0),
    0
  )
  const lineItemsDiscountTotal = items.reduce(
    (s, item) => s + Number(item.discount_amount ?? 0),
    0
  )
  const showLineDiscountSummary = lineItemsDiscountTotal > 0.005

  const hasBank = showTenantBankPaymentCard(settings)
  const hasMomo = showTenantMomoPaymentCard(settings)
  const hasPaymentMethodCards = hasBank || hasMomo

  // WHT on customer invoices — same rule as lib/invoices/buildInvoicePreviewHtml → FinancialDocument
  const whtApplicable = Boolean(invoice.wht_receivable_applicable)
  const whtRate = Number(invoice.wht_receivable_rate || 0)
  const whtAmount = Number(invoice.wht_receivable_amount || 0)
  const invoiceTotal = Number(invoice.total ?? 0)
  const showWhtSummary = whtApplicable && whtAmount > 0
  const netPayable = showWhtSummary ? Math.round((invoiceTotal - whtAmount) * 100) / 100 : invoiceTotal
  const whtLineLabel =
    whtRate > 0
      ? `Less WHT (${formatWHTRate(whtRate)} withheld by customer)`
      : "Less WHT (withheld by customer)"

  const showBalanceStrip =
    balanceDueHighlight &&
    balanceDueHighlight.balanceDue > 0.005 &&
    invoice.status !== "paid"

  return (
    <div
      id={documentDomId}
      className={`bg-white rounded-lg shadow-sm border border-slate-200 overflow-hidden ${className}`}
    >
      {/* Brand accent strip */}
      <div className="h-1.5 w-full" style={{ backgroundColor: brandColor }} />

      {/* Header: logo + business info (left) | invoice number + status (right) */}
      <div className="px-6 pt-5 pb-4 border-b border-slate-200">
        <div className="flex flex-col md:flex-row justify-between items-start gap-4">
          <div className="flex min-w-0 flex-1 flex-col gap-3 md:flex-row md:items-start md:gap-3">
            <BusinessLogoDisplay
              logoUrl={business?.logo_url}
              businessName={businessName}
              size="lg"
              rounded="lg"
              variant="publicDocument"
              brandingResolved
            />
            <div className="min-w-0 flex-1">
              <h1 className="text-xl font-bold text-slate-900 tracking-tight leading-tight">{businessName}</h1>
              {businessAddress && (
                <p className="text-xs text-slate-500 mt-0.5">{businessAddress}</p>
              )}
              <div className="mt-1 space-y-0.5 text-xs text-slate-400">
                {business?.phone && <p>T: {business.phone}</p>}
                {business?.email && <p>E: {business.email}</p>}
                {business?.website && (
                  <a href={business.website} target="_blank" rel="noopener noreferrer" className="text-blue-500 hover:underline">
                    {business.website}
                  </a>
                )}
                {settings?.show_business_tin && business?.tin && <p>TIN: {business.tin}</p>}
              </div>
            </div>
          </div>
          <div className="flex flex-col items-end text-right shrink-0 md:min-w-[200px] space-y-0">
            <p className="text-[13px] font-semibold text-slate-900 leading-snug tracking-tight">Invoice</p>
            <p className="text-[15px] font-medium text-slate-600 tabular-nums leading-snug mt-1">
              {formatInvoiceNumberForHeader(invoice.invoice_number)}
            </p>
            <div className="mt-3 space-y-1 text-xs text-slate-600 leading-relaxed">
              <p>Invoice Date: {formatDate(invoice.issue_date)}</p>
              {invoice.due_date ? <p>Due Date: {formatDate(invoice.due_date)}</p> : null}
            </div>
            <div className="mt-2.5">
              <StatusBadge status={displayStatus ?? invoice.status} label={statusBadgeLabel} />
            </div>
          </div>
        </div>
      </div>

      {/* Bill to */}
      <div className="px-6 py-4 border-b border-slate-200">
        <label className="block text-xs font-bold text-slate-400 uppercase tracking-wider mb-1.5">Bill To</label>
        <p className="text-sm font-semibold text-slate-900">{invoice.customers?.name || "—"}</p>
        {invoice.customers?.address && <p className="text-xs text-slate-500 mt-0.5">{invoice.customers.address}</p>}
        {invoice.customers?.email && <p className="text-xs text-slate-500">{invoice.customers.email}</p>}
        {invoice.customers?.phone && <p className="text-xs text-slate-500">{invoice.customers.phone}</p>}
      </div>

      {/* Line items table — tighter rows */}
      <div className="border-b border-slate-200">
        <table className="w-full text-xs text-left">
          <thead className="bg-slate-50 text-slate-400 uppercase border-b border-slate-200">
            <tr>
              <th className="px-6 py-2.5 font-semibold w-[42%] tracking-wide">Item Description</th>
              <th className="px-4 py-2.5 font-semibold text-center w-14 tracking-wide">Qty</th>
              <th className="px-4 py-2.5 font-semibold text-right w-24 tracking-wide">Price</th>
              <th className="px-4 py-2.5 font-semibold text-right w-24 tracking-wide">Discount</th>
              <th className="px-6 py-2.5 font-semibold text-right w-24 tracking-wide">Total</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {items.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-6 py-6 text-center text-slate-400 italic text-sm">
                  No line items
                </td>
              </tr>
            ) : (
              items.map((item, index) => (
                <tr key={index} className="hover:bg-slate-50/50">
                  <td className="px-6 py-2.5 text-slate-900 text-sm">{item.description || "—"}</td>
                  <td className="px-4 py-2.5 text-center text-slate-600 tabular-nums">{Number(item.qty ?? 0)}</td>
                  <td className="px-4 py-2.5 text-right text-slate-600 tabular-nums">
                    {formatMoney(Number(item.unit_price ?? 0), invoice.currency_code)}
                  </td>
                  <td className="px-4 py-2.5 text-right text-slate-600 tabular-nums">
                    {Number(item.discount_amount) > 0
                      ? formatMoney(Number(item.discount_amount), invoice.currency_code)
                      : "—"}
                  </td>
                  <td className="px-6 py-2.5 text-right font-medium text-slate-900 tabular-nums">
                    {formatMoney(
                      item.line_subtotal != null
                        ? Number(item.line_subtotal)
                        : Number(item.qty ?? 0) * Number(item.unit_price ?? 0) -
                            Number(item.discount_amount ?? 0),
                      invoice.currency_code
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {items.some((item) => item.petroleum_product_id) && (
        <div className="mx-6 my-4 rounded-lg border border-blue-100 bg-blue-50/40 p-4">
          <h4 className="text-[11px] font-bold uppercase tracking-wider text-blue-700">
            Petroleum levies included in fuel price
          </h4>
          <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
            These statutory levies are already included in the fuel selling price and are
            disclosed for information only. They are not added to the invoice total.
          </p>
          <div className="mt-3 space-y-3">
            {items
              .filter((item) => item.petroleum_product_id)
              .map((item, index) => (
                <div key={`petroleum-${index}`}>
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-semibold text-slate-800">
                      {item.petroleum_product_code || "Petroleum"}
                    </span>
                    <span className="text-slate-500">
                      {item.petroleum_quantity ?? item.qty ?? 0}{" "}
                      {item.petroleum_unit ?? ""}
                    </span>
                    <span className="rounded-full border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700">
                      Included
                    </span>
                  </div>
                  {Array.isArray(item.petroleum_levies) &&
                  item.petroleum_levies.length > 0 ? (
                    <table className="mt-1 w-full text-[11px]">
                      <thead>
                        <tr className="text-left text-slate-500">
                          <th className="py-0.5 pr-2 font-medium">Levy</th>
                          <th className="py-0.5 pr-2 text-right font-medium">Rate</th>
                          <th className="py-0.5 text-right font-medium">Amount</th>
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
                              className="border-t border-blue-100"
                            >
                              <td className="py-0.5 pr-2 text-slate-700">
                                {levy.component_name || levy.component_code}
                              </td>
                              <td className="py-0.5 pr-2 text-right tabular-nums text-slate-600">
                                {rate}
                              </td>
                              <td className="py-0.5 text-right tabular-nums text-slate-700">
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
                    <p className="mt-1 text-[11px] text-slate-500">
                      No levy component applies under the approved configuration.
                    </p>
                  )}
                </div>
              ))}
          </div>
        </div>
      )}

      {/* Totals — right-aligned (gross + discount match staff view / PDF template) */}
      <div className="px-6 py-5 flex justify-end border-b border-slate-100">
        <div className="w-64 space-y-2.5">
          {showLineDiscountSummary && (
            <>
              <div className="flex justify-between items-center text-sm text-slate-500">
                <span>Gross amount</span>
                <span className="font-medium text-slate-700 tabular-nums">
                  {formatMoney(lineItemsGross, invoice.currency_code)}
                </span>
              </div>
              <div className="flex justify-between items-center text-sm text-slate-500">
                <span>Discount</span>
                <span className="font-medium text-rose-600 tabular-nums">
                  −{formatMoney(lineItemsDiscountTotal, invoice.currency_code)}
                </span>
              </div>
            </>
          )}
          {(!showLineDiscountSummary || showTaxBreakdown) && (
            <div className="flex justify-between items-center text-sm text-slate-500">
              <span>{showLineDiscountSummary && showTaxBreakdown ? "Subtotal (excl. tax)" : "Subtotal"}</span>
              <span className="font-medium text-slate-700 tabular-nums">
                {formatMoney(Number(invoice.subtotal ?? 0), invoice.currency_code)}
              </span>
            </div>
          )}
          {showTaxBreakdown && (
            <>
              {legacyTaxAmounts.nhil > 0 && (
                <div className="flex justify-between items-center text-xs text-slate-400">
                  <span>NHIL (2.5%)</span>
                  <span>{formatMoney(legacyTaxAmounts.nhil, invoice.currency_code)}</span>
                </div>
              )}
              {legacyTaxAmounts.getfund > 0 && (
                <div className="flex justify-between items-center text-xs text-slate-400">
                  <span>GETFund (2.5%)</span>
                  <span>{formatMoney(legacyTaxAmounts.getfund, invoice.currency_code)}</span>
                </div>
              )}
              {legacyTaxAmounts.vat > 0 && (
                <div className="flex justify-between items-center text-xs text-slate-400">
                  <span>VAT (15%)</span>
                  <span>{formatMoney(legacyTaxAmounts.vat, invoice.currency_code)}</span>
                </div>
              )}
              <div className="flex justify-between items-center text-sm pt-2 border-t border-slate-100">
                <span className="text-slate-500">Total Tax</span>
                <span className="font-medium text-slate-700">{formatMoney(totalTax, invoice.currency_code)}</span>
              </div>
            </>
          )}
          {showWhtSummary ? (
            <>
              <div className="flex justify-between items-center pt-2.5 border-t-2 border-slate-800">
                <span className="text-base font-bold text-slate-900">Total</span>
                <span className="text-xl font-bold text-slate-900 tabular-nums">
                  {formatMoney(invoiceTotal, invoice.currency_code)}
                </span>
              </div>
              <div className="flex justify-between items-center text-sm text-amber-900">
                <span>{whtLineLabel}</span>
                <span className="font-medium tabular-nums">({formatMoney(whtAmount, invoice.currency_code)})</span>
              </div>
              <div className="flex justify-between items-center pt-2 border-t-2 border-blue-900/80 text-blue-950">
                <span className="text-base font-bold">Net payable to us</span>
                <span className="text-lg font-bold tabular-nums">{formatMoney(netPayable, invoice.currency_code)}</span>
              </div>
            </>
          ) : (
            <div className="flex justify-between items-center pt-2.5 border-t-2 border-slate-800">
              <span className="text-base font-bold text-slate-900">Total</span>
              <span className="text-xl font-bold text-slate-900 tabular-nums">
                {formatMoney(Number(invoice.total ?? 0), invoice.currency_code)}
              </span>
            </div>
          )}
        </div>
      </div>

      {showBalanceStrip && balanceDueHighlight && (
        <div className="px-6 py-3.5 border-b border-slate-100 bg-slate-50/90">
          <p className="text-[11px] font-bold text-slate-500 uppercase tracking-wider mb-1">Balance due</p>
          <p className="text-lg font-bold text-slate-900 tabular-nums">
            {formatMoney(balanceDueHighlight.balanceDue, balanceDueHighlight.currencyCode)}
          </p>
          {balanceDueHighlight.dueDate ? (
            <p className="text-xs text-slate-600 mt-1">Due {formatDate(balanceDueHighlight.dueDate)}</p>
          ) : null}
        </div>
      )}

      {/* Notes — above payment instructions (matches PDF order) */}
      {invoice.notes?.trim() && (
        <div className="px-6 py-3 border-b border-slate-100">
          <h3 className="text-xs font-bold text-slate-400 uppercase tracking-widest mb-1.5">Notes</h3>
          <p className="text-xs text-slate-600 whitespace-pre-wrap leading-relaxed">{invoice.notes}</p>
        </div>
      )}

      {/* Payment method cards — gated by account number or IBAN (bank) / MoMo number */}
      {hasPaymentMethodCards && (
        <div className="px-6 py-4 border-b border-slate-100 bg-slate-50/50">
          <h3 className="text-sm font-semibold text-slate-900 mb-1">Payment details</h3>
          <p className="text-xs text-slate-600 mb-3">Please use the payment details below when making payment.</p>
          <div className={`grid gap-4 ${hasBank && hasMomo ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-1 max-w-md"}`}>
            {hasBank && (
              <div className="bg-white rounded-xl p-4 border border-slate-200 shadow-sm">
                <div className="flex items-center gap-2 mb-3">
                  <div className="w-7 h-7 rounded-lg bg-blue-50 flex items-center justify-center shrink-0">
                    <svg className="w-3.5 h-3.5 text-blue-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 14v3m4-3v3m4-3v3M3 21h18M3 10h18M3 7l9-4 9 4M4 10h16v11H4V10z" />
                    </svg>
                  </div>
                  <span className="text-xs font-bold text-slate-600 uppercase tracking-wide">Bank transfer</span>
                </div>
                <div className="space-y-1.5 text-sm">
                  {settings?.bank_name && (
                    <p className="font-semibold text-slate-800">{settings.bank_name}</p>
                  )}
                  {settings?.bank_account_name && (
                    <p className="text-slate-500 text-xs">
                      Account name: <span className="text-slate-700 font-medium">{settings.bank_account_name}</span>
                    </p>
                  )}
                  {settings?.bank_account_number?.trim() && (
                    <>
                      <p className="text-slate-500 text-xs">Account number</p>
                      <p className="font-mono text-slate-900 bg-slate-50 border border-slate-200 rounded-lg px-3 py-1.5 inline-block text-sm tracking-widest font-bold">
                        {settings.bank_account_number}
                      </p>
                    </>
                  )}
                  {settings?.bank_branch?.trim() && (
                    <p className="text-slate-500 text-xs">
                      Branch: <span className="text-slate-700 font-medium">{settings.bank_branch.trim()}</span>
                    </p>
                  )}
                  {settings?.bank_swift?.trim() && (
                    <p className="text-slate-500 text-xs">
                      SWIFT / BIC:{" "}
                      <span className="text-slate-700 font-medium font-mono tracking-wide">{settings.bank_swift.trim()}</span>
                    </p>
                  )}
                  {settings?.bank_iban?.trim() && (
                    <p className="text-slate-500 text-xs">
                      IBAN:{" "}
                      <span className="text-slate-700 font-medium font-mono tracking-wide break-all">{settings.bank_iban.trim()}</span>
                    </p>
                  )}
                </div>
              </div>
            )}
            {hasMomo && (
              <div className="bg-white rounded-xl p-4 border border-slate-200 shadow-sm">
                <div className="flex items-center gap-2 mb-3">
                  <div className="w-7 h-7 rounded-lg bg-amber-50 flex items-center justify-center shrink-0">
                    <svg className="w-3.5 h-3.5 text-amber-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 18h.01M8 21h8a2 2 0 002-2V5a2 2 0 00-2-2H8a2 2 0 00-2 2v14a2 2 0 002 2z" />
                    </svg>
                  </div>
                  <span className="text-xs font-bold text-slate-600 uppercase tracking-wide">Mobile money</span>
                </div>
                <div className="space-y-1 text-sm">
                  <p className="font-semibold text-slate-800">
                    {settings?.momo_provider?.trim() ? settings.momo_provider.trim() : "Mobile money"}
                  </p>
                  {settings?.momo_name && (
                    <p className="text-slate-500 text-xs">
                      Account name: <span className="text-slate-700 font-medium">{settings.momo_name}</span>
                    </p>
                  )}
                  <p className="text-slate-500 text-xs">Number</p>
                  <p className="font-mono text-slate-900 bg-slate-50 border border-slate-200 rounded-lg px-3 py-1.5 inline-block text-sm tracking-widest font-bold">
                    {settings?.momo_number}
                  </p>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {invoice.payment_terms?.trim() && (
        <div className="px-6 py-3 border-b border-slate-100">
          <h3 className="text-xs font-bold text-slate-400 uppercase tracking-widest mb-1.5">Payment instructions</h3>
          <p className="text-xs text-slate-700 leading-relaxed whitespace-pre-line">{invoice.payment_terms}</p>
        </div>
      )}

      {invoice.footer_message?.trim() && (
        <div className="px-6 py-3 text-center text-[11px] leading-snug text-slate-400">
          {invoice.footer_message}
        </div>
      )}
    </div>
  )
}
