'use client'
export const dynamic = 'force-dynamic'

import { useEffect, useMemo, useRef, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { useBookingDoctors, useDoctorBooking, slotLabel } from '@/hooks/useDoctorBooking'
import { normalizeBdPhone } from '@/lib/phone'
import SearchableSelect from '@/components/SearchableSelect'
import DoctorDatePicker from '@/components/DoctorDatePicker'
import { useDropdownOptions } from '@/hooks/useDropdownOptions'
import { useMetaAdOptions } from '@/hooks/useMetaAdOptions'
import { useAuth } from '@/lib/AuthContext'
import MessengerCallList from '@/components/MessengerCallList'
import {
  FOLLOWUP_QUEUE_OUTCOMES, CALLBACK_OUTCOMES, SUPPRESSED_OUTCOMES,
  defaultPriority,
} from '@/lib/leadIntakeOptions'

const blankForm = {
  lead_date: new Date().toISOString().slice(0, 10),
  patient_name: '',
  phone: '',
  age: '',
  gender: '',
  location: '',
  new_old_status: 'New',
  call_direction: 'Incoming',
  source_channel: '',
  meta_ad_id: '',
  pasted_ad_name: '',
  household_check: '',
  referral_name: '',
  agent_name: '',

  lead_bucket: '',
  main_concern: '',
  urgency: 'Routine',
  diabetes_status: '',
  notes: '',

  intake_outcome: 'no_appointment_yet',
  no_appointment_reasons: [],
  preferred_doctor: '',
  doctor: '',
  service_type: '',
  branch: 'Dhanmondi',
  appointment_date: '',
  appointment_time: '',
  screening_package_price: '',
  screening_package_type: '',
  internal_note: '',
}

const CALL_STATUS_DEFAULTS: Record<string, string> = {
  appointment_booked: 'উনি কল দিয়েছেন',
  no_appointment_yet: 'কল রিসিভ হয়েছে, এপয়েন্টমেন্ট এখনো হয়নি',
  call_later: 'পরে কল করতে বলেছেন',
  not_reached: 'কল রিসিভ হয়নি',
  busy: 'লাইন ব্যস্ত ছিল',
  switched_off: 'ফোন বন্ধ ছিল',
  wrong_number: 'ভুল নম্বর',
  not_interested: 'আগ্রহী নন',
  general_inquiry: 'সাধারণ জিজ্ঞাসা',
}

async function awaitRpcWithDeadline<T>(
  makeRequest: (signal: AbortSignal) => PromiseLike<T>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error(timeoutMessage))
    }, timeoutMs)
  })

  try {
    return await Promise.race([Promise.resolve(makeRequest(controller.signal)), timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function formatDateDMY(iso: string): string {
  if (!iso) return ''
  const [y, m, d] = iso.split('-')
  return `${parseInt(d, 10)}/${parseInt(m, 10)}/${y.slice(2)}`
}

function formatTime12h(t: string): string {
  if (!t) return ''
  const [hStr, mStr] = t.split(':')
  let h = parseInt(hStr, 10)
  const ampm = h >= 12 ? 'pm' : 'am'
  h = h % 12
  if (h === 0) h = 12
  return `${h}.${mStr} ${ampm}`
}

export default function LeadIntakePage() {
  const savingRef = useRef(false)  // synchronous guard — prevents rapid double-submit before React re-render
  const [phone, setPhone] = useState('')
  const [patientIdQuery, setPatientIdQuery] = useState('')
  const [nameQuery, setNameQuery] = useState('')
  const [lookupState, setLookupState] = useState<'idle' | 'searching' | 'found' | 'multiple' | 'new'>('idle')
  const [matches, setMatches] = useState<any[]>([])
  const [patientCard, setPatientCard] = useState<any | null>(null)
  const [outboundQueueWarning, setOutboundQueueWarning] = useState(false)
  const [saving, setSaving] = useState(false)
  const [toast, setToast] = useState('')
  const [copyLabel, setCopyLabel] = useState('Copy Message')
  const [form, setForm] = useState<any>(blankForm)
  // The caller's earlier CRM lead. When the caller is that same person, the original
  // source, ad and clinical reason stay as first recorded, so one person never gets
  // two attributions; only the new call and appointment are entered.
  const [priorLead, setPriorLead] = useState<PriorLead | null>(null)
  const [priorFromPhoneOnly, setPriorFromPhoneOnly] = useState(false)
  const [differentPerson, setDifferentPerson] = useState(false)

  const {options:doctorOpts,error:doctorListError} = useBookingDoctors()
  const serviceTypeOpts = useDropdownOptions('service_type')
  // Doctors first, then services, for callers who ask about one without booking.
  const wantedOptions = useMemo(() => {
    const seen = new Set<string>()
    return [...doctorOpts, ...serviceTypeOpts.options].filter((o) => {
      if (!o.value || seen.has(o.value)) return false
      seen.add(o.value)
      return true
    })
  }, [doctorOpts, serviceTypeOpts.options])
  const branchOpts = useDropdownOptions('branch')
  const screeningPackagePriceOpts = useDropdownOptions('screening_package_price')
  const screeningPackageTypeOpts = useDropdownOptions('screening_package_type')
  const genderOpts = useDropdownOptions('gender')
  const sourceChannelOpts = useDropdownOptions('intake_source_channel')
  const callDirectionOpts = useDropdownOptions('intake_call_direction')
  const leadBucketOpts = useDropdownOptions('intake_lead_bucket')
  const mainConcernOpts = useDropdownOptions('intake_main_concern')
  const urgencyOpts = useDropdownOptions('intake_urgency')
  const newOldStatusOpts = useDropdownOptions('intake_new_old_status')
  const intakeOutcomeOpts = useDropdownOptions('intake_outcome')
  const noAppointmentReasonOpts = useDropdownOptions('intake_no_appointment_reason')
  const metaAdOptions = useMetaAdOptions()
  const booking = useDoctorBooking(form.doctor, form.appointment_date)
  const timeSlots = booking.slots.map(value=>({value,label:slotLabel(value)}))
  const doctorAvailabilityNote = booking.note
  const doctorApptCount = booking.count
  const { profile } = useAuth()
  const [refreshingReferenceData, setRefreshingReferenceData] = useState(false)

  // Attribution is now the actual logged-in user — the field is no longer an
  // editable picker (that let anyone log entries under any name); the server
  // stamps the authenticated identity regardless of what's sent here.
  useEffect(() => {
    if (profile?.full_name) set('agent_name', profile.full_name)
  }, [profile?.full_name]) // eslint-disable-line react-hooks/exhaustive-deps

  // A Messenger chat from the call list fills the form with its name, phone and ad.
  // Saving the lead links the chat (and its ad) to the lead by phone.
  const [showMessenger, setShowMessenger] = useState(false)
  const [messengerCount, setMessengerCount] = useState(0)
  function prefillFromMessenger(p: { phone?: string | null; name?: string | null; meta_ad_id?: string | null }) {
    if (p.phone) { setPhone(p.phone); set('phone', p.phone) }
    if (p.name) set('patient_name', p.name)
    if (p.meta_ad_id) set('meta_ad_id', p.meta_ad_id)
    set('source_channel', 'Facebook Page / Messenger')
    set('call_direction', 'Outgoing')
  }
  useEffect(() => {
    const q = new URLSearchParams(window.location.search)
    if (q.get('from') !== 'messenger') return
    const prefill = window.setTimeout(() => prefillFromMessenger({
      phone: q.get('phone'), name: q.get('name'), meta_ad_id: q.get('meta_ad_id'),
    }), 0)
    return () => window.clearTimeout(prefill)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  function showToast(msg: string) {
    setToast(msg)
    setTimeout(() => setToast(''), 3500)
  }

  async function refreshReferenceData() {
    setRefreshingReferenceData(true)
    try {
      localStorage.removeItem('lead-intake:doctors:v2')
      Object.keys(localStorage).filter((key) => key.startsWith('dropdown-options:')).forEach((key) => localStorage.removeItem(key))
      localStorage.removeItem(`meta-active-ads:v3:${new Date().toISOString().slice(0, 10)}`)
      window.dispatchEvent(new Event('ekagra:refresh-reference-data'))
      const now = new Date()
      const iso = (d: Date) => d.toISOString().slice(0, 10)
      const ranges = [
        { start: iso(now), end: iso(now) },
        { start: iso(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6)), end: iso(now) },
        { start: iso(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29)), end: iso(now) },
        { start: iso(new Date(now.getFullYear(), now.getMonth(), 1)), end: iso(now) },
      ]
      const results = await Promise.all(ranges.map((range) => supabase.rpc('refresh_dashboard_metric_snapshot', {
        p_start_date: range.start, p_end_date: range.end,
      })))
      const failed = results.find((result) => result.error)
      if (failed?.error) throw failed.error
      showToast('Dashboard snapshot refreshed. Reloading…')
      window.setTimeout(() => window.location.reload(), 250)
    } finally {
      setRefreshingReferenceData(false)
    }
  }

  function set<K extends keyof typeof blankForm>(key: K, value: any) {
    setForm((f: any) => ({ ...f, [key]: value }))
  }

  // Suggest a call-status note whenever intake outcome changes, unless the agent already typed one
  function handleOutcomeChange(outcome: string) {
    setForm((f: any) => ({ ...f, intake_outcome: outcome }))
  }

  async function runPhoneSearch() {
    if (phone.replace(/\D/g, '').length < 7) return
    setLookupState('searching')
    const { data, error } = await supabase.rpc('search_patient_by_phone', { phone_input: phone })
    if (error) { showToast('Search failed — please retry.'); console.error('[patient-search]', error); setLookupState('idle'); return }
    const result = data as any
    const foundPatients = result.patients || []
    if (foundPatients.length > 1) {
      setMatches(foundPatients)
      setLookupState('multiple')
    } else if (foundPatients.length === 1) {
      await loadPatientCard(foundPatients[0].patient_id)
      setLookupState('found')
    } else {
      setLookupState('new')
      set('phone', normalizeBdPhone(phone))
      const prior = toPriorLead(result.leads || [])
      setPriorLead(prior)
      setPriorFromPhoneOnly(!!prior)
      setDifferentPerson(false)
      set('new_old_status', prior ? 'Old' : 'New')
    }
  }

  async function loadPatientCard(patientId: number) {
    const todayDhaka = new Date().toLocaleString('en-CA', { timeZone: 'Asia/Dhaka' }).slice(0, 10)
    setPriorLead(null); setPriorFromPhoneOnly(false); setDifferentPerson(false)
    supabase.from('crm_leads').select(PRIOR_LEAD_COLUMNS).eq('patient_id', patientId)
      .order('created_at', { ascending: true }).limit(50)
      .then(({ data: leads }) => setPriorLead(toPriorLead(leads || [])))
    const [{ data }, { data: queueRows }] = await Promise.all([
      supabase.from('patient_master_view').select('*').eq('patient_id', patientId).single(),
      supabase
        .from('outgoing_call_queue')
        .select('id')
        .eq('patient_id', patientId)
        .eq('status', 'open')
        .lte('relevant_date', todayDhaka)
        .limit(1),
    ])
    if (data) {
      setPatientCard(data)
      set('household_check', '')
      setOutboundQueueWarning((queueRows?.length ?? 0) > 0)
      setForm((f: any) => ({
        ...f,
        patient_name: data.patient_name || '',
        phone: data.phone_e164 || data.phone || phone,
        location: data.area || '',
        new_old_status: 'Old',
      }))
      setLookupState('found')
      setMatches([])
    }
  }

  async function searchByPatientId() {
    if (!patientIdQuery) return
    setLookupState('searching')
    const { data } = await supabase
      .from('patient_master_view')
      .select('*')
      .or(`hospital_id.ilike.%${patientIdQuery}%`)
      .limit(5)
    if (data && data.length === 1) { await loadPatientCard(data[0].patient_id) }
    else if (data && data.length > 1) { setMatches(data.map((d: any) => ({ ...d, patient_id: d.patient_id }))); setLookupState('multiple') }
    else { setLookupState('new'); showToast('No patient found with that ID.') }
  }

  async function searchByName() {
    if (!nameQuery) return
    setLookupState('searching')
    const { data } = await supabase
      .from('patient_master_view')
      .select('*')
      .ilike('patient_name', `%${nameQuery}%`)
      .limit(5)
    if (data && data.length === 1) { await loadPatientCard(data[0].patient_id) }
    else if (data && data.length > 1) { setMatches(data); setLookupState('multiple') }
    else { setLookupState('new'); showToast('No patient found with that name.') }
  }

  function markNewPatient() {
    setPriorLead(null); setPriorFromPhoneOnly(false); setDifferentPerson(false)
    setPatientCard(null)
    setOutboundQueueWarning(false)
    setMatches([])
    setLookupState('new')
    set('new_old_status', 'New')
  }

  const lockedToPrior = !!priorLead && (
    (lookupState === 'found' && !!patientCard && form.household_check === 'same_patient')
    || (lookupState === 'new' && priorFromPhoneOnly && !differentPerson)
  )
  const lockedValue = (key: keyof PriorLead) => (lockedToPrior && priorLead?.[key]) ? String(priorLead[key]) : ''

  // Fill the original values in while locked; clear them again if the agent then says
  // the caller is someone else on this number.
  const wasLockedRef = useRef(false)
  useEffect(() => {
    if (lockedToPrior && priorLead) {
      setForm((f: any) => {
        const next = { ...f, new_old_status: 'Old' }
        for (const [formKey, priorKey] of LOCKED_FIELDS) if (priorLead[priorKey]) next[formKey] = priorLead[priorKey]
        return next
      })
    } else if (wasLockedRef.current) {
      setForm((f: any) => {
        const next = { ...f }
        for (const [formKey] of LOCKED_FIELDS) next[formKey] = (blankForm as any)[formKey]
        return next
      })
    }
    wasLockedRef.current = lockedToPrior
  }, [lockedToPrior, priorLead])

  const requiresAppointmentFields = form.intake_outcome === 'appointment_booked'
  const isSuppressed = SUPPRESSED_OUTCOMES.includes(form.intake_outcome)

  function validate(effectiveOutcome: string): string | null {
    const requiredFields: Array<[string, string]> = [
      ['lead_date', 'Lead date'],
      ['patient_name', 'Patient name'],
      ['phone', 'Phone number'],
      ['new_old_status', 'New / Old / Unknown'],
      ['call_direction', 'Incoming / Outgoing'],
      ['source_channel', 'Source channel'],
      ['lead_bucket', 'Lead bucket'],
      ['main_concern', 'Main concern'],
      ['urgency', 'Urgency'],
      ['intake_outcome', 'Intake outcome'],
    ]
    const missing = requiredFields.find(([key]) => !String(form[key] ?? '').trim())
    if (missing) return `${missing[1]} is required.`
    if (effectiveOutcome === 'appointment_booked') {
      if (!form.doctor || !form.service_type || !form.branch || !form.appointment_date || !form.appointment_time) {
        return 'Doctor, service type, branch, date, and time are required to book an appointment.'
      }
      if (!timeSlots.some(slot => slot.value === form.appointment_time)) return 'Choose a time within an available doctor session.'
    }
    return null
  }

  async function save() {
    // Synchronous guard: refs update immediately, unlike setState which is batched.
    // This stops a second click from proceeding even before React re-renders the disabled button.
    if (savingRef.current) return
    savingRef.current = true

    const effectiveOutcome = form.intake_outcome
    const err = validate(effectiveOutcome)
    if (err) { savingRef.current = false; showToast(err); return }
    if (lookupState === 'found' && patientCard && !form.household_check) {
      savingRef.current = false
      showToast('This phone belongs to a patient already. Choose whether the caller is that patient or a family member.')
      return
    }

    setSaving(true)
    let phase: 'duplicate check' | 'lead save' = 'duplicate check'
    try {
      // Warn before creating a second lead for the same phone number within
      // 30 minutes. Both requests have a deadline so a slow API cannot leave
      // the form in a permanent saving state.
      const { data: dup, error: duplicateError } = await awaitRpcWithDeadline(
        (signal) => supabase.rpc('check_recent_duplicate_lead', { p_phone: form.phone, p_minutes: 30 }).abortSignal(signal),
        8_000,
        'Duplicate check timed out',
      )
      if (duplicateError) throw duplicateError
      if (dup) {
        const minutesAgo = Math.max(1, Math.round((Date.now() - new Date(dup.created_at).getTime()) / 60000))
        const proceed = window.confirm(
          `${dup.lead_name || 'A lead'} for this phone number was already saved ${minutesAgo} minute${minutesAgo === 1 ? '' : 's'} ago by ${dup.agent_name || 'someone'}.\n\nSave this as a new, separate lead anyway?`
        )
        if (!proceed) return
      }

      phase = 'lead save'
      const autoPriority = defaultPriority(form.lead_bucket, form.urgency, effectiveOutcome)
      const { data: saved, error } = await awaitRpcWithDeadline(
        (signal) => supabase.rpc('save_lead_intake', {
          payload: {
            patient_name: form.patient_name,
            phone: form.phone,
            gender: form.gender,
            location: form.location,
            new_old_status: form.new_old_status,
            call_direction: form.call_direction,
            source_channel: form.source_channel,
            meta_ad_id: form.meta_ad_id,
            pasted_ad_name: form.pasted_ad_name,
            household_check: lookupState === 'found' && patientCard ? form.household_check : '',
            patient_id: lookupState === 'found' && patientCard && form.household_check === 'same_patient' ? patientCard.patient_id ?? '' : '',
            referral_name: form.referral_name,
            agent_name: form.agent_name,
            lead_bucket: form.lead_bucket,
            main_concern: form.main_concern,
            urgency: form.urgency,
            diabetes_status: form.diabetes_status,
            notes: form.notes,
            intake_outcome: effectiveOutcome,
            no_appointment_reasons: effectiveOutcome === 'no_appointment_yet' ? form.no_appointment_reasons : [],
            doctor: form.doctor,
            preferred_doctor: effectiveOutcome !== 'appointment_booked' ? form.preferred_doctor || null : null,
            service_type: form.service_type,
            branch: form.branch,
            appointment_date: form.appointment_date || null,
            appointment_time: form.appointment_time || null,
            screening_package_price: form.service_type === 'Screening' ? form.screening_package_price || null : null,
            screening_package_type: form.service_type === 'Screening' ? form.screening_package_type || null : null,
            follow_up_due_at: null,
            follow_up_priority: autoPriority,
            internal_note: form.internal_note,
          },
        }).abortSignal(signal),
        20_000,
        'Lead save timed out',
      )
      if (error) throw error

      window.dispatchEvent(new Event('ekagra:lead-saved'))
      const savedInfo = (saved ?? {}) as { is_repeat_contact?: boolean; ad_check_status?: string }
      const extra = [
        savedInfo.is_repeat_contact ? 'Saved as a repeat contact: this person had a lead in the last 30 days, so the ad stays with that lead.' : '',
        savedInfo.ad_check_status === 'mismatch' ? 'The pasted ad name is a different ad from the chat; it is on the Data review page.' : '',
        savedInfo.ad_check_status === 'name_not_found' ? 'The pasted ad name matches no ad in the list; it is on the Data review page.' : '',
      ].filter(Boolean).join(' ')
      if (effectiveOutcome === 'appointment_booked') showToast(`Lead saved and appointment booked. ${extra}`.trim())
      else if (FOLLOWUP_QUEUE_OUTCOMES.includes(effectiveOutcome) || CALLBACK_OUTCOMES.includes(effectiveOutcome)) showToast(`Lead saved and added to follow-up queue. ${extra}`.trim())
      else showToast(`Lead saved. ${extra}`.trim())

      const keepAgent = form.agent_name
      setForm({ ...blankForm, agent_name: keepAgent })
      setPhone('')
      setPatientIdQuery('')
      setNameQuery('')
      setPatientCard(null)
      setPriorLead(null); setPriorFromPhoneOnly(false); setDifferentPerson(false)
      wasLockedRef.current = false
      setOutboundQueueWarning(false)
      setMatches([])
      setLookupState('idle')
      setCopyLabel('Copy Message')
    } catch (saveError: unknown) {
      console.error('[save-lead]', saveError)
      const errorRecord = typeof saveError === 'object' && saveError !== null
        ? saveError as { message?: unknown; status?: unknown }
        : {}
      const message = String(errorRecord.message || '')
      const timedOut = /timed out|timeout|abort/i.test(message) || Number(errorRecord.status) >= 500
      if (phase === 'lead save' && timedOut) {
        showToast('No confirmation from the server. The lead may have saved; check the call log before retrying.')
      } else if (phase === 'duplicate check' && timedOut) {
        showToast('Could not verify recent duplicates. Nothing was submitted; retry when the connection is stable.')
      } else {
        showToast('Save failed — please check the connection and try again.')
      }
    } finally {
      setSaving(false)
      savingRef.current = false
    }
  }

  return (
    <div className="space-y-4 pb-28">
      <div>
        <div className="flex items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold">Lead Intake & Appointment</h1>
            <p className="text-sm text-slate-500">Fast patient intake, booking, and follow-up</p>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => setShowMessenger(true)}
              className="flex items-center gap-2 rounded-md bg-sky-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-sky-700">
              Messenger leads
              <span className="rounded-full bg-white px-2 py-0.5 text-xs font-bold text-sky-700">{messengerCount}</span>
            </button>
            <button type="button" onClick={refreshReferenceData} disabled={refreshingReferenceData}
              className="border border-slate-300 px-3 py-2 rounded-md text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50">
              {refreshingReferenceData ? 'Refreshing…' : 'Refresh reference data'}
            </button>
          </div>
        </div>
      </div>

      {/* Section 1: Patient Lookup */}
      <section className="bg-white rounded-xl border border-slate-200 p-5 space-y-3">
        <SectionTitle n={1} title="Patient Lookup" />
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <Field label="Phone number (primary lookup)">
            <div className="flex gap-2">
              <input
                className="input flex-1"
                placeholder="e.g. 017XXXXXXXX"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && runPhoneSearch()}
              />
              <button onClick={runPhoneSearch} className="bg-teal-600 text-white px-4 py-2 rounded-md text-sm font-medium hover:bg-teal-700">
                Search
              </button>
            </div>
          </Field>
          <Field label="Patient ID">
            <div className="flex gap-2">
              <input className="input flex-1" placeholder="e.g. H12606000913" value={patientIdQuery}
                onChange={(e) => setPatientIdQuery(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && searchByPatientId()} />
              <button onClick={searchByPatientId} className="border border-slate-300 px-3 py-2 rounded-md text-sm">Search</button>
            </div>
          </Field>
          <Field label="Patient name">
            <div className="flex gap-2">
              <input className="input flex-1" placeholder="e.g. Ramesh Mehta" value={nameQuery}
                onChange={(e) => setNameQuery(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && searchByName()} />
              <button onClick={searchByName} className="border border-slate-300 px-3 py-2 rounded-md text-sm">Search</button>
            </div>
          </Field>
        </div>

        {lookupState === 'multiple' && (
          <div className="border border-amber-200 bg-amber-50 rounded-md p-3 space-y-2">
            <p className="text-sm text-amber-800">Multiple matches found — select the right patient:</p>
            {matches.map((p: any) => (
              <div key={p.patient_id} className="flex items-center justify-between text-sm bg-white rounded px-3 py-2 border border-amber-100">
                <span>{p.patient_name} · {p.phone || p.phone_e164} · {p.hospital_id || 'no ID'}</span>
                <button onClick={() => loadPatientCard(p.patient_id)} className="text-teal-700 text-xs font-medium">Select</button>
              </div>
            ))}
            <button onClick={markNewPatient} className="text-xs text-amber-700 underline">None of these — create new patient</button>
          </div>
        )}

        {lookupState === 'found' && patientCard && (
          <div className="border border-teal-200 bg-teal-50 rounded-lg p-4 flex flex-wrap items-center gap-6">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-teal-600 text-white flex items-center justify-center text-sm font-semibold">
                {(patientCard.patient_name || '?').slice(0, 2).toUpperCase()}
              </div>
              <div>
                <p className="font-medium text-slate-800">{patientCard.patient_name}</p>
                <span className="inline-flex items-center gap-1 text-xs text-teal-700 font-medium">● Existing Patient</span>
              </div>
            </div>
            <MiniInfo label="Patient ID" v={patientCard.hospital_id} />
            <MiniInfo label="Phone" v={patientCard.phone_e164 || patientCard.phone} />
            <MiniInfo label="Location" v={patientCard.area} />
            <MiniInfo label="Last appointment" v={patientCard.last_appointment_date} />
            <MiniInfo label="No-show count" v={patientCard.no_show_count} />
            <MiniInfo label="Last call status" v={patientCard.last_call_status || patientCard.last_call_outcome} />
            <button onClick={markNewPatient} className="ml-auto text-xs text-slate-500 underline">Not this patient</button>
          </div>
        )}

        {lookupState === 'found' && patientCard && (
          <fieldset className="border border-sky-200 bg-sky-50 rounded-lg px-4 py-3 text-sm text-slate-700">
            <legend className="px-1 font-medium text-slate-800">Who is calling on this number? *</legend>
            <div className="flex flex-wrap gap-4 mt-1">
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="radio" name="household_check" checked={form.household_check === 'same_patient'} onChange={() => set('household_check', 'same_patient')} />
                This patient ({patientCard.patient_name || 'on file'})
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="radio" name="household_check" checked={form.household_check === 'family_member'} onChange={() => set('household_check', 'family_member')} />
                A family member or someone else using this phone
              </label>
            </div>
            <p className="mt-1 text-xs text-slate-500">A family member gets their own patient record, so two people are never mixed into one.</p>
          </fieldset>
        )}

        {outboundQueueWarning && (
          <div className="border border-amber-300 bg-amber-50 rounded-lg px-4 py-3 text-sm text-amber-800 flex items-start gap-3">
            <span className="mt-0.5 text-base leading-none">⚠</span>
            <div>
              <span className="font-semibold">This patient has an open outbound follow-up today.</span>
              {' '}If you are calling them from the <span className="font-medium">Outbound Call Sheet</span>, log the outcome there — saving here will create a duplicate record in the call log.
            </div>
          </div>
        )}

        {lookupState === 'new' && priorFromPhoneOnly && priorLead && (
          <div className="border border-teal-200 bg-teal-50 rounded-lg px-4 py-3 text-sm text-slate-700 flex flex-wrap items-center gap-3">
            <span>
              {differentPerson
                ? 'Saving as a different person on this number, with their own source and reason.'
                : <>This number is already in the CRM as a lead from <span className="font-medium">{priorLead.first_date || 'earlier'}</span>. Its source and reason stay as first recorded.</>}
            </span>
            <button type="button" onClick={() => setDifferentPerson((v) => !v)} className="ml-auto text-xs text-teal-800 underline">
              {differentPerson ? 'It is the same person' : 'A different person on this number'}
            </button>
          </div>
        )}

        {lookupState === 'new' && !priorFromPhoneOnly && (
          <div className="border border-slate-200 bg-slate-50 rounded-lg p-3 text-sm text-slate-600">
            No existing record found — this will be created as a <span className="font-medium">New Patient</span>.
          </div>
        )}
      </section>

      {/* Sections 2, 3, 4 side by side */}
      {/* New patients from Messenger: chats with no CRM lead yet, best first */}
      {/* Messenger leads open in a side drawer, so the form below is always on screen. */}
      {showMessenger && <div className="fixed inset-0 z-[60] bg-slate-900/40" onClick={() => setShowMessenger(false)} aria-hidden="true" />}
      <aside aria-label="New patients from Messenger" aria-hidden={!showMessenger}
        className={`fixed inset-y-0 right-0 z-[70] w-full max-w-xl overflow-y-auto border-l border-slate-200 bg-white p-5 shadow-2xl transition-transform duration-200 ${showMessenger ? 'translate-x-0' : 'translate-x-full invisible'}`}>
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 className="text-base font-semibold text-slate-800">New patients from Messenger</h2>
          <button type="button" onClick={() => setShowMessenger(false)}
            className="rounded-md border border-slate-300 px-3 py-1.5 text-xs text-slate-600 hover:bg-slate-50">Close</button>
        </div>
        <MessengerCallList embedded onCount={setMessengerCount} onAddLead={(r) => {
          prefillFromMessenger({ phone: r.phone, name: r.participant_name, meta_ad_id: r.meta_ad_id })
          setShowMessenger(false)
          showToast(`Filled from Messenger: ${r.participant_name || 'chat'}. Paste the ad name from Zernio to double-check.`)
          document.getElementById('lead-details')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
        }} />
      </aside>

      <div id="lead-details" className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start scroll-mt-4">
        {/* Section 2: Lead Details */}
          <section className="bg-white rounded-xl border border-slate-200 p-5 space-y-3">
            <SectionTitle n={2} title="Lead Details" />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Lead date *">
                <input type="date" className="input" value={form.lead_date} onChange={(e) => set('lead_date', e.target.value)} />
              </Field>
              <Field label="Patient name *">
                <input className="input" value={form.patient_name} onChange={(e) => set('patient_name', e.target.value)} />
              </Field>
              <Field label="Phone number *">
                <input className="input" value={form.phone} onChange={(e) => set('phone', e.target.value)} />
              </Field>
              <Field label="Age">
                <input className="input" value={form.age} onChange={(e) => set('age', e.target.value)} />
              </Field>
              <Field label="Gender">
                <SearchableSelect options={genderOpts.options} value={form.gender} onChange={(v) => set('gender', v)} />
              </Field>
              <Field label="Location">
                <input className="input" value={form.location} onChange={(e) => set('location', e.target.value)} />
              </Field>
              <Field label="New / Old / Unknown *">
                <SearchableSelect options={newOldStatusOpts.options} value={form.new_old_status} onChange={(v) => set('new_old_status', v)} />
              </Field>
              <Field label="Incoming / Outgoing *">
                <SearchableSelect options={callDirectionOpts.options} value={form.call_direction} onChange={(v) => set('call_direction', v)} />
              </Field>
              <Field label="Source channel *">
                {lockedValue('source')
                  ? <LockedValue v={lockedValue('source')} note={`Original source, from their first lead${priorLead?.first_date ? ` on ${priorLead.first_date}` : ''}`} />
                  : <SearchableSelect options={sourceChannelOpts.options} value={form.source_channel} onChange={(v) => set('source_channel', v)} />}
              </Field>
          <Field label="Facebook Ad ID">
            {lockedValue('meta_ad_id') ? <LockedValue v={lockedValue('meta_ad_id')} mono note="The ad from their first lead" /> : <>
            <input
              className="input font-mono"
              inputMode="numeric"
              placeholder="Filled from the Messenger list, or paste the ad number"
              value={form.meta_ad_id}
              onChange={(e) => set('meta_ad_id', e.target.value.replace(/[^0-9]/g, ''))}
            />
            {form.meta_ad_id && (
              <p className="mt-1 text-xs text-slate-500">
                {metaAdOptions.find((o) => o.value === form.meta_ad_id)?.label.split(' \u2014 ')[0] ?? 'Not in the ad list yet; it is still saved with the lead.'}
              </p>
            )}
            </>}
          </Field>
          <Field label="Ad name from Zernio (paste)">
            {lockedToPrior && (priorLead?.meta_ad_id || priorLead?.pasted_ad_name) ? <LockedValue v={priorLead?.pasted_ad_name || 'Not pasted on the first lead'} /> : <>
            <input
              className="input"
              placeholder="Copy the ad name shown on the chat in Zernio"
              value={form.pasted_ad_name}
              onChange={(e) => set('pasted_ad_name', e.target.value)}
            />
            <AdNameCheck pasted={form.pasted_ad_name} adId={form.meta_ad_id} options={metaAdOptions} />
            </>}
          </Field>
              <Field label="Doctor / referral name">
                {lockedValue('referral_name') ? <LockedValue v={lockedValue('referral_name')} /> :
                <input
                  className="input"
                  placeholder="e.g. Dr. Rahman or referring patient's name"
                  value={form.referral_name}
                  onChange={(e) => set('referral_name', e.target.value)}
                />}
              </Field>
              <Field label="Call center agent">
                <input className="input bg-slate-50 text-slate-600" value={form.agent_name} disabled title="Attributed automatically to your logged-in account" />
              </Field>
            </div>
          </section>

          {/* Section 3: Clinical / Reason */}
          <section className="bg-white rounded-xl border border-slate-200 p-5 space-y-3">
            <SectionTitle n={3} title="Clinical / Reason" />
            {lockedToPrior && (
              <p className="rounded-md bg-slate-50 border border-slate-200 px-3 py-2 text-xs text-slate-600">
                Already in the CRM, so the reason stays as recorded on their lead. Enter only the new appointment or follow-up.
              </p>
            )}
            <Field label="Lead bucket *">
              {lockedValue('lead_bucket') ? <LockedValue v={lockedValue('lead_bucket')} /> :
              <div className="flex flex-wrap gap-2">
                {leadBucketOpts.options.map((b) => (
                  <Chip key={b.value} active={form.lead_bucket === b.value} onClick={() => set('lead_bucket', b.value)}>{b.label}</Chip>
                ))}
              </div>}
            </Field>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Main concern *">
                {lockedValue('main_problem') ? <LockedValue v={lockedValue('main_problem')} /> :
                <SearchableSelect options={mainConcernOpts.options} value={form.main_concern} onChange={(v) => set('main_concern', v)} />}
              </Field>
              <Field label="Urgency *">
                {lockedValue('urgency') ? <LockedValue v={lockedValue('urgency')} /> :
                <div className="flex gap-2">
                  {urgencyOpts.options.map((u) => (
                    <Chip key={u.value} active={form.urgency === u.value} onClick={() => set('urgency', u.value)}>{u.label}</Chip>
                  ))}
                </div>}
              </Field>
              <Field label="Diabetes">
                {lockedValue('diabetes_status') ? <LockedValue v={lockedValue('diabetes_status')} /> :
                <div className="flex gap-2">
                  <Chip active={form.diabetes_status === 'Yes'} onClick={() => set('diabetes_status', 'Yes')}>Yes</Chip>
                  <Chip active={form.diabetes_status === 'No'} onClick={() => set('diabetes_status', 'No')}>No</Chip>
                </div>}
              </Field>
            </div>
            <Field label="Short notes">
              <textarea
                className="input min-h-[70px]"
                maxLength={300}
                placeholder={lockedToPrior ? 'Short note about this call (optional).' : 'Short reason for call or patient concern.'}
                value={form.notes}
                onChange={(e) => set('notes', e.target.value)}
              />
              <span className="text-xs text-slate-400">{form.notes.length}/300</span>
            </Field>
          </section>

        {/* Section 4: Appointment / Follow-up Decision */}
        <section className="bg-white rounded-xl border border-slate-200 p-5 space-y-4 lg:h-fit">
          <SectionTitle n={4} title="Appointment / Follow-up Decision" />
          <Field label="Intake outcome *">
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {intakeOutcomeOpts.options.map((o) => (
                <Chip key={o.value} active={form.intake_outcome === o.value} onClick={() => handleOutcomeChange(o.value)}>
                  {o.label}
                </Chip>
              ))}
            </div>
          </Field>

          {requiresAppointmentFields && (
            <div className="border-t border-slate-100 pt-3 space-y-3">
              <p className="text-xs font-medium text-slate-500 uppercase">Appointment details</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {doctorListError && <p role="alert" className="text-sm text-rose-700">{doctorListError}</p>}
                <Field label="Doctor *">
                  <SearchableSelect options={doctorOpts} value={form.doctor} onChange={(v) => setForm((f:any)=>({...f,doctor:v,appointment_date:'',appointment_time:''}))} />
                </Field>
                <Field label="Service type *">
                  <SearchableSelect options={serviceTypeOpts.options} value={form.service_type} onChange={(v) => set('service_type', v)} />
                </Field>
                {form.service_type === 'Screening' && (
                  <>
                    <Field label="Screening package price">
                      <SearchableSelect options={screeningPackagePriceOpts.options} value={form.screening_package_price} onChange={(v) => set('screening_package_price', v)} />
                    </Field>
                    <Field label="Screening package type">
                      <SearchableSelect options={screeningPackageTypeOpts.options} value={form.screening_package_type} onChange={(v) => set('screening_package_type', v)} />
                    </Field>
                  </>
                )}
                <Field label="Branch *">
                  <SearchableSelect options={branchOpts.options} value={form.branch} onChange={(v) => set('branch', v)} />
                </Field>
                <Field label="Appointment date *">
                  <DoctorDatePicker doctorName={form.doctor} value={form.appointment_date} onChange={(v) => setForm((f:any)=>({...f,appointment_date:v,appointment_time:''}))} />
                  {form.doctor && form.appointment_date && doctorApptCount !== null && (
                    <span className="text-xs text-slate-500">
                      {doctorApptCount} appointment{doctorApptCount === 1 ? '' : 's'} already booked that day
                    </span>
                  )}
                </Field>
                {booking.error && <button type="button" className="text-xs underline" onClick={booking.refresh}>Retry availability</button>}
                <Field label="Appointment time *">
                  <SearchableSelect
                    options={timeSlots}
                    value={form.appointment_time}
                    onChange={(v) => set('appointment_time', v)}
                  />
                  {form.doctor && form.appointment_date && timeSlots.length === 0 && (
                    <span className="text-xs text-rose-600">
                      {doctorAvailabilityNote || 'No appointment slots on this day.'}
                    </span>
                  )}
                  {form.doctor && form.appointment_date && timeSlots.length > 0 && doctorAvailabilityNote && (
                    <span className="text-xs text-amber-600">{doctorAvailabilityNote}</span>
                  )}
                </Field>
              </div>
            </div>
          )}

          {form.intake_outcome === 'no_appointment_yet' && (
            <div className="border-t border-slate-100 pt-3">
              <Field label="Why no appointment yet?">
                <div className="grid grid-cols-2 gap-2 mb-2">
                  {noAppointmentReasonOpts.options.map((reason) => {
                    const checked = form.no_appointment_reasons.includes(reason.value)
                    return (
                      <label key={reason.value} className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => set('no_appointment_reasons', e.target.checked
                            ? [...form.no_appointment_reasons, reason.value]
                            : form.no_appointment_reasons.filter((v: string) => v !== reason.value))}
                        />
                        {reason.label}
                      </label>
                    )
                  })}
                </div>
              </Field>
            </div>
          )}

          {!requiresAppointmentFields && !isSuppressed && (
            <div className="border-t border-slate-100 pt-3">
              <Field label="Doctor or service wanted (optional)">
                <SearchableSelect
                  options={wantedOptions}
                  value={form.preferred_doctor}
                  onChange={(v) => set('preferred_doctor', v)}
                  placeholder="Pick the doctor or service they asked about"
                />
              </Field>
              <p className="mt-1 text-xs text-slate-500">Shows on the call screens, so the next agent knows what they wanted.</p>
            </div>
          )}

          {isSuppressed && (
            <div className="border-t border-slate-100 pt-3">
              <p className="text-xs text-slate-500">This lead will be marked inactive / suppressed and will not enter the active follow-up queue.</p>
            </div>
          )}

          <Field label="Internal note">
            <textarea className="input min-h-[70px]" maxLength={250} value={form.internal_note} onChange={(e) => set('internal_note', e.target.value)} />
            <span className="text-xs text-slate-400">{form.internal_note.length}/250</span>
          </Field>
        </section>
      </div>

      {/* WhatsApp-ready message panel — full width below */}
      <WhatsAppPanel form={form} copyLabel={copyLabel} setCopyLabel={setCopyLabel} showToast={showToast} />

      {/* Sticky bottom action bar */}
      <div className="fixed bottom-0 left-0 right-0 bg-white border-t border-slate-200 px-4 py-3 flex z-30">
        <button disabled={saving} onClick={() => save()} className="bg-teal-600 text-white px-6 py-2.5 rounded-md text-sm font-medium disabled:opacity-50 ml-auto">
          {saving ? 'Saving…' : 'Save Lead'}
        </button>
      </div>

      {toast && (
        <div className="fixed bottom-20 right-6 bg-slate-900 text-white text-sm px-4 py-3 rounded-md shadow-lg z-40">
          {toast}
        </div>
      )}
    </div>
  )
}

function buildWhatsAppMessage(form: any): string {
  const lines: string[] = []
  lines.push(`Entry Type: ${form.new_old_status === 'New' ? 'New Call' : 'Follow-up Call'}`)
  lines.push(`Patient Name: ${form.patient_name || '—'}`)
  lines.push(`Contact Number: ${form.phone || '—'}`)
  if (form.source_channel) lines.push(`Source: ${form.source_channel}`)
  if (form.meta_ad_id) lines.push(`Facebook Ad ID: ${form.meta_ad_id}`)
  if (form.referral_name) lines.push(`Doctor/Referral: ${form.referral_name}`)
  if (form.appointment_date) lines.push(`Appointment Date: ${formatDateDMY(form.appointment_date)}`)
  if (form.appointment_time) lines.push(`Appointment Time: ${formatTime12h(form.appointment_time)}`)
  if (form.service_type) lines.push(`Appointment For: ${form.service_type}`)
  if (form.doctor) lines.push(`Doctor/Service: ${form.doctor}`)
  if (form.location) lines.push(`Coming From: ${form.location}`)
  const concern = [form.main_concern, form.notes].filter(Boolean).join(', ')
  if (concern) lines.push(`Patient Concern: ${concern}`)
  return lines.join('\n')
}

function WhatsAppPanel({
  form, copyLabel, setCopyLabel, showToast,
}: {
  form: any
  copyLabel: string
  setCopyLabel: (v: string) => void
  showToast: (msg: string) => void
}) {
  const message = useMemo(() => buildWhatsAppMessage(form), [form])

  async function copyMessage() {
    try {
      await navigator.clipboard.writeText(message)
      setCopyLabel('Copied!')
      setTimeout(() => setCopyLabel('Copy Message'), 2000)
    } catch {
      showToast('Could not copy — select and copy the text manually.')
    }
  }

  return (
    <section className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="font-medium text-slate-700 text-sm">WhatsApp Message</h2>
        <button
          onClick={copyMessage}
          className="bg-emerald-600 text-white px-3 py-1.5 rounded-md text-xs font-medium hover:bg-emerald-700"
        >
          {copyLabel}
        </button>
      </div>
      <pre className="whitespace-pre-wrap break-words text-xs bg-slate-50 border border-slate-200 rounded-md p-3 font-sans text-slate-700 min-h-[220px]">
        {message}
      </pre>
      <p className="text-xs text-slate-400">Updates live as you fill in the form. Tap Copy, then paste into WhatsApp.</p>
    </section>
  )
}

function SectionTitle({ n, title }: { n: number; title: string }) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-5 h-5 rounded bg-teal-600 text-white text-xs font-semibold flex items-center justify-center">{n}</span>
      <h2 className="font-medium text-slate-700">{title}</h2>
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="block text-xs font-medium text-slate-500 mb-1">{label}</span>
      {children}
    </label>
  )
}

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`px-3 py-1.5 rounded-md text-xs font-medium border transition-colors ${
        active ? 'bg-teal-50 border-teal-500 text-teal-700' : 'border-slate-300 text-slate-600 hover:bg-slate-50'
      }`}
    >
      {children}
    </button>
  )
}

