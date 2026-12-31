-- Dec 31, asked for by Magfur ("Build the merge"): merge a patient record entered twice into one,
-- only for groups an admin approved on the Data review page (patient_duplicate_review.status = 'approved').
-- Every moved reference is logged and every removed row is archived, so undo_patient_merge can put it back.
-- merge_patient_group(id, true) is a dry run: it does the whole merge, reports counts, then rolls back.
-- A dry run also works on a group that is still open, since nothing it does is kept.

create table if not exists public.patient_merge_moves (
  id bigserial primary key,
  review_id bigint not null,
  table_schema text not null,
  table_name text not null,
  column_name text not null,
  row_key jsonb not null,
  from_value text,
  to_value text,
  moved_at timestamptz not null default now()
);
create table if not exists public.patient_merge_archive (
  id bigserial primary key,
  review_id bigint not null,
  kind text not null check (kind in ('merged_patient', 'clash_row', 'keep_before')),
  table_schema text not null,
  table_name text not null,
  row_data jsonb not null,
  archived_at timestamptz not null default now()
);
create index if not exists patient_merge_moves_review on public.patient_merge_moves (review_id);
create index if not exists patient_merge_archive_review on public.patient_merge_archive (review_id);
alter table public.patient_merge_moves enable row level security;
alter table public.patient_merge_archive enable row level security;
create policy "admins read merge moves" on public.patient_merge_moves for select to authenticated
  using (exists (select 1 from public.user_profiles u where u.id = (select auth.uid()) and u.role = 'admin' and u.is_active));
create policy "admins read merge archive" on public.patient_merge_archive for select to authenticated
  using (exists (select 1 from public.user_profiles u where u.id = (select auth.uid()) and u.role = 'admin' and u.is_active));

create or replace function public.patient_reference_columns()
returns table (table_schema text, table_name text, column_name text)
language sql stable
set search_path = public, pg_temp
as $$
  select c.table_schema::text, c.table_name::text, c.column_name::text
  from information_schema.columns c
  join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
  where c.table_schema in ('public', 'mis_internal')
    and c.column_name ~ '(^|_)patient_id$' and c.data_type in ('integer', 'bigint')
    and c.table_name not in ('patients', 'patient_merge_moves', 'patient_merge_archive', 'patient_duplicate_review')
    and (c.table_schema, c.table_name, c.column_name) not in (
      ('mis_internal', 'crm_contact_history_v2', 'original_patient_id'),
      ('mis_internal', 'crm_lead_reconciliation_assessments', 'prior_patient_id'),
      ('mis_internal', 'marketing_reconciliation_runs', 'last_patient_id'))
  order by 1, 2, 3
$$;

