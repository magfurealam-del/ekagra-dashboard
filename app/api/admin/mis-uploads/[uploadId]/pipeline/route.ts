import { after, NextResponse } from 'next/server'
import { jsonError, requireActiveAdmin, uploadsEnabled } from '@/lib/server/mis-upload-admin'
import { ingestionEnabled, kickDrain } from '@/lib/server/mis-gateway-worker'

export const runtime = 'nodejs'
export const maxDuration = 300
type Context = { params: Promise<{ uploadId: string }> }
async function accessUpload(request: Request, context: Context) {
  const access = await requireActiveAdmin(request)
  if ('response' in access) return access
  const { uploadId } = await context.params
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uploadId)) {
    return { response: jsonError('Upload not found.', 404) }
  }
  return { ...access, uploadId }
}
export async function GET(request: Request, context: Context) {
  if (!uploadsEnabled()) return jsonError('MIS uploads are disabled.', 404)
  const access = await accessUpload(request, context)
  if ('response' in access) return access.response
  const { data, error } = await access.admin.rpc('mis_gateway_status', { p_actor_id: access.actorId, p_upload_id: access.uploadId })
  if (error) return jsonError('Pipeline status unavailable.', 503)
  let pipeline = data
  if (Number(data?.batchId ?? 0) >= 6) {
    const { data: daily, error: dailyError } = await access.admin.rpc('get_mis_daily_upload_status', {
      p_actor_id: access.actorId, p_upload_id: access.uploadId,
    })
    if (dailyError && dailyError.code !== 'PGRST202') return jsonError('Daily reconciliation status unavailable.', 503)
    if (!dailyError) {
      pipeline = {
        ...data,
        published: daily?.published === true,
        publicationStage: daily?.stage ?? 'waiting',
        dailyStatus: daily,
      }
    }
  }
  return NextResponse.json({ pipeline, ingestionEnabled: ingestionEnabled() }, { headers: { 'Cache-Control': 'no-store' } })
}
export async function POST(request: Request, context: Context) {
  if (!uploadsEnabled() || !ingestionEnabled()) return jsonError('Canonical ingestion is not enabled.', 409)
  const access = await accessUpload(request, context)
  if ('response' in access) return access.response
  let action: unknown
  try { ({ action } = await request.json()) } catch { return jsonError('Invalid action.') }
  if (action !== 'enqueue' && action !== 'retry' && action !== 'refresh' && action !== 'force-sync') return jsonError('Invalid action.')
  if (action === 'enqueue') {
    // Resume the same bounded validation and queue cursor used by finalization.
    // The older one-shot enqueue RPC cannot resume an interrupted large upload.
    let queued: { done?: boolean; batchId?: number; invoiceCount?: number; phase?: string } | null = null
    for (let chunk = 0; chunk < 512; chunk += 1) {
      const { data, error } = await access.admin.rpc('enqueue_mis_upload_chunk', {
        p_actor_id: access.actorId,
        p_upload_id: access.uploadId,
        p_chunk_size: 500,
      })
      if (error) {
        const timedOut = error.code === '57014' || /statement timeout|canceling statement/i.test(error.message)
        return jsonError(
          error.code === '22023'
            ? 'Invoice validation failed. Check consistent invoice headers and the 1,000-line limit.'
            : timedOut
              ? 'Invoice validation timed out. Saved progress can be resumed with Queue validated invoices.'
              : 'Invoice queue could not advance. Saved progress can be resumed with Queue validated invoices.',
          error.code === '22023' ? 422 : 503,
        )
      }
      queued = data
      if (data?.reason === 'previous_mis_batch_awaiting_verification') {
        return NextResponse.json({ ...data, message: 'A previous MIS batch must finish downstream verification before this upload can be queued.' }, { status: 202 })
      }
      if (data?.done === true) {
        after(async () => { await kickDrain() })
        return NextResponse.json({ ...data, message: `${Number(data.invoiceCount ?? 0).toLocaleString()} invoices queued for MIS processing.` }, { status: 202 })
      }
    }
    return NextResponse.json({ ...queued, message: 'Invoice queue is still advancing. Run Queue validated invoices again to continue.' }, { status: 202 })
  }
  if (action === 'force-sync') {
    const { data: pipeline, error: statusError } = await access.admin.rpc('mis_gateway_status', {
      p_actor_id: access.actorId, p_upload_id: access.uploadId,
    })
    if (statusError) return jsonError('The queue status could not be checked.', 503)
    if (!pipeline || (pipeline.pending === 0 && pipeline.failed === 0 && pipeline.published)) {
      return jsonError('There is no pending MIS work to force-sync.', 409)
    }
    if (pipeline.pending === 0 && pipeline.failed === 0) {
      return jsonError('The invoices are processed. Finance publication is a separate step.', 409)
    }
    // 22P02 failures from the previous source-identifier mapping are safe to
    // replay after that mapping fix. Keep each reset in a separate bounded
    // transaction; never requeue unrelated terminal errors automatically.
    const errorCodes = Array.isArray(pipeline.errorCodes) ? pipeline.errorCodes : []
    let requeued = 0
    let retryLimitReached = false
    if (Number(pipeline.failed ?? 0) > 0 && errorCodes.includes('22P02')) {
      for (let chunk = 0; chunk < 25; chunk += 1) {
        const { data, error } = await access.admin.rpc('retry_mis_gateway_error_chunk', {
          p_actor_id: access.actorId,
          p_upload_id: access.uploadId,
          p_error_code: '22P02',
          p_chunk_size: 100,
        })
        if (error) return jsonError('The failed invoice chunk could not be requeued.', 503)
        const count = Number(data?.requeued ?? 0)
        requeued += count
        if (count < 100) break
        retryLimitReached = chunk === 24
      }
    }

    const { data: acknowledged, error: holdError } = await access.admin.rpc('acknowledge_mis_worker_hold', {
      p_actor_id: access.actorId,
    })
    if (holdError) return jsonError('The worker hold could not be checked.', 503)
    if (!acknowledged) return jsonError('The worker is active or a previous invoice chunk still needs validation.', 409)

    after(async () => { await kickDrain(true) })
    const message = requeued > 0
      ? `Force sync requested. Requeued ${requeued.toLocaleString()} known 22P02 failures in chunks of up to 100${retryLimitReached ? '; run Force sync again for remaining failures' : ''}.`
      : 'Force sync requested for the queued MIS work.'
    return NextResponse.json({ accepted: true, requeued, retryLimitReached, chunkSize: 100, message }, { status: 202 })
  }
  if (action === 'retry') {
    // Keep every retry update bounded. A request can requeue at most 2,500 jobs
    // in 25 sequential chunks; larger queues can be resumed with another call.
    let requeued = 0
    let reachedLimit = false
    for (let chunk = 0; chunk < 25; chunk += 1) {
      const { data, error } = await access.admin.rpc('retry_mis_gateway_chunk', {
        p_actor_id: access.actorId,
        p_upload_id: access.uploadId,
        p_chunk_size: 100,
      })
      if (error) return jsonError('The retry batch could not be recorded.', 503)
      const count = Number(data?.requeued ?? 0)
      requeued += count
      if (count < 100) break
      reachedLimit = chunk === 24
    }
    let more = false
    if (reachedLimit) {
      const { data: pipeline, error } = await access.admin.rpc('mis_gateway_status', {
        p_actor_id: access.actorId,
        p_upload_id: access.uploadId,
      })
      if (error) return jsonError('The remaining retry queue could not be checked.', 503)
      more = Number(pipeline?.failed ?? 0) > 0
    }
    after(async () => { await kickDrain() })
    return NextResponse.json({ requeued, more, chunkSize: 100 }, { status: 202 })
  }
  const { data, error } = await access.admin.rpc('request_marketing_reconciliation', {
    p_actor_id: access.actorId, p_upload_id: access.uploadId,
  })
  if (error) return jsonError(error.code === '22023' ? 'Invoice validation failed. Check that each invoice has consistent header fields and at most 1,000 lines.' : 'The pipeline action could not be recorded.', error.code === '22023' ? 422 : 503)
  after(async () => { await kickDrain() })
  return NextResponse.json(data, { status: 202 })
}
