-- Wake the health-gated MIS worker after upload and after transient pauses.
-- pg_cron dispatches asynchronously; the Edge worker's advisory lock keeps
-- invoice work single-writer even if a prior tick is still finishing.
DO $migration$
DECLARE
  v_job_id bigint;
  v_schedule text;
BEGIN
  SELECT jobid, schedule INTO v_job_id, v_schedule
  FROM cron.job
  WHERE jobname = 'mis-reconciliation' AND active;

  IF v_job_id IS NULL THEN
    RAISE EXCEPTION 'active MIS reconciliation scheduler is missing';
  END IF;
  IF v_schedule NOT IN ('* * * * *', '30 seconds') THEN
    RAISE EXCEPTION 'MIS reconciliation scheduler was changed outside this migration';
  END IF;
  IF v_schedule <> '30 seconds' THEN
    PERFORM cron.alter_job(v_job_id, '30 seconds');
  END IF;
END;
$migration$;
