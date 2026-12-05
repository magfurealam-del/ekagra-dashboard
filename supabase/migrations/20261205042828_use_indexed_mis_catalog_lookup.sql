set local lock_timeout = '2s';
set local statement_timeout = '10s';

-- Match the existing partial product-code index for the nonblank keys selected above.
CREATE OR REPLACE FUNCTION mis_internal.step_dimensions(p_import bigint, p_stage text, p_after text, p_limit integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog,public,mis_internal'
AS $function$
declare r record; v_keys text[] := '{}'; v_key text; v_count int:=0; v_added int:=0; v_updated int:=0; v_skipped int:=0;
        v_pid int; v_did int; v_an text; v_item_name text; v_norm text; v_existing bigint;
begin
  if p_stage not in ('processing_patients','processing_doctors','processing_departments','processing_catalog',
                     'processing_identity_keys','processing_admissions') then
    raise exception 'Invalid dimension stage %',p_stage;
  end if;
  if p_stage in ('processing_patients','processing_identity_keys') then
    v_keys := array(
      select distinct public.normalize_hospital_identifier(hospital_number)
      from public.mis_reports where import_id=p_import
        and public.normalize_hospital_identifier(hospital_number)>coalesce(p_after,'')
      order by 1 limit p_limit
    );
  elsif p_stage='processing_doctors' then
    v_keys := array(
      select distinct lower(btrim(n)) from (
        select unnest(array[doctor_name,second_doctor_name,contributor_doctor_name]) n
        from public.mis_reports where import_id=p_import
      ) d where nullif(btrim(n),'') is not null and lower(btrim(n))>coalesce(p_after,'')
      order by 1 limit p_limit
    );
  elsif p_stage='processing_departments' then
    v_keys := array(
      select distinct lower(btrim(doctors_department)) from public.mis_reports
      where import_id=p_import and nullif(btrim(doctors_department),'') is not null
        and lower(btrim(doctors_department))>coalesce(p_after,'')
      order by 1 limit p_limit
    );
  elsif p_stage='processing_catalog' then
    v_keys := array(
      select distinct lower(btrim(item_id_raw)) from public.mis_reports
      where import_id=p_import and nullif(btrim(item_id_raw),'') is not null
        and lower(btrim(item_id_raw))>coalesce(p_after,'')
      order by 1 limit p_limit
    );
  elsif p_stage='processing_admissions' then
    v_keys := array(
      select distinct public.normalize_hospital_identifier(admission_id_raw)
      from public.mis_reports where import_id=p_import
        and nullif(btrim(admission_id_raw),'') is not null
        and public.normalize_hospital_identifier(admission_id_raw)>coalesce(p_after,'')
      order by 1 limit p_limit
    );
  end if;
  foreach v_key in array v_keys loop
    v_count:=v_count+1;
    if p_stage='processing_patients' then
      select m.*,public.normalize_hospital_identifier(hospital_number) nk
      into r from public.mis_reports m
      where import_id=p_import and public.normalize_hospital_identifier(hospital_number)=v_key
      order by id desc limit 1;
      if not found then raise exception 'Patient source disappeared %',v_key; end if;
      select id into v_pid from public.patients where public.normalize_hospital_identifier(hn)=v_key;
      insert into public.patients(hn,full_name,dob,gender,phone,address,hospital_patient_id,patient_type,source_system,updated_by)
      values(v_key,coalesce(nullif(btrim(r.patient_name),''),'Unknown'),
             case when r.birth_year between 1900 and 2026 then make_date(r.birth_year,1,1) end,
             case when lower(btrim(coalesce(r.gender,''))) in ('male','m') then 'Male'
                  when lower(btrim(coalesce(r.gender,''))) in ('female','f') then 'Female' end,
             nullif(btrim(r.phone_mobile),''),nullif(btrim(r.address),''),
             v_key,nullif(btrim(r.patient_type),''),'mis_report','mis_overnight_worker')
      on conflict (hn) do update set
        full_name=excluded.full_name,
        phone=coalesce(excluded.phone,public.patients.phone),
        address=coalesce(excluded.address,public.patients.address),
        gender=coalesce(excluded.gender,public.patients.gender),
        dob=coalesce(public.patients.dob,excluded.dob),
        patient_type=coalesce(excluded.patient_type,public.patients.patient_type),
        source_system='mis_report',updated_by='mis_overnight_worker'
      where (public.patients.full_name,public.patients.phone,public.patients.address,
             public.patients.gender,public.patients.dob,public.patients.patient_type)
        is distinct from
            (excluded.full_name,coalesce(excluded.phone,public.patients.phone),
             coalesce(excluded.address,public.patients.address),coalesce(excluded.gender,public.patients.gender),
             coalesce(public.patients.dob,excluded.dob),coalesce(excluded.patient_type,public.patients.patient_type));
      if v_pid is null then v_added:=v_added+1; else v_updated:=v_updated+1; end if;
    elsif p_stage='processing_doctors' then
      select id into v_did from public.doctors where lower(btrim(name))=v_key;
      if v_did is null then
        insert into public.doctors(name,is_active)
        select btrim(n),true from (
          select unnest(array[doctor_name,second_doctor_name,contributor_doctor_name]) n
          from public.mis_reports where import_id=p_import
        ) q where lower(btrim(n))=v_key order by n limit 1
        on conflict do nothing;
        v_added:=v_added+1;
      else v_skipped:=v_skipped+1; end if;
    elsif p_stage='processing_departments' then
      insert into public.departments(name,normalized_name)
        select btrim(doctors_department),v_key from public.mis_reports
        where import_id=p_import and lower(btrim(doctors_department))=v_key
        order by id limit 1
      on conflict(normalized_name) do nothing;
      get diagnostics v_pid=row_count;
      if v_pid=1 then v_added:=v_added+1; else v_skipped:=v_skipped+1; end if;
    elsif p_stage='processing_catalog' then
      select btrim(item_name) into v_item_name from public.mis_reports
        where import_id=p_import and lower(btrim(item_id_raw))=v_key
        order by id desc limit 1;
      select min(id),count(*) into v_existing,v_pid
        from public.invoice_item_catalog
        where nullif(btrim(product_code),'') is not null
          and lower(btrim(product_code))=v_key;
      if v_pid>1 then
        insert into public.mis_reconciliation_findings
          (run_id,entity_type,entity_key,source_table,source_id,finding_type,action,details)
        select id,'catalog',v_key,'mis_reports',p_import::text,'duplicate_product_code','manual_review',
               jsonb_build_object('matches',v_pid) from public.mis_reconciliation_runs
        where mis_import_id=p_import
          and not exists(select 1 from public.mis_reconciliation_findings f where f.run_id=public.mis_reconciliation_runs.id
                         and f.entity_type='catalog' and f.entity_key=v_key and f.finding_type='duplicate_product_code');
        v_skipped:=v_skipped+1;
      elsif v_existing is null then
        v_norm:=public.normalize_invoice_text(v_item_name);
        if exists(select 1 from public.invoice_item_catalog where canonical_name_normalized=v_norm) then
           v_item_name:=v_item_name||' [MIS '||v_key||']';
           v_norm:=public.normalize_invoice_text(v_item_name);
        end if;
        insert into public.invoice_item_catalog(canonical_name,canonical_name_normalized,display_name,product_code,
                                                 item_type,inventory_class,active)
        values(v_item_name,v_norm,v_item_name,v_key,'service','service_only',true)
        on conflict do nothing;
        v_added:=v_added+1;
      else v_skipped:=v_skipped+1; end if;
    elsif p_stage='processing_identity_keys' then
      select id into v_pid from public.patients where public.normalize_hospital_identifier(hn)=v_key;
      if v_pid is null then
        raise exception 'Cannot resolve HN % to patient before identity stage',v_key;
      end if;
      insert into public.patient_identity_keys(patient_id,key_type,key_value,source_table,source_record_id,
        confidence,is_active,is_validated,has_conflict,last_seen_at,updated_at)
      values(v_pid,'hospital_hn',v_key,'mis_reports',p_import::text,1,true,true,false,now(),now())
      on conflict(patient_id,key_type,key_value) do update
       set is_active=true,is_validated=true,has_conflict=false,last_seen_at=now()
       where not public.patient_identity_keys.is_active or not public.patient_identity_keys.is_validated;
      insert into public.patient_identity_keys(patient_id,key_type,key_value,source_table,
        source_record_id,confidence,is_active,is_validated,has_conflict,last_seen_at,updated_at)
      values(v_pid,'hospital_patient_id',v_key,'mis_reports',p_import::text,
        1,true,true,false,now(),now())
      on conflict(patient_id,key_type,key_value) do nothing;
      insert into public.patient_identity_keys(patient_id,key_type,key_value,source_table,
        source_record_id,confidence,is_active,is_validated,has_conflict,last_seen_at,updated_at)
      select v_pid,'phone',public.normalize_bd_phone(p.phone),'mis_reports',p_import::text,
         0.90,true,
         (select count(*)=1 from public.patients p2
          where public.normalize_bd_phone(p2.phone)=public.normalize_bd_phone(p.phone)),
         (select count(*)>1 from public.patients p2
          where public.normalize_bd_phone(p2.phone)=public.normalize_bd_phone(p.phone)),
         now(),now()
      from public.patients p where p.id=v_pid and
        nullif(public.normalize_bd_phone(p.phone),'') is not null
      on conflict(patient_id,key_type,key_value) do update set
        is_active=true,is_validated=excluded.is_validated,
        has_conflict=excluded.has_conflict,last_seen_at=now();
      v_updated:=v_updated+1;
    elsif p_stage='processing_admissions' then
      select m.* into r from public.mis_reports m where import_id=p_import
        and public.normalize_hospital_identifier(admission_id_raw)=v_key
      order by id desc limit 1;
      select id into v_pid from public.patients
        where public.normalize_hospital_identifier(hn)=public.normalize_hospital_identifier(r.hospital_number);
      if v_pid is null then raise exception 'Admission % patient unresolved',v_key; end if;
      select min(id) into v_did from public.doctors where lower(btrim(name))=lower(btrim(r.doctor_name));
      insert into public.admissions(an,patient_id,doctor_id,admission_type,admitted_on,discharged_on,
       department,patient_type,status,notes)
      values(v_key,v_pid,v_did,
        case when lower(btrim(coalesce(r.patient_type,'')))='ipd' then 'IPD' else 'Daycare' end,
        r.admission_date::timestamp at time zone 'Asia/Dhaka',
        r.discharge_date::timestamp at time zone 'Asia/Dhaka',
        case when lower(coalesce(r.patient_type,''))='ipd' then 'IPD'
         when lower(concat_ws(' ',r.bill_module_name,r.item_type_name,r.parent_item_type_name)) ~ '(pharm)' then 'Pharmacy'
         when lower(concat_ws(' ',r.bill_module_name,r.item_type_name,r.parent_item_type_name)) ~ '(path|lab|diagnostic)' then 'Lab/Pathology'
         when lower(concat_ws(' ',r.bill_module_name,r.item_type_name,r.parent_item_type_name)) ~ '(therap|hbot)' then 'Therapy'
         when lower(concat_ws(' ',r.bill_module_name,r.item_type_name,r.parent_item_type_name)) ~ 'consult' then 'Consultancy'
         else 'OPD' end,
        coalesce(nullif(btrim(r.patient_type),''),'General Patient'),
        case when r.discharge_date is null then 'Admitted' else 'Discharged' end,
        'MIS source import '||p_import)
      on conflict(an) do update set patient_id=excluded.patient_id,
       doctor_id=coalesce(excluded.doctor_id,public.admissions.doctor_id),
       admitted_on=coalesce(excluded.admitted_on,public.admissions.admitted_on),
       discharged_on=coalesce(excluded.discharged_on,public.admissions.discharged_on),
       patient_type=excluded.patient_type
      where (public.admissions.patient_id,public.admissions.doctor_id,public.admissions.admitted_on,
             public.admissions.discharged_on,public.admissions.patient_type)
        is distinct from
            (excluded.patient_id,coalesce(excluded.doctor_id,public.admissions.doctor_id),
             coalesce(excluded.admitted_on,public.admissions.admitted_on),
             coalesce(excluded.discharged_on,public.admissions.discharged_on),excluded.patient_type);
      v_updated:=v_updated+1;
    end if;
  end loop;
  return jsonb_build_object('count',v_count,'last_key',v_key,'inserted',v_added,'updated',v_updated,
      'skipped',v_skipped,'stage',p_stage);
end $function$;
