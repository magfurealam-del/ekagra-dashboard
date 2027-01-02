'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { supabase } from '@/lib/supabase'

type Receipt = {
  id: number
  report_type: string
  filename: string
  status: string
  expected_rows: number
  source_date_from: string | null
  source_date_to: string | null
  uploaded_at: string
}
type Summary = {
  id: number
  status: string
  filename: string
  dateFrom: string | null
  dateTo: string | null
  expectedRows: number
  stagedRows: number
  processedRows: number
  crmLinkedRows: number
  reviewRows: number
  supersededRows: number
  reviewReasons: Array<{ reason: string; count: number }>
  invalidRows: number
  sourceOnlyAppointments: number
}
type StageReply = { id?: number; status?: string; invalidRows?: number; error?: string }

const MAX_BYTES = 3 * 1024 * 1024

export default function MysoftAppointmentUpload() {
  const [file, setFile] = useState<File | null>(null)
  const [history, setHistory] = useState<Receipt[]>([])
  const [activeId, setActiveId] = useState<number | null>(null)
  const [summary, setSummary] = useState<Summary | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  const refresh = useCallback(async (selectedId?: number | null) => {
    const [{ data: receipts, error: historyError }, result] = await Promise.all([
      supabase.rpc('mysoft_import_history', { p_before: null, p_limit: 5 }),
      selectedId ? supabase.rpc('mysoft_appointment_import_summary', { p_import: selectedId }) : Promise.resolve({ data: null, error: null }),
    ])
    if (historyError) throw historyError
    setHistory((receipts as Receipt[] | null)?.filter(item => item.report_type === 'appointment') ?? [])
    if (result.error) throw result.error
    if (selectedId) setSummary(result.data as Summary | null)
  }, [])

  useEffect(() => {
    void refresh(activeId).catch(() => setError('Mysoft receipt history is temporarily unavailable.'))
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh(activeId).catch(() => {})
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [activeId, refresh])

  async function upload() {
    if (!file) return
    setBusy(true)
    setError('')
    setMessage('Staging the Mysoft appointment report…')
    try {
      let receipt: StageReply = {}
      for (let attempt = 0; attempt < 20; attempt++) {
        const { data: { session } } = await supabase.auth.getSession()
        if (!session?.access_token) throw new Error('Session expired. Sign in again and retry the same file.')
        const response = await fetch('/api/admin/mysoft-appointments', {
          method: 'POST',
          headers: { Authorization: `Bearer ${session.access_token}`, 'x-mysoft-filename': file.name, 'Content-Type': 'text/csv' },
          body: file,
          cache: 'no-store',
        })
        receipt = await response.json() as StageReply
        if (!response.ok && response.status !== 202) throw new Error(receipt.error ?? 'Mysoft staging failed.')
        if (receipt.id) setActiveId(receipt.id)
        if (receipt.status !== 'staging') break
        setMessage(`Staging rows in bounded batches${receipt.id ? ` · receipt #${receipt.id}` : ''}…`)
      }
      if (receipt.status === 'staging') throw new Error('Staging is still in progress. Select the same file and retry to resume.')
      if (!receipt.id) throw new Error('Mysoft did not return a receipt. Check history before retrying.')

      const { data: staged, error: summaryError } = await supabase.rpc('mysoft_appointment_import_summary', { p_import: receipt.id })
      if (summaryError || !staged) throw new Error('Source staged, but receipt counts are unavailable. Check history before retrying.')
      const details = staged as Summary
      setSummary(details)
      if (details.status === 'preview') {
        if (details.invalidRows) {
          setMessage(`${details.stagedRows.toLocaleString()} rows staged. ${details.invalidRows} source rows failed validation; correct the file before reconciliation.`)
        } else {
          const { data: approved, error: approvalError } = await supabase.rpc('mysoft_decide_import', { p_import: receipt.id, p_approve: true })
          if (approvalError || approved !== true) throw new Error('Source staged, but reconciliation could not be queued. Check history before retrying.')
          setMessage(`${details.stagedRows.toLocaleString()} rows staged. Reconciliation and calendar confirmation calls are queued in short batches; conflicts will be listed for review.`)
        }
      } else {
        setMessage(`Existing receipt #${receipt.id}: ${details.status}. No duplicate import was created.`)
      }
      setFile(null)
      const input = document.getElementById('mysoft-appointment-file') as HTMLInputElement | null
      if (input) input.value = ''
      await refresh(receipt.id)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Mysoft upload failed. Retry the same file to resume.')
    } finally {
      setBusy(false)
    }
  }

  return <section className="rounded-xl border border-sky-200 bg-white p-6 shadow-sm">
    <h2 className="text-lg font-semibold text-slate-900">Mysoft OPD appointments</h2>
    <p className="mt-1 text-sm text-slate-600">Upload the daily Mysoft appointment export for the upcoming week and any corrected past dates. Unambiguous upcoming bookings flow into the CRM calendar confirmation calls. Conflicting matches stay in review. Only a verified MIS invoice can confirm a completed clinical visit.</p>
    <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end">
      <label className="flex-1 text-sm font-medium text-slate-700" htmlFor="mysoft-appointment-file">Mysoft OPD CSV
        <input id="mysoft-appointment-file" type="file" accept=".csv,text/csv" disabled={busy}
          onChange={event => { setFile(event.target.files?.[0] ?? null); setError(''); setMessage('') }}
          className="mt-2 block w-full rounded-lg border border-slate-300 p-3 text-sm file:mr-4 file:rounded-md file:border-0 file:bg-sky-50 file:px-4 file:py-2 file:font-semibold file:text-sky-800" />
      </label>
      <button type="button" disabled={!file || busy || file.size > MAX_BYTES || !file.name.toLowerCase().endsWith('.csv')}
        onClick={() => void upload()} className="rounded-lg bg-sky-800 px-5 py-3 text-sm font-semibold text-white hover:bg-sky-900 disabled:bg-slate-300">
        {busy ? 'Staging…' : 'Upload and reconcile appointments'}
      </button>
    </div>
    {file && <p className="mt-2 text-xs text-slate-600">{file.name} · {(file.size / 1024).toFixed(0)} KiB · 3 MiB limit</p>}
    {message && <p role="status" className="mt-3 rounded-lg bg-sky-50 p-3 text-sm text-sky-900">{message}</p>}
    {error && <p role="alert" className="mt-3 rounded-lg bg-rose-50 p-3 text-sm text-rose-800">{error}</p>}
    <Link href="/calendar" className="mt-3 inline-block text-sm font-semibold text-sky-800 underline">Open calendar and week ahead confirmation calls</Link>
    {summary && <div className="mt-4 rounded-lg bg-slate-50 p-4 text-sm text-slate-700">
      <p className="font-semibold">Receipt #{summary.id} · {summary.status} · {summary.dateFrom ?? 'Unknown date'} to {summary.dateTo ?? 'Unknown date'}</p>
      <p className="mt-1">{summary.stagedRows.toLocaleString()} / {summary.expectedRows.toLocaleString()} staged · {summary.processedRows.toLocaleString()} processed · {summary.crmLinkedRows.toLocaleString()} linked to CRM bookings · {summary.sourceOnlyAppointments.toLocaleString()} source-only appointments · {summary.supersededRows.toLocaleString()} superseded by newer uploads · {summary.reviewRows.toLocaleString()} rows for review</p>
      {summary.reviewReasons?.length > 0 && <p className="mt-1 text-xs text-amber-800">Review: {summary.reviewReasons.map(item => `${item.reason.replaceAll('_', ' ')} (${item.count})`).join(' · ')}</p>}
      <p className="mt-1 text-xs text-slate-600">Source-only and review records remain traceable; they are not silently merged with patients or marked MIS completed.</p>
    </div>}
    <div className="mt-4 border-t pt-3">
      <div className="flex items-center justify-between"><h3 className="text-sm font-semibold text-slate-800">Recent Mysoft receipts</h3><button type="button" onClick={() => void refresh(activeId).catch(() => setError('Could not refresh Mysoft receipts.'))} className="text-xs font-semibold text-sky-800 underline">Refresh</button></div>
      {history.length === 0 ? <p className="mt-2 text-sm text-slate-500">No Mysoft appointment uploads yet.</p> : <div className="mt-2 flex flex-wrap gap-2">
        {history.map(item => <button key={item.id} type="button" onClick={() => setActiveId(item.id)} className={`rounded-lg border px-3 py-2 text-left text-xs ${activeId === item.id ? 'border-sky-500 bg-sky-50' : 'border-slate-200'}`}>
          <span className="font-semibold">#{item.id} · {item.status}</span><span className="ml-2">{item.expected_rows.toLocaleString()} rows · {item.source_date_from ?? '—'} to {item.source_date_to ?? '—'}</span>
        </button>)}
      </div>}
    </div>
  </section>
}
