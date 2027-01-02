-- Ad spend back to May 2026 in the Meta ads, source funnels and Unit economics views.
--
-- mis_internal.meta_spend_days(account, start, end) gives one row per day: the per-ad Zernio
-- insights (meta_ad_daily_insights, from October 2026) or the account-level Meta backfill
-- (mis_internal.meta_account_daily, May 2026 on), whichever holds more spend that day. The two
-- match to the cent for November and December; October 1 and all of May to September exist only
-- in the backfill. Chats, impressions and link clicks come from the same source as the spend.
--
-- The functions below are changed in place from their live definitions (only the spend source,
-- the earliest period and the period cap), so any other edit made to them since stays.
-- Undo: re-run the function definitions from 20270102055153, 20270102072630 and 20270102113041,
-- then DROP FUNCTION mis_internal.meta_spend_days(text, date, date).

CREATE OR REPLACE FUNCTION mis_internal.meta_spend_days(p_account text, p_start date, p_end date)
RETURNS TABLE (day date, spend_usd numeric, chats numeric, impressions bigint, link_clicks bigint)
LANGUAGE sql STABLE
SET search_path TO 'pg_catalog', 'public', 'mis_internal'
AS $function$
  WITH ins AS (
    SELECT metric_date AS day, sum(spend) AS s, sum(messaging_conversations_started) AS c,
      sum(impressions)::bigint AS i, sum(link_clicks)::bigint AS l
    FROM (SELECT DISTINCT ON (ad_id, metric_date) metric_date, spend, messaging_conversations_started, impressions, link_clicks
          FROM public.meta_ad_daily_insights
          WHERE ad_account_id = p_account AND metric_date BETWEEN p_start AND p_end
          ORDER BY ad_id, metric_date, fetched_at DESC NULLS LAST) d
    GROUP BY 1
  ),
  bf AS (
    SELECT b.day, b.spend_usd AS s, b.chats_started::numeric AS c, b.impressions AS i, b.link_clicks AS l
    FROM mis_internal.meta_account_daily b
    WHERE b.ad_account_id = p_account AND b.day BETWEEN p_start AND p_end
  )
  SELECT coalesce(i.day, b.day),
    CASE WHEN coalesce(i.s, 0) >= coalesce(b.s, 0) AND i.day IS NOT NULL THEN i.s ELSE b.s END,
    CASE WHEN coalesce(i.s, 0) >= coalesce(b.s, 0) AND i.day IS NOT NULL THEN i.c ELSE b.c END,
    CASE WHEN coalesce(i.s, 0) >= coalesce(b.s, 0) AND i.day IS NOT NULL THEN i.i ELSE b.i END,
    CASE WHEN coalesce(i.s, 0) >= coalesce(b.s, 0) AND i.day IS NOT NULL THEN i.l ELSE b.l END
  FROM ins i FULL JOIN bf b ON b.day = i.day;
$function$;
REVOKE ALL ON FUNCTION mis_internal.meta_spend_days(text, date, date) FROM PUBLIC, anon, authenticated;

DO $migration$
DECLARE
  v_def text;
  v_new text;
BEGIN
  -- Meta ads weekly and monthly summary: periods from May 2026, spend from meta_spend_days.
  v_def := pg_get_functiondef('mis_internal.refresh_meta_exec_summary(integer)'::regprocedure);
  v_new := replace(v_def, 'greatest(date ''2026-09-28'', v_today - p_days)', 'greatest(date ''2026-05-01'', v_today - p_days)');
  v_new := regexp_replace(v_new,
    'SELECT DISTINCT ON \(ad_id, metric_date\) spend, messaging_conversations_started, impressions, link_clicks\s+FROM meta_ad_daily_insights\s+WHERE ad_account_id = v_account AND metric_date BETWEEN r\.s AND v_end\s+ORDER BY ad_id, metric_date, fetched_at DESC NULLS LAST',
    'SELECT spend_usd AS spend, chats AS messaging_conversations_started, impressions, link_clicks FROM mis_internal.meta_spend_days(v_account, r.s, v_end)');
  IF v_new = v_def OR v_new LIKE '%2026-09-28%' OR v_new LIKE '%meta_ad_daily_insights%' THEN
    RAISE EXCEPTION 'refresh_meta_exec_summary did not match the expected text';
  END IF;
  EXECUTE v_new;

  v_def := pg_get_functiondef('public.get_meta_exec_dashboard(text, integer)'::regprocedure);
  v_new := replace(v_def, 'LIMIT least(greatest(coalesce(p_limit, 12), 1), 26)', 'LIMIT least(greatest(coalesce(p_limit, 12), 1), 40)');
  IF v_new = v_def THEN RAISE EXCEPTION 'get_meta_exec_dashboard did not match the expected text'; END IF;
  EXECUTE v_new;

  -- Side by side source view: spend from meta_spend_days.
  v_def := pg_get_functiondef('public.get_source_funnels(date, date)'::regprocedure);
  v_new := regexp_replace(v_def,
    'SELECT DISTINCT ON \(ad_id, metric_date\) spend, messaging_conversations_started\s+FROM meta_ad_daily_insights\s+WHERE ad_account_id = v_account AND metric_date BETWEEN p_start_date AND p_end_date\s+ORDER BY ad_id, metric_date, fetched_at DESC NULLS LAST',
    'SELECT spend_usd AS spend, chats AS messaging_conversations_started FROM mis_internal.meta_spend_days(v_account, p_start_date, p_end_date)');
  IF v_new = v_def THEN RAISE EXCEPTION 'get_source_funnels did not match the expected text'; END IF;
  EXECUTE v_new;

  -- Unit economics: monthly spend from May 2026.
  v_def := pg_get_functiondef('mis_internal.refresh_unit_economics()'::regprocedure);
  v_new := regexp_replace(v_def,
    'FROM \(SELECT DISTINCT ON \(ad_id, metric_date\) metric_date, spend FROM meta_ad_daily_insights\s+WHERE ad_account_id = v_account AND metric_date >= date ''2026-06-01''\s+ORDER BY ad_id, metric_date, fetched_at DESC NULLS LAST\) d',
    'FROM (SELECT day AS metric_date, spend_usd AS spend FROM mis_internal.meta_spend_days(v_account, date ''2026-05-01'', v_today)) d');
  IF v_new = v_def THEN RAISE EXCEPTION 'refresh_unit_economics did not match the expected text'; END IF;
  EXECUTE v_new;
END;
$migration$;

-- The 6:40 AM Dhaka rebuild now covers every week and month from May 2026 (about 15 seconds).
SELECT cron.alter_job((SELECT jobid FROM cron.job WHERE jobname = 'refresh-meta-exec-summary'),
  command := 'SET statement_timeout = ''120s''; SELECT mis_internal.refresh_meta_exec_summary(400);');
