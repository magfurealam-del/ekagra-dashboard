set local lock_timeout='2s';
set local statement_timeout='15s';

-- An authorized daytime Force sync continues through independent scheduler runs.
alter table mis_internal.mis_worker_control add column daytime_requested boolean not null default false;

CREATE OR REPLACE FUNCTION public.begin_mis_worker_chunk(p_lease_id uuid, p_force_daytime boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  control mis_internal.mis_worker_control%rowtype;
begin
  if p_lease_id is null then raise exception 'Lease is required'; end if;
  select * into strict control from mis_internal.mis_worker_control where singleton for update;
  if control.hold_reason is not null then
    return jsonb_build_object('status','paused','reason',control.hold_reason);
  end if;
  if control.lease_id is not null then
    if control.leased_until>clock_timestamp() then return jsonb_build_object('status','busy'); end if;
    update mis_internal.mis_worker_control set hold_reason='interrupted_chunk' where singleton;
    return jsonb_build_object('status','paused','reason','interrupted_chunk');
  end if;
  if control.automatic_batch_id is not null then
    if coalesce(p_force_daytime,false) then
      return jsonb_build_object('status','scheduler_handoff');
    end if;
    if not exists(select 1 from mis_internal.mis_gateway_jobs
                  where batch_id=control.automatic_batch_id and status in ('pending','failed')) then
      update mis_internal.mis_worker_control set automatic_batch_id=null where singleton;
      return jsonb_build_object('status','invoice_queue_complete');
    end if;
    if exists(select 1 from mis_internal.mis_gateway_jobs
              where batch_id<>control.automatic_batch_id and status in ('pending','failed')) then
      update mis_internal.mis_worker_control set hold_reason='unexpected_queue_scope' where singleton;
      return jsonb_build_object('status','paused','reason','unexpected_queue_scope');
    end if;
  elsif not coalesce(p_force_daytime,false) and not control.daytime_requested and not mis_internal.is_overnight() then
    return jsonb_build_object('status','outside_overnight_window');
  end if;
  if exists(select 1 from mis_internal.mis_gateway_jobs where status='failed') then
    update mis_internal.mis_worker_control set hold_reason='invoice_failed' where singleton;
    return jsonb_build_object('status','paused','reason','invoice_failed');
  end if;
  if not exists(select 1 from mis_internal.mis_gateway_jobs where status='pending') then
    if control.daytime_requested then
      update mis_internal.mis_worker_control set daytime_requested=false where singleton;
    end if;
    return jsonb_build_object('status','invoice_queue_complete');
  end if;
  update mis_internal.mis_worker_control
  set lease_id=p_lease_id, leased_until=clock_timestamp()+interval '5 minutes', job_ids='{}',
      daytime_requested=control.daytime_requested or coalesce(p_force_daytime,false)
  where singleton;
  return jsonb_build_object('status','leased');
end;
$function$;

CREATE OR REPLACE FUNCTION public.run_mis_worker_invoice(p_lease_id uuid, p_force_daytime boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  control mis_internal.mis_worker_control%rowtype;
  invoice_outcome jsonb;
begin
  select * into strict control from mis_internal.mis_worker_control where singleton for update;
  if p_lease_id is null or control.lease_id is distinct from p_lease_id
     or control.leased_until<=clock_timestamp() or control.hold_reason is not null then
    return jsonb_build_object('status','invalid_lease');
  end if;
  if cardinality(control.job_ids)>=10 then return jsonb_build_object('status','chunk_limit'); end if;
  if control.last_tick_at>clock_timestamp()-interval '3 seconds' then
    return jsonb_build_object('status','pacing_violation');
  end if;
  if control.automatic_batch_id is not null then
    -- Take the gateway locks before checking the batch so another caller
    -- cannot claim the final eligible invoice while this tick is starting.
    if not pg_try_advisory_xact_lock(806731,7001) or not pg_try_advisory_xact_lock(806731,7100) then
      return jsonb_build_object('status','busy');
    end if;
    if exists(select 1 from mis_internal.mis_gateway_jobs
              where batch_id<>control.automatic_batch_id and status in ('pending','failed')) then
      update mis_internal.mis_worker_control set hold_reason='unexpected_queue_scope' where singleton;
      return jsonb_build_object('status','paused','reason','unexpected_queue_scope');
    end if;
    if not exists(select 1 from mis_internal.mis_gateway_jobs
                  where batch_id=control.automatic_batch_id and status='pending') then
      return jsonb_build_object('status','invoice_queue_complete');
    end if;
  end if;
  perform set_config('app.mis_bounded_invoice_worker','on',true);
  invoice_outcome := public.mis_gateway_tick(
    control.automatic_batch_id is not null or control.daytime_requested or coalesce(p_force_daytime,false)
  );
  if control.automatic_batch_id is not null and invoice_outcome ? 'jobId' and not exists (
    select 1 from mis_internal.mis_gateway_jobs
    where id=(invoice_outcome->>'jobId')::bigint and batch_id=control.automatic_batch_id
  ) then
    raise exception 'MIS gateway selected a job outside the scheduled batch';
  end if;
  update mis_internal.mis_worker_control set
    last_tick_at=clock_timestamp(),
    job_ids=case when invoice_outcome->>'status' in ('completed','superseded') then
              array_append(job_ids,(invoice_outcome->>'jobId')::bigint) else job_ids end,
    hold_reason=case when invoice_outcome->>'status' in ('completed','superseded','busy','awaiting_jobs',
                        'awaiting_enqueue','outside_overnight_window','invoice_queue_complete') then null
                else coalesce('invoice_' || (invoice_outcome->>'status'),'invoice_reply_invalid') end
  where singleton;
  return invoice_outcome;
end;
$function$;

CREATE OR REPLACE FUNCTION public.finish_mis_worker_chunk(p_lease_id uuid, p_failure text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  control mis_internal.mis_worker_control%rowtype;
  reason text;
  verified boolean;
begin
  select * into strict control from mis_internal.mis_worker_control where singleton for update;
  if p_lease_id is null or control.lease_id is distinct from p_lease_id then
    return jsonb_build_object('status','invalid_lease');
  end if;
  verified := mis_internal.mis_worker_jobs_valid(control.job_ids);
  reason := case when not verified then 'chunk_validation_failed' else coalesce(control.hold_reason,p_failure) end;
  update mis_internal.mis_worker_control set lease_id=null, leased_until=null, hold_reason=reason,
    job_ids=case when reason is null then '{}' else control.job_ids end,
    automatic_batch_id=case
      when reason is null and control.automatic_batch_id is not null and not exists (
        select 1 from mis_internal.mis_gateway_jobs
        where batch_id=control.automatic_batch_id and status in ('pending','failed')
      ) then null else control.automatic_batch_id end,
    daytime_requested=case when reason is null and control.daytime_requested then exists (
      select 1 from mis_internal.mis_gateway_jobs where status in ('pending','failed')
    ) else control.daytime_requested end,
    last_validated_at=case when verified and cardinality(control.job_ids)>0 then clock_timestamp() else last_validated_at end,
    last_validated_count=case when verified and cardinality(control.job_ids)>0 then cardinality(control.job_ids) else last_validated_count end
    where singleton;
  return jsonb_build_object('status',case when reason is null then 'validated' else 'paused' end,
    'reason',reason,'verified',case when verified then cardinality(control.job_ids) else 0 end);
end;
$function$;
