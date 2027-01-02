-- Dec 31, asked for by Magfur ("Show me the review list so i can check"): an admin accepts or
-- rejects each doubtful match from the Dec 30 review. Accepting applies the chosen value and logs it.
create or replace function public.decide_reconciliation_review(p_id bigint, p_decision text, p_value text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r public.crm_reconciliation_review;
  v_old text;
  v_col text;
begin
  if not exists (select 1 from public.user_profiles u where u.id = auth.uid() and u.role = 'admin' and u.is_active) then
    raise exception 'admin only';
  end if;
  if p_decision not in ('accepted', 'rejected') then raise exception 'decision must be accepted or rejected'; end if;
  select * into r from public.crm_reconciliation_review where id = p_id for update;
  if not found then raise exception 'review item not found'; end if;
  if r.status <> 'open' then raise exception 'already decided'; end if;

  if p_decision = 'accepted' then
    if nullif(trim(p_value), '') is null then raise exception 'pick a value to accept'; end if;
    if r.kind = 'lead_ad_match' then
      if not exists (select 1 from public.meta_ad_options o where o.ad_id = p_value) then raise exception 'unknown ad'; end if;
      v_col := 'meta_ad_id';
      select meta_ad_id into v_old from public.crm_leads where id = r.lead_id for update;
      update public.crm_leads set meta_ad_id = p_value, ad_match_method = 'admin_review',
        ad_match_confidence = 'sure', ad_match_checked_at = now() where id = r.lead_id;
    elsif r.kind = 'lead_patient_link' then
      if not exists (select 1 from public.patients p where p.id = p_value::int) then raise exception 'unknown patient'; end if;
      v_col := 'patient_id';
      select patient_id::text into v_old from public.crm_leads where id = r.lead_id for update;
      update public.crm_leads set patient_id = p_value::int where id = r.lead_id;
    else
      raise exception 'unknown review kind';
    end if;
    insert into public.crm_reconciliation_log (run_label, table_name, row_id, column_name, old_value, new_value, evidence, confidence)
    values ('admin-review', 'crm_leads', r.lead_id::text, v_col, v_old, p_value, 'accepted on review item ' || p_id, 'sure');
  end if;

  update public.crm_reconciliation_review set status = p_decision, decided_at = now(), decided_by = auth.uid(),
    proposed = proposed || jsonb_build_object('decided_value', p_value) where id = p_id;
  return jsonb_build_object('id', p_id, 'status', p_decision, 'value', p_value);
end $$;
revoke all on function public.decide_reconciliation_review(bigint, text, text) from public, anon;
grant execute on function public.decide_reconciliation_review(bigint, text, text) to authenticated;