type PriorLead = {
  source: string | null; meta_ad_id: string | null; pasted_ad_name: string | null; referral_name: string | null
  lead_bucket: string | null; main_problem: string | null; urgency: string | null; diabetes_status: string | null
  first_date: string | null
}
const PRIOR_LEAD_COLUMNS = 'source,meta_ad_id,pasted_ad_name,referral_name,lead_bucket,main_problem,urgency,diabetes_status,created_at'
// Form field and the earlier lead's value that fills it while the form is locked.
const LOCKED_FIELDS: Array<[string, keyof PriorLead]> = [
  ['source_channel', 'source'], ['meta_ad_id', 'meta_ad_id'], ['pasted_ad_name', 'pasted_ad_name'],
  ['referral_name', 'referral_name'], ['lead_bucket', 'lead_bucket'], ['main_concern', 'main_problem'],
  ['urgency', 'urgency'], ['diabetes_status', 'diabetes_status'],
]
// Attribution (source, ad, referral) comes from the person's first lead; the clinical
// reason from the latest lead that recorded one.
function toPriorLead(rows: any[]): PriorLead | null {
  const leads = [...rows].sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')))
  if (!leads.length) return null
  const val = (v: any) => (v === null || v === undefined || String(v).trim() === '') ? null : String(v).trim()
  const first = (k: string) => { for (const l of leads) if (val(l[k])) return val(l[k]); return null }
  const latest = (k: string) => { for (let i = leads.length - 1; i >= 0; i--) if (val(leads[i][k])) return val(leads[i][k]); return null }
  const created = leads[0].created_at ? new Date(leads[0].created_at) : null
  return {
    source: first('source'), meta_ad_id: first('meta_ad_id'), pasted_ad_name: first('pasted_ad_name'), referral_name: first('referral_name'),
    lead_bucket: latest('lead_bucket'), main_problem: latest('main_problem'), urgency: latest('urgency'), diabetes_status: latest('diabetes_status'),
    first_date: created ? created.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Dhaka' }) : null,
  }
}

