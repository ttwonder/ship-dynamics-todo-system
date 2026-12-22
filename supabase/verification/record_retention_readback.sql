-- Read only. Do not enable the separate maintenance job unless passed=true.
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
select c.*, case when passed then ship_dynamics_authority_private.record_retention_fence_v1() end as keep_from,
  (select reloptions from pg_class where oid='public.ship_dynamics_record_receipts'::regclass) as receipt_options
from checks c;
