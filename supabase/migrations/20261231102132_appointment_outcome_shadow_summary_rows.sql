create or replace function public.appointment_outcome_shadow_summary()
returns jsonb language plpgsql stable security definer set search_path to '' as $$
begin
  if auth.uid() is not null and not exists(select 1 from public.user_profiles where id=auth.uid() and is_active and role='admin') then
    raise exception 'Admin access required' using errcode='42501';
  end if;
  return jsonb_build_object(
    'computed_at',(select max(computed_at) from mis_internal.appointment_outcomes_shadow),
    'rule_version',(select max(rule_version) from mis_internal.appointment_outcomes_shadow),
    'imports',(select jsonb_agg(jsonb_build_object('label',report_label,'file',filename,'from',source_date_from,'to',source_date_to,
        'expected',expected_rows,'loaded',loaded_rows) order by id) from mis_internal.mysoft_shadow_imports),
    'by_status',(select jsonb_agg(jsonb_build_object('source',source,'status',effective_status,'n',n) order by source,n desc)
        from (select source,effective_status,count(*) n from mis_internal.appointment_outcomes_shadow group by 1,2) z),
    'by_reason',(select jsonb_agg(jsonb_build_object('source',source,'status',effective_status,'reason',reason,'n',n) order by n desc)
        from (select source,effective_status,reason,count(*) n from mis_internal.appointment_outcomes_shadow group by 1,2,3) z),
    'links',(select jsonb_agg(jsonb_build_object('method',link_method,'n',n) order by n desc)
        from (select link_method,count(*) n from mis_internal.appointment_outcomes_shadow where source='mysoft' group by 1) z),
    'moved',(select count(*) from mis_internal.appointment_outcomes_shadow where previous_date is not null),
    'month',(select jsonb_agg(jsonb_build_object('month',m,'status',effective_status,'n',n) order by m,effective_status)
        from (select to_char(appointment_date,'YYYY-MM') m,effective_status,count(*) n from mis_internal.appointment_outcomes_shadow group by 1,2) z),
    'callbacks',(select jsonb_agg(jsonb_build_object('kind',callback_kind,'action',shadow_action,'n',n)) from (select callback_kind,shadow_action,count(*) n from mis_internal.vw_shadow_callback_list group by 1,2) z),
    'confirmations',(select count(*) from mis_internal.vw_shadow_confirmation_list),
    'confirmation_rows',(select jsonb_agg(jsonb_build_object('appointment',external_appointment_id,'patient_id',patient_id,
        'name',(select p.full_name from public.patients p where p.id=c.patient_id),'hn',(select p.hn from public.patients p where p.id=c.patient_id),
        'date',appointment_date,'time',start_time,'type',appointment_type,'doctor',doctor,'chat',chat_score)
        order by appointment_date, start_time nulls last) from mis_internal.vw_shadow_confirmation_list c),
    'callback_rows',(select jsonb_agg(jsonb_build_object('appointment',coalesce(external_appointment_id,'CRM '||crm_appointment_id),
        'patient_id',patient_id,'name',(select p.full_name from public.patients p where p.id=v.patient_id),
        'hn',(select p.hn from public.patients p where p.id=v.patient_id),'date',appointment_date,'days',days_since,'type',appointment_type,'doctor',doctor,
        'source',source,'kind',callback_kind,'score',callback_score,'why',score_reasons,'chat',chat_score,'action',shadow_action)
        order by (shadow_action='would call') desc, callback_score desc, chat_score desc nulls last, appointment_date desc)
        from mis_internal.vw_shadow_callback_list v)
  );
end $$;

revoke all on function public.appointment_outcome_shadow_summary() from public, anon;
grant execute on function public.appointment_outcome_shadow_summary() to authenticated, service_role;
