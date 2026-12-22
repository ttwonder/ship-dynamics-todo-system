-- Read only: zero matching jobs after stop; exactly one verified active job after enable.
with target as (select public.read_ship_dynamics_browser_authority_v1('ship-dynamics-main') auth),
jobs as (select * from cron.job where jobname='ship-dynamics-main-record-retention-72h-v1' or command like '%ship_dynamics_authority_private.record_retention_v1%')
select count(*) as matching_jobs, count(*) filter(where jobname='ship-dynamics-main-record-retention-72h-v1' and active and database=current_database()
  and username=current_user and schedule='*/3 17-19 * * *' and upper(current_setting('cron.timezone',true)) in ('UTC','GMT')
  and auth @> '{"source":"records-v1","admitted":true,"pauseState":"resumed","managed":true}'::jsonb
  and command=format('set statement_timeout = 3500; select ship_dynamics_authority_private.record_retention_v1(%s,true);',(auth->>'epoch')::bigint)) as verified_active,
  not row_security_active('cron.job'::regclass) as complete_visibility
from jobs cross join target;
