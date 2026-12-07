"use client"

import { memo, useEffect, useState } from "react"
import { NativeSelect } from "@/components/ui/NativeSelect"
import { MenuSelect, type MenuSelectOption } from "@/components/ui/MenuSelect"
import { formatMoney } from "@/lib/money"

/**
 * Shared line-item row used by Create Invoice and Edit Invoice so both screens
 * keep the same table, inputs and currency formatting.
 */
export type InvoiceLineItemRowItem = {
  id: string
  product_id: string | null
  material_id?: string | null
  material_inventory_source?: string | null
  _lineKind?: "service" | "material"
  description: string
  quantity: number
  price: number
  discount_type: "amount" | "percent"
  discount_value: number
  total: number
  _rawQty?: string
  _rawPrice?: string
  _rawDiscount?: string
  petroleum_product_id?: string | null
}

type LineItemRowProps = {
  item: InvoiceLineItemRowItem
  productMenuOptions: MenuSelectOption[]
  materialMenuOptions?: MenuSelectOption[]
  showMaterialPicker?: boolean
  /** ISO code for line totals (matches invoice view formatMoney). */
  amountCurrencyCode: string | null
  onUpdate: (id: string, field: any, value: any) => void
  onCommit: (id: string, field: "quantity" | "price" | "discount_value") => void
  onRemove: (id: string) => void
  onSelectProduct: (itemId: string, productId: string) => void
  onSelectMaterial?: (itemId: string, materialId: string | null) => void
}

export const InvoiceLineItemRow = memo(function InvoiceLineItemRow({
  item,
  productMenuOptions,
  materialMenuOptions,
  showMaterialPicker,
  amountCurrencyCode,
  onUpdate,
  onCommit,
  onRemove,
  onSelectProduct,
  onSelectMaterial,
}: LineItemRowProps) {
  const isMaterialLine =
    showMaterialPicker && (item._lineKind === "material" || !!item.material_id)
  // Local description state — typed into immediately, flushed to parent only on blur
  const [localDesc, setLocalDesc] = useState(item.description)

  // Sync if description is changed externally (e.g. product selected from dropdown)
  useEffect(() => {
    setLocalDesc(item.description)
  }, [item.description])

  return (
    <tr className="group hover:bg-slate-50/50 transition-colors">
      <td className="min-w-0 px-4 py-3 align-top sm:px-6">
        <div className="space-y-1.5">
          {isMaterialLine ? (
            <MenuSelect
              value={item.material_id || ""}
              onValueChange={(v) => {
                if (onSelectMaterial) onSelectMaterial(item.id, v || null)
              }}
              options={materialMenuOptions ?? [{ value: "", label: "Select material…" }]}
              placeholder="Select material…"
              size="sm"
            />
          ) : (
            <MenuSelect
              value={
                item.petroleum_product_id
                  ? `petroleum:${item.petroleum_product_id}`
                  : item.product_id || ""
              }
              onValueChange={(v) => {
                if (!v) {
                  onUpdate(item.id, "product_id", null)
                  onUpdate(item.id, "petroleum_product_id", null)
                  return
                }
                onSelectProduct(item.id, v)
              }}
              options={productMenuOptions}
              placeholder="Select product or service…"
              size="sm"
            />
          )}
          <textarea
            value={localDesc}
            onChange={(e) => setLocalDesc(e.target.value)}
            onBlur={() => onUpdate(item.id, "description", localDesc)}
            placeholder="Description"
            rows={1}
            className="block w-full text-sm border-gray-300 rounded-md shadow-sm focus:border-blue-500 focus:ring-blue-500 py-1.5 resize-none"
          />
          {item.material_id && item.material_inventory_source === "direct_sale" && (
            <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium bg-slate-100 text-slate-600">
              Direct from stock
            </span>
          )}
          {item.material_id && item.material_inventory_source === "job_usage" && (
            <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium bg-violet-50 text-violet-700">
              Already used on job
            </span>
          )}
        </div>
      </td>
      <td className="px-3 py-3 align-top sm:px-4">
        <input
          type="text"
          inputMode="numeric"
          value={item._rawQty ?? (item.quantity === 0 ? "" : String(item.quantity))}
          onChange={(e) => onUpdate(item.id, "quantity", e.target.value)}
          onBlur={() => onCommit(item.id, "quantity")}
          onFocus={(e) => e.target.select()}
          placeholder="1"
          className="block w-full min-w-[3.5rem] min-h-[2.25rem] text-center text-sm border-gray-300 rounded-md shadow-sm focus:border-blue-500 focus:ring-blue-500 px-2 py-2 tabular-nums"
        />
      </td>
      <td className="px-3 py-3 align-top sm:px-4">
        <input
          type="text"
          inputMode="decimal"
          value={item._rawPrice ?? (item.price === 0 ? "" : String(item.price))}
          onChange={(e) => onUpdate(item.id, "price", e.target.value)}
          onBlur={() => onCommit(item.id, "price")}
          onFocus={(e) => e.target.select()}
          placeholder="0.00"
          className="block w-full min-w-[5.5rem] min-h-[2.25rem] text-right text-sm border-gray-300 rounded-md shadow-sm focus:border-blue-500 focus:ring-blue-500 px-2 py-2 tabular-nums"
        />
      </td>
      <td className="px-3 py-3 align-top sm:px-4">
        <div className="flex min-w-0 items-stretch gap-2">
          <NativeSelect
            value={item.discount_type}
            onChange={(e) =>
              onUpdate(item.id, "discount_type", e.target.value as "amount" | "percent")
            }
            aria-label="Discount type"
            size="sm"
            wrapperClassName="w-[4.5rem] shrink-0 self-center"
          >
            <option value="amount">Amt</option>
            <option value="percent">%</option>
          </NativeSelect>
          <input
            type="text"
            inputMode="decimal"
            value={item._rawDiscount ?? (item.discount_value === 0 ? "" : String(item.discount_value))}
            onChange={(e) => onUpdate(item.id, "discount_value", e.target.value)}
            onBlur={() => onCommit(item.id, "discount_value")}
            onFocus={(e) => e.target.select()}
            placeholder={item.discount_type === "percent" ? "0" : "0.00"}
            className="min-w-0 flex-1 min-h-[2.25rem] text-right text-sm border-gray-300 rounded-md shadow-sm focus:border-blue-500 focus:ring-blue-500 px-2 py-2 tabular-nums"
          />
        </div>
      </td>
      <td className="px-4 py-3 align-top text-right text-sm font-medium text-slate-900 tabular-nums whitespace-nowrap sm:px-6 sm:text-base sm:pt-5">
        {formatMoney(item.total, amountCurrencyCode)}
      </td>
      <td className="px-2 py-3 align-top pt-4">
        <button
          type="button"
          onClick={() => onRemove(item.id)}
          className="text-slate-400 hover:text-red-600 transition-colors p-1"
          aria-label="Remove line item"
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </td>
    </tr>
  )
})