create or replace function public.merge_patient_group(p_review_id bigint, p_dry_run boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  g public.patient_duplicate_review;
  v_keep integer;
  v_from integer;
  ref record;
  r record;
  v_pk text[];
  v_key jsonb;
  v_moved jsonb := '{}'::jsonb;
  v_clash jsonb := '{}'::jsonb;
  v_n integer;
  v_label text;
  v_result jsonb;
  v_fill text;
begin
  select * into g from public.patient_duplicate_review where id = p_review_id for update;
  if not found then raise exception 'review group % not found', p_review_id; end if;
  if g.verdict <> 'same_person' then raise exception 'group % is not marked as the same person', p_review_id; end if;
  if g.status <> 'approved' and not (p_dry_run and g.status = 'open') then raise exception 'group % is not approved (status %)', p_review_id, g.status; end if;
  v_keep := g.keep_patient_id;
  if v_keep is null or coalesce(cardinality(g.merge_patient_ids), 0) = 0 then raise exception 'group % has no keep or merge records', p_review_id; end if;
  if v_keep = any (g.merge_patient_ids) then raise exception 'keep record is also listed to merge'; end if;
  if (select count(*) from public.patients where id = any (g.merge_patient_ids || v_keep)) <> cardinality(g.merge_patient_ids) + 1 then
    raise exception 'group % refers to a patient record that no longer exists', p_review_id;
  end if;

  begin
    -- Bulk mode: skip the per-row billing and identity rebuilds; the kept record is rebuilt once below,
    -- and refresh_finance_derived_data() runs once after a batch of merges.
    perform set_config('app.mis_worker', 'on', true);
    insert into public.patient_merge_archive (review_id, kind, table_schema, table_name, row_data)
    select p_review_id, 'keep_before', 'public', 'patients', to_jsonb(p) from public.patients p where p.id = v_keep;

    foreach v_from in array g.merge_patient_ids loop
      for ref in select * from public.patient_reference_columns() loop
        v_label := ref.table_schema || '.' || ref.table_name || '.' || ref.column_name;
        select array_agg(a.attname::text order by k.ord) into v_pk
        from pg_index i
        join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
        cross join lateral unnest(i.indkey) with ordinality k(attnum, ord)
        join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
        where i.indisprimary and n.nspname = ref.table_schema and c.relname = ref.table_name;

        for r in execute format('select ctid as rid, to_jsonb(t) as j from %I.%I t where %I = $1', ref.table_schema, ref.table_name, ref.column_name) using v_from loop
          v_key := case when v_pk is null then r.j else (select jsonb_object_agg(k, r.j -> k) from unnest(v_pk) k) end;
          begin
            execute format('update %I.%I set %I = $1 where ctid = $2', ref.table_schema, ref.table_name, ref.column_name) using v_keep, r.rid;
            insert into public.patient_merge_moves (review_id, table_schema, table_name, column_name, row_key, from_value, to_value)
            values (p_review_id, ref.table_schema, ref.table_name, ref.column_name, v_key, v_from::text, v_keep::text);
            v_moved := jsonb_set(v_moved, array[v_label], to_jsonb(coalesce((v_moved ->> v_label)::int, 0) + 1));
          exception when unique_violation then
            -- The kept record already has this row (same key, one row per patient): archive the duplicate.
            insert into public.patient_merge_archive (review_id, kind, table_schema, table_name, row_data)
            values (p_review_id, 'clash_row', ref.table_schema, ref.table_name, r.j);
            execute format('delete from %I.%I where ctid = $1', ref.table_schema, ref.table_name) using r.rid;
            v_clash := jsonb_set(v_clash, array[v_label], to_jsonb(coalesce((v_clash ->> v_label)::int, 0) + 1));
          end;
        end loop;
      end loop;

      -- Fill blanks on the kept record from the merged one.
      foreach v_fill in array array['dob', 'gender', 'nid', 'email', 'address', 'area', 'father_name', 'mother_name', 'spouse_name', 'secondary_phone'] loop
        execute format('update public.patients k set %1$I = m.%1$I from public.patients m where k.id = $1 and m.id = $2 and k.%1$I is null and m.%1$I is not null', v_fill)
          using v_keep, v_from;
      end loop;

      insert into public.patient_merge_archive (review_id, kind, table_schema, table_name, row_data)
      select p_review_id, 'merged_patient', 'public', 'patients', to_jsonb(p) from public.patients p where p.id = v_from;
      delete from public.patients where id = v_from;
    end loop;

    -- Earliest lead of the kept record, as on the Dec 30 fill.
    update public.patients p set first_lead_id = l.id,
      first_lead_at = case when l.created_at::date = date '2026-06-25' then null else l.created_at end,
      acquisition_source = l.source, acquisition_meta_ad_id = l.meta_ad_id, acquisition_set_at = now()
    from (select id, created_at, source, meta_ad_id from public.crm_leads where patient_id = v_keep
          order by (created_at::date = date '2026-06-25'), created_at, id limit 1) l
    where p.id = v_keep;

    -- Rebuild what the skipped triggers would have rebuilt, once, for the kept record.
    perform public.refresh_invoice_reconciliation(i.id) from public.invoices i where i.patient_id = v_keep;
    perform public.rebuild_patient_marketing_attribution(v_keep);
    perform set_config('app.mis_worker', 'off', true);

    update public.patient_duplicate_review set status = 'merged', decided_at = coalesce(decided_at, now()) where id = p_review_id;
    v_result := jsonb_build_object('review_id', p_review_id, 'kept', v_keep, 'merged', to_jsonb(g.merge_patient_ids),
      'moved', v_moved, 'duplicates_archived', v_clash, 'dry_run', p_dry_run);
    if p_dry_run then
      raise exception using errcode = 'ZZ001', message = v_result::text;
    end if;
  exception when sqlstate 'ZZ001' then
    return sqlerrm::jsonb;
  end;
  return v_result;
end $$;

create or replace function public.undo_patient_merge(p_review_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  a record;
  m record;
  v_restored integer := 0;
  v_rows integer := 0;
  v_moves integer := 0;
  v_cols text;
begin
  if (select status from public.patient_duplicate_review where id = p_review_id) <> 'merged' then
    raise exception 'group % is not merged', p_review_id;
  end if;
  for a in select * from public.patient_merge_archive where review_id = p_review_id and kind = 'merged_patient' order by id loop
    insert into public.patients overriding system value select * from jsonb_populate_record(null::public.patients, a.row_data);
    v_restored := v_restored + 1;
  end loop;
  for m in select * from public.patient_merge_moves where review_id = p_review_id order by id desc loop
    execute format('update %I.%I t set %I = $1 where to_jsonb(t) @> $2 and %I = $3', m.table_schema, m.table_name, m.column_name, m.column_name)
      using m.from_value::bigint, m.row_key, m.to_value::bigint;
    v_moves := v_moves + 1;
  end loop;
  for a in select * from public.patient_merge_archive where review_id = p_review_id and kind = 'clash_row' order by id loop
    execute format('insert into %I.%I overriding system value select * from jsonb_populate_record(null::%I.%I, $1)', a.table_schema, a.table_name, a.table_schema, a.table_name)
      using a.row_data;
    v_rows := v_rows + 1;
  end loop;
  -- Put the kept record's own fields back as they were before the merge.
  select string_agg(format('%1$I = b.%1$I', col), ', ') into v_cols
  from unnest(array['dob', 'gender', 'nid', 'email', 'address', 'area', 'father_name', 'mother_name', 'spouse_name', 'secondary_phone',
                    'first_lead_id', 'first_lead_at', 'acquisition_source', 'acquisition_meta_ad_id', 'acquisition_set_at']) col;
  for a in select * from public.patient_merge_archive where review_id = p_review_id and kind = 'keep_before' loop
    execute format('update public.patients p set %s from jsonb_populate_record(null::public.patients, $1) b where p.id = b.id', v_cols) using a.row_data;
  end loop;
  update public.patient_duplicate_review set status = 'approved' where id = p_review_id;
  delete from public.patient_merge_moves where review_id = p_review_id;
  delete from public.patient_merge_archive where review_id = p_review_id;
  return jsonb_build_object('review_id', p_review_id, 'patients_restored', v_restored, 'moves_reverted', v_moves, 'rows_restored', v_rows);
end $$;

revoke all on function public.merge_patient_group(bigint, boolean) from public, anon, authenticated;
revoke all on function public.undo_patient_merge(bigint) from public, anon, authenticated;
revoke all on function public.patient_reference_columns() from public, anon, authenticated;
grant execute on function public.merge_patient_group(bigint, boolean) to service_role;
grant execute on function public.undo_patient_merge(bigint) to service_role;

-- The Data review page reads and updates the review tables as the signed-in admin (row security limits it to admins).
grant select, update on public.crm_reconciliation_review to authenticated;
grant select, update on public.patient_duplicate_review to authenticated;
grant select on public.patient_merge_moves, public.patient_merge_archive to authenticated;
