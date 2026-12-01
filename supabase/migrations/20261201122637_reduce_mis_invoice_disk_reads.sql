set local lock_timeout = '2s';
set local statement_timeout = '15s';

-- The gateway archives and replaces the reconciliation entries by normalized
-- invoice number. The attribution identity index starts with invoice_id.
create index if not exists crm_invoice_reconciliation_normalized_no_idx
  on public.crm_invoice_reconciliation (lower(btrim(invoice_no)));

-- Claim in the same id order without walking already completed jobs.
create index if not exists mis_gateway_jobs_pending_id_idx
  on mis_internal.mis_gateway_jobs (id) include (next_attempt_at)
  where status = 'pending';

-- A job from the newest accepted batch cannot have been superseded. The
-- batch/status index makes the no-earlier-work case a small lookup.
do $migration$
declare
  definition text := pg_get_functiondef('mis_internal.mis_gateway_tick()'::regprocedure);
  block_start text := $start$  IF current_setting('app.mis_bounded_invoice_worker', true) = 'on' THEN
    WITH next_job AS ($start$;
  block_end text := $end$  END IF;

  SELECT * INTO j
  FROM mis_internal.mis_gateway_jobs
  WHERE status='pending' AND next_attempt_at<=now()$end$;
  guard_start text := $guard$  IF EXISTS (
    SELECT 1 FROM mis_internal.mis_gateway_jobs older
    WHERE older.batch_id < (SELECT max(id) FROM mis_internal.mis_gateway_batches)
      AND older.status IN ('pending','failed')
  ) THEN
$guard$;
  start_at integer;
  end_at integer;
begin
  start_at := position(block_start in definition);
  end_at := position(block_end in definition);
  if start_at = 0 or end_at <= start_at then
    raise exception 'MIS gateway changed; review the supersession guard';
  end if;
  definition := substring(definition for (start_at - 1)) || guard_start ||
    regexp_replace(substring(definition from start_at for (end_at - start_at + length('  END IF;'))),
                   '^', '  ', 'gn') || E'\n  END IF;' ||
    substring(definition from end_at + length('  END IF;'));
  execute definition;
end
$migration$;
