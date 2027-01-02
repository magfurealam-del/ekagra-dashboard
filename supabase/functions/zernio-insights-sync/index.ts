import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "@supabase/supabase-js"

// Pulls Zernio data that changes more slowly than chats, into Supabase:
//   contacts (tags, custom fields)      -> zernio_contacts, then onto chats
//   the Page's Messenger label list     -> zernio_account_conversation_labels
//   daily inbox stats and reply times   -> zernio_inbox_metrics_daily
//   ads and their daily results         -> zernio_ad_accounts, zernio_ads, zernio_ad_metrics_daily
// Reads only. Each run is bounded and picks up where the last one stopped.

type Row = Record<string, unknown>
const rec = (v: unknown): Row => v && typeof v === "object" && !Array.isArray(v) ? v as Row : {}
const str = (v: unknown) => typeof v === "string" && v.trim() ? v : null
const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : null
const API = "https://api.zernio.com/v2"
const RUN_BUDGET_MS = 130_000
const KIND = "insights"

async function equalSecret(a: string, b: string) {
  const enc = new TextEncoder()
  const [x, y] = await Promise.all([a, b].map((v) => crypto.subtle.digest("SHA-256", enc.encode(v))))
  const l = new Uint8Array(x), r = new Uint8Array(y)
  let d = 0
  for (let i = 0; i < l.length; i++) d |= l[i] ^ r[i]
  return d === 0
}
const dhakaDate = (offsetDays: number) =>
  new Date(Date.now() + 6 * 3_600_000 - offsetDays * 86_400_000).toISOString().slice(0, 10)

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 })
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  const db = createClient(Deno.env.get("SUPABASE_URL") ?? "", serviceKey, { auth: { persistSession: false } })

  // Full access with the service key; the scheduler's public key runs at most every 10 minutes.
  const auth = req.headers.get("authorization") ?? ""
  let allowed = !!serviceKey && await equalSecret(auth, `Bearer ${serviceKey}`)
  if (!allowed) {
    const { data: pub } = await db.rpc("zernio_runtime_secret", { p_name: "SUPABASE_PUBLISHABLE_KEY" })
    if (typeof pub === "string" && pub && await equalSecret(auth, `Bearer ${pub}`)) {
      const { data: s } = await db.from("zernio_sync_state").select("last_started_at").eq("sync_kind", KIND).eq("scope_id", "_scheduler").maybeSingle()
      allowed = !s?.last_started_at || Date.now() - Date.parse(String(s.last_started_at)) > 600_000
    }
  }
  if (!allowed) return new Response("Unauthorized", { status: 401 })
  const startedAt = new Date().toISOString()
  await db.from("zernio_sync_state").upsert({ sync_kind: KIND, scope_id: "_scheduler", last_started_at: startedAt, updated_at: startedAt }, { onConflict: "sync_kind,scope_id" })

  const apiKey = Deno.env.get("ZERNIO_API_KEY") ?? ""
  if (!apiKey) return Response.json({ status: "refused", reason: "zernio_api_key_missing" }, { status: 409 })
  const deadline = Date.now() + RUN_BUDGET_MS
  const stats: Row = { contacts: 0, labels: 0, inbox_days: 0, ads: 0, ad_days: 0, errors: [] as string[] }
  const errors = stats.errors as string[]

  async function zernio(path: string) {
    const res = await fetch(`${API}${path}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(Math.max(1000, Math.min(25_000, deadline - Date.now()))),
    })
    const json = rec(await res.json().catch(() => ({})))
    if (!res.ok) throw new Error(`zernio_${res.status}_${String(json.code ?? "error")}_${String(json.param ?? "")}`)
    return json
  }
  async function step(name: string, fn: () => Promise<void>) {
    if (Date.now() > deadline) return
    try { await fn() } catch (e) { errors.push(`${name}:${String((e as Error).message ?? e)}`) }
  }

  const { data: inboxAccounts } = await db.from("zernio_messaging_accounts").select("zernio_account_id,platform")

  // 1. Contacts, a rolling pass of up to 5 pages per run.
  await step("contacts", async () => {
    const { data: state } = await db.from("zernio_sync_state").select("next_cursor").eq("sync_kind", "contacts").eq("scope_id", "all").maybeSingle()
    let cursor = str(state?.next_cursor)
    for (let i = 0; i < 5 && Date.now() < deadline; i++) {
      const q = new URLSearchParams({ limit: "100" })
      if (cursor) q.set("cursor", cursor)
      const page = await zernio(`/contacts?${q}`)
      const rows = ((page.data as Row[] | undefined) ?? []).map((c) => {
        const ch = rec(c.channel)
        return {
          zernio_contact_id: String(c.id), profile_id: str(c.profileId), name: str(c.name),
          platform: str(ch.platform), platform_identifier: str(ch.platformIdentifier),
          tags: Array.isArray(c.tags) ? c.tags.map(String) : [],
          custom_fields: Object.keys(rec(c.customFields)).length ? rec(c.customFields) : {},
          is_subscribed: typeof c.isSubscribed === "boolean" ? c.isSubscribed : null,
          is_blocked: typeof c.isBlocked === "boolean" ? c.isBlocked : null,
          messages_sent_count: num(c.messagesSentCount), messages_received_count: num(c.messagesReceivedCount),
          last_message_received_at: str(c.lastMessageReceivedAt),
          source_created_at: str(c.createdAt), source_updated_at: str(c.updatedAt),
          synced_at: new Date().toISOString(),
        }
      })
      const unique = [...new Map(rows.map((r) => [r.zernio_contact_id, r])).values()]
      if (unique.length) {
        const { error } = await db.from("zernio_contacts").upsert(unique, { onConflict: "zernio_contact_id" })
        if (error) throw new Error(`contacts_upsert_failed:${error.message}`)
        stats.contacts = Number(stats.contacts) + unique.length
      }
      const pag = rec(page.pagination)
      cursor = pag.hasMore ? str(pag.nextCursor) : null
      if (!cursor) break
    }
    await db.from("zernio_sync_state").upsert({ sync_kind: "contacts", scope_id: "all", next_cursor: cursor,
      ...(cursor ? {} : { last_success_at: new Date().toISOString() }), updated_at: new Date().toISOString() }, { onConflict: "sync_kind,scope_id" })
    await db.rpc("refresh_zernio_contact_tags")
  })

  // 2. The Page's Messenger labels.
  await step("labels", async () => {
    for (const a of (inboxAccounts ?? []).filter((x) => x.platform === "facebook")) {
      const page = await zernio(`/accounts/${encodeURIComponent(String(a.zernio_account_id))}/conversation-labels`)
      const seen = new Map<string, string>()
      for (const l of (page.data as Row[] | undefined) ?? []) if (str(l.id) && str(l.name)) seen.set(String(l.id), String(l.name))
      const now = new Date().toISOString()
      if (seen.size) {
        await db.from("zernio_account_conversation_labels").update({ is_current: false }).eq("zernio_account_id", a.zernio_account_id)
        const { error } = await db.from("zernio_account_conversation_labels").upsert([...seen].map(([id, name]) => ({
          zernio_account_id: a.zernio_account_id, label_id: id, label_name: name, is_current: true, synced_at: now,
        })), { onConflict: "zernio_account_id,label_id" })
        if (error) throw new Error(`labels_upsert_failed:${error.message}`)
        stats.labels = Number(stats.labels) + seen.size
      }
    }
  })

  // 3. Daily inbox stats and reply times, last 3 days in Dhaka.
  await step("inbox_metrics", async () => {
    const metrics = "received,sent,messages,read,failed,conversations,replied,responseTimeMedian,responseTimeP90,responseTimeP99,responseTimeMean,responseTimeMin,responseTimeMax"
    for (const a of inboxAccounts ?? []) {
      const q = new URLSearchParams({ accountId: String(a.zernio_account_id), fromDate: dhakaDate(2), toDate: dhakaDate(0), granularity: "day", metrics })
      const page = await zernio(`/metrics/inbox?${q}`)
      const stale = rec(page.meta).stale === true
      const rows = ((page.data as Row[] | undefined) ?? []).map((d) => {
        const m = rec(d.metrics)
        return {
          zernio_account_id: a.zernio_account_id, metric_date: String(d.date),
          received_count: num(m.received) ?? 0, sent_count: num(m.sent) ?? 0, messages_count: num(m.messages) ?? 0,
          read_count: num(m.read) ?? 0, failed_count: num(m.failed) ?? 0, conversations_count: num(m.conversations) ?? 0,
          replied_count: num(m.replied) ?? 0,
          response_time_median: num(m.responseTimeMedian), response_time_p90: num(m.responseTimeP90),
          response_time_p99: num(m.responseTimeP99), response_time_mean: num(m.responseTimeMean),
          response_time_min: num(m.responseTimeMin), response_time_max: num(m.responseTimeMax),
          is_stale: stale, fetched_at: new Date().toISOString(),
        }
      })
      if (rows.length) {
        const { error } = await db.from("zernio_inbox_metrics_daily").upsert(rows, { onConflict: "zernio_account_id,metric_date" })
        if (error) throw new Error(`inbox_metrics_upsert_failed:${error.message}`)
        stats.inbox_days = Number(stats.inbox_days) + rows.length
      }
    }
  })

  // 4. Ad accounts, ads and each ad's results per day (today and the 2 days before, as Meta revises them). Runs once a day.
  await step("ads", async () => {
    const accountsPage = await zernio(`/accounts?category=ads&limit=100`)
    const adAccounts = ((accountsPage.data as Row[] | undefined) ?? []).filter((a) => a.platform === "metaads")
    if (adAccounts.length) {
      const { error } = await db.from("zernio_ad_accounts").upsert(adAccounts.map((a) => ({
        zernio_ad_account_id: String(a.id), zernio_connection_account_id: String(a.id), profile_id: str(a.profileId),
        platform: "metaads", platform_ad_account_id: str(String(a.platformUserId ?? "").split(":adaccount:")[1]),
        account_name: str(a.displayName), connection_status: str(a.status), source_updated_at: str(a.updatedAt),
        synced_at: new Date().toISOString(),
      })), { onConflict: "zernio_ad_account_id" })
      if (error) throw new Error("ad_accounts_upsert_failed")
    }
    // Today and the 2 days before every run, plus up to 10 older days per run
    // until 90 days of history are stored.
    const { data: bfState } = await db.from("zernio_sync_state").select("next_cursor")
      .eq("sync_kind", "ads_backfill").eq("scope_id", "all").maybeSingle()
    const bfFrom = Math.max(3, Number(bfState?.next_cursor ?? 3) || 3)
    const bfTo = 90
    const offsets = [0, 1, 2]
    for (let o = bfFrom; o < bfTo; o++) offsets.push(o)
    for (const offset of offsets) {
      for (const acct of adAccounts) {
        const day = dhakaDate(offset)
        let cursor: string | null = null
        do {
          if (Date.now() > deadline) return
          const q = new URLSearchParams({ accountId: String(acct.id), include: "metrics", fromDate: day, toDate: day, limit: "100" })
          if (cursor) q.set("cursor", cursor)
          const page = await zernio(`/ad-accounts/all/ads?${q}`)
          const ads = (page.data as Row[] | undefined) ?? []
          const now = new Date().toISOString()
          const adRows = ads.map((ad) => ({
            zernio_ad_id: String(ad.id), zernio_ad_account_id: String(acct.id),
            platform_ad_account_id: str(ad.platformAdAccountId), platform_ad_id: str(ad.platformAdId),
            platform_campaign_id: str(ad.platformCampaignId), campaign_name: str(ad.campaignName),
            platform_adset_id: str(ad.platformAdSetId), adset_name: str(ad.adSetName), ad_name: str(ad.name),
            primary_headline: null, creative_headlines: [], creative_type: str(ad.creativeType),
            ad_status: str(ad.status), is_external: ad.isExternal === true, currency: str(ad.currency),
            platform_created_at: str(ad.platformCreatedAt), source_updated_at: str(ad.updatedAt), synced_at: now,
          }))
          if (adRows.length) {
            const { error } = await db.from("zernio_ads").upsert(adRows, { onConflict: "zernio_ad_id" })
            if (error) throw new Error("ads_upsert_failed")
            if (offset === 0) stats.ads = Number(stats.ads) + adRows.length
          }
          const stale = rec(page.meta).stale === true, backfill = rec(page.meta).backfillPending === true
          const metricRows = ads.filter((ad) => Object.keys(rec(ad.metrics)).length).map((ad) => {
            const m = rec(ad.metrics), funnel = rec(m.funnel), breakdown = rec(m.engagementBreakdown)
            return {
              zernio_ad_id: String(ad.id), metric_date: day, currency: str(ad.currency),
              spend: num(m.spend), impressions: num(m.impressions), reach: num(m.reach), clicks: num(m.clicks),
              conversions: num(m.conversions), conversions_by_type: rec(m.actions),
              messaging_conversations_started: num(funnel.messagingConversationsStarted),
              link_clicks: num(breakdown.linkClicks), cost_per_result: num(m.costPerConversion),
              raw_metrics: m, is_stale: stale, backfill_pending: backfill,
              source_synced_at: str(m.lastSyncedAt) ? new Date(String(m.lastSyncedAt).replace(" ", "T") + "Z").toISOString() : null,
              fetched_at: now,
            }
          })
          if (metricRows.length) {
            const { error } = await db.from("zernio_ad_metrics_daily").upsert(metricRows, { onConflict: "zernio_ad_id,metric_date" })
            if (error) throw new Error("ad_metrics_upsert_failed")
            stats.ad_days = Number(stats.ad_days) + metricRows.length
          }
          const pag = rec(page.pagination)
          cursor = pag.hasMore ? str(pag.nextCursor) : null
        } while (cursor)
      }
      // Save history progress after each older day is stored for every account.
      if (offset >= bfFrom) {
        await db.from("zernio_sync_state").upsert({ sync_kind: "ads_backfill", scope_id: "all", next_cursor: String(offset + 1),
          ...(offset + 1 >= bfTo ? { last_success_at: new Date().toISOString() } : {}), updated_at: new Date().toISOString() },
          { onConflict: "sync_kind,scope_id" })
      }
    }
  })

  // Copy Zernio's ad days into the Meta ad table wherever the daily Meta read hasn't filled them.
  {
    const { error } = await db.rpc("refresh_meta_ad_daily_from_zernio")
    if (error) errors.push(`meta_table_refresh_failed:${error.message}`)
  }

  const done = new Date().toISOString()
  await db.from("zernio_sync_state").upsert({ sync_kind: KIND, scope_id: "_scheduler",
    ...(errors.length ? { last_error_at: done, last_error_message: errors.at(-1) } : { last_success_at: done }), updated_at: done },
    { onConflict: "sync_kind,scope_id" })
  return Response.json({ status: errors.length ? "partial" : "ok", ...stats })
})
