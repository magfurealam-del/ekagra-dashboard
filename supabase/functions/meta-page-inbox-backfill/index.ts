import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "@supabase/supabase-js"

// One-off review of the Ekagra Page's older Messenger chats (Oct 1 to Dec 27,
// before Zernio), asked for by Magfur on Dec 30. Reads only. For each chat it
// keeps the ad it came from (Meta's ad_id.* label) and the phone numbers the
// patient typed; message text is passed to the database for phone extraction
// and not stored. Each run continues from the saved page cursor.

type Row = Record<string, unknown>
const rec = (v: unknown): Row => v && typeof v === "object" && !Array.isArray(v) ? v as Row : {}
const str = (v: unknown) => typeof v === "string" && v.trim() ? v : null
const PAGE_ID = "185555891300000"
const GRAPH = "https://graph.facebook.com/v21.0"
const STOP_BEFORE = Date.parse("2026-10-01T00:00:00+06:00")
const RUN_BUDGET_MS = 100_000
const MAX_MESSAGES = 300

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
  const auth = req.headers.get("authorization") ?? ""
  let allowed = !!serviceKey && await equalSecret(auth, `Bearer ${serviceKey}`)
  const { data: st } = await db.from("zernio_sync_state").select("next_cursor, last_started_at, last_completed_date")
    .eq("sync_kind", "page_inbox_backfill").eq("scope_id", "all").maybeSingle()
  if (!allowed) {
    const { data: pub } = await db.rpc("zernio_runtime_secret", { p_name: "SUPABASE_PUBLISHABLE_KEY" })
    if (typeof pub === "string" && pub && await equalSecret(auth, `Bearer ${pub}`)) {
      allowed = !st?.last_started_at || Date.now() - Date.parse(String(st.last_started_at)) > 90_000
    }
  }
  if (!allowed) return new Response("Unauthorized", { status: 401 })
  if (st?.last_completed_date) return Response.json({ status: "done" })

  const started = new Date().toISOString()
  await db.from("zernio_sync_state").upsert({ sync_kind: "page_inbox_backfill", scope_id: "all", last_started_at: started, updated_at: started },
    { onConflict: "sync_kind,scope_id" })
  const deadline = Date.now() + RUN_BUDGET_MS
  const stats = { chats: 0, with_ad: 0, with_phone: 0, done: false, errors: [] as string[] }

  async function graph(url: string, token: string) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(Math.max(1000, Math.min(25_000, deadline - Date.now()))) })
    const json = rec(await res.json().catch(() => ({})))
    if (!res.ok || json.error) {
      const e = rec(json.error)
      // Meta's error text names the problem (expired, malformed, missing permission); it never contains the key.
      throw new Error(`graph_${res.status}_${String(e.code ?? "")}_${String(e.error_subcode ?? "")}: ${String(e.message ?? "").slice(0, 160)}`)
    }
    return json
  }

  try {
    // Tolerate a pasted key with spaces, quotes or a leading "Bearer".
    const clean = (v: string) => v.trim().replace(/^['"]|['"]$/g, "").replace(/^Bearer\s+/i, "").trim()
    let token = clean(Deno.env.get("META_PAGE_TOKEN") ?? "")
    if (token) {
      // A key copied while the Explorer was set to "User" is a person's key: swap it for the Page's own.
      const me = await graph(`${GRAPH}/me?fields=id`, token)
      if (String(me.id) !== PAGE_ID) {
        token = String((await graph(`${GRAPH}/${PAGE_ID}?fields=access_token`, token)).access_token ?? "")
        if (!token) throw new Error("page_token_unavailable: the key's account cannot manage the Ekagra Page")
      }
    } else {
      const user = clean(Deno.env.get("META_USER_TOKEN") ?? "")
      if (!user) throw new Error("meta_token_missing")
      token = String((await graph(`${GRAPH}/${PAGE_ID}?fields=access_token`, user)).access_token ?? "")
      if (!token) throw new Error("page_token_unavailable")
    }

    let next: string | null = str(st?.next_cursor)
      ?? `${GRAPH}/${PAGE_ID}/conversations?${new URLSearchParams({ fields: "id,updated_time,participants,tags,messages.limit(100){message,from,created_time}", limit: "25" })}`
    while (next && Date.now() < deadline) {
      const page = await graph(next, token)
      let pageDone = true
      for (const c of (page.data as Row[] | undefined) ?? []) {
        if (Date.now() > deadline) { pageDone = false; break }
        const updated = Date.parse(String(c.updated_time ?? ""))
        if (Number.isFinite(updated) && updated < STOP_BEFORE) { stats.done = true; break }
        const parts = ((rec(c.participants).data as Row[] | undefined) ?? [])
        const patient = parts.find((p) => String(p.id) !== PAGE_ID)
        const labels = ((rec(c.tags).data as Row[] | undefined) ?? []).map((t) => str(t.name)).filter(Boolean) as string[]

        const texts: string[] = []
        let first: string | null = null, last: string | null = null, count = 0
        // Messages come with the chat (newest 100); older pages only when the chat is longer.
        const first100 = rec(c.messages)
        let batch = (first100.data as Row[] | undefined) ?? []
        let murl: string | null = str(rec(first100.paging).next)
        while (true) {
          for (const m of batch) {
            count++
            const at = str(m.created_time)
            if (at) { if (!last || at > last) last = at; if (!first || at < first) first = at }
            if (String(rec(m.from).id) !== PAGE_ID && str(m.message)) texts.push(String(m.message))
          }
          if (!murl || count >= MAX_MESSAGES || Date.now() > deadline) break
          const mp = await graph(murl, token)
          batch = (mp.data as Row[] | undefined) ?? []
          murl = str(rec(mp.paging).next)
        }
        const { data: phones, error } = await db.rpc("store_page_inbox_chat", {
          p_conversation_id: String(c.id), p_psid: str(patient?.id), p_name: str(patient?.name), p_labels: labels,
          p_patient_texts: texts, p_first: first, p_last: last ?? str(c.updated_time), p_messages: count,
        })
        if (error) { stats.errors.push(`store_failed:${error.message}`); continue }
        // The chat list does not carry Page labels for this app, so for chats where the
        // patient typed a number, read that person's labels (Meta adds ad_id.<id> for ad chats).
        if (Number(phones) > 0 && patient?.id && !labels.some((l) => /^ad_id\.\d+$/.test(l))) {
          try {
            const cl = await graph(`${GRAPH}/${encodeURIComponent(String(patient.id))}/custom_labels?fields=page_label_name&limit=100`, token)
            const more = ((cl.data as Row[] | undefined) ?? []).map((l) => str(l.page_label_name)).filter(Boolean) as string[]
            if (more.length) {
              labels.push(...more)
              const { error: e2 } = await db.rpc("store_page_inbox_chat", {
                p_conversation_id: String(c.id), p_psid: str(patient?.id), p_name: str(patient?.name), p_labels: labels,
                p_patient_texts: texts, p_first: first, p_last: last ?? str(c.updated_time), p_messages: count,
              })
              if (e2) stats.errors.push(`store_failed:${e2.message}`)
            }
          } catch (e) { stats.errors.push(`labels_failed:${String((e as Error).message ?? e).slice(0, 120)}`) }
        }
        stats.chats++
        if (labels.some((l) => /^ad_id\.\d+$/.test(l))) stats.with_ad++
        if (Number(phones) > 0) stats.with_phone++
      }
      if (stats.done) { next = null; break }
      if (!pageDone) break
      next = str(rec(page.paging).next)
      await db.from("zernio_sync_state").upsert({ sync_kind: "page_inbox_backfill", scope_id: "all", next_cursor: next,
        updated_at: new Date().toISOString() }, { onConflict: "sync_kind,scope_id" })
      if (!next) stats.done = true
    }
    if (stats.done) {
      const now = new Date().toISOString()
      await db.from("zernio_sync_state").upsert({ sync_kind: "page_inbox_backfill", scope_id: "all", next_cursor: null,
        last_success_at: now, last_completed_date: now.slice(0, 10), updated_at: now }, { onConflict: "sync_kind,scope_id" })
    }
  } catch (e) {
    stats.errors.push(String((e as Error).message ?? e))
    await db.from("zernio_sync_state").upsert({ sync_kind: "page_inbox_backfill", scope_id: "all",
      last_error_at: new Date().toISOString(), last_error_message: stats.errors.at(-1), updated_at: new Date().toISOString() },
      { onConflict: "sync_kind,scope_id" })
  }
  return Response.json({ status: stats.errors.length ? "partial" : "ok", ...stats })
})
