-- Separate approval: activates DELETION of old technical entries only. Never installs an extension.
-- 01:00–03:57 Taipei. One short transaction per tick, never a catch-up loop.
begin;
set local lock_timeout='350ms';
set local statement_timeout='8s';
set local search_path=pg_catalog,public,pg_temp;
do $enable$
declare
  auth jsonb; worker text; verified boolean; id bigint;
  label constant text:='ship-dynamics-main-record-retention-72h-v1';
  cadence constant text:='*/3 17-19 * * *';
begin
  if not exists(select 1 from pg_extension where extname='pg_cron')
     or to_regclass('cron.job') is null or to_regprocedure('cron.schedule(text,text,text)') is null
     or to_regprocedure('cron.unschedule(bigint)') is null then raise exception 'retention-no-existing-cron'; end if;
  if row_security_active('cron.job'::regclass) then raise exception 'retention-incomplete-cron-catalog'; end if;
  if not pg_try_advisory_xact_lock(hashtext('sd-retention-v1'),hashtext('ship-dynamics-main'))
     or not pg_try_advisory_xact_lock_shared(hashtext('record-maintenance-v1'),0) then
    raise exception 'retention-busy-retry-later'; end if;
  auth:=public.read_ship_dynamics_browser_authority_v1('ship-dynamics-main');
  if (auth @> '{"workspace":"ship-dynamics-main","managed":true,"source":"records-v1","pauseState":"resumed","admitted":true}'::jsonb
      and (auth->>'epoch')::bigint>0) is not true then raise exception 'retention-source-not-ready'; end if;
  if coalesce(upper(current_setting('cron.timezone',true)),'') not in ('UTC','GMT') then raise exception 'retention-cron-zone'; end if;
  with control as (
  select public.read_ship_dynamics_browser_authority_v1('ship-dynamics-main') a,
    (select revision from public.ship_dynamics_record_workspaces where workspace_key='ship-dynamics-main') head
), expected(signature,pre,post,exposed,vol,internal) as (values
    ('public.read_ship_dynamics_record_delta_v1(text,integer,text)','c4b2f438fc4e7b6534bca034fd0b3c44','eb489845fe72997bef52cedf99a14f65',true,'s',false),
    ('public.ship_dynamics_record_commit_validated_v1(text,jsonb,jsonb,jsonb,text,text,jsonb)','2226e7168b6f8066720b294198889198','52fb72c2af892623571b8cfecd982f5e',false,'v',false),
    ('ship_dynamics_authority_private.record_retention_fence_v1()','e67e7a9e1b9897bcda50d5af39be9cdf','e67e7a9e1b9897bcda50d5af39be9cdf',false,'s',true),
    ('ship_dynamics_authority_private.record_retention_v1(bigint,boolean)','92b19f874e447ee456f57eeee8bb4ce5','92b19f874e447ee456f57eeee8bb4ce5',false,'v',true)
), functions as (
  select signature, case when p.oid is null then false
    else p.proowner=current_user::regrole and p.prosecdef=e.exposed and p.provolatile::text=e.vol
    and md5(replace(p.prosrc,chr(13),'')) in (e.post)
    and has_function_privilege('anon',p.oid,'execute')=e.exposed
    and has_function_privilege('authenticated',p.oid,'execute')=e.exposed
    and (not e.internal or not has_function_privilege('service_role',p.oid,'execute'))
    and exists(select 1 from unnest(p.proconfig) c where replace(c,' ','')=case when e.exposed then 'search_path=pg_catalog,public,pg_temp'
      when e.internal then 'search_path=pg_catalog' else 'search_path=pg_catalog,public' end)
    and not exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where a.grantee=0)
    end ok from expected e left join pg_proc p on p.oid=to_regprocedure(signature)
), checks as (
  select coalesce(a @> '{"workspace":"ship-dynamics-main","managed":true,"source":"records-v1","admitted":true,"pauseState":"resumed"}'::jsonb
    and (a->>'epoch')::bigint>0 and (select bool_and(ok is true) from functions)
    and head=(select max(revision) from public.ship_dynamics_record_versions where workspace_key='ship-dynamics-main')
    and exists(select 1 from pg_trigger where tgrelid='public.ship_dynamics_record_versions'::regclass
       and tgname='sd_business_pause_row_v1' and tgenabled in ('O','A')),false) passed,
    a->>'source' as source, a->>'epoch' as epoch, a->>'pauseState' as pause_state, head,
    (select string_agg(signature,', ') from functions where ok is not true) as failed_functions
  from control
)
  select passed into verified from checks;
  if verified is not true then raise exception 'retention-precheck-failed'; end if;
  worker:=format('set statement_timeout = 3500; select ship_dynamics_authority_private.record_retention_v1(%s,true);',(auth->>'epoch')::bigint);
  if exists(select 1 from cron.job where command like '%ship_dynamics_authority_private.record_retention_v1%'
      and jobname is distinct from label) then raise exception 'retention-other-schedule'; end if;
  if not exists(select 1 from cron.job where jobname=label) then
    id:=cron.schedule(label,cadence,worker);
  end if;
  if (select count(*) from cron.job where jobname=label)<>1 or not exists(select 1 from cron.job
    where jobname=label and database=current_database() and username=current_user and active
      and schedule=cadence and command=worker and (id is null or id=jobid)) then raise exception 'retention-job-mismatch'; end if;
end $enable$;
commit;
