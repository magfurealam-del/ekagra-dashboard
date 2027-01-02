import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "@supabase/supabase-js"

// Messenger conversions for Meta, through Zernio, into the Facebook Page's own dataset.
// Events carry actionSource business_messaging with the chat's Page id and PSID, so Meta ties
// them to the Messenger conversation and the ad that started it.
// Modes (one-time request rows): messenger_test sends small test batches with a test code;
// messenger_live (daily at 6 AM, needs META_CONVERSIONS_LIVE) sends pending rows marked
// meta_channel = 'messenger' (Lead -> LeadSubmitted, Schedule -> QualifiedLead, Purchase). Only match keys leave; Zernio hashes them. Nothing about treatment.

type Row = Record<string, unknown>
const ZERNIO = "https://api.zernio.com/v2"

async function equalSecret(a: string, b: string) {
  const enc = new TextEncoder()
  const [x, y] = await Promise.all([a, b].map((v) => crypto.subtle.digest("SHA-256", enc.encode(v))))
  const l = new Uint8Array(x), r = new Uint8Array(y)
  let d = 0
  for (let i = 0; i < l.length; i++) d |= l[i] ^ r[i]
  return d === 0
}

async function sha(text: string) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))))
    .map((b) => b.toString(16).padStart(2, "0")).join("")
}

