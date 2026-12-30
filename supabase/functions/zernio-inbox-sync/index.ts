import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "@supabase/supabase-js"

// Pulls Zernio inbox chats (Facebook, Instagram, WhatsApp) into Supabase:
// zernio_messaging_accounts, zernio_conversations (with the Meta ad, campaign and
// ad set the chat came from) and zernio_messages. Database triggers then tag
// each row, pick out phones the patient typed and link chats to CRM leads.
// Reads only. Called every few minutes; each run continues from where the last stopped.

type Row = Record<string, unknown>
const rec = (v: unknown): Row => v && typeof v === "object" && !Array.isArray(v) ? v as Row : {}
const str = (v: unknown) => typeof v === "string" && v.trim() ? v : null
const API = "https://api.zernio.com/v2"
const INBOX_PLATFORMS = new Set(["facebook", "instagram", "whatsapp"])
const RUN_BUDGET_MS = 100_000

async function equalSecret(a: string, b: string) {
  const enc = new TextEncoder()
  const [x, y] = await Promise.all([a, b].map((v) => crypto.subtle.digest("SHA-256", enc.encode(v))))
  const l = new Uint8Array(x), r = new Uint8Array(y)
  let d = 0
  for (let i = 0; i < l.length; i++) d |= l[i] ^ r[i]
  return d === 0
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 })
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  if (!serviceKey || !await equalSecret(req.headers.get("authorization") ?? "", `Bearer ${serviceKey}`))
    return new Response("Unauthorized", { status: 401 })
  const apiKey = Deno.env.get("ZERNIO_API_KEY") ?? ""
  if (!apiKey) return Response.json({ status: "refused", reason: "zernio_api_key_missing" }, { status: 409 })

  const body = await req.json().catch(() => ({})) as Row
  const firstSince = str(body.since) ?? new Date(Date.now() - 14 * 86_400_000).toISOString()
  const db = createClient(Deno.env.get("SUPABASE_URL") ?? "", serviceKey, { auth: { persistSession: false } })
  const deadline = Date.now() + RUN_BUDGET_MS
  const stats = { accounts: 0, conversations: 0, messages: 0, errors: [] as string[] }

  async function zernio(path: string) {
    const res = await fetch(`${API}${path}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(Math.max(1000, Math.min(20_000, deadline - Date.now()))),
    })
    const json = rec(await res.json().catch(() => ({})))
    if (!res.ok) throw new Error(`zernio_${res.status}_${String(json.code ?? "error")}`)
    return json
  }

  try {
    // 1. Messaging accounts.
    const accounts: Row[] = []
    for (const category of ["social", "communication"]) {
      const page = await zernio(`/accounts?category=${category}&limit=100`)
      for (const a of (page.data as Row[] | undefined) ?? []) {
        if (!INBOX_PLATFORMS.has(String(a.platform))) continue
        accounts.push(a)
      }
    }
    const now = new Date().toISOString()
    if (accounts.length) {
      const { error } = await db.from("zernio_messaging_accounts").upsert(accounts.map((a) => ({
        zernio_account_id: String(a.id),
        profile_id: str(a.profileId),
        platform: String(a.platform),
        platform_account_id: str(a.platformUserId),
        page_id: str(String(a.platformUserId ?? "").split(":page:")[1]),
        display_name: str(a.displayName),
        username: str(a.username),
        connection_status: str(a.status),
        source_updated_at: str(a.updatedAt),
        synced_at: now,
      })), { onConflict: "zernio_account_id" })
      if (error) throw new Error("accounts_upsert_failed")
    }
    stats.accounts = accounts.length

    // 2. Conversations changed since the last run, and their newest messages.
    for (const account of accounts) {
      const accountId = String(account.id)
      const { data: state } = await db.from("zernio_sync_state").select("next_cursor")
        .eq("sync_kind", "inbox_conversations").eq("scope_id", accountId).maybeSingle()
      // State is {"since": ISO time, "cursor": page cursor to resume a pass cut short}.
      let saved: Row = {}
      try { saved = rec(JSON.parse(String(state?.next_cursor ?? "{}"))) } catch { saved = {} }
      const since = str(saved.since) ?? firstSince
      await db.from("zernio_sync_state").upsert({ sync_kind: "inbox_conversations", scope_id: accountId,
        last_started_at: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "sync_kind,scope_id" })

      let cursor: string | null = str(saved.cursor)
      let pageCursor: string | null = cursor
      let nextSince: string | null = null
      let finished = false
      while (Date.now() < deadline) {
        const q = new URLSearchParams({ accountId, updatedSince: since, limit: "50", include: "adAttribution,referral,unreadCount" })
        pageCursor = cursor
        if (cursor) q.set("cursor", cursor)
        const page = await zernio(`/conversations?${q}`)
        const convs = (page.data as Row[] | undefined) ?? []
        nextSince = str(rec(page.sync).nextUpdatedSince) ?? nextSince

        for (const c of convs) {
          if (Date.now() > deadline) break
          const ad = rec(c.adAttribution), meta = rec(c.metadata), ref = rec(c.referral)
          const adId = str(ad.adId) ?? str(meta.meta_ad_id) ?? str(ref.adId)
          const { participantPicture: _pic, ...raw } = c
          const { error: convError } = await db.from("zernio_conversations").upsert({
            zernio_conversation_id: String(c.id),
            zernio_account_id: accountId,
            platform: String(c.platform ?? account.platform),
            platform_conversation_id: str(c.platformConversationId),
            participant_id: str(c.participantId),
            participant_name: str(c.participantName),
            page_id: str(c.pageId),
            status: str(c.status),
            unread_count: typeof c.unreadCount === "number" ? c.unreadCount : null,
            last_message_at: str(c.updatedTime),
            source_updated_at: str(c.updatedAt),
            ad_attribution: Object.keys(ad).length ? ad : null,
            referral: Object.keys(ref).length ? ref : null,
            meta_ad_id: adId,
            meta_ad_name: str(ad.name) ?? str(meta.meta_ad_title),
            meta_campaign_id: str(ad.campaignId),
            meta_campaign_name: str(ad.campaignName),
            meta_adset_id: str(ad.adSetId),
            meta_adset_name: str(ad.adSetName),
            meta_ad_account_id: str(ad.adAccountId),
            meta_ad_post_id: str(ad.platformPostId) ?? str(meta.meta_ad_post_id),
            ad_captured_at: str(meta.meta_ad_captured_at) ?? str(ref.capturedAt),
            raw,
            synced_at: new Date().toISOString(),
          }, { onConflict: "zernio_conversation_id" })
          if (convError) { stats.errors.push("conversation_upsert_failed"); continue }
          stats.conversations++

          const mq = new URLSearchParams({ limit: "50", sort: "sent-desc", view: "full", accountId })
          const msgs = (rec(await zernio(`/conversations/${encodeURIComponent(String(c.id))}/messages?${mq}`)).data as Row[] | undefined) ?? []
          const rows = msgs.reverse().map((m) => ({
            zernio_message_id: String(m.id),
            zernio_conversation_id: String(c.id),
            zernio_account_id: accountId,
            platform: str(m.platform) ?? String(c.platform ?? account.platform),
            direction: str(m.direction),
            message_text: str(m.message),
            sender_id: str(m.senderId),
            sender_name: str(m.senderName),
            sent_at: str(m.sentAt) ?? str(m.createdAt),
            attachments: Array.isArray(m.attachments) ? m.attachments : [],
            raw: m,
            synced_at: new Date().toISOString(),
          }))
          if (rows.length) {
            // New messages only: a stored message keeps its tags and lead link.
            const { error: msgError } = await db.from("zernio_messages")
              .upsert(rows, { onConflict: "zernio_message_id", ignoreDuplicates: true })
            if (msgError) stats.errors.push("messages_upsert_failed")
            else stats.messages += rows.length
          }
        }
        const pag = rec(page.pagination)
        cursor = pag.hasMore ? str(pag.nextCursor) : null
        if (!cursor) { finished = true; break }
      }

      const stamp = new Date().toISOString()
      // Move the window forward only after a full pass; otherwise resume the page we were on.
      await db.from("zernio_sync_state").upsert({
        sync_kind: "inbox_conversations", scope_id: accountId,
        next_cursor: JSON.stringify(finished ? { since: nextSince ?? stamp } : { since, cursor: pageCursor }),
        ...(finished ? { last_success_at: stamp } : {}),
        updated_at: stamp,
      }, { onConflict: "sync_kind,scope_id" })
      if (Date.now() > deadline) break
    }
  } catch (e) {
    stats.errors.push(String((e as Error).message ?? e))
    await db.from("zernio_sync_state").upsert({ sync_kind: "inbox_conversations", scope_id: "_run",
      last_error_at: new Date().toISOString(), last_error_message: stats.errors.at(-1), updated_at: new Date().toISOString() },
      { onConflict: "sync_kind,scope_id" })
  }
  return Response.json({ status: stats.errors.length ? "partial" : "ok", ...stats })
})
