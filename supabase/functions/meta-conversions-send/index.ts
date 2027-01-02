import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "@supabase/supabase-js"

// Sends queued call center events (Lead, Schedule, Purchase, ReturnVisit) to Meta through
// Zernio's Conversions API. Three modes:
//   dry_run (default): builds the Zernio payload, sends nothing.
//   test: sends up to 10 events with a test code (Meta's Test Events tab only).
//   live: sends for real. Refused unless META_CONVERSIONS_LIVE is "true".
// Only match keys (phone, name, gender, birth date, city; Zernio hashes them), the lead id,
// the event time and the paid amount leave. Nothing about health or treatment.

type Row = Record<string, unknown>
const ZERNIO_EVENTS_URL = "https://api.zernio.com/v2/tracking/events"
const DAY = 86_400

async function equalSecret(a: string, b: string) {
  const enc = new TextEncoder()
  const [x, y] = await Promise.all([a, b].map((v) => crypto.subtle.digest("SHA-256", enc.encode(v))))
  const l = new Uint8Array(x), r = new Uint8Array(y)
  let d = 0
  for (let i = 0; i < l.length; i++) d |= l[i] ^ r[i]
  return d === 0
}

function maxAgeSeconds(eventName: string) {
  // Meta takes in-person events up to about 60 days old, others up to 7.
  return eventName === "Purchase" || eventName === "ReturnVisit" ? 58 * DAY : 7 * DAY
}

function toZernioEvent(row: Row, suffix: string) {
  const eventName = String(row.event_name)
  const event: Row = {
    eventName,
    eventTime: Math.floor(new Date(String(row.event_time)).getTime() / 1000),
    eventId: String(row.event_id) + suffix,
    actionSource: String(row.action_source ?? "crm"),
    user: {
      phone: String(row.normalized_phone),
      country: String(row.country ?? "bd"),
      ...(row.lead_id ? { externalId: `lead-${row.lead_id}` } : {}),
      ...(row.first_name ? { firstName: String(row.first_name) } : {}),
      ...(row.last_name ? { lastName: String(row.last_name) } : {}),
      ...(row.gender ? { gender: String(row.gender) } : {}),
      ...(row.dob ? { dob: String(row.dob).slice(0, 10).replaceAll("-", "") } : {}),
      ...(row.city ? { city: String(row.city) } : {}),
      // Website bookings: Facebook's click and browser codes, and Zernio's visitor code.
      ...(row.meta_fbc ? { fbc: String(row.meta_fbc) } : {}),
      ...(row.meta_fbp ? { fbp: String(row.meta_fbp) } : {}),
      ...(row.zernio_visitor_id ? { visitorId: String(row.zernio_visitor_id) } : {}),
    },
  }
  if ((eventName === "Purchase" || eventName === "ReturnVisit") && row.value != null) {
    event.value = Number(row.value)
    event.currency = String(row.currency ?? "BDT")
    if (eventName === "Purchase" && row.invoice_id) event.platformData = { order_id: `visit-${row.invoice_id}` }
  }
  // Where the lead came from (hotline, messenger, whatsapp, website, doctor_referral, other),
  // so Meta can count hotline bookings and visits per ad. Goes to Meta's custom_data.
  if (row.lead_source) {
    event.platformData = { ...((event.platformData as Row) ?? {}), lead_source: String(row.lead_source), content_category: String(row.lead_source) }
  }
  return event
}

// The same events without the source tag and website click codes, used once if Zernio
// turns a batch down, so these extras can never stop a send.
function withoutTag(event: Row) {
  const pd = { ...((event.platformData as Row) ?? {}) }
  delete pd.lead_source; delete pd.content_category
  const e = { ...event }
  if (Object.keys(pd).length) e.platformData = pd; else delete e.platformData
  const u = { ...((e.user as Row) ?? {}) }
  delete u.fbc; delete u.fbp; delete u.visitorId
  e.user = u
  return e
}

