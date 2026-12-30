-- Keep the existing per-invoice transaction, validation, locks, and retry rules.
-- The cloud worker samples host metrics and lock waits before and during each tick.
-- Reduce only the redundant fixed intake delay; a safe rollout is controlled by
-- the existing overnight processing window and health pause behavior.
CREATE OR REPLACE FUNCTION public.mis_cloud_intake_step(p_parse uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '750ms'
AS $function$
declare
  c mis_internal.mis_reconciliation_worker%rowtype;
  w mis_internal.mis_worker_control%rowtype;
  q mis_internal.mis_gateway_enqueue_progress%rowtype;
  p mis_internal.mis_upload_parses%rowtype;
  j mis_internal.mis_gateway_jobs%rowtype;
  result jsonb;
  actual_fingerprint text;
  step_error text;
  lock_number integer;
begin
  select * into strict w from mis_internal.mis_worker_control where singleton for update;
  select * into strict c from mis_internal.mis_reconciliation_worker where singleton;
  if p_parse is null or not c.enabled or not c.intake_enabled or c.intake_parse_id is distinct from p_parse
    or p_parse is distinct from mis_internal.next_mis_cloud_intake() then
    return jsonb_build_object('status','ready');
  end if;
  if w.lease_id is not null then
    if w.leased_until>clock_timestamp() then return jsonb_build_object('status','retry','reason','shared_writer_busy'); end if;
    return jsonb_build_object('status','paused','reason','mis_intake_foreign_lease_review');
  end if;
  if w.hold_reason is not null then return jsonb_build_object('status','paused','reason',w.hold_reason); end if;
  foreach lock_number in array array[7001,7100,7002,7003,7010,7020,7030,7031] loop
    if not pg_try_advisory_xact_lock(806731,lock_number) then
      return jsonb_build_object('status','retry','reason','shared_lock_contention');
    end if;
  end loop;

  select * into strict q from mis_internal.mis_gateway_enqueue_progress where parse_id=p_parse for update;
  select * into strict p from mis_internal.mis_upload_parses where id=p_parse;

  -- The web upload already authenticated the operator. Bind this action to
  -- the active, sealed receipt and its recorded attempt and admin approval.
  if not exists(
    select 1 from mis_internal.mis_upload_state s
    join mis_internal.mis_upload_attempts a on a.id=q.automatic_attempt_id and a.actor_id=q.actor_id
    join public.user_profiles u on u.id=a.actor_id and u.role='admin' and u.is_active
    join mis_internal.mis_upload_attempt_events e on e.attempt_id=a.id and e.event_type='staged'
      and e.details->>'parse_id'=p.id::text and e.details->>'upload_id'=p.upload_id::text
    where s.upload_id=p.upload_id and s.active_parse_id=p.id and s.state in ('validated','staged')
      and p.status='sealed' and p.source_row_count>0
  ) then
    update mis_internal.mis_gateway_enqueue_progress
      set hold_reason='mis_intake_receipt_authorization_unverified' where parse_id=p_parse;
    return jsonb_build_object('status','paused','reason','mis_intake_receipt_authorization_unverified');
  end if;

  if q.phase in ('validate','queue') then
    begin
      if q.cloud_source_verified_at is null then
        select encode(extensions.digest(convert_to(coalesce(string_agg(
          source_row_number::text||':'||row_sha256||E'\n','' order by source_row_number
        ),''),'UTF8'),'sha256'),'hex') into strict actual_fingerprint
        from mis_internal.mis_upload_rows where parse_id=p_parse;
        if p.rowset_sha256 is null or actual_fingerprint is distinct from p.rowset_sha256 then
          perform mis_internal.quarantine_mis_upload_receipt(q.actor_id,q.automatic_attempt_id,p.upload_id,'mis_source_fingerprint_mismatch');
          update mis_internal.mis_gateway_enqueue_progress set hold_reason='mis_source_fingerprint_mismatch' where parse_id=p_parse;
          return jsonb_build_object('status','paused','reason','mis_source_fingerprint_mismatch');
        end if;
        update mis_internal.mis_gateway_enqueue_progress set cloud_source_verified_at=clock_timestamp(),
          cloud_last_progress_at=clock_timestamp() where parse_id=p_parse;
        return jsonb_build_object('status','completed');
      end if;
      result := mis_internal.advance_mis_upload_chunk(q.actor_id,p.upload_id,500);
      if result->>'reason'='previous_mis_batch_awaiting_verification' then
        return jsonb_build_object('status','retry','reason','previous_mis_batch_awaiting_verification');
      end if;
      if result->>'done'='true' then
        update mis_internal.mis_gateway_enqueue_progress target set accepted_at=coalesce(target.accepted_at,clock_timestamp()),
          acceptance_manifest=coalesce(target.acceptance_manifest,jsonb_build_object(
            'uploadId',p.upload_id,'parseId',p.id,'sourceFileSha256',f.source_file_sha256,'byteCount',f.byte_count,
            'schemaVersion',p.schema_version,'parserVersion',p.parser_version,'normalizationVersion',p.normalization_version,
            'referenceYear',p.reference_year,'sourceRowCount',p.source_row_count,'blankRecordCount',p.blank_record_count,
            'sourceFingerprint',p.rowset_sha256,'invoiceCount',(result->>'invoiceCount')::integer))
        from mis_internal.mis_upload_files f where target.parse_id=p_parse and f.id=p.upload_id;
      end if;
      update mis_internal.mis_gateway_enqueue_progress set cloud_last_progress_at=clock_timestamp() where parse_id=p_parse;
      return jsonb_build_object('status','completed');
    exception when lock_not_available or deadlock_detected or query_canceled then
      return jsonb_build_object('status','retry','reason',
        case when sqlstate='57014' then 'database_statement_timeout' else 'shared_lock_contention' end);
    when invalid_parameter_value then
      perform mis_internal.quarantine_mis_upload_receipt(q.actor_id,q.automatic_attempt_id,p.upload_id,'invoice_group_validation_failed');
      update mis_internal.mis_gateway_enqueue_progress set hold_reason='invoice_group_validation_failed' where parse_id=p_parse;
      return jsonb_build_object('status','paused','reason','invoice_group_validation_failed');
    when others then
      step_error := 'mis_enqueue_'||lower(sqlstate);
      update mis_internal.mis_gateway_enqueue_progress set hold_reason=step_error where parse_id=p_parse;
      return jsonb_build_object('status','paused','reason',step_error);
    end;
  end if;
  if q.phase<>'complete' or q.batch_id is distinct from mis_internal.mis_daily_pending_batch() or q.batch_id<=6
    then return jsonb_build_object('status','ready'); end if;

  select * into j from mis_internal.mis_gateway_jobs where batch_id=q.batch_id and status='pending'
    and next_attempt_at<=clock_timestamp() order by id for update skip locked limit 1;
  if not found then return jsonb_build_object('status','ready'); end if;
  if w.last_tick_at>clock_timestamp()-interval '100 milliseconds' then return jsonb_build_object('status','retry','reason','invoice_pacing'); end if;
  begin
    result := mis_internal.apply_gateway_invoice(j.id);
    if result->>'status' is distinct from 'completed' then
      raise exception 'mis_ingestion_job_outcome_unverified' using errcode='23514';
    end if;
    insert into mis_internal.mis_gateway_events(job_id,event) values(j.id,'completed');
    if not coalesce(mis_internal.mis_worker_jobs_valid(array[j.id]),false) then
      raise exception 'mis_ingestion_output_unverified' using errcode='23514';
    end if;
    update mis_internal.mis_worker_control set last_tick_at=clock_timestamp(),last_validated_at=clock_timestamp(),
      last_validated_count=1,automatic_batch_id=case when automatic_batch_id=q.batch_id and not exists(
        select 1 from mis_internal.mis_gateway_jobs where batch_id=q.batch_id and status in ('pending','failed'))
        then null else automatic_batch_id end where singleton;
    update mis_internal.mis_gateway_enqueue_progress set cloud_last_progress_at=clock_timestamp() where parse_id=p_parse;
    return jsonb_build_object('status','completed','verified',1);
  exception when lock_not_available or deadlock_detected or query_canceled then
    return jsonb_build_object('status','retry','reason',
      case when sqlstate='57014' then 'database_statement_timeout' else 'shared_lock_contention' end);
  when others then
    step_error := sqlstate;
    insert into mis_internal.mis_gateway_events(job_id,event,code) values(j.id,'attempt_failed',step_error);
    update mis_internal.mis_gateway_jobs set attempts=attempts+1,error_code=step_error,
      status=case when attempts>=3 then 'failed' else 'pending' end,
      next_attempt_at=clock_timestamp()+make_interval(secs=>least(900,30*(2^attempts)::integer))
      where id=j.id;
    return jsonb_build_object('status','retry','reason','mis_ingestion_'||lower(step_error));
  end;
end;
$function$;

-- Dispatch queued MIS work at the next minute tick regardless of local time.
CREATE OR REPLACE FUNCTION mis_internal.dispatch_mis_reconciliation(p_probe boolean DEFAULT false)
 RETURNS bigint
 LANGUAGE plpgsql
 SET search_path TO ''
 SET lock_timeout TO '750ms'
AS $function$
declare
  c mis_internal.mis_reconciliation_worker%rowtype;
  next_expiry timestamptz;
  intake_parse uuid;
  signer text;
  gateway text;
  mode text := case when p_probe then 'probe' else 'run' end;
  tick text := floor(extract(epoch from clock_timestamp()))::bigint::text;
begin
  if not p_probe then
    select * into strict c from mis_internal.mis_reconciliation_worker where singleton;
    if not c.enabled then return null; end if;
    if not exists(select 1 from pg_roles where rolname='mis_reconciliation_writer' and rolcanlogin
      and rolconnlimit=1 and not rolbypassrls and rolvaliduntil=c.writer_valid_until) then return null; end if;
    if c.writer_valid_until<=clock_timestamp()+interval '12 hours' then
      next_expiry := date_trunc('second',clock_timestamp()+interval '72 hours');
      execute format('alter role mis_reconciliation_writer valid until %L',next_expiry);
      update mis_internal.mis_reconciliation_worker set writer_valid_until=next_expiry where singleton;
    end if;

    -- The cloud worker checks resource health and lock waits before each tick.
    if mis_internal.scan_mis_reconciliation() is null then
      intake_parse := mis_internal.next_mis_cloud_intake();
      update mis_internal.mis_reconciliation_worker set intake_parse_id=intake_parse,intake_observation=null
        where singleton and intake_parse_id is distinct from intake_parse;
      if intake_parse is null then return null; end if;
    else
      update mis_internal.mis_reconciliation_worker set intake_parse_id=null,intake_observation=null
        where singleton and intake_parse_id is not null;
    end if;
  end if;
  select decrypted_secret into strict signer from vault.decrypted_secrets where name='mis_reconciliation_signer';
  select decrypted_secret into strict gateway from vault.decrypted_secrets where name='mis_reconciliation_gateway';
  return net.http_post(
    url:='https://youqgrwovfyqqsnbtcnm.supabase.co/functions/v1/mis-reconciliation',
    headers:=jsonb_build_object('authorization','Bearer '||gateway,'apikey',gateway,'content-type','application/json',
      'x-region','ap-northeast-1','x-mis-tick',tick,'x-mis-mode',mode,
      'x-mis-signature',encode(extensions.hmac('mis-reconciliation:'||mode||':'||tick,signer,'sha256'),'hex')),
    body:='{}'::jsonb,timeout_milliseconds:=60000);
end;
$function$
;
