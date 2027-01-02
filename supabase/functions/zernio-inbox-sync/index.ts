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
  const db = createClient(Deno.env.get("SUPABASE_URL") ?? "", serviceKey, { auth: { persistSession: false } })
  // Full access with the service key; the scheduler's public key runs at most every 2 minutes.
  const auth = req.headers.get("authorization") ?? ""
  let allowed = !!serviceKey && await equalSecret(auth, `Bearer ${serviceKey}`)
  if (!allowed) {
    const { data: pub } = await db.rpc("zernio_runtime_secret", { p_name: "SUPABASE_PUBLISHABLE_KEY" })
    if (typeof pub === "string" && pub && await equalSecret(auth, `Bearer ${pub}`)) {
      const { data: s } = await db.from("zernio_sync_state").select("last_started_at").eq("sync_kind", "inbox").eq("scope_id", "_scheduler").maybeSingle()
      allowed = !s?.last_started_at || Date.now() - Date.parse(String(s.last_started_at)) > 120_000
    }
  }
  if (!allowed) return new Response("Unauthorized", { status: 401 })
  const runStart = new Date().toISOString()
  await db.from("zernio_sync_state").upsert({ sync_kind: "inbox", scope_id: "_scheduler", last_started_at: runStart, updated_at: runStart }, { onConflict: "sync_kind,scope_id" })
  const apiKey = Deno.env.get("ZERNIO_API_KEY") ?? ""
  if (!apiKey) return Response.json({ status: "refused", reason: "zernio_api_key_missing" }, { status: 409 })

  const body = await req.json().catch(() => ({})) as Row
  const firstSince = str(body.since) ?? new Date(Date.now() - 14 * 86_400_000).toISOString()
  const deadline = Date.now() + RUN_BUDGET_MS
  const stats = { accounts: 0, conversations: 0, messages: 0, errors: [] as string[] }

  async function zernio(path: string) {
    const res = await fetch(`${API}${path}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(Math.max(1000, Math.min(20_000, deadline - Date.now()))),
    })
    const json = rec(await res.json().catch(() => ({})))
    if (!res.ok) throw new Error(`zernio_${res.status}_${String(json.code ?? "error")}_${String(json.param ?? "")}`)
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

      // Stored newest-message time per chat, so unchanged chats are skipped.
      const known = new Map<string, number>()
      {
        const { data: rows } = await db.from("zernio_conversations").select("zernio_conversation_id, last_message_at")
          .eq("zernio_account_id", accountId)
        for (const r of rows ?? []) if (r.last_message_at) known.set(String(r.zernio_conversation_id), Date.parse(String(r.last_message_at)))
      }
      const isNewer = (c: Row) => {
        const t = Date.parse(String(c.updatedTime ?? ""))
        const k = known.get(String(c.id))
        return k === undefined || !Number.isFinite(t) || t > k
      }
      const processConv = async (c: Row) => {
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
              // last_message_at is written only after the messages are saved (below),
              // so a chat whose messages failed to load is tried again next run.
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
            if (convError) { stats.errors.push(`conversation_upsert_failed:${convError.message}`); return }
            stats.conversations++

            const mq = new URLSearchParams({ limit: "50", sort: "sent-desc", accountId })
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
            // Page labels on a Messenger chat (Meta's own ad_id.* labels are kept but not tagged).
            if (String(c.platform) === "facebook") {
              try {
                const lp = await zernio(`/conversations/${encodeURIComponent(String(c.id))}/labels?accountId=${encodeURIComponent(accountId)}`)
                const labels = ((lp.data as Row[] | undefined) ?? []).filter((l) => str(l.id) && str(l.name))
                await db.from("zernio_conversation_labels").delete().eq("zernio_conversation_id", String(c.id))
                if (labels.length) await db.from("zernio_conversation_labels").upsert(labels.map((l) => ({
                  zernio_conversation_id: String(c.id), label_id: String(l.id), label_name: String(l.name), synced_at: new Date().toISOString(),
                })), { onConflict: "zernio_conversation_id,label_id" })
                await db.from("zernio_conversations").update({ page_labels: [...new Set(labels.map((l) => String(l.name)))] })
                  .eq("zernio_conversation_id", String(c.id))
              } catch (e) { stats.errors.push(`labels_read_failed:${String((e as Error).message ?? e)}`) }
            }
            if (rows.length) {
              // New messages only: a stored message keeps its tags and lead link.
              const { error: msgError } = await db.from("zernio_messages")
                .upsert(rows, { onConflict: "zernio_message_id", ignoreDuplicates: true })
              if (msgError) { stats.errors.push(`messages_upsert_failed:${msgError.message}`); return }
              stats.messages += rows.length
            }
            await db.from("zernio_conversations").update({ last_message_at: str(c.updatedTime) })
              .eq("zernio_conversation_id", String(c.id))
        known.set(String(c.id), Date.parse(String(c.updatedTime ?? "")) || Date.now())
      }
      const tryConv = async (c: Row) => {
        try { await processConv(c) } catch (e) { stats.errors.push(`conversation_failed:${String((e as Error).message ?? e)}`) }
      }

      // a. Newest chats first, every run, so new patients show up within 5 minutes.
      {
        try {
          const fq = new URLSearchParams({ accountId, sort: "last-message-desc", limit: "50", include: "adAttribution,referral,unreadCount" })
          const fresh = (rec(await zernio(`/conversations?${fq}`)).data as Row[] | undefined) ?? []
          for (const c of fresh) {
            if (Date.now() > deadline) break
            if (isNewer(c)) await tryConv(c)
          }
        } catch (e) { stats.errors.push(`newest_read_failed:${String((e as Error).message ?? e)}`) }
      }

      // b. Catch-up pass over everything changed since the last full pass.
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
          if (isNewer(c)) await tryConv(c)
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
