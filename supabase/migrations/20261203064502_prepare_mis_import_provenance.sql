set local lock_timeout = '2s';
set local statement_timeout = '10s';

create table mis_internal.mis_report_import_provenance (
  import_id bigint not null,
  mis_report_id bigint not null references public.mis_reports(id) on delete cascade on update cascade,
  source_row_number integer,
  primary key (import_id, mis_report_id)
);

create index mis_report_import_provenance_report_idx
  on mis_internal.mis_report_import_provenance(mis_report_id);

alter table mis_internal.mis_report_import_provenance enable row level security;
revoke all on mis_internal.mis_report_import_provenance from public, anon, authenticated, service_role;

create function mis_internal.project_mis_import_provenance(
  p_import_id bigint, p_source_row_number integer, p_raw_row jsonb
) returns table(import_id bigint, source_row_number integer)
language sql immutable set search_path = '' as $projection$
  with entries as materialized (
    select entry, case when jsonb_typeof(entry->'import_id') = 'number'
             then (entry->>'import_id')::numeric end as numeric_import
    from jsonb_array_elements(
      case when jsonb_typeof(p_raw_row->'_additional_imports') = 'array'
           then p_raw_row->'_additional_imports' else '[]'::jsonb end
    ) e(entry)
  ), historical_ids as (
    select distinct case
      when numeric_import between '-9223372036854775808'::numeric and '9223372036854775807'::numeric
        and trunc(numeric_import) = numeric_import then numeric_import::bigint
    end as historical_id
    from entries
  )
  select p_import_id, p_source_row_number
  union all
  select h.historical_id, (
    select min((e.entry->>'source_row_number')::integer)
    from entries e
    where e.entry->>'import_id' = h.historical_id::text
  )
  from historical_ids h
  where h.historical_id is not null and h.historical_id <> p_import_id
$projection$;

create function mis_internal.sync_mis_import_provenance()
returns trigger language plpgsql security definer set search_path = '' as $sync$
begin
  if tg_op = 'UPDATE' then
    if (old.id, old.import_id, old.source_row_number, old.raw_row->'_additional_imports')
       is not distinct from
       (new.id, new.import_id, new.source_row_number, new.raw_row->'_additional_imports') then
      return null;
    end if;

    delete from mis_internal.mis_report_import_provenance where mis_report_id = new.id;
  end if;

  insert into mis_internal.mis_report_import_provenance(import_id, mis_report_id, source_row_number)
  select p.import_id, new.id, p.source_row_number
  from mis_internal.project_mis_import_provenance(new.import_id, new.source_row_number, new.raw_row) p
  on conflict (import_id, mis_report_id) do update set source_row_number = excluded.source_row_number;
  return null;
end
$sync$;

create trigger mis_reports_sync_import_provenance
after insert or update of id, import_id, source_row_number, raw_row on public.mis_reports
for each row execute function mis_internal.sync_mis_import_provenance();

create function mis_internal.normalized_source_fingerprint(p_import bigint)
returns text language sql stable set search_path = '' as $digest$
  select md5(coalesce(string_agg(
    p.source_row_number::text || ':' || m.id::text || ':' ||
    md5(coalesce(m.raw_row::text, '')) || ':' ||
    coalesce(m.net_sales::text, '') || ':' || coalesce(m.invoice_id_raw, ''),
    '|' order by p.source_row_number, m.id
  ), ''))
  from mis_internal.mis_report_import_provenance p
  join public.mis_reports m on m.id = p.mis_report_id
  where p.import_id = p_import
$digest$;

create table mis_internal.mis_import_provenance_rollout (
  singleton boolean primary key default true check (singleton),
  phase text not null default 'backfill' check (phase in ('backfill', 'verify', 'mismatch', 'verified', 'active')),
  source_upper_id bigint not null,
  source_after_id bigint not null default 0,
  verified_after_import_id bigint,
  verify_upper_import_id bigint,
  source_rows_backfilled bigint not null default 0,
  imports_verified bigint not null default 0,
  first_mismatch_import_id bigint
);

alter table mis_internal.mis_import_provenance_rollout enable row level security;
revoke all on mis_internal.mis_import_provenance_rollout from public, anon, authenticated, service_role;

insert into mis_internal.mis_import_provenance_rollout(source_upper_id, phase)
select coalesce(max(id), 0), case when max(id) is null then 'verified' else 'backfill' end
from public.mis_reports;

