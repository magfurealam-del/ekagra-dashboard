set local lock_timeout = '2s';
set local statement_timeout = '15s';

-- A durable lease and pause keep independent invocations from overlapping or
-- silently retrying an invoice that failed validation.
create table mis_internal.mis_worker_control (
  singleton boolean primary key default true check (singleton),
  lease_id uuid,
  leased_until timestamptz,
  last_tick_at timestamptz,
  job_ids bigint[] not null default '{}',
  hold_reason text,
  last_validated_at timestamptz,
  last_validated_count integer not null default 0
);
revoke all on mis_internal.mis_worker_control from public, anon, authenticated, service_role;
insert into mis_internal.mis_worker_control default values;

-- Preserve the old gateway entry points. The leased worker uses one job per
-- tick, including when a newer import supersedes an older job.
do $migration$
declare
  definition text := pg_get_functiondef('mis_internal.mis_gateway_tick()'::regprocedure);
  old_update text := $old$  UPDATE mis_internal.mis_gateway_jobs older
  SET status='superseded', completed_at=now()
  WHERE status IN ('pending','failed')
    AND EXISTS (
      SELECT 1 FROM mis_internal.mis_gateway_jobs newer
      WHERE newer.invoice_key=older.invoice_key
        AND newer.batch_id>older.batch_id AND newer.status='completed'
    );$old$;
  bounded_update text := $new$  IF current_setting('app.mis_bounded_invoice_worker', true) = 'on' THEN
    WITH next_job AS (
      SELECT older.id FROM mis_internal.mis_gateway_jobs older
      WHERE older.status IN ('pending','failed') AND EXISTS (
        SELECT 1 FROM mis_internal.mis_gateway_jobs newer
        WHERE newer.invoice_key=older.invoice_key
          AND newer.batch_id>older.batch_id AND newer.status='completed'
      )
      ORDER BY older.id LIMIT 1 FOR UPDATE OF older SKIP LOCKED
    )
    UPDATE mis_internal.mis_gateway_jobs older
    SET status='superseded', completed_at=now(), error_code=NULL
    FROM next_job WHERE older.id=next_job.id RETURNING older.* INTO j;
    IF FOUND THEN
      INSERT INTO mis_internal.mis_gateway_events(job_id,event) VALUES(j.id,'superseded');
      RETURN jsonb_build_object('status','superseded','jobId',j.id);
    END IF;
  ELSE
$new$;
  publication_anchor text := '  SELECT max(id) INTO target FROM mis_internal.mis_gateway_batches;';
begin
  if position(old_update in definition)=0 or position(publication_anchor in definition)=0 then
    raise exception 'MIS gateway changed; review the bounded-worker migration';
  end if;
  definition := replace(definition,old_update,bounded_update || old_update || E'\n  END IF;');
  definition := replace(definition,publication_anchor,
    $new$  IF current_setting('app.mis_bounded_invoice_worker', true) = 'on' THEN
    RETURN jsonb_build_object('status','invoice_queue_complete');
  END IF;
$new$ || publication_anchor);
  execute definition;
end
$migration$;

