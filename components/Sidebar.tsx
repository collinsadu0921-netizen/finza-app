"use client"

import { useState, useEffect, useMemo, useCallback } from "react"
import Link from "next/link"
import { useRouter, usePathname, useSearchParams } from "next/navigation"
import { supabase } from "@/lib/supabaseClient"
import { getTabIndustryMode, clearTabIndustryMode } from "@/lib/industryMode"
import { getCurrentBusiness, getSelectedBusinessId } from "@/lib/business"
import { buildServiceRoute, buildServiceSubscriptionSettingsRoute } from "@/lib/service/routes"
import {
  computeWinningSidebarNavPathBases,
  isServiceSidebarNavItemActive,
  pathOnlyFromSidebarRoute,
} from "@/lib/service/sidebarNavActive"
import { retailPaths } from "@/lib/retail/routes"
import { clearSelectedBusinessId } from "@/lib/business"
import type { ServiceSubscriptionTier } from "@/lib/serviceWorkspace/subscriptionTiers"
import { upgradeLabel } from "@/lib/serviceWorkspace/subscriptionTiers"
import { useServiceSubscription } from "@/components/service/ServiceSubscriptionContext"
import BusinessLogoDisplay from "@/components/BusinessLogoDisplay"
import { FinzaIcon } from "@/components/FinzaIcon"
import { FinzaLogo } from "@/components/FinzaLogo"
import {
  BUSINESS_BRANDING_UPDATED_EVENT,
  type BusinessBrandingUpdatedDetail,
} from "@/lib/business/businessBrandingEvents"
import { getUserRole } from "@/lib/userRoles"
import type { CustomPermissions } from "@/lib/permissions"
import { useWorkspaceBusiness } from "@/components/WorkspaceBusinessContext"
import {
  clearAccountantFirmUserSessionCache,
  resolveIsAccountantFirmUser,
} from "@/lib/accounting/accountantFirmUserSession"
import {
  isWorkspaceBusinessOwner,
  sidebarBrandingFromWorkspaceBusiness,
  sidebarBusinessLabel,
  workspaceBusinessIndustry,
} from "@/lib/sidebar/sidebarWorkspaceBusiness"
import { filterServiceNavSections } from "@/lib/nav/filterServiceNavSections"
import { petroleumTaxNavItem } from "@/lib/service/petroleumTax/petroleumTaxNav"
import {
  getServiceSidebarNavIcon,
  ServiceSidebarCediMark,
  ServiceSidebarInvoiceCediIcon,
} from "@/lib/service/serviceSidebarNavIcons"
import { ChevronDown, Lock, LogOut, PanelLeft, PanelLeftClose } from "lucide-react"
import { useSidebarLayout } from "@/components/sidebar/SidebarLayoutContext"
import SidebarNavTooltip from "@/components/sidebar/SidebarNavTooltip"
import { beginSharedJsonGetAuthLogout } from "@/lib/client/sharedJsonGetAuthBoundary"

type MenuSection = {
  title: string
  items: Array<{
    label: string
    route: string
    minTier?: ServiceSubscriptionTier
    /** Same URL as another item — do not show selected state (avoids multiple highlights). */
    skipActiveHighlight?: boolean
  }>
}

