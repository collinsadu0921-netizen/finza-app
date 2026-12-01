"use client"

import { useCallback, useEffect, useMemo, useState } from "react"

type MappingRow = {
  id: string
  product_id: string
  omc_product_code: string
  is_active: boolean
  petroleum_products?: {
    code?: string | null
    name?: string | null
    unit?: string | null
  } | null
}

type Props = {
  businessId: string
  canManage: boolean
  products: Array<{ id: string; code: string; name: string; unit: string }>
}

export default function PetroleumProductMappingsPanel({
  businessId,
  canManage,
  products,
}: Props) {
  const [mappings, setMappings] = useState<MappingRow[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")
  const [form, setForm] = useState({
    productId: products[0]?.id ?? "",
    omcCode: "",
    isActive: true,
  })

  const load = useCallback(async () => {
    setLoading(true)
    setError("")
    try {
      const response = await fetch(
        `/api/service/petroleum-tax/mappings?business_id=${encodeURIComponent(businessId)}`,
        { cache: "no-store" }
      )
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error || "Could not load product mappings.")
      setMappings(Array.isArray(body.mappings) ? body.mappings : [])
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load product mappings.")
    } finally {
      setLoading(false)
    }
  }, [businessId])

  useEffect(() => {
    void load()
  }, [load])

  const sorted = useMemo(
    () =>
      [...mappings].sort((a, b) =>
        String(a.petroleum_products?.code ?? "").localeCompare(
          String(b.petroleum_products?.code ?? "")
        )
      ),
    [mappings]
  )

  async function save() {
    if (!canManage) return
    setSaving(true)
    setError("")
    setMessage("")
    try {
      const response = await fetch("/api/service/petroleum-tax/mappings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          business_id: businessId,
          product_id: form.productId,
          omc_product_code: form.omcCode.trim(),
          is_active: form.isActive,
        }),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error || "Could not save the product mapping.")
      setMessage("Product mapping saved.")
      setForm((current) => ({ ...current, omcCode: "", isActive: true }))
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the product mapping.")
    } finally {
      setSaving(false)
    }
  }

  function edit(row: MappingRow) {
    setForm({
      productId: row.product_id,
      omcCode: row.omc_product_code,
      isActive: row.is_active,
    })
    setMessage(`Editing ${row.petroleum_products?.code ?? "mapping"}.`)
  }

  return (
    <section className="mb-6 rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Product mappings</h2>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            Map catalogue products such as PMS and AGO to this company's product code. Only active
            mappings appear in Supplier Bills and Customer Invoices.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
        >
          Refresh
        </button>
      </div>

      {error && (
        <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-200">
          {error}
        </p>
      )}
      {message && (
        <p className="mt-3 rounded-lg bg-green-50 px-3 py-2 text-sm text-green-700 dark:bg-green-950 dark:text-green-200">
          {message}
        </p>
      )}

      {canManage && (
        <form
          className="mt-4 grid gap-3 rounded-lg border border-gray-200 p-4 dark:border-gray-700 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          <label className="text-xs font-medium text-gray-700 dark:text-gray-300">
            Catalogue product
            <select
              className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
              value={form.productId}
              onChange={(event) => setForm({ ...form, productId: event.target.value })}
              required
            >
              {products.map((product) => (
                <option key={product.id} value={product.id}>
                  {product.code} — {product.name} ({product.unit})
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs font-medium text-gray-700 dark:text-gray-300">
            Company product code
            <input
              className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
              value={form.omcCode}
              onChange={(event) => setForm({ ...form, omcCode: event.target.value })}
              placeholder="e.g. AGO"
              required
            />
          </label>
          <label className="flex items-center gap-2 text-xs font-medium text-gray-700 dark:text-gray-300 sm:col-span-2">
            <input
              type="checkbox"
              checked={form.isActive}
              onChange={(event) => setForm({ ...form, isActive: event.target.checked })}
            />
            Active — show this product on bills and invoices
          </label>
          <div className="sm:col-span-2">
            <button
              type="submit"
              disabled={saving || !form.omcCode.trim()}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60"
            >
              Save mapping
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <p className="mt-4 text-sm text-gray-500">Loading mappings…</p>
      ) : sorted.length === 0 ? (
        <p className="mt-4 text-sm text-gray-500">No petroleum products mapped yet.</p>
      ) : (
        <div className="mt-4 overflow-x-auto">
          <table className="min-w-full text-left text-sm">
            <thead>
              <tr className="border-b border-gray-200 text-xs uppercase tracking-wide text-gray-500 dark:border-gray-700 dark:text-gray-400">
                <th className="py-2 pr-4">Product</th>
                <th className="py-2 pr-4">Company code</th>
                <th className="py-2 pr-4">Status</th>
                {canManage && <th className="py-2">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {sorted.map((row) => (
                <tr key={row.id} className="border-b border-gray-100 last:border-0 dark:border-gray-700">
                  <td className="py-2 pr-4">
                    <div className="font-medium text-gray-900 dark:text-gray-100">
                      {row.petroleum_products?.code ?? row.product_id}
                    </div>
                    <div className="text-xs text-gray-500 dark:text-gray-400">
                      {row.petroleum_products?.name}
                    </div>
                  </td>
                  <td className="py-2 pr-4 text-gray-700 dark:text-gray-300">
                    {row.omc_product_code}
                  </td>
                  <td className="py-2 pr-4">
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                        row.is_active
                          ? "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200"
                          : "bg-gray-200 text-gray-700 dark:bg-gray-700 dark:text-gray-200"
                      }`}
                    >
                      {row.is_active ? "Active" : "Inactive"}
                    </span>
                  </td>
                  {canManage && (
                    <td className="py-2">
                      <button
                        type="button"
                        className="text-xs font-medium text-blue-700 hover:underline dark:text-blue-300"
                        onClick={() => edit(row)}
                      >
                        Edit
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
