-- Emergency stop independent of the workspace epoch, pause state and server time zone.
-- No other cron job is touched. An already executing transaction may still finish.
begin;
set local lock_timeout='350ms';
set local statement_timeout='8s';
set local search_path=pg_catalog,public,pg_temp;
do $stop$
declare
  label constant text:='ship-dynamics-main-record-retention-72h-v1'; id bigint;
begin
  if not exists(select 1 from pg_extension where extname='pg_cron')
     or to_regclass('cron.job') is null or to_regprocedure('cron.schedule(text,text,text)') is null
     or to_regprocedure('cron.unschedule(bigint)') is null then raise exception 'retention-no-existing-cron'; end if;
  if row_security_active('cron.job'::regclass) then raise exception 'retention-incomplete-cron-catalog'; end if;
  if not pg_try_advisory_xact_lock(hashtext('sd-retention-v1'),hashtext('ship-dynamics-main'))
    then raise exception 'retention-busy-retry-later'; end if;
  if not exists(select 1 from cron.job where jobname=label) then return; end if;
  select jobid into strict id from cron.job where jobname=label and database=current_database() and username=current_user
    and command ~ '^set statement_timeout = 3500; select ship_dynamics_authority_private[.]record_retention_v1[(][1-9][0-9]*,true[)];$';
  if not cron.unschedule(id) then raise exception 'retention-stop-failed'; end if;
  if exists(select 1 from cron.job where jobname=label) then raise exception 'retention-job-remains'; end if;
end $stop$;
commit;