create function public.begin_mis_worker_chunk(p_lease_id uuid, p_force_daytime boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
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
  if not coalesce(p_force_daytime,false) and not mis_internal.is_overnight() then
    return jsonb_build_object('status','outside_overnight_window');
  end if;
  if exists(select 1 from mis_internal.mis_gateway_jobs where status='failed') then
    update mis_internal.mis_worker_control set hold_reason='invoice_failed' where singleton;
    return jsonb_build_object('status','paused','reason','invoice_failed');
  end if;
  if not exists(select 1 from mis_internal.mis_gateway_jobs where status='pending') then
    return jsonb_build_object('status','invoice_queue_complete');
  end if;
  update mis_internal.mis_worker_control
  set lease_id=p_lease_id, leased_until=clock_timestamp()+interval '5 minutes', job_ids='{}'
  where singleton;
  return jsonb_build_object('status','leased');
end;
$$;

create function public.run_mis_worker_invoice(p_lease_id uuid, p_force_daytime boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  control mis_internal.mis_worker_control%rowtype;
  result jsonb;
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
  perform set_config('app.mis_bounded_invoice_worker','on',true);
  result := public.mis_gateway_tick(coalesce(p_force_daytime,false));
  update mis_internal.mis_worker_control set
    last_tick_at=clock_timestamp(),
    job_ids=case when result->>'status' in ('completed','superseded') then
              array_append(job_ids,(result->>'jobId')::bigint) else job_ids end,
    hold_reason=case when result->>'status' in ('completed','superseded','busy','awaiting_jobs',
                        'awaiting_enqueue','outside_overnight_window','invoice_queue_complete') then null
                else coalesce('invoice_' || (result->>'status'),'invoice_reply_invalid') end
  where singleton;
  return result;
end;
$$;

create function mis_internal.mis_worker_jobs_valid(p_job_ids bigint[])
returns boolean language sql stable set search_path='' as $$
  select cardinality(p_job_ids)=(
    select count(*) from mis_internal.mis_gateway_jobs j
    where j.id=any(p_job_ids) and j.completed_at is not null and j.error_code is null
      and exists(select 1 from mis_internal.mis_gateway_events e where e.job_id=j.id and e.event=j.status)
      and (
        (j.status='superseded' and exists(
          select 1 from mis_internal.mis_gateway_jobs newer where newer.invoice_key=j.invoice_key
          and newer.batch_id>j.batch_id and newer.status='completed'
        )) or (j.status='completed' and exists(
          select 1 from public.invoices i join public.crm_billing_links l on l.invoice_id=i.id
          where lower(i.invoice_no)=j.invoice_key and l.source_table='mis_reports'
            and l.patient_id=i.patient_id and l.attributed_revenue=i.net_bill
        ) and (j.result->>'action'='unchanged' or (
          exists(select 1 from public.mis_report_imports m where m.id=j.import_id and m.status='completed'
                 and m.source_row_count=(j.result->>'rows')::bigint)
          and (select count(*) from public.mis_reports m where m.import_id=j.import_id)=(j.result->>'rows')::bigint
          and exists(select 1 from public.mis_reconciliation_runs r where r.mis_import_id=j.import_id and r.status='completed')
        )))
      )
  );
$$;
revoke all on function mis_internal.mis_worker_jobs_valid(bigint[]) from public, anon, authenticated, service_role;

create function public.finish_mis_worker_chunk(p_lease_id uuid, p_failure text)
returns jsonb language plpgsql security definer set search_path='' as $$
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
    last_validated_at=case when verified and cardinality(control.job_ids)>0 then clock_timestamp() else last_validated_at end,
    last_validated_count=case when verified and cardinality(control.job_ids)>0 then cardinality(control.job_ids) else last_validated_count end
    where singleton;
  return jsonb_build_object('status',case when reason is null then 'validated' else 'paused' end,
    'reason',reason,'verified',case when verified then cardinality(control.job_ids) else 0 end);
end;
$$;

-- Only an explicit administrator action can acknowledge a hold. An interrupted
-- chunk still has to reconcile before another invoice can be claimed.
create function public.acknowledge_mis_worker_hold(p_actor_id uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare control mis_internal.mis_worker_control%rowtype;
begin
  perform mis_internal.assert_mis_upload_admin(p_actor_id);
  select * into strict control from mis_internal.mis_worker_control where singleton for update;
  if control.leased_until>clock_timestamp() or not mis_internal.mis_worker_jobs_valid(control.job_ids) then return false; end if;
  update mis_internal.mis_worker_control set hold_reason=null, lease_id=null, leased_until=null, job_ids='{}' where singleton;
  return true;
end;
$$;

revoke all on function public.begin_mis_worker_chunk(uuid,boolean), public.run_mis_worker_invoice(uuid,boolean),
  public.finish_mis_worker_chunk(uuid,text), public.acknowledge_mis_worker_hold(uuid) from public, anon, authenticated;
grant execute on function public.begin_mis_worker_chunk(uuid,boolean), public.run_mis_worker_invoice(uuid,boolean),
  public.finish_mis_worker_chunk(uuid,text), public.acknowledge_mis_worker_hold(uuid) to service_role;