function masked(event: Row) {
  const user = { ...(event.user as Row), firstName: (event.user as Row).firstName ? "***" : undefined, lastName: (event.user as Row).lastName ? "***" : undefined }
  const phone = String(user.phone ?? "")
  return { ...event, user: { ...user, phone: phone.slice(0, 6) + "****" + phone.slice(-2) } }
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 })
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  const cronSecret = Deno.env.get("CONVERSIONS_CRON_SECRET") ?? ""
  const auth = req.headers.get("authorization") ?? ""
  const body = await req.json().catch(() => ({})) as Row
  let allowed = (serviceKey && await equalSecret(auth, `Bearer ${serviceKey}`)) ||
    (cronSecret && await equalSecret(auth, `Bearer ${cronSecret}`))
  // A one-time start: the database writes a request row (only the service role can), and this
  // call may name it. It is used once, within 15 minutes, in the mode the row names (test or live).
  let requestId = "", requestMode = ""
  if (!allowed && typeof body.request_id === "string" && /^[0-9a-f-]{36}$/.test(body.request_id) &&
      (body.mode === "test" || body.mode === "live")) {
    const admin = createClient(Deno.env.get("SUPABASE_URL") ?? "", serviceKey, { auth: { persistSession: false } })
    const { data } = await admin.from("meta_conversion_send_requests")
      .update({ used_at: new Date().toISOString() })
      .eq("id", body.request_id).eq("mode", String(body.mode)).is("used_at", null)
      .gte("created_at", new Date(Date.now() - 15 * 60_000).toISOString())
      .select("id,mode")
    if (data?.length) { allowed = true; requestId = body.request_id; requestMode = String(data[0].mode) }
  }
  if (!allowed) return new Response("Unauthorized", { status: 401 })

  const mode = requestId ? requestMode : ["dry_run", "test", "live"].includes(String(body.mode)) ? String(body.mode) : "dry_run"
  const limit = Math.max(1, Math.min(mode === "test" ? 10 : 1000, Number(body.limit) || (mode === "test" ? 10 : 1000)))

  const db = createClient(Deno.env.get("SUPABASE_URL") ?? "", serviceKey, { auth: { persistSession: false } })
  // Ekagra's Zernio profile, its Meta ad account 700609876173906 in Zernio,
  // and that account's "Website Visitors" dataset. Ids only, not secrets.
  const profileId = Deno.env.get("ZERNIO_PROFILE_ID") ?? "6b34a845e2ff0cc76d6659b4"
  const accountId = Deno.env.get("ZERNIO_META_ACCOUNT_ID") ?? "6b34b0a05bc020363abd0524"
  const datasetId = Deno.env.get("META_DATASET_ID") ?? "2227070234755112"
  const apiKey = Deno.env.get("ZERNIO_API_KEY") ?? ""

  if (mode === "live" && Deno.env.get("META_CONVERSIONS_LIVE") !== "true")
    return Response.json({ status: "refused", reason: "live_sending_not_turned_on" }, { status: 409 })
  if (mode !== "dry_run" && (!apiKey || !profileId || !accountId || !datasetId))
    return Response.json({ status: "refused", reason: "zernio_settings_missing",
      missing: { ZERNIO_API_KEY: !apiKey, ZERNIO_PROFILE_ID: !profileId, ZERNIO_META_ACCOUNT_ID: !accountId, META_DATASET_ID: !datasetId } }, { status: 409 })

  const cols = "id,event_id,event_name,event_time,action_source,normalized_phone,country,value,currency,lead_id,invoice_id,attempts,first_name,last_name,gender,dob,city,lead_source,meta_fbc,meta_fbp,zernio_visitor_id"
  // A test can re-use events already sent (resend_sent), to check a new field with Meta's test tool.
  const resend = mode === "test" && body.resend_sent === true
  const base = () => {
    const q = db.from("meta_offline_conversion_queue").select(cols)
      .eq("source_path", "call_center").eq("destination_route", "crm").eq("excluded", false)
      .eq("meta_channel", "web") // Messenger-linked leads go to the Page's dataset (meta-messenger-send)
    return resend ? q : q.eq("status", "pending")
  }
  let rows: Row[] = []
  if (mode === "test" || body.sample === true) {
    // A test (or a sample preview) takes the newest events of each kind that Meta still accepts:
    // 4 leads, 3 bookings, 3 paid visits. Taking the oldest would pick events near Meta's age limit.
    for (const [name, n] of [["Lead", 3], ["Schedule", 2], ["Purchase", 3], ["ReturnVisit", 2]] as const) {
      const since = new Date(Date.now() - maxAgeSeconds(name) * 1000 + 3600_000).toISOString()
      let q = base().eq("event_name", name).gte("event_time", since).order("event_time", { ascending: false }).limit(n)
      if (mode === "test" && !resend) q = q.is("test_sent_at", null)
      const { data, error } = await q
      if (error) return Response.json({ status: "failed", reason: "queue_read_failed" }, { status: 503 })
      rows.push(...((data ?? []) as Row[]))
    }
  } else {
    const { data, error } = await base().order("event_time", { ascending: true }).limit(limit)
    if (error) return Response.json({ status: "failed", reason: "queue_read_failed" }, { status: 503 })
    rows = (data ?? []) as Row[]
  }

  const now = Math.floor(Date.now() / 1000)
  const fresh: Row[] = [], stale: string[] = []
  for (const row of rows ?? []) {
    const t = Math.floor(new Date(String(row.event_time)).getTime() / 1000)
    if (now - t > maxAgeSeconds(String(row.event_name))) stale.push(String(row.id))
    else fresh.push(row)
  }
  if (stale.length && mode === "live")
    await db.from("meta_offline_conversion_queue").update({ excluded: true, exclusion_reason: "too_old_for_meta", status: "excluded", updated_at: new Date().toISOString() }).in("id", stale)

  // Test events get their own ids so they never block the real send later.
  const suffix = mode === "test" ? (resend ? "-tagtest" : "-test") : ""
  const events = fresh.map((row) => toZernioEvent(row, suffix))

  if (mode === "dry_run")
    return Response.json({ status: "dry_run", would_send: events.length, too_old: stale.length,
      by_event: events.reduce((m: Row, e) => { m[String(e.eventName)] = (Number(m[String(e.eventName)]) || 0) + 1; return m }, {}),
      sample: events.slice(0, 3).map(masked) })

  const results: Row[] = []
  for (let i = 0; i < events.length; i += 500) {
    let batch = events.slice(i, i + 500)
    const batchRows = fresh.slice(i, i + 500)
    let ok = false, status = 0, json: Row = {}, tagDropped = false
    for (let attempt = 0; attempt < 2; attempt++) {
      const idemSource = new TextEncoder().encode(mode + ":" + (attempt ? "notag:" : "") + batch.map((e) => e.eventId).join(","))
      const idem = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", idemSource))).map((b) => b.toString(16).padStart(2, "0")).join("")
      // Zernio takes "sync" (up to 50 events, answered at once) or no mode (queued, up to 1,000).
      const payload: Row = { profileId, destinations: [{ accountId, destinationId: datasetId }], events: batch }
      if (mode === "test") payload.mode = "sync"
      if (mode === "test") payload.testCode = String(body.testCode || "ZERNIO_TEST")
      try {
        const res = await fetch(ZERNIO_EVENTS_URL, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "Idempotency-Key": idem },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(30_000),
        })
        status = res.status
        json = await res.json().catch(() => ({})) as Row
        ok = res.ok
      } catch (_e) {
        json = { error: "network_error" }
      }
      const tagged = batch.some((e) => (e.platformData as Row | undefined)?.lead_source || (e.user as Row).fbc || (e.user as Row).fbp || (e.user as Row).visitorId)
      if (ok || attempt || !tagged || (status !== 400 && status !== 422)) break
      batch = batch.map(withoutTag); tagDropped = true
    }
    if (tagDropped) json = { ...json, source_tag_dropped: true }
    const nowIso = new Date().toISOString()
    const ids = batchRows.map((r) => String(r.id))
    if (mode === "test") {
      // A resend test leaves the sent rows' own record untouched.
      if (!resend) await db.from("meta_offline_conversion_queue").update({ test_sent_at: ok ? nowIso : null, zernio_response: json, last_attempt_at: nowIso, updated_at: nowIso }).in("id", ids)
    } else {
      for (const r of batchRows) {
        await db.from("meta_offline_conversion_queue").update({
          status: ok ? "sent" : "failed", sent_at: ok ? nowIso : null, last_attempt_at: nowIso,
          attempts: Number(r.attempts ?? 0) + 1, zernio_response: json,
          error_message: ok ? null : `zernio_${status || "network"}`, updated_at: nowIso,
        }).eq("id", String(r.id))
      }
    }
    results.push({ count: batch.length, ok, http_status: status, response: json })
  }
  const summary = { status: mode, sent_batches: results.length, events: events.length, too_old: stale.length, results }
  if (requestId) await db.from("meta_conversion_send_requests").update({ result: summary }).eq("id", requestId)
  return Response.json(summary)
})
