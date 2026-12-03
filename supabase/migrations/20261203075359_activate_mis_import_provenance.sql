set local lock_timeout = '2s';
set local statement_timeout = '10s';

do $guard$
begin
  if not exists (
    select 1 from mis_internal.mis_import_provenance_rollout
    where singleton and phase = 'verified' and first_mismatch_import_id is null
  ) and not exists (
    select 1 from mis_internal.mis_import_provenance_rollout
    where singleton and phase = 'active'
  ) then
    raise exception 'MIS provenance fingerprints must be verified before cutover';
  end if;
end
$guard$;

-- Keep the previous digest for post-cutover comparisons.
CREATE OR REPLACE FUNCTION mis_internal.legacy_source_fingerprint(p_import bigint)
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', 'public'
AS $function$
WITH source_scope AS (
  SELECT
    m.id,
    CASE WHEN m.import_id = p_import THEN m.source_row_number
      ELSE (
        SELECT (e->>'source_row_number')::integer
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(m.raw_row->'_additional_imports')='array'
               THEN m.raw_row->'_additional_imports' ELSE '[]'::jsonb END
        ) e
        WHERE e->>'import_id' = p_import::text
        ORDER BY (e->>'source_row_number')::integer
        LIMIT 1
      )
    END AS source_row_number,
    m.raw_row, m.net_sales, m.invoice_id_raw
  FROM public.mis_reports m
  WHERE m.import_id=p_import
     OR (
       m.raw_row ? '_additional_imports'
       AND m.raw_row->'_additional_imports' @> jsonb_build_array(jsonb_build_object('import_id',p_import))
     )
)
SELECT md5(COALESCE(string_agg(
 source_row_number::text||':'||id::text||':'||
 md5(coalesce(raw_row::text,''))||':'||
 coalesce(net_sales::text,'')||':'||
 coalesce(invoice_id_raw,''),
 '|' ORDER BY source_row_number,id),''))
FROM source_scope
$function$;
revoke all on function mis_internal.legacy_source_fingerprint(bigint) from public, anon, authenticated, service_role;

-- Preserve the existing digest API without exposing provenance rows to callers.
revoke all on function mis_internal.source_fingerprint(bigint) from public, anon, authenticated;

create or replace function mis_internal.source_fingerprint(p_import bigint)
returns text language sql stable security definer set search_path = '' as $fingerprint$
  select mis_internal.normalized_source_fingerprint(p_import)
$fingerprint$;

update mis_internal.mis_import_provenance_rollout set phase = 'active' where singleton and phase = 'verified';
