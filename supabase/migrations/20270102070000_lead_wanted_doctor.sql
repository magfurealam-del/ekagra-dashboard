-- Lead intake: keep the doctor or service a caller wants even when no
-- appointment is booked (Magfur, Jan 2: "Add the field"). It goes in
-- crm_leads.preferred_doctor, which call screens already read. The intake
-- page sends it as preferred_doctor; a booked lead's doctor is kept too.
do $m$
declare
  v_def text;
  v_cols text := 'pasted_ad_name,household_check)';
  v_vals text := 'nullif(trim(payload->>''pasted_ad_name''),''''),v_household)';
begin
  v_def := pg_get_functiondef('public.save_lead_intake(jsonb)'::regprocedure);
  if position('preferred_doctor' in v_def) > 0 then
    return; -- already added
  end if;
  if (length(v_def) - length(replace(v_def, v_cols, ''))) / length(v_cols) <> 1
     or (length(v_def) - length(replace(v_def, v_vals, ''))) / length(v_vals) <> 1 then
    raise exception 'save_lead_intake has changed; not patching';
  end if;
  v_def := replace(v_def, v_cols, 'pasted_ad_name,household_check,preferred_doctor)');
  v_def := replace(v_def, v_vals,
    'nullif(trim(payload->>''pasted_ad_name''),''''),v_household,'
    || 'nullif(trim(coalesce(nullif(trim(payload->>''preferred_doctor''),''''), payload->>''doctor'', payload->>''service_type'')),''''))');
  execute v_def;
end
$m$;

-- Bring in the doctor or service already recorded at intake for leads that
-- never booked (the intake log keeps what the agent picked).
update public.crm_leads l
set preferred_doctor = x.wanted
from (
  select l2.id, coalesce(nullif(trim(s.payload->>'doctor'), ''), nullif(trim(s.payload->>'service_type'), '')) wanted
  from public.crm_leads l2
  join public.sync_audit_log s
    on s.table_name = 'crm_leads' and s.operation = 'insert' and s.internal_id = l2.id::text
  where coalesce(l2.preferred_doctor, '') = ''
    and not exists (select 1 from public.crm_appointments a where a.lead_id = l2.id)
) x
where l.id = x.id and x.wanted is not null and coalesce(l.preferred_doctor, '') = '';
