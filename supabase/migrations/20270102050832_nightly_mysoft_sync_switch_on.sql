-- Switch on the overnight Mysoft sync (Magfur's yes, Jan 2 2027 11:07 AM Dhaka).
-- 1. A CRM appointment an agent marked Cancelled stays Cancelled; it is never turned into a no-show.
do $do$
declare d text; a text := 'elsif n.new_status in (''No-show'',''Cancelled'') and cur.appointment_status not in (''Completed'',''Rescheduled'')';
begin
  d := pg_get_functiondef('mis_internal.nightly_sync_apply_row(text)'::regprocedure);
  if position(a in d)=0 then raise exception 'apply_row is not the expected version'; end if;
  d := replace(d, a, a||'
       and not (n.new_status=''No-show'' and cur.appointment_status=''Cancelled'')');
  execute d;
end $do$;

-- 2. Rebuild the plan under the same lock the batches use, so no batch runs on a half-built plan.
create or replace function mis_internal.nightly_sync_prepare(p_force boolean default false)
returns jsonb language plpgsql set search_path to '' set statement_timeout to '290s' as $$
declare c mis_internal.nightly_sync_control%rowtype; a jsonb; b jsonb; d jsonb;
begin
  select * into c from mis_internal.nightly_sync_control where singleton;
  if not p_force and (not c.enabled or not mis_internal.mysoft_in_processing_window(now())
     or exists(select 1 from mis_internal.mysoft_imports where status in ('queued','running','staging'))) then
    return jsonb_build_object('skipped',true);
  end if;
  if not pg_try_advisory_xact_lock(806731,7300) then return jsonb_build_object('skipped','busy'); end if;
  a := mis_internal.compute_appointment_outcomes_shadow();
  b := mis_internal.compute_identity_matches_shadow();
  d := mis_internal.compute_nightly_plan_shadow();
  update mis_internal.nightly_sync_control set last_prepare_at=now(), last_prepare=jsonb_build_object('outcomes',a->'by_status','matches',b,'plan',d) where singleton;
  return jsonb_build_object('outcomes',a->'by_status','matches',b,'plan',d);
end $$;
revoke all on function mis_internal.nightly_sync_prepare(boolean) from public, anon, authenticated;

-- 3. Batches run only on a plan rebuilt in the last 6 hours.
do $do$
declare d text; a text := 'if not pg_try_advisory_xact_lock(806731,7300) then return jsonb_build_object(''skipped'',''busy''); end if;';
begin
  d := pg_get_functiondef('mis_internal.nightly_sync_apply(integer, boolean)'::regprocedure);
  if position(a in d)=0 then raise exception 'apply is not the expected version'; end if;
  d := replace(d, a, a||'
  if not p_force and (c.last_prepare_at is null or c.last_prepare_at < now() - interval ''6 hours'') then
    return jsonb_build_object(''skipped'',''plan not rebuilt tonight'');
  end if;');
  execute d;
end $do$;

-- 4. Schedule: plan at 3:00 AM Dhaka, batches of 50 every minute from 3:05 to 5:49 AM Dhaka,
--    so the 5:55 AM score list and the 6 AM call sheet are built on the finished result.
select cron.schedule('mysoft-nightly-prepare', '0 21 * * *',
  $c$set statement_timeout = '295s'; select mis_internal.nightly_sync_prepare();$c$);
select cron.schedule('mysoft-nightly-apply', '* 21-23 * * *',
  $c$set statement_timeout = '30s'; set lock_timeout = '2s'; select mis_internal.nightly_sync_apply() where (now() at time zone 'utc')::time between '21:05' and '23:49';$c$);

-- 5. Switch on.
update mis_internal.nightly_sync_control set enabled = true where singleton;
