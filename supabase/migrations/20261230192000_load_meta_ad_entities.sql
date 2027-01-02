-- Loader for the campaign, ad set and ad lists read from Meta (names, numbers,
-- status). Rows come as compact arrays:
-- [id, name, campaign_id, adset_id, status, effective_status, objective_or_goal,
--  daily_budget, lifetime_budget, created_time, updated_time, creative_id]
-- Times are Dhaka local (+06). Every ad also lands in the lead form's ad list.
create or replace function public.load_meta_ad_entities(p_level text, p_account text, p_rows jsonb)
returns integer
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare n integer;
begin
  if p_level not in ('campaign', 'adset', 'ad') then raise exception 'bad level %', p_level; end if;
  insert into public.meta_ad_entities as e (entity_id, level, ad_account_id, name, campaign_id, adset_id, status, effective_status,
    objective, optimization_goal, daily_budget, lifetime_budget, created_time, updated_time, raw, source, fetched_at)
  select r->>0, p_level, p_account, r->>1,
         coalesce(r->>2, case when p_level = 'campaign' then r->>0 end),
         coalesce(r->>3, case when p_level = 'adset' then r->>0 end),
         r->>4, r->>5,
         case when p_level = 'campaign' then r->>6 end,
         case when p_level = 'adset' then r->>6 end,
         (r->>7)::numeric, (r->>8)::numeric,
         nullif(r->>9, '')::timestamp at time zone 'Asia/Dhaka',
         nullif(r->>10, '')::timestamp at time zone 'Asia/Dhaka',
         case when r->>11 is not null then jsonb_build_object('creative_id', r->>11) else '{}'::jsonb end,
         'meta_mcp', now()
  from jsonb_array_elements(p_rows) r
  on conflict (entity_id) do update set
    name = excluded.name, campaign_id = excluded.campaign_id, adset_id = excluded.adset_id, status = excluded.status,
    effective_status = excluded.effective_status, objective = coalesce(excluded.objective, e.objective),
    optimization_goal = coalesce(excluded.optimization_goal, e.optimization_goal), daily_budget = excluded.daily_budget,
    lifetime_budget = excluded.lifetime_budget, created_time = excluded.created_time, updated_time = excluded.updated_time,
    raw = e.raw || excluded.raw, source = 'meta_mcp', fetched_at = now();
  get diagnostics n = row_count;
  return n;
end; $$;
revoke all on function public.load_meta_ad_entities(text, text, jsonb) from public, anon, authenticated;

-- Push the full names into the lead form's ad list once the three levels are loaded.
create or replace function public.refresh_meta_ad_options_from_entities()
returns integer
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare n integer := 0; r record;
begin
  for r in
    select a.entity_id ad_id, a.name ad_name, a.campaign_id, c.name campaign_name, a.adset_id, s.name adset_name
    from public.meta_ad_entities a
    left join public.meta_ad_entities s on s.entity_id = a.adset_id and s.level = 'adset'
    left join public.meta_ad_entities c on c.entity_id = a.campaign_id and c.level = 'campaign'
    where a.level = 'ad'
  loop
    perform public.upsert_meta_ad_option(r.ad_id, r.ad_name, r.campaign_id, r.campaign_name, r.adset_id, r.adset_name);
    n := n + 1;
  end loop;
  return n;
end; $$;
revoke all on function public.refresh_meta_ad_options_from_entities() from public, anon, authenticated;
