import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "@supabase/supabase-js"

// One-time setup, Jan 2: makes the Zernio tracking site for ekagrahospital.com (or reuses it)
// and returns its public tag, which the website team puts on every page. The tag sets the
// _zid visitor id that the booking form saves as zernio_visitor_id. No forwarding rule is
// added, so the site's existing Meta pixel keeps reporting page views on its own.
// Jan 2, Magfur: form lead capture is turned off on the site (captureLeads false), because
// bookings already reach the CRM and forms can hold health details.

type Row = Record<string, unknown>
const rec = (v: unknown): Row => v && typeof v === "object" && !Array.isArray(v) ? v as Row : {}
const API = "https://api.zernio.com/v2"
const PROFILE_ID = "6b34a845e2ff0cc76d6659b4"
const SITE_URL = "https://ekagrahospital.com"
const HOST = "ekagrahospital.com"

async function equalSecret(a: string, b: string) {
  const enc = new TextEncoder()
  const [x, y] = await Promise.all([a, b].map((v) => crypto.subtle.digest("SHA-256", enc.encode(v))))
  const l = new Uint8Array(x), r = new Uint8Array(y)
  let d = 0
  for (let i = 0; i < l.length; i++) d |= l[i] ^ r[i]
  return d === 0
}

const pick = (s: Row) => {
  const install = rec(s.install)
  return { id: s.id ?? null, name: s.name ?? null, siteKey: s.siteKey ?? null, domains: s.domains ?? null,
    snippet: typeof install.snippet === "string" ? install.snippet : null, setup: s.setup ?? null }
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
  const apiKey = Deno.env.get("ZERNIO_API_KEY") ?? ""
  if (!apiKey) return Response.json({ status: "refused", reason: "zernio_api_key_missing" }, { status: 409 })
  const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }

  const list = await fetch(`${API}/tracking/sites?profileId=${PROFILE_ID}`, { headers, signal: AbortSignal.timeout(15_000) })
  const listed = rec(await list.json().catch(() => ({})))
  const sites = Array.isArray(listed.data) ? listed.data.map(rec) : []
  const found = sites.find((s) => Array.isArray(s.domains) && s.domains.some((d) => String(d).replace(/^www\./, "") === HOST))
  if (found) {
    const upd = await fetch(`${API}/tracking/sites/${encodeURIComponent(String(found.id))}`, {
      method: "PATCH", headers, body: JSON.stringify({ captureLeads: false }), signal: AbortSignal.timeout(15_000),
    })
    const after = rec(await upd.json().catch(() => ({})))
    const site = rec(after.site ?? after)
    return Response.json({ status: upd.ok ? "ok" : "failed", http: upd.status, created: false,
      captureLeads: site.captureLeads ?? rec(site.settings).captureLeads ?? null,
      code: upd.ok ? null : after.code ?? null, site: pick(Object.keys(site).length ? site : found) }, { status: upd.ok ? 200 : 502 })
  }

  const res = await fetch(`${API}/tracking/sites`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": "ekagra-website-tracking-site-v1" },
    body: JSON.stringify({ profileId: PROFILE_ID, url: SITE_URL }),
    signal: AbortSignal.timeout(20_000),
  })
  const created = rec(await res.json().catch(() => ({})))
  if (!res.ok) {
    return Response.json({ status: "failed", http: res.status, code: created.code ?? null,
      message: typeof created.message === "string" ? created.message.slice(0, 300) : null }, { status: 502 })
  }
  return Response.json({ status: "ok", created: true, site: pick(created) })
})
