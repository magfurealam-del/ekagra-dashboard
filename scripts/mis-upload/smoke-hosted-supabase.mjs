import assert from 'node:assert/strict'

const url = process.env.HOSTED_SUPABASE_URL?.replace(/\/$/, '')
const apiKey = process.env.HOSTED_SUPABASE_PUBLISHABLE_KEY
assert.ok(url && new URL(url).protocol === 'https:', 'HOSTED_SUPABASE_URL must be an HTTPS URL')
assert.ok(apiKey, 'HOSTED_SUPABASE_PUBLISHABLE_KEY is required')

async function request(path, options = {}) {
  const response = await fetch(`${url}${path}`, {
    ...options,
    headers: {
      apikey: apiKey,
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(15_000),
  })
  const body = await response.json()
  return { response, body }
}

const health = await request('/auth/v1/health')
assert.equal(health.response.status, 200, 'Hosted Supabase Auth must be healthy')
assert.equal(health.body.name, 'GoTrue')

const deniedCalls = [
  ['get_mis_upload_review', {
    p_actor_id: '00000000-0000-0000-0000-000000000000',
    p_upload_id: '00000000-0000-0000-0000-000000000000',
  }],
  ['get_decision_dashboard', {
    p_start_date: '2026-01-01',
    p_end_date: '2026-01-01',
    p_compare: false,
  }],
]

for (const [name, payload] of deniedCalls) {
  const { response, body } = await request(`/rest/v1/rpc/${name}`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })
  assert.equal(response.status, 401, `${name} must reject anonymous calls`)
  assert.equal(body.code, '42501', `${name} must exist and deny execution`)
}

console.log('PASS: hosted Supabase Auth and two read-only anonymous RPC access checks')
