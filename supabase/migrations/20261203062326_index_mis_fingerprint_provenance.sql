set local lock_timeout = '2s';
set local statement_timeout = '8s';

-- Keep the canonical import lookup and index the historical provenance branch.
create index if not exists mis_reports_additional_imports_idx
  on public.mis_reports using gin ((raw_row->'_additional_imports') jsonb_path_ops)
  where raw_row ? '_additional_imports';

CREATE OR REPLACE FUNCTION mis_internal.source_fingerprint(p_import bigint)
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
