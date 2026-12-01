import Link from "next/link"
import PageHeader from "@/components/ui/PageHeader"
import type { PetroleumReferenceDataSnapshot } from "@/lib/service/petroleumTax/referenceDataLoader"
import PetroleumProductMappingsPanel from "@/components/service/petroleumTax/PetroleumProductMappingsPanel"

/**
 * Petroleum reference data screen (Stage 02) — read-only.
 *
 * Shows the shared official catalogue: products, component definitions, NPA
 * pricing windows and official source references. Missing data is clearly
 * distinguished from configured data. No rates, calculations, financial
 * totals or actions are shown — reference data is maintained by Finza
 * platform administrators from verified official sources.
 */

const CLASSIFICATION_LABELS: Record<string, string> = {
  statutory_tax: "Statutory tax",
  statutory_levy: "Statutory levy",
  regulatory_margin: "Regulatory / distribution margin",
  commercial_margin: "Commercial margin",
  claim_recovery: "Claim / recovery",
}

type Props = {
  snapshot: PetroleumReferenceDataSnapshot
  businessId: string
  canManageMappings: boolean
}

function EmptyState({ message }: { message: string }) {
  return (
    <p className="rounded-lg border border-dashed border-gray-300 bg-gray-50 px-4 py-3 text-sm text-gray-500 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-400">
      {message}
    </p>
  )
}

function formatDate(value: string | null): string {
  return value ?? "—"
}

