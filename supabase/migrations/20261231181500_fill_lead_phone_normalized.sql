-- Dec 31: website form leads (and a few older ones, 73 in all) were saved without the normalized
-- phone that every phone match uses: the Meta queue, repeat-contact check, chat links and the
-- 5 AM ad check. A trigger now fills it whenever it is empty, and the existing rows are filled once.
create or replace function public.trg_aa_fill_lead_phone_normalized()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if new.phone_normalized is null and new.phone is not null then
    begin
      new.phone_normalized := public.normalize_bd_phone(new.phone);
    exception when others then null;
    end;
  end if;
  return new;
end $$;
drop trigger if exists trg_aa_fill_lead_phone_normalized on public.crm_leads;
create trigger trg_aa_fill_lead_phone_normalized before insert or update of phone, phone_normalized on public.crm_leads
  for each row execute function public.trg_aa_fill_lead_phone_normalized();

set local lock_timeout = '3s';
update public.crm_leads set phone_normalized = public.normalize_bd_phone(phone)
where phone_normalized is null and phone ~ '\d' and public.normalize_bd_phone(phone) is not null;
