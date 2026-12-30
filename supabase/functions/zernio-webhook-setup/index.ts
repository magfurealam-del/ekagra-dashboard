import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "@supabase/supabase-js"

// One-time setup: creates the Zernio webhook that reports Meta delivery results
// and new chats to zernio-webhook, and keeps its signing secret in Vault.
// Delivery events can only be subscribed through the API, not Zernio's dashboard.
// The secret never leaves the server: this function returns only the webhook's id.
// Refuses to run again once a secret is saved.

type Row = Record<string, unknown>
const rec = (v: unknown): Row => v && typeof v === "object" && !Array.isArray(v) ? v as Row : {}
const API = "https://api.zernio.com/v2"
const EVENTS = ["conversion.delivered", "conversion.delivery_failed", "message.received", "conversation.started"]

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
  const url = Deno.env.get("SUPABASE_URL") ?? ""
  const db = createClient(url, serviceKey, { auth: { persistSession: false } })
  const auth = req.headers.get("authorization") ?? ""
  let allowed = !!serviceKey && await equalSecret(auth, `Bearer ${serviceKey}`)
  if (!allowed) {
    const { data: pub } = await db.rpc("zernio_runtime_secret", { p_name: "SUPABASE_PUBLISHABLE_KEY" })
    allowed = typeof pub === "string" && !!pub && await equalSecret(auth, `Bearer ${pub}`)
  }
  if (!allowed) return new Response("Unauthorized", { status: 401 })

  const { data: existing } = await db.rpc("zernio_runtime_secret", { p_name: "zernio_webhook_secret" })
  if (typeof existing === "string" && existing) return Response.json({ status: "refused", reason: "already_set_up" }, { status: 409 })
  const apiKey = Deno.env.get("ZERNIO_API_KEY") ?? ""
  if (!apiKey) return Response.json({ status: "refused", reason: "zernio_api_key_missing" }, { status: 409 })

  const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }
  const res = await fetch(`${API}/webhooks`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": "ekagra-meta-conversions-webhook-v1" },
    body: JSON.stringify({ name: "Ekagra CRM: Meta conversions and inbox", url: `${url}/functions/v1/zernio-webhook`, events: EVENTS }),
    signal: AbortSignal.timeout(20_000),
  })
  const created = rec(await res.json().catch(() => ({})))
  if (!res.ok) {
    return Response.json({ status: "failed", http: res.status, code: created.code ?? null, param: created.param ?? null,
      message: typeof created.message === "string" ? created.message.slice(0, 300) : null }, { status: 502 })
  }
  const webhookId = String(created.id ?? "")
  let secret = typeof created.secret === "string" ? created.secret : ""
  if (!secret && webhookId) {
    const cr = await fetch(`${API}/webhooks/${encodeURIComponent(webhookId)}/credentials`, { headers, signal: AbortSignal.timeout(15_000) })
    const c = rec(await cr.json().catch(() => ({})))
    secret = typeof c.secret === "string" ? c.secret : ""
  }
  if (!secret) return Response.json({ status: "failed", reason: "no_secret_returned", webhookId }, { status: 502 })

  const { error } = await db.rpc("store_zernio_webhook_secret", { p_secret: secret })
  if (error) return Response.json({ status: "failed", reason: "secret_store_failed", webhookId }, { status: 500 })
  const now = new Date().toISOString()
  await db.from("zernio_sync_state").upsert({ sync_kind: "webhook_setup", scope_id: "conversions", next_cursor: webhookId,
    last_success_at: now, updated_at: now }, { onConflict: "sync_kind,scope_id" })
  return Response.json({ status: "ok", webhookId, isActive: created.isActive ?? null, events: created.events ?? EVENTS })
})
