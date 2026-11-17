/**
 * Server-side loaders for UPPF and dealer financial accounting (Stage 07).
 *
 * Reads use the caller's Supabase client so tenant RLS applies. Write actions
 * go through the authorized service-role API routes, never from the browser.
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import type {
  FinancialCategory,
  FinancialConfigRow,
  FinancialEventRow,
  FinancialReviewRow,
} from "./types"

export type FinancialAccountOption = {
  id: string
  code: string
  name: string
  type: string
}

export type FinancialDataset = {
  configs: FinancialConfigRow[]
  events: FinancialEventRow[]
  reviews: FinancialReviewRow[]
  accounts: FinancialAccountOption[]
}

export async function loadFinancialDataset(
  supabase: SupabaseClient,
  businessId: string,
  category: FinancialCategory
): Promise<FinancialDataset> {
  const [{ data: configRows }, { data: eventRows }, { data: accountRows }] = await Promise.all([
    supabase
      .from("petroleum_financial_configs")
      .select("*")
      .eq("business_id", businessId)
      .order("event_type", { ascending: true })
      .order("version", { ascending: false }),
    supabase
      .from("petroleum_financial_events")
      .select("*")
      .eq("business_id", businessId)
      .like("event_type", `${category}_%`)
      .order("business_date", { ascending: false })
      .order("received_at", { ascending: false })
      .limit(250),
    supabase
      .from("accounts")
      .select("id, code, name, type")
      .eq("business_id", businessId)
      .is("deleted_at", null)
      .order("code", { ascending: true }),
  ])

  const events = (eventRows ?? []) as FinancialEventRow[]
  const eventIds = new Set(events.map((event) => event.id))
  let reviews: FinancialReviewRow[] = []
  if (eventIds.size > 0) {
    const { data: reviewRows } = await supabase
      .from("petroleum_batch_reviews")
      .select("*")
      .eq("business_id", businessId)
      .eq("subject_type", "financial_event")
      .order("created_at", { ascending: false })
      .limit(500)
    reviews = ((reviewRows ?? []) as FinancialReviewRow[]).filter(
      (review) => review.financial_event_id != null && eventIds.has(review.financial_event_id)
    )
  }

  return {
    configs: (configRows ?? []) as FinancialConfigRow[],
    events,
    reviews,
    accounts: (accountRows ?? []) as FinancialAccountOption[],
  }
}

export async function loadFinancialEvent(
  supabase: SupabaseClient,
  businessId: string,
  eventId: string
): Promise<FinancialEventRow | null> {
  const { data } = await supabase
    .from("petroleum_financial_events")
    .select("*")
    .eq("business_id", businessId)
    .eq("id", eventId)
    .maybeSingle()
  return (data as FinancialEventRow | null) ?? null
}

export async function loadFinancialReview(
  supabase: SupabaseClient,
  reviewId: string
): Promise<FinancialReviewRow | null> {
  const { data } = await supabase
    .from("petroleum_batch_reviews")
    .select("*")
    .eq("id", reviewId)
    .eq("subject_type", "financial_event")
    .maybeSingle()
  return (data as FinancialReviewRow | null) ?? null
}

export async function loadFinancialConfig(
  supabase: SupabaseClient,
  businessId: string,
  configId: string
): Promise<FinancialConfigRow | null> {
  const { data } = await supabase
    .from("petroleum_financial_configs")
    .select("*")
    .eq("business_id", businessId)
    .eq("id", configId)
    .maybeSingle()
  return (data as FinancialConfigRow | null) ?? null
}

export function latestReviewForEvent(
  reviews: FinancialReviewRow[],
  eventId: string,
  kind: "original" | "reversal" = "original"
): FinancialReviewRow | null {
  return (
    reviews
      .filter(
        (review) =>
          review.financial_event_id === eventId && review.review_kind === kind
      )
      .sort((a, b) => (a.prepared_at < b.prepared_at ? 1 : -1))[0] ?? null
  )
}
