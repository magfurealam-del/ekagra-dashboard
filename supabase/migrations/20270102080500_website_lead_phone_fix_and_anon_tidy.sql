set lock_timeout = '3s';
set statement_timeout = '15s';
-- Jan 2, Magfur "Fix it": website bookings are saved with the publishable key (anon), which
-- cannot run normalize_bd_phone, so the phone fill silently failed and those bookings never
-- reached the Meta queue. Run the fill as the function owner.
alter function public.trg_aa_fill_lead_phone_normalized() security definer;
revoke all on function public.trg_aa_fill_lead_phone_normalized() from public, anon, authenticated;
-- A background import the website key had no reason to be able to start.
revoke all on function public.page_inbox_backfill_tick() from public, anon, authenticated;
-- Fill the phone for website bookings saved in the last 14 days.
update public.crm_leads set phone_normalized = public.normalize_bd_phone(phone)
where source_system = 'website' and phone_normalized is null and phone is not null
  and created_at > now() - interval '14 days' and public.normalize_bd_phone(phone) is not null;