export default function Sidebar() {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const searchBusinessId = searchParams.get("business_id")?.trim() ?? null
  const [urlBusinessId, setUrlBusinessId] = useState<string | null>(searchBusinessId)
  useEffect(() => {
    const sync = () => {
      const live =
        typeof window !== "undefined"
          ? new URLSearchParams(window.location.search).get("business_id")?.trim() ?? null
          : null
      setUrlBusinessId(live ?? searchBusinessId ?? getSelectedBusinessId())
    }
    sync()
    window.addEventListener("popstate", sync)
    window.addEventListener("finza:business-changed", sync)
    return () => {
      window.removeEventListener("popstate", sync)
      window.removeEventListener("finza:business-changed", sync)
    }
  }, [pathname, searchBusinessId])
  const [mobileOpen, setMobileOpen] = useState(false)
  const { collapsed: desktopCollapsed, toggleCollapsed, enabled: sidebarLayoutEnabled } =
    useSidebarLayout()
  const { business: ctxBusiness, sessionUser } = useWorkspaceBusiness()
  const isDesktopRail = sidebarLayoutEnabled && desktopCollapsed
  // Initialize from sessionStorage immediately to prevent flash
  const [businessIndustry, setBusinessIndustry] = useState<string | null>(() => {
    if (typeof window !== 'undefined') {
      return getTabIndustryMode()
    }
    return null
  })
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({})
  const [isAccountantFirmUser, setIsAccountantFirmUser] = useState<boolean>(false)
  const [serviceBusinessId, setServiceBusinessId] = useState<string | null>(null)
  const [businessDisplay, setBusinessDisplay] = useState<{ name: string | null; logo_url: string | null }>({
    name: null,
    logo_url: null,
  })
  /** False until sidebar branding fetch finishes — avoids initials flash while `logo_url` is still unknown. */
  const [sidebarBrandingResolved, setSidebarBrandingResolved] = useState(false)

  const commitSidebarBranding = useCallback((next: { name: string | null; logo_url: string | null }) => {
    setBusinessDisplay(next)
    setSidebarBrandingResolved(true)
  }, [])
  const [navRole, setNavRole] = useState<string | null>(null)
  const [navCustomPermissions, setNavCustomPermissions] = useState<CustomPermissions | null>(null)
  const [navPermsResolved, setNavPermsResolved] = useState(false)
  const [petroleumTaxEnabled, setPetroleumTaxEnabled] = useState(false)
  const isAccountingPath = pathname?.startsWith("/accounting") ?? false
  const { canAccessTier } = useServiceSubscription()

  // Business ID for canonical accounting links: URL first, then (service owner only, when NOT on accounting) current business.
  // Sidebar may call getCurrentBusiness() ONLY when not on /accounting/* (Wave 11).
  const sidebarBusinessId = urlBusinessId ?? (isAccountantFirmUser ? null : serviceBusinessId)

  useEffect(() => {
    setSidebarBrandingResolved(false)
  }, [pathname, urlBusinessId])

  useEffect(() => {
    loadIndustry(urlBusinessId, pathname ?? "", ctxBusiness)
  }, [pathname, urlBusinessId, ctxBusiness?.id])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const {
          data: { user },
        } = await supabase.auth.getUser()
        if (!user) {
          clearAccountantFirmUserSessionCache()
          if (!cancelled) setIsAccountantFirmUser(false)
          return
        }
        const isFirm = await resolveIsAccountantFirmUser(supabase, user.id)
        if (!cancelled) setIsAccountantFirmUser(isFirm)
      } catch (err) {
        console.error("Error checking accountant firm user:", err)
        if (!cancelled) setIsAccountantFirmUser(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  /** Firm users on `/service/*` without `business_id` never hit `getCurrentBusiness` branding — unblock resolved state. */
  useEffect(() => {
    if (!isAccountantFirmUser) return
    if (!pathname?.startsWith("/service/")) return
    if (urlBusinessId) return
    setSidebarBrandingResolved(true)
  }, [isAccountantFirmUser, pathname, urlBusinessId])

  // Phase B: role + custom_permissions for service nav (firm users: no filter)
  useEffect(() => {
    let cancelled = false
    const resolvedIndustry =
      businessIndustry ?? (pathname?.startsWith("/service/") && urlBusinessId ? "service" : null)

    if (resolvedIndustry !== "service" && resolvedIndustry !== "retail") {
      setNavPermsResolved(true)
      setNavRole(null)
      setNavCustomPermissions(null)
      return
    }
    if (isAccountantFirmUser) {
      setNavPermsResolved(true)
      setNavRole(null)
      setNavCustomPermissions(null)
      return
    }

    let bid =
      resolvedIndustry === "service"
        ? urlBusinessId ??
          serviceBusinessId ??
          (!urlBusinessId && ctxBusiness?.id ? ctxBusiness.id : null)
        : urlBusinessId ?? getSelectedBusinessId()
    if (resolvedIndustry === "retail" && !bid) {
      setNavPermsResolved(false)
      ;(async () => {
        try {
          const {
            data: { user },
          } = await supabase.auth.getUser()
          if (!user || cancelled) {
            if (!cancelled) {
              setNavRole(null)
              setNavCustomPermissions(null)
              setNavPermsResolved(true)
            }
            return
          }
          const business = await getCurrentBusiness(supabase, user.id)
          bid = business?.id ?? null
          if (!bid || cancelled) {
            if (!cancelled) {
              setNavRole(null)
              setNavCustomPermissions(null)
              setNavPermsResolved(true)
            }
            return
          }
          const role = await getUserRole(supabase, user.id, bid)
          const { data: buRow } = await supabase
            .from("business_users")
            .select("custom_permissions")
            .eq("business_id", bid)
            .eq("user_id", user.id)
            .maybeSingle()
          if (cancelled) return
          setNavRole(role)
          setNavCustomPermissions((buRow?.custom_permissions as CustomPermissions) ?? null)
        } catch {
          if (!cancelled) {
            setNavRole(null)
            setNavCustomPermissions(null)
          }
        } finally {
          if (!cancelled) setNavPermsResolved(true)
        }
      })()
      return () => {
        cancelled = true
      }
    }

    if (resolvedIndustry === "service" && !bid) {
      setNavPermsResolved(true)
      setNavRole(null)
      setNavCustomPermissions(null)
      return
    }

    if (
      resolvedIndustry === "service" &&
      bid &&
      isWorkspaceBusinessOwner(ctxBusiness, sessionUser) &&
      ctxBusiness?.id === bid
    ) {
      setNavRole("owner")
      setNavCustomPermissions(null)
      setNavPermsResolved(true)
      return
    }

    setNavPermsResolved(false)
    ;(async () => {
      try {
        const {
          data: { user },
        } = await supabase.auth.getUser()
        if (!user || cancelled) {
          if (!cancelled) setNavPermsResolved(true)
          return
        }
        const role = await getUserRole(supabase, user.id, bid as string)
        const { data: buRow } = await supabase
          .from("business_users")
          .select("custom_permissions")
          .eq("business_id", bid as string)
          .eq("user_id", user.id)
          .maybeSingle()
        if (cancelled) return
        setNavRole(role)
        setNavCustomPermissions((buRow?.custom_permissions as CustomPermissions) ?? null)
      } catch {
        if (!cancelled) {
          setNavRole(null)
          setNavCustomPermissions(null)
        }
      } finally {
        if (!cancelled) setNavPermsResolved(true)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [businessIndustry, pathname, urlBusinessId, serviceBusinessId, isAccountantFirmUser, ctxBusiness?.id, sessionUser?.id])

  // Resolve current service business only when URL has no business_id and not on accounting route.
  // Do NOT run getCurrentBusiness when urlBusinessId exists (e.g. direct /service/* deep link).
  useEffect(() => {
    if (urlBusinessId || isAccountingPath || businessIndustry !== "service" || isAccountantFirmUser) {
      if (urlBusinessId) setServiceBusinessId(null)
      return
    }

    if (ctxBusiness?.id) {
      setServiceBusinessId(ctxBusiness.id)
      const branding = sidebarBrandingFromWorkspaceBusiness(ctxBusiness)
      commitSidebarBranding(branding ?? { name: null, logo_url: null })
      return
    }

    let cancelled = false
    ;(async () => {
      try {
        const { data: { user } } = await supabase.auth.getUser()
        if (!user || cancelled) return
        const business = await getCurrentBusiness(supabase, user.id)
        if (!cancelled) {
          setServiceBusinessId(business?.id ?? null)
          commitSidebarBranding(
            business
              ? {
                  name: sidebarBusinessLabel(business as Parameters<typeof sidebarBusinessLabel>[0]),
                  logo_url: (business as { logo_url?: string | null }).logo_url ?? null,
                }
              : { name: null, logo_url: null }
          )
        }
      } catch {
        if (!cancelled) {
          setServiceBusinessId(null)
          setSidebarBrandingResolved(true)
        }
      }
    })()
    return () => { cancelled = true }
  }, [urlBusinessId, isAccountingPath, businessIndustry, isAccountantFirmUser, commitSidebarBranding, ctxBusiness?.id])

  // Logo upload/remove on Business Profile: refresh sidebar branding without full page reload.
  useEffect(() => {
    const onBrandingUpdated = async (ev: Event) => {
      const detail = (ev as CustomEvent<BusinessBrandingUpdatedDetail>).detail
      if (!detail?.businessId) return

      let apply = false
      if (urlBusinessId && detail.businessId === urlBusinessId) apply = true
      else if (getSelectedBusinessId() && detail.businessId === getSelectedBusinessId()) apply = true
      else if (!urlBusinessId && serviceBusinessId && detail.businessId === serviceBusinessId) apply = true
      else {
        try {
          const {
            data: { user },
          } = await supabase.auth.getUser()
          if (user) {
            const b = await getCurrentBusiness(supabase, user.id)
            if (b?.id === detail.businessId) apply = true
          }
        } catch {
          /* noop */
        }
      }

      if (!apply) return

      const { data: row } = await supabase
        .from("businesses")
        .select("trading_name, legal_name, name, logo_url")
        .eq("id", detail.businessId)
        .is("archived_at", null)
        .maybeSingle()

      if (row) {
        commitSidebarBranding({
          name: sidebarBusinessLabel(row),
          logo_url: row.logo_url ?? null,
        })
      }
    }

    window.addEventListener(BUSINESS_BRANDING_UPDATED_EVENT, onBrandingUpdated)
    return () => window.removeEventListener(BUSINESS_BRANDING_UPDATED_EVENT, onBrandingUpdated)
  }, [urlBusinessId, serviceBusinessId, commitSidebarBranding])

  // Auto-close mobile drawer when route changes
  useEffect(() => {
    setMobileOpen(false)
  }, [pathname])

  const loadIndustry = async (
    accountingBusinessId: string | null,
    path: string,
    workspaceBusiness: typeof ctxBusiness
  ) => {
    try {
      const { isCashierAuthenticated } = await import("@/lib/cashierSession")
      if (isCashierAuthenticated()) {
        setSidebarBrandingResolved(true)
        return
      }

      const isServicePath = path.startsWith("/service/")
      const isReportishPath =
        path.startsWith("/vat-returns") || path.startsWith("/reports/")
      const billingScopedPath =
        path.startsWith("/invoices") ||
        path.startsWith("/estimates") ||
        path.startsWith("/credit-notes") ||
        path.startsWith("/payments") ||
        path.startsWith("/customers") ||
        path.startsWith("/projects")
      const isRetailPath = path.startsWith("/retail/")
      let resolvedBusinessIdForBranding =
        accountingBusinessId ||
        (isReportishPath ? getSelectedBusinessId() : null) ||
        (billingScopedPath ? getSelectedBusinessId() : null) ||
        (isRetailPath ? getSelectedBusinessId() : null)

      // Retail deep links often omit ?business_id= — resolve current workspace so logo/name never fall back to "Dashboard".
      if (isRetailPath && !resolvedBusinessIdForBranding) {
        const {
          data: { user },
        } = await supabase.auth.getUser()
        if (user) {
          const business = await getCurrentBusiness(supabase, user.id)
          resolvedBusinessIdForBranding = business?.id ?? null
        }
      }

      // Service routes without business_id: prefer workspace context, then sessionStorage industry.
      if (isServicePath && !accountingBusinessId) {
        if (workspaceBusiness?.id) {
          setBusinessIndustry(
            workspaceBusinessIndustry(workspaceBusiness) ?? getTabIndustryMode()
          )
          const branding = sidebarBrandingFromWorkspaceBusiness(workspaceBusiness)
          if (branding) {
            commitSidebarBranding(branding)
          }
          return
        }
        setBusinessIndustry(getTabIndustryMode())
        return
      }

      // Any path with an explicit workspace id (URL, reports picker, or billing pages + selected business): load sidebar name/logo.
      // Without this, /invoices/...?business_id= cleared branding and showed generic "Dashboard" / "Workspace".
      if (resolvedBusinessIdForBranding) {
        const { data: business, error } = await supabase
          .from("businesses")
          .select("industry, name, logo_url, trading_name, legal_name")
          .eq("id", resolvedBusinessIdForBranding)
          .is("archived_at", null)
          .maybeSingle()
        if (business) {
          setBusinessIndustry(business.industry ?? null)
          commitSidebarBranding({
            name: sidebarBusinessLabel(business),
            logo_url: business.logo_url ?? null,
          })
          return
        }
        if (error) console.error("Error loading business for sidebar:", error)
        setBusinessIndustry(null)
        commitSidebarBranding({ name: null, logo_url: null })
        return
      }

      // No workspace hint: use industry from sessionStorage only (set by dashboard/layout).
      setBusinessIndustry(getTabIndustryMode())
      commitSidebarBranding({ name: null, logo_url: null })
    } catch (err) {
      console.error("Error loading industry:", err)
      setBusinessIndustry(null)
      commitSidebarBranding({ name: null, logo_url: null })
    }
  }

  const toggleSection = (sectionTitle: string) => {
    setExpandedSections(prev => ({
      ...prev,
      [sectionTitle]: !prev[sectionTitle]
    }))
  }

  // Do not block menu when URL has business_id on /service/* (direct deep link).
  const effectiveIndustry = businessIndustry ?? (pathname?.startsWith("/service/") && urlBusinessId ? "service" : null)

  const effectiveServiceBusinessId =
    effectiveIndustry === "service"
      ? urlBusinessId ?? serviceBusinessId ?? ctxBusiness?.id ?? getSelectedBusinessId() ?? null
      : null

  // Petroleum Tax module availability (tenant-scoped, fail closed → item hidden).
  // Drives nav visibility only — the page and API re-check availability server-side.
  useEffect(() => {
    let cancelled = false
    const targetBusinessId =
      effectiveIndustry === "service" && !isAccountantFirmUser
        ? urlBusinessId ?? serviceBusinessId ?? ctxBusiness?.id ?? getSelectedBusinessId() ?? null
        : null
    if (!targetBusinessId) {
      setPetroleumTaxEnabled(false)
      return
    }
    ;(async () => {
      try {
        // Use the server probe so nav visibility matches the cookie-authenticated
        // page access, without racing browser session hydration.
        const response = await fetch(
          `/api/service/petroleum-tax/availability?business_id=${encodeURIComponent(targetBusinessId)}`,
          { cache: "no-store" }
        )
        const payload = response.ok ? await response.json() : { enabled: false }
        if (!cancelled) setPetroleumTaxEnabled(payload.enabled === true)
      } catch (err) {
        console.error("Error loading Petroleum Tax module availability:", err)
        if (!cancelled) setPetroleumTaxEnabled(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [effectiveIndustry, isAccountantFirmUser, urlBusinessId, serviceBusinessId, ctxBusiness?.id])

  const getMenuSections = (): MenuSection[] => {
    // If industry is not loaded yet and we don't have service deep-link context, return empty array (no menu)
    if (!effectiveIndustry) {
      return []
    }

    if (effectiveIndustry === "service") {
      if (isAccountantFirmUser) {
        const clientBooksId = urlBusinessId ?? sidebarBusinessId
        const booksItems = clientBooksId
          ? [
              { label: "Profit & Loss", route: `/service/reports/profit-and-loss?business_id=${encodeURIComponent(clientBooksId)}` },
              { label: "Balance Sheet", route: `/service/reports/balance-sheet?business_id=${encodeURIComponent(clientBooksId)}` },
              { label: "Trial Balance", route: `/service/reports/trial-balance?business_id=${encodeURIComponent(clientBooksId)}` },
              { label: "Ledger", route: `/service/ledger?business_id=${encodeURIComponent(clientBooksId)}` },
            ]
          : []
        return [
          {
            title: "Practice",
            items: [
              { label: "Dashboard", route: "/accounting/dashboard" },
              { label: "Clients", route: "/accounting/clients" },
              { label: "Work", route: "/accounting/work" },
            ],
          },
          ...(booksItems.length
            ? [{ title: "Client books", items: booksItems }]
            : []),
        ]
      }

      const sections: MenuSection[] = [
        {
          title: "Operations",
          items: [
            { label: "Dashboard", route: "/service/dashboard", minTier: "starter" },
            { label: "Customers", route: "/service/customers", minTier: "starter" },
            {
              label: "Quotes",
              route: buildServiceRoute("/service/quotes", effectiveServiceBusinessId ?? undefined),
              minTier: "starter",
            },
            { label: "Proposals", route: "/service/proposals", minTier: "starter" },
            { label: "Jobs & Projects", route: "/service/jobs", minTier: "professional" },
          ],
        },
        {
          title: "Services & Materials",
          items: [
            { label: "Services", route: "/service/services", minTier: "starter" },
            { label: "Materials", route: "/service/materials", minTier: "professional" },
          ],
        },
        {
          title: "Billing",
          items: [
            { label: "Proforma Invoices", route: "/service/proforma", minTier: "starter" },
            { label: "Invoices", route: "/service/invoices", minTier: "starter" },
            {
              label: "Recurring invoices",
              route: buildServiceRoute("/service/recurring", effectiveServiceBusinessId ?? undefined),
              minTier: "starter",
            },
            { label: "Payments", route: "/service/payments", minTier: "starter" },
            { label: "Credit Notes", route: "/service/credit-notes", minTier: "starter" },
            { label: "Expenses", route: "/service/expenses", minTier: "starter" },
            { label: "Supplier Bills", route: "/service/bills", minTier: "professional" },
            { label: "Suppliers", route: "/service/suppliers", minTier: "professional" },
            {
              label: "Incoming documents",
              route: buildServiceRoute("/service/incoming-documents", effectiveServiceBusinessId ?? undefined),
              minTier: "starter",
            },
          ],
        },
        {
          title: "Payroll",
          items: [
            { label: "Payroll", route: "/service/payroll", minTier: "professional" },
            { label: "Employees", route: "/service/settings/staff", minTier: "professional" },
            { label: "Salary Advances", route: "/service/payroll/advances", minTier: "professional" },
          ],
        },
      ]
      sections.push({
          title: "Reports",
          items: [
            { label: "Profit & Loss", route: buildServiceRoute("/service/reports/profit-and-loss", effectiveServiceBusinessId ?? undefined), minTier: "starter" },
            { label: "Balance Sheet", route: buildServiceRoute("/service/reports/balance-sheet", effectiveServiceBusinessId ?? undefined), minTier: "starter" },
            { label: "Cash Flow", route: buildServiceRoute("/service/reports/cash-flow", effectiveServiceBusinessId ?? undefined), minTier: "professional" },
            { label: "Changes in Equity", route: buildServiceRoute("/service/reports/equity-changes", effectiveServiceBusinessId ?? undefined), minTier: "professional" },
            { label: "Fixed Assets", route: "/service/assets", minTier: "professional" },
          ],
        })
        sections.push({
          title: "Tax & compliance",
          items: [
            { label: "VAT Report", route: buildServiceRoute("/reports/vat", effectiveServiceBusinessId ?? undefined), minTier: "starter" },
            { label: "VAT Filings", route: buildServiceRoute("/vat-returns", effectiveServiceBusinessId ?? undefined), minTier: "professional" },
            {
              label: "Withholding Tax",
              route: buildServiceRoute("/service/accounting/wht", effectiveServiceBusinessId ?? undefined),
              minTier: "professional",
            },
            {
              label: "CIT Provisions",
              route: buildServiceRoute("/service/accounting/cit", effectiveServiceBusinessId ?? undefined),
              minTier: "business",
            },
            ...(petroleumTaxEnabled
              ? [petroleumTaxNavItem(effectiveServiceBusinessId)]
              : []),
          ],
        })
      const accountingBusinessId = effectiveServiceBusinessId
      if (accountingBusinessId != null) {
        sections.push({
          title: "Advanced accounting",
          items: [
            { label: "General Ledger", route: buildServiceRoute("/service/reports/general-ledger", accountingBusinessId), minTier: "business" },
            { label: "Manual Journals", route: buildServiceRoute("/service/accounting/journals", accountingBusinessId), minTier: "business" },
            { label: "Journal Entries", route: buildServiceRoute("/service/ledger", accountingBusinessId), minTier: "business" },
            { label: "Chart of Accounts", route: buildServiceRoute("/service/accounting/chart-of-accounts", accountingBusinessId), minTier: "business" },
            { label: "Trial Balance", route: buildServiceRoute("/service/reports/trial-balance", accountingBusinessId), minTier: "business" },
            { label: "Reconciliation", route: buildServiceRoute("/service/accounting/reconciliation", accountingBusinessId), minTier: "business" },
            { label: "Bank Reconciliation", route: buildServiceRoute("/service/accounting/bank-reconciliation", accountingBusinessId), minTier: "business" },
            { label: "Accounting Periods", route: buildServiceRoute("/service/accounting/periods", accountingBusinessId), minTier: "business" },
            { label: "Loans & Equity", route: buildServiceRoute("/service/accounting/loan", accountingBusinessId), minTier: "business" },
            { label: "Accounting Audit Log", route: buildServiceRoute("/service/accounting/audit", accountingBusinessId), minTier: "professional" },
          ],
        })
      }
      sections.push({
        title: "Organization",
        items: [
          { label: "Team members", route: buildServiceRoute("/service/settings/team", effectiveServiceBusinessId ?? undefined), minTier: "professional" },
          { label: "Accountant requests", route: buildServiceRoute("/service/invitations", effectiveServiceBusinessId ?? undefined), minTier: "professional" },
        ],
      })
      sections.push({
        title: "Settings",
        items: [
          { label: "All settings",        route: "/service/settings",              minTier: "starter" },
          { label: "Subscription & plan", route: "/service/settings/subscription", minTier: "starter" },
          { label: "Help & Support",      route: "/help",                            minTier: "starter" },
        ],
      })
      sections.push({
        title: "Admin",
        items: [
          { label: "Full Audit Log", route: buildServiceRoute("/audit-log", effectiveServiceBusinessId ?? undefined), minTier: "business" },
        ],
      })
      return sections
    }

    // Only show retail menu if industry is explicitly "retail"
    if (effectiveIndustry === "retail") {
      return [
        {
          title: "RETAIL OPERATIONS",
          items: [
            { label: "Dashboard", route: "/retail/dashboard" },
            { label: "POS Terminal", route: "/retail/pos" },
            { label: "Open Register Session", route: "/retail/sales/open-session" },
            { label: "Close Register Session", route: "/retail/sales/close-session" },
          ],
        },
        {
          title: "PRODUCT & INVENTORY",
          items: [
            { label: "Products", route: "/retail/products" },
            { label: "Categories", route: "/retail/categories" },
            { label: "Inventory", route: "/retail/inventory" },
            { label: "Bulk Import", route: "/retail/admin/bulk-import" },
            { label: "Low Stock Report", route: "/retail/admin/low-stock" },
            { label: "Inventory Dashboard", route: "/retail/admin/inventory-dashboard" },
          ],
        },
        {
          title: "SALES & REPORTS",
          items: [
            { label: "Analytics Dashboard", route: retailPaths.adminAnalytics },
            { label: "Sales History", route: "/retail/sales-history" },
            { label: "Store expenses", route: retailPaths.expenses },
            { label: "Profit & Loss", route: retailPaths.reportsProfitAndLoss },
            { label: "Balance Sheet", route: retailPaths.reportsBalanceSheet },
            { label: "Register Reports", route: retailPaths.reportsRegisterSessions },
            { label: "VAT Report", route: retailPaths.reportsVat },
          ],
        },
        {
          title: "CUSTOMERS & SUPPLIERS",
          items: [
            { label: "Customers", route: "/retail/customers" },
            { label: "Suppliers", route: "/retail/admin/suppliers" },
            { label: "Purchase Orders", route: "/retail/admin/purchase-orders" },
          ],
        },
        {
          title: "SETTINGS",
          items: [
            { label: "Business Profile", route: "/retail/settings/business-profile" },
            { label: "Stores", route: "/retail/admin/stores" },
            { label: "Receipt Settings", route: "/retail/admin/receipt-settings" },
            { label: "Manage Registers", route: "/retail/admin/registers" },
            { label: "Payment Settings", route: "/retail/admin/payment-settings" },
            { label: "Staff Management", route: "/retail/admin/staff" },
            { label: "Help & Support", route: "/help" },
          ],
        },
      ]
    }

    // Logistics menu (if needed)
    if (businessIndustry === "logistics") {
      return [
        {
          title: "RIDER MANAGEMENT",
          items: [
            { label: "Rider Dashboard", route: "/rider/dashboard" },
            { label: "Riders", route: "/rider/riders" },
            { label: "Deliveries", route: "/rider/deliveries" },
          ],
        },
        {
          title: "SETTINGS",
          items: [
            { label: "Business Profile", route: "/settings/business-profile" },
          ],
        },
      ]
    }

    // Default: return empty array if industry doesn't match any known type
    return []
  }

  const menuSections = useMemo(() => {
    const raw = getMenuSections()
    const resolvedIndustry =
      businessIndustry ?? (pathname?.startsWith("/service/") && urlBusinessId ? "service" : null)

    if (effectiveIndustry === "retail" && navPermsResolved && navRole === "cashier") {
      return [
        {
          title: "RETAIL OPERATIONS",
          items: [{ label: "POS Terminal", route: "/retail/pos" }],
        },
        {
          title: "SETTINGS",
          items: [{ label: "Staff Management", route: "/retail/admin/staff" }],
        },
      ]
    }

    if (
      resolvedIndustry !== "service" ||
      isAccountantFirmUser ||
      !navPermsResolved ||
      !navRole ||
      navRole === "owner"
    ) {
      return raw
    }
    return filterServiceNavSections(raw as Parameters<typeof filterServiceNavSections>[0], {
      role: navRole,
      customPermissions: navCustomPermissions,
    })
  }, [
    businessIndustry,
    pathname,
    urlBusinessId,
    serviceBusinessId,
    isAccountantFirmUser,
    navPermsResolved,
    navRole,
    navCustomPermissions,
    effectiveIndustry,
    sidebarBusinessId,
    effectiveServiceBusinessId,
    petroleumTaxEnabled,
  ])

  // Keep the section that contains the current route expanded so the active item is visible.
  useEffect(() => {
    if (!effectiveIndustry) return
    setExpandedSections((prev) => {
      let changed = false
      const next = { ...prev }
      for (const section of menuSections) {
        const hasActive = section.items.some(
          (item) =>
            !item.skipActiveHighlight &&
            isServiceSidebarNavItemActive(pathname ?? "", item.route)
        )
        if (hasActive && next[section.title] !== true) {
          next[section.title] = true
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [pathname, effectiveIndustry, menuSections])

  /** Warm common service routes so Dashboard / Invoices feel instant after sidebar paints. */
  const servicePrefetchPathSet = useMemo(
    () => new Set(["/service/dashboard", "/service/invoices"]),
    []
  )

  useEffect(() => {
    if (effectiveIndustry !== "service") return
    router.prefetch("/service/dashboard")
    router.prefetch("/service/invoices")
  }, [effectiveIndustry, router])

  const winningNavPathBases = useMemo(
    () => computeWinningSidebarNavPathBases(pathname, menuSections),
    [pathname, menuSections]
  )

  /** Service workspace: sidebar chrome is Finza platform branding; business identity lives on the dashboard. */
  const isServiceWorkspaceRoute = (pathname ?? "").startsWith("/service/")
  const [finzaSidebarSvgFailed, setFinzaSidebarSvgFailed] = useState(false)

  return (
    <>
      {/* Mobile menu button */}
      <button
        type="button"
        onClick={() => setMobileOpen((open) => !open)}
        className="lg:hidden fixed top-4 left-4 z-50 p-2 bg-white dark:bg-slate-900 rounded-lg shadow-lg border border-slate-200 dark:border-slate-700"
        aria-label={mobileOpen ? "Close navigation menu" : "Open navigation menu"}
        aria-expanded={mobileOpen}
        aria-controls="finza-app-sidebar"
      >
        <svg className="w-6 h-6 text-slate-600 dark:text-slate-300" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          {mobileOpen ? (
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
          ) : (
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
          )}
        </svg>
      </button>

      {/* Mobile overlay */}
      {mobileOpen && (
        <div
          className="lg:hidden fixed inset-0 bg-black/40 z-40"
          onClick={() => setMobileOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Sidebar */}
      <aside
        id="finza-app-sidebar"
        className={`
          fixed top-0 left-0 h-full bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 z-40
          w-64 transition-[transform,width] duration-300 ease-in-out
          ${mobileOpen ? "translate-x-0" : "-translate-x-full"}
          lg:translate-x-0
          ${isDesktopRail ? "lg:w-[4.5rem]" : "lg:w-64"}
        `}
      >
        <div className="flex flex-col h-full">
          {/* Sidebar header: Finza platform (service) vs workspace business (retail / legacy routes) */}
          <div
            className={`border-b border-slate-200 dark:border-slate-800 ${
              isServiceWorkspaceRoute
                ? isDesktopRail
                  ? "box-border flex h-auto flex-col items-center gap-1 px-2 py-3"
                  : "box-border flex h-16 items-center gap-1 pl-4 pr-2"
                : isDesktopRail
                  ? "flex flex-col items-center gap-1 px-2 py-3"
                  : "flex items-center gap-1 px-3 py-2"
            }`}
          >
            {isServiceWorkspaceRoute ? (
              <Link
                href="/service/dashboard"
                prefetch
                className={`flex min-h-0 min-w-0 items-center rounded-lg text-left outline-none ring-offset-2 focus-visible:ring-2 focus-visible:ring-slate-400 ${
                  isDesktopRail ? "justify-center p-1" : "flex-1 justify-start"
                }`}
                aria-label="Finza — Service dashboard"
                onClick={() => setMobileOpen(false)}
              >
                {isDesktopRail ? (
                  !finzaSidebarSvgFailed ? (
                    <FinzaIcon
                      size={36}
                      decorative
                      onError={() => setFinzaSidebarSvgFailed(true)}
                    />
                  ) : (
                    <span
                      className="flex h-9 w-9 shrink-0 items-center justify-center"
                      aria-hidden
                    >
                      <span className="h-[10px] w-[10px] shrink-0 rounded-[3px] bg-[#0B1A2F] dark:bg-slate-100" />
                    </span>
                  )
                ) : !finzaSidebarSvgFailed ? (
                  <FinzaLogo
                    width={160}
                    className="dark:brightness-[1.06]"
                    onError={() => setFinzaSidebarSvgFailed(true)}
                  />
                ) : (
                  <>
                    <span
                      className="h-[10px] w-[10px] shrink-0 rounded-[3px] bg-blue-600 dark:bg-blue-500"
                      aria-hidden
                    />
                    <span className="ml-3 text-[30px] font-extrabold leading-none tracking-[-0.03em] text-slate-900 dark:text-white">
                      Finza
                    </span>
                  </>
                )}
              </Link>
            ) : (
              <button
                type="button"
                onClick={() => router.push(businessIndustry === "retail" ? "/retail/dashboard" : "/service/dashboard")}
                className={`min-w-0 rounded-lg text-left outline-none ring-offset-2 focus-visible:ring-2 focus-visible:ring-slate-400 ${
                  isDesktopRail ? "p-1" : "w-full"
                }`}
                aria-label={businessDisplay.name?.trim() || "Workspace dashboard"}
              >
                <div
                  className={`flex min-w-0 items-center ${isDesktopRail ? "justify-center" : "gap-2"}`}
                >
                  <BusinessLogoDisplay
                    logoUrl={businessDisplay.logo_url}
                    businessName={businessDisplay.name?.trim() || "Workspace"}
                    variant="sidebar"
                    rounded="lg"
                    brandingResolved={sidebarBrandingResolved}
                    className="shrink-0"
                  />
                  {!isDesktopRail &&
                    (businessDisplay.name ? (
                      <p
                        className="min-w-0 flex-1 text-sm font-semibold leading-tight text-slate-900 line-clamp-1 dark:text-white"
                        title={businessDisplay.name}
                      >
                        {businessDisplay.name}
                      </p>
                    ) : (
                      <p className="min-w-0 flex-1 text-sm font-semibold leading-tight text-slate-500 dark:text-slate-400">
                        Dashboard
                      </p>
                    ))}
                </div>
              </button>
            )}
            {!isDesktopRail && (
              <button
                type="button"
                onClick={toggleCollapsed}
                className="hidden shrink-0 rounded-md p-2 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-400 lg:inline-flex dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                aria-label="Collapse sidebar"
              >
                <PanelLeftClose className="h-5 w-5" aria-hidden="true" />
              </button>
            )}
            {isDesktopRail && (
              <button
                type="button"
                onClick={toggleCollapsed}
                className="hidden rounded-md p-1.5 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-400 lg:inline-flex dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                aria-label="Expand sidebar"
              >
                <PanelLeft className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </div>

          {/* Navigation */}
          <nav
            className={`flex-1 overflow-y-auto [scrollbar-width:thin] [scrollbar-color:rgba(148,163,184,0.35)_transparent] dark:[scrollbar-color:rgba(100,116,139,0.3)_transparent] [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-slate-300/30 dark:[&::-webkit-scrollbar-thumb]:bg-slate-500/25 ${
              isDesktopRail ? "px-2 py-2" : "p-3 sm:p-4"
            }`}
          >
            {/* Menu Sections */}
            <div className="space-y-1">
              {effectiveIndustry ? (
                menuSections.map((section, sectionIdx) => {
                  const isServiceMenu = effectiveIndustry === "service"
                  const defaultExpanded =
                    section.title === "Operations" ||
                    section.title === "Billing" ||
                    section.title === "Services & Materials" ||
                    section.title === "OPERATIONS" ||
                    section.title === "BILLING" ||
                    section.title === "RETAIL OPERATIONS"
                  const isExpanded =
                    isDesktopRail || (expandedSections[section.title] ?? defaultExpanded)

                  return (
                    <div key={sectionIdx} className={isServiceMenu ? "mb-3" : "mb-2"}>
                      {sectionIdx > 0 && (
                        <div
                          className={`h-px bg-slate-100 dark:bg-slate-800 ${
                            isDesktopRail
                              ? "my-2 mx-1"
                              : isServiceMenu
                                ? "my-3 mx-2"
                                : "my-2 mx-3"
                          }`}
                        />
                      )}
                      {!isDesktopRail && (
                        <button
                          type="button"
                          onClick={() => toggleSection(section.title)}
                          className={
                            isServiceMenu
                              ? "w-full text-left px-3 py-2.5 rounded-lg flex items-center justify-between gap-2 text-xs font-medium text-slate-500 dark:text-slate-400 tracking-wide hover:bg-slate-50 dark:hover:bg-slate-800/70 transition-colors duration-150"
                              : "w-full text-left px-3 py-2 rounded-lg flex items-center justify-between text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-all duration-150"
                          }
                        >
                          <span>{section.title}</span>
                          <ChevronDown
                            className={`w-4 h-4 shrink-0 text-slate-500 dark:text-slate-400 transition-transform duration-200 ${isExpanded ? "rotate-180" : ""}`}
                            aria-hidden="true"
                            strokeWidth={2}
                          />
                        </button>
                      )}
                      {isExpanded && (
                        <div
                          className={
                            isDesktopRail ? "space-y-1" : "mt-1 space-y-0.5"
                          }
                        >
                          {section.items.map((item, itemIdx) => {
                            const active =
                              !item.skipActiveHighlight &&
                              winningNavPathBases.has(
                                pathOnlyFromSidebarRoute(item.route)
                              )
                            const isAccountingClientRoute =
                              item.route.startsWith("/accounting") &&
                              !item.route.includes("control-tower") &&
                              !item.route.includes("/accounting/work")
                            const isServiceClientRoute =
                              item.route.startsWith("/service/ledger") ||
                              item.route.startsWith("/service/accounting") ||
                              item.route.startsWith("/service/reports")
                            const tierBlocked =
                              effectiveIndustry === "service" &&
                              !isAccountantFirmUser &&
                              item.minTier != null &&
                              !canAccessTier(item.minTier)
                            const contextBlocked =
                              (isAccountingClientRoute || isServiceClientRoute) &&
                              !sidebarBusinessId
                            const navLocked = contextBlocked || tierBlocked
                            const target = item.route
                            const tierUpgradeAriaLabel = tierBlocked
                              ? `${upgradeLabel(item.minTier!)}. Opens subscription page.`
                              : undefined

                            const iconRes = isServiceMenu
                              ? getServiceSidebarNavIcon(item.label)
                              : null
                            const IconComponent =
                              iconRes && iconRes !== "cedi" && iconRes !== "invoice_cedi"
                                ? iconRes
                                : null
                            let iconClass =
                              "h-4 w-4 shrink-0 text-slate-600 dark:text-slate-300"
                            if (active) {
                              iconClass =
                                "h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400"
                            } else if (tierBlocked) {
                              iconClass =
                                "h-4 w-4 shrink-0 text-slate-500 dark:text-slate-400"
                            } else if (contextBlocked) {
                              iconClass =
                                "h-4 w-4 shrink-0 text-slate-400 dark:text-slate-500"
                            }

                            let rowClass = isDesktopRail
                              ? "relative flex w-full items-center justify-center rounded-md border-l-2 p-2 text-left text-sm transition-colors duration-150 "
                              : "flex w-full items-center gap-2.5 rounded-md border-l-2 py-2 pl-2 pr-2 text-left text-sm transition-colors duration-150 "
                            if (active) {
                              rowClass +=
                                "border-blue-600 bg-blue-50/90 dark:bg-blue-950/35 dark:border-blue-500 font-semibold text-slate-900 dark:text-slate-100 "
                              if (tierBlocked) {
                                rowClass +=
                                  "cursor-pointer hover:bg-blue-50 dark:hover:bg-blue-950/50 "
                              }
                            } else if (navLocked) {
                              rowClass += "border-transparent "
                              if (tierBlocked) {
                                rowClass +=
                                  "text-slate-600 dark:text-slate-300 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50 "
                              } else {
                                rowClass +=
                                  "text-slate-500 dark:text-slate-400 cursor-not-allowed opacity-90 "
                              }
                            } else {
                              rowClass +=
                                "border-transparent text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800/60 "
                            }

                            const navLabel = tierBlocked
                              ? upgradeLabel(item.minTier!)
                              : item.label

                            const navButton = (
                              <button
                                type="button"
                                aria-label={tierUpgradeAriaLabel ?? navLabel}
                                title={
                                  isDesktopRail
                                    ? undefined
                                    : tierBlocked
                                      ? upgradeLabel(item.minTier!)
                                      : contextBlocked
                                        ? "Select a business to open this page"
                                        : undefined
                                }
                                onMouseEnter={() => {
                                  if (!isServiceMenu || navLocked || tierBlocked) return
                                  const pathOnly = pathOnlyFromSidebarRoute(target)
                                  if (servicePrefetchPathSet.has(pathOnly)) {
                                    router.prefetch(target)
                                  }
                                }}
                                onClick={() => {
                                  if (tierBlocked) {
                                    router.push(
                                      buildServiceSubscriptionSettingsRoute(
                                        effectiveServiceBusinessId
                                      )
                                    )
                                    setMobileOpen(false)
                                    return
                                  }
                                  if (contextBlocked) return
                                  router.push(target)
                                  setMobileOpen(false)
                                }}
                                aria-disabled={
                                  contextBlocked && !tierBlocked ? true : undefined
                                }
                                className={rowClass}
                              >
                                {iconRes === "cedi" ? (
                                  <ServiceSidebarCediMark className={iconClass} />
                                ) : iconRes === "invoice_cedi" ? (
                                  <ServiceSidebarInvoiceCediIcon className={iconClass} />
                                ) : IconComponent ? (
                                  <IconComponent className={iconClass} aria-hidden="true" />
                                ) : isServiceMenu ? (
                                  <span className="w-4 shrink-0" aria-hidden />
                                ) : null}
                                {!isDesktopRail && (
                                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                                )}
                                {!isDesktopRail && tierBlocked && (
                                  <span className="inline-flex items-center gap-1 shrink-0 rounded-full bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-400">
                                    <Lock className="h-3 w-3 opacity-90" aria-hidden="true" />
                                    Upgrade
                                  </span>
                                )}
                                {isDesktopRail && tierBlocked && (
                                  <Lock
                                    className="absolute right-0.5 top-0.5 h-2.5 w-2.5 text-amber-600 dark:text-amber-400"
                                    aria-hidden="true"
                                  />
                                )}
                              </button>
                            )

                            return isDesktopRail ? (
                              <SidebarNavTooltip key={itemIdx} label={navLabel}>
                                {navButton}
                              </SidebarNavTooltip>
                            ) : (
                              <div key={itemIdx}>{navButton}</div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )
                })
              ) : (
                <div className="px-3 py-2 text-sm text-slate-400 dark:text-slate-500">
                  Loading menu...
                </div>
              )}
            </div>
          </nav>

          {/* Sidebar Footer */}
          <div
            className={`border-t border-slate-200 dark:border-slate-800 space-y-1 ${
              isDesktopRail ? "p-2" : "p-3"
            }`}
          >
            {isDesktopRail ? (
              <SidebarNavTooltip label="Logout">
                <button
                  type="button"
                  onClick={async () => {
                    clearTabIndustryMode()
                    clearSelectedBusinessId()
                    beginSharedJsonGetAuthLogout()
                    await supabase.auth.signOut()
                    router.push("/login")
                  }}
                  className="flex w-full items-center justify-center rounded-md p-2 text-slate-600 transition-colors hover:bg-red-50 hover:text-red-600 dark:text-slate-400 dark:hover:bg-red-950/30 dark:hover:text-red-400"
                  aria-label="Logout"
                >
                  <LogOut className="h-4 w-4 shrink-0" aria-hidden="true" />
                </button>
              </SidebarNavTooltip>
            ) : (
              <button
                type="button"
                onClick={async () => {
                  clearTabIndustryMode()
                  clearSelectedBusinessId()
                  beginSharedJsonGetAuthLogout()
                  await supabase.auth.signOut()
                  router.push("/login")
                }}
                className="w-full flex items-center gap-2 px-3 py-2 rounded-md text-sm text-slate-600 dark:text-slate-400 hover:bg-red-50 dark:hover:bg-red-950/30 hover:text-red-600 dark:hover:text-red-400 transition-colors"
              >
                <LogOut className="w-4 h-4 shrink-0" aria-hidden="true" />
                Logout
              </button>
            )}
          </div>
        </div>
      </aside>
    </>
  )
}

