-- Restore the proven minute cadence after connection-limit errors appeared
-- during the 30-second trial. Health pauses still retry automatically.
DO $migration$
DECLARE
  v_job_id bigint;
  v_schedule text;
BEGIN
  SELECT jobid, schedule INTO v_job_id, v_schedule
  FROM cron.job
  WHERE jobname = 'mis-reconciliation' AND active;
  IF v_job_id IS NULL OR v_schedule NOT IN ('30 seconds', '* * * * *') THEN
    RAISE EXCEPTION 'MIS reconciliation scheduler state is unexpected';
  END IF;
  IF v_schedule <> '* * * * *' THEN
    PERFORM cron.alter_job(v_job_id, '* * * * *');
  END IF;
END;
$migration$;
