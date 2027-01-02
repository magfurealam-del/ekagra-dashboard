-- Billed visits for one patient, for the agent timeline (Magfur, Jan 2:
-- "history and detail of treatment"). Read-only, one patient per call, uses
-- the invoices (patient_id, invoice_date) index; about 50 ms cold.
create or replace function public.get_patient_visits(p_patient_id integer, p_limit integer default 60)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set statement_timeout = '5s'
as $$
begin
  if not coalesce(public.is_active_staff(), false) then
    return jsonb_build_object('allowed', false);
  end if;
  if p_patient_id is null then
    return jsonb_build_object('allowed', true, 'visits', '[]'::jsonb);
  end if;
  return jsonb_build_object('allowed', true, 'visits', coalesce((
    select jsonb_agg(jsonb_build_object('date', v.d, 'doctor', v.doctor, 'admitted', v.admitted,
                                        'kinds', to_jsonb(v.kinds), 'items', to_jsonb(v.items)) order by v.d desc)
    from (
      select x.d, max(x.doctor) doctor, bool_or(x.ipd) admitted,
             array_remove(array_agg(distinct x.t), null) kinds,
             (array_remove(array_agg(distinct x.item), null))[1:6] items
      from (
        select i.invoice_date d, coalesce(doc.name, i.consultant_name_raw) doctor, i.invoice_type = 'ipd' ipd,
          case
            when coalesce(si.clinical_kind, c.clinical_kind) = 'surgery'
              or li.particulars ~* '(OT Team|OT Theater|Outpatient Procedure|Post-Operative|amputation|debridement)' then 'surgery'
            when li.particulars ~* '(HBOT|VACUARC|VAC Therapy|Electric Rebuilder|Arterial Compression|Four Layer|Actigraft|ACTIPATCH|Compression Bandage|Laser|Ozone|Physiotherap)' then 'therapy'
            when li.particulars ~* 'Dressing' then 'wound_care'
            when li.particulars ~* '(Neurotouch|DPN|TM Flow|Mimosa|ABI|Sudomotor|Doppler|Screening|Check-Up|HEALTH CHECK|Duplex|Vascular Ass)' then 'screening'
            when coalesce(si.clinical_kind, c.clinical_kind) = 'consultation' then 'consult'
            when coalesce(si.clinical_kind, c.clinical_kind) = 'diagnostic' then 'tests'
            when coalesce(si.clinical_kind, c.clinical_kind) = 'pharmacy' then 'medicines'
          end t,
          case when coalesce(si.clinical_kind, c.clinical_kind, '') not in ('pharmacy', 'diagnostic', 'accommodation')
               then left(li.particulars, 80) end item
        from public.invoices i
        join public.invoice_line_items li on li.invoice_id = i.id
        left join public.service_items si on si.id = li.service_item_id
        left join public.invoice_item_catalog c on c.id = li.catalog_item_id
        left join public.doctors doc on doc.id = i.doctor_id
        where i.patient_id = p_patient_id and i.source_system = 'mis_report'
          and i.invoice_status = 'final' and coalesce(i.net_bill, 0) >= 0
      ) x
      group by x.d
      order by x.d desc
      limit least(greatest(coalesce(p_limit, 60), 1), 120)
    ) v), '[]'::jsonb));
end;
$$;
revoke all on function public.get_patient_visits(integer, integer) from public, anon;
grant execute on function public.get_patient_visits(integer, integer) to authenticated, service_role;
