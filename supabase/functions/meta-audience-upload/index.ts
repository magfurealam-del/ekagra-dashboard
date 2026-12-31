import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "@supabase/supabase-js"

// Uploads the CRM's customer lists to Meta as customer list audiences through Zernio.
// Rows come from public.meta_audience_rows(list): phone, name, gender, real birth date, city.
// Zernio hashes every value before it reaches Meta. Nothing about treatment is sent.
// Started by a one-time request row (mode "audience", used once within 15 minutes) or the service key.

type Row = Record<string, unknown>
const ZERNIO = "https://api.zernio.com/v2"
const LISTS = ["paying", "top_spenders", "booked_or_registered"]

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

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 })
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
  const auth = req.headers.get("authorization") ?? ""
  const body = await req.json().catch(() => ({})) as Row
  const db = createClient(Deno.env.get("SUPABASE_URL") ?? "", serviceKey, { auth: { persistSession: false } })

  let allowed = !!serviceKey && await equalSecret(auth, `Bearer ${serviceKey}`)
  let requestId = ""
  if (!allowed && typeof body.request_id === "string" && /^[0-9a-f-]{36}$/.test(body.request_id)) {
    const { data } = await db.from("meta_conversion_send_requests")
      .update({ used_at: new Date().toISOString() })
      .eq("id", body.request_id).eq("mode", "audience").is("used_at", null)
      .gte("created_at", new Date(Date.now() - 15 * 60_000).toISOString())
      .select("id")
    if (data?.length) { allowed = true; requestId = body.request_id }
  }
  if (!allowed) return new Response("Unauthorized", { status: 401 })

  const apiKey = Deno.env.get("ZERNIO_API_KEY") ?? ""
  const adAccount = Deno.env.get("META_AD_ACCOUNT") ?? "act_700609876173906"
  if (!apiKey) return Response.json({ status: "refused", reason: "zernio_key_missing" }, { status: 409 })
  const headers = (key: string) => ({ Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "Idempotency-Key": key })

  const wanted = Array.isArray(body.lists) ? (body.lists as string[]).filter((l) => LISTS.includes(l)) : LISTS
  const summary: Row[] = []
  for (const list of wanted) {
    const out: Row = { list }
    try {
      const { data: rec } = await db.from("meta_customer_audiences").select("*").eq("list_key", list).single()
      if (!rec) throw new Error("list_not_set_up")
      let audienceId = rec.zernio_audience_id as string | null
      if (!audienceId) {
        const res = await fetch(`${ZERNIO}/ad-accounts/${adAccount}/audiences`, {
          method: "POST", headers: headers(await sha("create:" + rec.name)),
          body: JSON.stringify({ type: "customer_list", name: rec.name }),
          signal: AbortSignal.timeout(30_000),
        })
        const j = await res.json().catch(() => ({})) as Row
        if (!res.ok || !j.id) { out.create = { http_status: res.status, response: j }; throw new Error("create_failed") }
        audienceId = String(j.id)
        await db.from("meta_customer_audiences").update({ zernio_audience_id: audienceId, platform_audience_id: j.platformAudienceId ?? null }).eq("list_key", list)
      }
      // Read the rows in pages of 1,000 (the database answers at most that many at once).
      const rows: Row[] = []
      for (let from = 0; ; from += 1000) {
        const { data, error } = await db.rpc("meta_audience_rows", { p_list: list }).range(from, from + 999)
        if (error) throw new Error("rows_read_failed")
        rows.push(...((data ?? []) as Row[]))
        if (!data || data.length < 1000) break
      }
      const users = rows.map((r) => {
        const u: Row = { phone: String(r.phone), country: "bd" }
        if (r.first_name) u.firstName = r.first_name
        if (r.last_name) u.lastName = r.last_name
        if (r.gender) u.gender = r.gender
        if (r.city) u.city = r.city
        if (r.birth_year) {
          u.birthYear = String(r.birth_year)
          u.birthMonth = String(r.birth_month).padStart(2, "0")
          u.birthDay = String(r.birth_day).padStart(2, "0")
        }
        if (r.external_id) u.externalId = r.external_id
        return u
      })
      const uploads: Row[] = []
      for (let i = 0; i < users.length; i += 5000) {
        const chunk = users.slice(i, i + 5000)
        const key = await sha(`upload:${audienceId}:` + chunk.map((u) => u.phone).join(","))
        const res = await fetch(`${ZERNIO}/audiences/${audienceId}/users`, {
          method: "POST", headers: headers(key), body: JSON.stringify({ users: chunk }),
          signal: AbortSignal.timeout(60_000),
        })
        const j = await res.json().catch(() => ({})) as Row
        uploads.push({ rows: chunk.length, http_status: res.status, ok: res.ok,
          numReceived: j.numReceived, numInvalid: j.numInvalid, error: res.ok ? undefined : j.error ?? j })
      }
      out.audience_id = audienceId
      out.rows = users.length
      out.uploads = uploads
      out.ok = uploads.every((u) => u.ok)
      await db.from("meta_customer_audiences").update({
        last_upload_at: new Date().toISOString(), rows_sent: users.length, last_result: out,
      }).eq("list_key", list)
    } catch (e) {
      out.ok = false
      out.error = String((e as Error).message ?? e)
      await db.from("meta_customer_audiences").update({ last_result: out }).eq("list_key", list)
    }
    summary.push(out)
  }
  const result = { status: "done", lists: summary }
  if (requestId) await db.from("meta_conversion_send_requests").update({ result }).eq("id", requestId)
  return Response.json(result)
})