create function mis_internal.advance_mis_import_provenance(p_limit integer)
returns jsonb language plpgsql set search_path = '' as $rollout$
declare
  rollout mis_internal.mis_import_provenance_rollout%rowtype;
  worker mis_internal.mis_worker_control%rowtype;
  chunk_count integer;
  last_id bigint;
  mismatch_id bigint;
begin
  if p_limit is null or p_limit < 1 or p_limit > 500 then
    raise exception 'Provenance chunk size must be between 1 and 500';
  end if;

  select * into strict rollout from mis_internal.mis_import_provenance_rollout where singleton for update;
  if rollout.phase in ('backfill', 'verify') then
    begin
      select * into strict worker from mis_internal.mis_worker_control where singleton for update nowait;
    exception when lock_not_available then
      return jsonb_build_object('status', 'busy');
    end;
    if worker.hold_reason is not null then
      return jsonb_build_object('status', 'worker_paused', 'reason', worker.hold_reason);
    end if;
    if worker.lease_id is not null then
      return jsonb_build_object('status', 'busy', 'lease_until', worker.leased_until);
    end if;
  end if;

  if rollout.phase = 'backfill' then
    with source_rows as materialized (
      select id, import_id, source_row_number, raw_row
      from public.mis_reports where id > rollout.source_after_id and id <= rollout.source_upper_id
      order by id limit p_limit for no key update
    ), copied as (
      insert into mis_internal.mis_report_import_provenance(import_id, mis_report_id, source_row_number)
      select p.import_id, s.id, p.source_row_number from source_rows s
      cross join lateral mis_internal.project_mis_import_provenance(s.import_id, s.source_row_number, s.raw_row) p
      on conflict (import_id, mis_report_id) do update set source_row_number = excluded.source_row_number
      where mis_internal.mis_report_import_provenance.source_row_number is distinct from excluded.source_row_number
    )
    select count(*), max(id) into chunk_count, last_id from source_rows;

    if chunk_count < p_limit then
      update mis_internal.mis_import_provenance_rollout set
        phase = 'verify',
        verify_upper_import_id = greatest(
          (select max(id) from public.mis_report_imports),
          (select max(import_id) from mis_internal.mis_report_import_provenance)
        )
      where singleton returning * into rollout;
    end if;

    update mis_internal.mis_import_provenance_rollout set
      source_after_id = coalesce(last_id, source_after_id),
      source_rows_backfilled = source_rows_backfilled + chunk_count
    where singleton returning * into rollout;
  elsif rollout.phase = 'verify' then
    with receipt_ids as (
      select id as import_id from public.mis_report_imports
      where (rollout.verified_after_import_id is null or id > rollout.verified_after_import_id)
        and id <= rollout.verify_upper_import_id
      order by id limit p_limit
    ), provenance_ids as (
      select distinct import_id from mis_internal.mis_report_import_provenance
      where (rollout.verified_after_import_id is null or import_id > rollout.verified_after_import_id)
        and import_id <= rollout.verify_upper_import_id
      order by import_id limit p_limit
    ), import_ids as (
      select import_id from receipt_ids union select import_id from provenance_ids
      order by import_id limit p_limit
    )
    select count(*), max(import_id), min(import_id) filter (
      where mis_internal.source_fingerprint(import_id)
            is distinct from mis_internal.normalized_source_fingerprint(import_id)
    ) into chunk_count, last_id, mismatch_id from import_ids;

    update mis_internal.mis_import_provenance_rollout set
      phase = case when mismatch_id is not null then 'mismatch'
                   when chunk_count < p_limit then 'verified' else 'verify' end,
      verified_after_import_id = coalesce(last_id, verified_after_import_id),
      imports_verified = imports_verified + case when mismatch_id is null then chunk_count else 0 end,
      first_mismatch_import_id = mismatch_id
    where singleton returning * into rollout;
  end if;

  return jsonb_build_object(
    'status', rollout.phase, 'chunk_count', coalesce(chunk_count, 0),
    'source_rows_backfilled', rollout.source_rows_backfilled, 'imports_verified', rollout.imports_verified,
    'first_mismatch_import_id', rollout.first_mismatch_import_id
  );
end
$rollout$;

revoke all on function mis_internal.project_mis_import_provenance(bigint,integer,jsonb),
  mis_internal.sync_mis_import_provenance(),
  mis_internal.normalized_source_fingerprint(bigint),
  mis_internal.advance_mis_import_provenance(integer)
from public, anon, authenticated, service_role;