function toEvent(r: Row, name: string, suffix: string) {
  const user: Row = { phone: String(r.normalized_phone), country: "bd" }
  if (r.lead_id) user.externalId = `lead-${r.lead_id}`
  if (r.first_name) user.firstName = r.first_name
  if (r.last_name) user.lastName = r.last_name
  if (r.gender) user.gender = r.gender
  if (r.city) user.city = r.city
  const e: Row = {
    eventName: name,
    eventTime: Math.floor(new Date(String(r.event_time)).getTime() / 1000),
    eventId: String(r.event_id) + suffix,
    actionSource: "business_messaging",
    messaging: { channel: "messenger", pageId: String(r.page_id), pageScopedUserId: String(r.psid) },
    user,
  }
  if (r.value != null && (name === "Purchase")) { e.value = Number(r.value); e.currency = String(r.currency ?? "BDT") }
  // Where the lead came from (a Messenger chat can still end in a hotline call).
  if (r.lead_source) e.platformData = { lead_source: String(r.lead_source), content_category: String(r.lead_source) }
  return e
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 })
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  const auth = req.headers.get("authorization") ?? ""
  const body = await req.json().catch(() => ({})) as Row
  const db = createClient(Deno.env.get("SUPABASE_URL") ?? "", serviceKey, { auth: { persistSession: false } })

  let allowed = !!serviceKey && await equalSecret(auth, `Bearer ${serviceKey}`)
  let requestId = "", requestMode = ""
  if (!allowed && typeof body.request_id === "string" && /^[0-9a-f-]{36}$/.test(body.request_id)) {
    const { data } = await db.from("meta_conversion_send_requests")
      .update({ used_at: new Date().toISOString() })
      .eq("id", body.request_id).in("mode", ["messenger_test", "messenger_live"]).is("used_at", null)
      .gte("created_at", new Date(Date.now() - 15 * 60_000).toISOString())
      .select("id,mode")
    if (data?.length) { allowed = true; requestId = body.request_id; requestMode = String(data[0].mode) }
  }
  if (!allowed) return new Response("Unauthorized", { status: 401 })

  const apiKey = Deno.env.get("ZERNIO_API_KEY") ?? ""
  const profileId = Deno.env.get("ZERNIO_PROFILE_ID") ?? "6b34a845e2ff0cc76d6659b4"
  const pageAccount = Deno.env.get("ZERNIO_FB_PAGE_ACCOUNT_ID") ?? "6b34a8e7e63952f053a6ece4"
  if (!apiKey) return Response.json({ status: "refused", reason: "zernio_key_missing" }, { status: 409 })
  const headers = (key: string) => ({ Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "Idempotency-Key": key })
  const mode = requestId ? requestMode : (body.mode === "messenger_live" ? "messenger_live" : "messenger_test")
  if (mode === "messenger_live" && Deno.env.get("META_CONVERSIONS_LIVE") !== "true")
    return Response.json({ status: "refused", reason: "live_sending_not_turned_on" }, { status: 409 })
  const result: Row = { status: mode }

  // 1) The Page's dataset (idempotent on Zernio's side).
  let destinationId = ""
  const { data: saved } = await db.from("meta_messenger_dataset").select("destination_id").eq("page_account_id", pageAccount).maybeSingle()
  if (saved?.destination_id) destinationId = String(saved.destination_id)
  else {
    const res = await fetch(`${ZERNIO}/tracking/destinations`, {
      method: "POST", headers: headers(await sha("dest:" + pageAccount)),
      body: JSON.stringify({ accountId: pageAccount }), signal: AbortSignal.timeout(30_000),
    })
    const j = await res.json().catch(() => ({})) as Row
    result.destination = { http_status: res.status, response: j }
    if (!res.ok || !j.id) {
      await db.from("meta_messenger_dataset").upsert({ page_account_id: pageAccount, last_result: result })
      if (requestId) await db.from("meta_conversion_send_requests").update({ result }).eq("id", requestId)
      return Response.json(result)
    }
    destinationId = String(j.id)
    await db.from("meta_messenger_dataset").upsert({ page_account_id: pageAccount, destination_id: destinationId, last_result: result })
  }
  result.destination_id = destinationId

  if (mode === "messenger_live") {
    // 2) Live: pending queue rows marked for Messenger, with Meta's messaging event names.
    const NAMES: Record<string, string> = { Lead: "LeadSubmitted", Schedule: "QualifiedLead", Purchase: "Purchase" }
    const { data: qrows, error: qerr } = await db.from("meta_offline_conversion_queue")
      .select("id,event_id,event_name,event_time,normalized_phone,lead_id,first_name,last_name,gender,city,value,currency,attempts,messaging_page_id,messaging_psid,lead_source")
      .eq("meta_channel", "messenger").eq("status", "pending").eq("excluded", false)
      .order("event_time", { ascending: true }).limit(1000)
    if (qerr) { result.error = "queue_read_failed"; if (requestId) await db.from("meta_conversion_send_requests").update({ result }).eq("id", requestId); return Response.json(result) }
    const rows = (qrows ?? []) as Row[]
    const events = rows.map((r) => toEvent({ ...r, page_id: r.messaging_page_id, psid: r.messaging_psid }, NAMES[String(r.event_name)] ?? "LeadSubmitted", ""))
    const batches: Row[] = []
    for (let i = 0; i < events.length; i += 500) {
      let batch = events.slice(i, i + 500)
      const batchRows = rows.slice(i, i + 500)
      let ok = false, status = 0, j: Row = {}, tagDropped = false
      for (let attempt = 0; attempt < 2; attempt++) {
        const payload = { profileId, destinations: [{ accountId: pageAccount, destinationId }], events: batch }
        try {
          const res = await fetch(`${ZERNIO}/tracking/events`, {
            method: "POST", headers: headers(await sha("msglive:" + (attempt ? "notag:" : "") + batch.map((e) => e.eventId).join(","))),
            body: JSON.stringify(payload), signal: AbortSignal.timeout(45_000),
          })
          status = res.status; ok = res.ok; j = await res.json().catch(() => ({})) as Row
        } catch (_e) { j = { error: "network_error" } }
        // If Zernio turns the batch down, send it once more without the source tag.
        if (ok || attempt || !batch.some((e) => e.platformData) || (status !== 400 && status !== 422)) break
        batch = batch.map((e) => { const c = { ...e }; delete c.platformData; return c })
        tagDropped = true
      }
      if (tagDropped) j = { ...j, source_tag_dropped: true }
      const nowIso = new Date().toISOString()
      for (const r of batchRows) {
        await db.from("meta_offline_conversion_queue").update({
          status: ok ? "sent" : "failed", sent_at: ok ? nowIso : null, last_attempt_at: nowIso,
          attempts: Number(r.attempts ?? 0) + 1, zernio_response: j,
          error_message: ok ? null : `zernio_${status || "network"}`, updated_at: nowIso,
        }).eq("id", String(r.id))
      }
      batches.push({ count: batch.length, ok, http_status: status, response: j })
    }
    result.events = events.length
    result.batches = batches
    if (requestId) await db.from("meta_conversion_send_requests").update({ result }).eq("id", requestId)
    return Response.json(result)
  }

  // 2) Test batches.
  const { data: rows, error } = await db.rpc("meta_messenger_event_rows", { p_days: 7, p_limit: 200 })
  if (error) { result.error = "rows_read_failed"; return Response.json(result) }
  const leads = (rows as Row[]).filter((r) => r.event_name === "Lead").slice(0, 2)
  const scheds = (rows as Row[]).filter((r) => r.event_name === "Schedule").slice(0, 2)
  // Jan 2 test: Meta refused Lead and Schedule for business_messaging and took LeadSubmitted.
  // Bookings are tried as QualifiedLead, one of Meta's messaging event names.
  const batches: [string, Row[]][] = [
    ["QualifiedLead", scheds.map((r) => toEvent(r, "QualifiedLead", "-msgtest-ql"))],
  ]
  const tests: Row[] = []
  for (const [name, events] of batches) {
    if (!events.length) { tests.push({ name, skipped: "no_events" }); continue }
    const payload = { profileId, destinations: [{ accountId: pageAccount, destinationId }], events, mode: "sync", testCode: String(body.testCode || "ZERNIO_TEST") }
    const res = await fetch(`${ZERNIO}/tracking/events`, {
      method: "POST", headers: headers(await sha("msgtest:" + events.map((e) => e.eventId).join(","))),
      body: JSON.stringify(payload), signal: AbortSignal.timeout(45_000),
    })
    const j = await res.json().catch(() => ({})) as Row
    tests.push({ name, count: events.length, http_status: res.status, response: j })
  }
  result.tests = tests
  await db.from("meta_messenger_dataset").update({ last_result: result }).eq("page_account_id", pageAccount)
  if (requestId) await db.from("meta_conversion_send_requests").update({ result }).eq("id", requestId)
  return Response.json(result)
})