export default function PetroleumReferenceDataScreen({
  snapshot,
  businessId,
  canManageMappings,
}: Props) {
  const { products, components, pricingWindows, sources } = snapshot
  const sourcesById = new Map(sources.map((s) => [s.id, s]))
  const productsById = new Map(products.map((p) => [p.id, p]))

  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-50 via-white to-gray-50 dark:from-gray-900 dark:via-gray-800 dark:to-gray-900">
      <div className="mx-auto max-w-5xl px-4 py-8 sm:px-6 lg:px-8">
        <PageHeader
          title="Petroleum reference data"
          subtitle="Official petroleum products, price component definitions, NPA pricing windows and source references."
          actions={
            <Link
              href="/service/petroleum-tax"
              className="inline-flex items-center rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-800"
            >
              Back to Petroleum Tax
            </Link>
          }
        />

        <p className="mb-6 text-sm text-gray-500 dark:text-gray-400">
          The official catalogue is maintained by Finza platform administrators and is shared across
          businesses. Your company can map those products to its own product codes below. Catalogue
          entries do not by themselves approve any tax rule.
        </p>

        <PetroleumProductMappingsPanel
          businessId={businessId}
          canManage={canManageMappings}
          products={products
            .filter((product) => product.is_active)
            .map((product) => ({
              id: product.id,
              code: product.code,
              name: product.name,
              unit: product.unit,
            }))}
        />

        {/* Products */}
        <section className="mb-6 rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
            Petroleum products
          </h2>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            Litres and kilograms are distinct units and are never converted.
          </p>
          {products.length === 0 ? (
            <div className="mt-4">
              <EmptyState message="No petroleum products have been catalogued yet. Products are added by Finza platform administrators from verified official sources." />
            </div>
          ) : (
            <div className="mt-4 overflow-x-auto">
              <table className="min-w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-gray-200 text-xs uppercase tracking-wide text-gray-500 dark:border-gray-700 dark:text-gray-400">
                    <th className="py-2 pr-4">Code</th>
                    <th className="py-2 pr-4">Name</th>
                    <th className="py-2 pr-4">NPA classification</th>
                    <th className="py-2 pr-4">Unit</th>
                    <th className="py-2 pr-4">Effective</th>
                    <th className="py-2">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {products.map((product) => (
                    <tr
                      key={product.id}
                      className="border-b border-gray-100 last:border-0 dark:border-gray-700"
                    >
                      <td className="py-2 pr-4 font-mono text-xs text-gray-900 dark:text-gray-100">
                        {product.code}
                      </td>
                      <td className="py-2 pr-4 text-gray-900 dark:text-gray-100">{product.name}</td>
                      <td className="py-2 pr-4 text-gray-600 dark:text-gray-400">
                        {product.npa_product_classification ?? "—"}
                      </td>
                      <td className="py-2 pr-4 text-gray-600 dark:text-gray-400">{product.unit}</td>
                      <td className="py-2 pr-4 text-gray-600 dark:text-gray-400">
                        {formatDate(product.effective_date)}
                      </td>
                      <td className="py-2">
                        <span
                          className={
                            product.is_active
                              ? "rounded-full bg-green-100 px-2.5 py-0.5 text-xs font-medium text-green-800 dark:bg-green-900 dark:text-green-200"
                              : "rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium text-gray-500 dark:bg-gray-700 dark:text-gray-300"
                          }
                        >
                          {product.is_active ? "Active" : "Inactive"}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Components */}
        <section className="mb-6 rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
            Price component definitions
          </h2>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            Definitions only — no rates or formulas. Not every price-build-up component is a tax.
          </p>
          {components.length === 0 ? (
            <div className="mt-4">
              <EmptyState message="No petroleum price components have been defined yet. Components are added by Finza platform administrators from verified official sources." />
            </div>
          ) : (
            <ul className="mt-4 space-y-3">
              {components.map((component) => {
                const source = sourcesById.get(component.source_id)
                return (
                  <li
                    key={component.id}
                    className="rounded-lg border border-gray-200 p-4 dark:border-gray-700"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs text-gray-500 dark:text-gray-400">
                          {component.code}
                        </span>
                        <span className="text-sm font-medium text-gray-900 dark:text-white">
                          {component.name}
                        </span>
                      </div>
                      <span className="rounded-full bg-blue-50 px-2.5 py-0.5 text-xs font-medium text-blue-700 dark:bg-blue-950 dark:text-blue-300">
                        {CLASSIFICATION_LABELS[component.classification] ?? component.classification}
                      </span>
                    </div>
                    {component.description && (
                      <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
                        {component.description}
                      </p>
                    )}
                    {source && (
                      <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                        Source: {source.issuing_authority} — {source.document_title}
                      </p>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </section>

        {/* Pricing windows */}
        <section className="mb-6 rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
            NPA pricing windows
          </h2>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            Official reference periods. Product-specific windows take precedence over general
            windows for their products; superseded windows are retained as history.
          </p>
          {pricingWindows.length === 0 ? (
            <div className="mt-4">
              <EmptyState message="No NPA pricing windows have been recorded yet. Windows are added by Finza platform administrators from verified official publications." />
            </div>
          ) : (
            <ul className="mt-4 space-y-3">
              {pricingWindows.map((window) => {
                const source = sourcesById.get(window.source_id)
                return (
                  <li
                    key={window.id}
                    className="rounded-lg border border-gray-200 p-4 dark:border-gray-700"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-xs text-gray-500 dark:text-gray-400">
                        {window.window_code}
                      </span>
                      <div className="flex items-center gap-2">
                        {window.superseded_by_window_id != null && (
                          <span className="rounded-full bg-gray-200 px-2.5 py-0.5 text-xs font-medium text-gray-600 dark:bg-gray-700 dark:text-gray-300">
                            Superseded
                          </span>
                        )}
                        <span className="text-sm font-medium text-gray-900 dark:text-white">
                          {window.start_date} → {window.end_date}
                        </span>
                      </div>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      <span className="rounded-full bg-blue-50 px-2.5 py-0.5 text-xs font-medium text-blue-700 dark:bg-blue-950 dark:text-blue-300">
                        {window.applicability === "specific_products"
                          ? "Product-specific"
                          : "General (all products)"}
                      </span>
                      {window.applicability === "specific_products" &&
                        window.product_ids.length > 0 && (
                          <span className="text-xs text-gray-500 dark:text-gray-400">
                            Products:{" "}
                            {window.product_ids
                              .map((id) => productsById.get(id)?.code ?? id)
                              .join(", ")}
                          </span>
                        )}
                    </div>
                    {window.publication_reference && (
                      <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
                        {window.publication_reference}
                      </p>
                    )}
                    {source && (
                      <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                        Source: {source.issuing_authority} — {source.document_title}
                      </p>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </section>

        {/* Sources */}
        <section className="rounded-xl border border-gray-200 bg-white p-6 shadow dark:border-gray-700 dark:bg-gray-800">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-white">
            Official source references
          </h2>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            Provenance for petroleum reference data. A recorded source does not imply legal
            approval of a tax rule.
          </p>
          {sources.length === 0 ? (
            <div className="mt-4">
              <EmptyState message="No official source references have been recorded yet." />
            </div>
          ) : (
            <ul className="mt-4 space-y-3">
              {sources.map((source) => (
                <li
                  key={source.id}
                  className="rounded-lg border border-gray-200 p-4 dark:border-gray-700"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium text-gray-900 dark:text-white">
                      {source.issuing_authority}
                    </span>
                    <span className="rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium text-gray-500 dark:bg-gray-700 dark:text-gray-300">
                      Version {source.version_label}
                    </span>
                  </div>
                  <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
                    {source.document_title}
                    {source.document_reference_number
                      ? ` (${source.document_reference_number})`
                      : ""}
                  </p>
                  <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                    Published: {formatDate(source.publication_date)} · Effective:{" "}
                    {formatDate(source.effective_date)}
                    {source.file_checksum ? " · Checksum on file" : ""}
                    {source.supersedes_source_id ? " · Supersedes an earlier reference" : ""}
                  </p>
                  {source.source_url && (
                    <a
                      href={source.source_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-1 inline-block text-xs text-blue-600 hover:underline dark:text-blue-400"
                    >
                      {source.source_url}
                    </a>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  )
}
