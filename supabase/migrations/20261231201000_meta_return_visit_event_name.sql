-- Allow the ReturnVisit event on the Meta queue.
alter table public.meta_offline_conversion_queue drop constraint if exists meta_offline_conversion_queue_event_name_check;
alter table public.meta_offline_conversion_queue add constraint meta_offline_conversion_queue_event_name_check
  check (event_name = any (array['Lead','Schedule','Purchase','ReturnVisit']));
