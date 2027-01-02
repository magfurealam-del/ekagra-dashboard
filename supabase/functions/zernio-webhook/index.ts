import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "@supabase/supabase-js"

// Receives Zernio v2 webhooks (Standard Webhooks signatures), stores each event
// once in zernio_webhook_events, and records Meta delivery results on the
// conversion queue. Message events are stored raw for the later chat-id link.

type Row = Record<string, unknown>
const rec = (v: unknown): Row => v && typeof v === "object" && !Array.isArray(v) ? v as Row : {}
const TOLERANCE_SECONDS = 300

function b64decode(s: string) {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
function b64encode(bytes: Uint8Array) {
  let s = ""
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s)
}
function equal(a: string, b: string) {
  if (a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return d === 0
}

async function verified(secret: string, id: string, ts: string, body: string, header: string) {
  if (!secret || !id || !ts || !header) return false
  const t = Number(ts)
  if (!Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > TOLERANCE_SECONDS) return false
  let keyBytes: Uint8Array
  try {
    keyBytes = secret.startsWith("whsec_") ? b64decode(secret.slice(6)) : new TextEncoder().encode(secret)
  } catch {
    keyBytes = new TextEncoder().encode(secret)
  }
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${ts}.${body}`)))
  const expected = b64encode(mac)
  return header.split(" ").some((part) => {
    const [version, sig] = part.split(",")
    return version === "v1" && !!sig && equal(sig, expected)
  })
}

let signingSecret = ""

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 })
  const raw = await req.text()
  const id = req.headers.get("webhook-id") ?? ""
  const db = createClient(Deno.env.get("SUPABASE_URL") ?? "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    { auth: { persistSession: false } })
  // The signing secret is an Edge Function secret, or the one zernio-webhook-setup saved in Vault.
  if (!signingSecret) {
    signingSecret = Deno.env.get("ZERNIO_WEBHOOK_SECRET") ?? ""
    if (!signingSecret) {
      const { data } = await db.rpc("zernio_runtime_secret", { p_name: "zernio_webhook_secret" })
      signingSecret = typeof data === "string" ? data : ""
    }
  }
  const ok = await verified(signingSecret, id,
    req.headers.get("webhook-timestamp") ?? "", raw, req.headers.get("webhook-signature") ?? "")
  if (!ok) return new Response("Invalid signature", { status: 401 })

  let event: Row
  try { event = rec(JSON.parse(raw)) } catch { return new Response("Bad JSON", { status: 400 }) }
  const type = String(event.type ?? "unknown")
  const data = rec(event.data)
  const object = rec(data.object)
  const accountId = String(object.accountId ?? rec(data.destination).accountId ?? "") || null

  const { error: insertError } = await db.from("zernio_webhook_events")
    .upsert({ webhook_event_id: String(event.id ?? id), event_type: type, zernio_account_id: accountId, payload: event },
      { onConflict: "webhook_event_id", ignoreDuplicates: true })
  if (insertError) return new Response("Store failed", { status: 500 }) // Zernio retries

  let processError: string | null = null
  if (type === "conversion.delivered" || type === "conversion.delivery_failed") {
    const conversion = rec(data.conversion)
    const eventId = String(conversion.eventId ?? "")
    if (eventId && !eventId.endsWith("-test")) {
      const delivered = type === "conversion.delivered"
      const { error } = await db.from("meta_offline_conversion_queue").update({
        zernio_status: String(data.status ?? (delivered ? "delivered" : "failed")),
        delivered_at: delivered ? new Date().toISOString() : null,
        ...(delivered ? {} : { status: "failed", error_message: `meta_${String(rec(data.error).code ?? "refused")}` }),
        updated_at: new Date().toISOString(),
      }).eq("event_id", eventId)
      if (error) processError = "queue_update_failed"
    }
  }
  await db.from("zernio_webhook_events")
    .update({ processed_at: new Date().toISOString(), process_error: processError })
    .eq("webhook_event_id", String(event.id ?? id))

  return new Response(null, { status: 204 })
})