function LockedValue({ v, note, mono }: { v: string; note?: string; mono?: boolean }) {
  return (
    <div>
      <div className={`input bg-slate-100 text-slate-700 cursor-not-allowed flex items-center gap-2 ${mono ? 'font-mono' : ''}`} aria-readonly="true" title="Locked: already recorded for this caller">
        <span aria-hidden="true">🔒</span><span className="truncate">{v}</span>
      </div>
      {note && <p className="mt-1 text-xs text-slate-500">{note}</p>}
    </div>
  )
}

function MiniInfo({ label, v }: { label: string; v: any }) {
  return (
    <div className="text-sm">
      <div className="text-xs text-slate-500">{label}</div>
      <div className="text-slate-800 font-medium">{v ?? '—'}</div>
    </div>
  )
}


// Compares the ad name pasted from Zernio with the ad picked above. The server makes the same
// check on save and sends a disagreement to the Data review page.
function AdNameCheck({ pasted, adId, options }: { pasted: string; adId: string; options: { label: string; value: string }[] }) {
  const norm = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase()
  if (!pasted.trim()) return null
  const named = options.filter((o) => norm(o.label.split(' \u2014 ')[0] ?? '') === norm(pasted))
  const picked = options.find((o) => o.value === adId)
  let text = '', tone = 'text-slate-600'
  if (!named.length) { text = 'No ad in the list has this exact name. Check for a typo, or it will go to Data review.'; tone = 'text-amber-700' }
  else if (!adId) { text = named.length === 1 ? `Matches ${named[0].label}. It will be set as the ad on save.` : 'Several ads share this name; pick the ad above.'; tone = 'text-teal-700' }
  else if (named.some((o) => o.value === adId)) { text = 'Matches the ad picked above.'; tone = 'text-teal-700' }
  else { text = `Different from the ad picked above (${picked?.label ?? adId}). Check which is right before saving.`; tone = 'text-rose-700' }
  return <p className={`mt-1 text-xs ${tone}`} role="status">{text}</p>
}
