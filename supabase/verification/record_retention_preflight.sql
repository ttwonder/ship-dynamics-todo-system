-- Read only. Run first and after rollout. No payloads, users, receipts or tokens returned.
-- Allocations include indexes, TOAST and reusable pages for ALL workspaces. Payload sizes
-- cover only the target workspace's stored columns; dead row counts are estimates, not bytes.
with control as (
  select public.read_ship_dynamics_browser_authority_v1('ship-dynamics-main') a,
    (select revision from public.ship_dynamics_record_workspaces where workspace_key='ship-dynamics-main') head
), expected(signature,pre,post,exposed,vol,internal) as (values
    ('public.read_ship_dynamics_record_delta_v1(text,integer,text)','c4b2f438fc4e7b6534bca034fd0b3c44','eb489845fe72997bef52cedf99a14f65',true,'s',false),
    ('public.ship_dynamics_record_commit_validated_v1(text,jsonb,jsonb,jsonb,text,text,jsonb)','2226e7168b6f8066720b294198889198','52fb72c2af892623571b8cfecd982f5e',false,'v',false),
    ('ship_dynamics_authority_private.record_retention_fence_v1()','e67e7a9e1b9897bcda50d5af39be9cdf','e67e7a9e1b9897bcda50d5af39be9cdf',false,'s',true),
    ('ship_dynamics_authority_private.record_retention_v1(bigint,boolean)','92b19f874e447ee456f57eeee8bb4ce5','92b19f874e447ee456f57eeee8bb4ce5',false,'v',true)
), functions as (
  select signature, case when p.oid is null then e.internal
    else p.proowner=current_user::regrole and p.prosecdef=e.exposed and p.provolatile::text=e.vol
    and md5(replace(p.prosrc,chr(13),'')) in (e.pre,e.post)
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
), points as (
  select revision,updated_at,pg_column_size(root)::bigint+pg_column_size(orders) bytes
  from public.ship_dynamics_record_versions where workspace_key='ship-dynamics-main'
), boundary as (
  select max(revision) edge from points where revision < coalesce((select min(revision) from points
    where not isfinite(updated_at) or updated_at>=statement_timestamp()-interval '72 hours'),2147483648)
), usage_rows(rel,n,data_bytes,eligible,linked) as (
  select 'ship_dynamics_record_versions',count(*),sum(bytes),count(*) filter(where revision<edge),null::bigint from points,boundary
  union all select 'ship_dynamics_record_read_bases',count(*),sum(pg_column_size(b.root)::bigint+pg_column_size(b.orders)),
    count(*) filter(where b.revision<edge),count(p.revision) from public.ship_dynamics_record_read_bases b left join points p using(revision)
    cross join boundary where b.workspace_key='ship-dynamics-main'
  union all select 'ship_dynamics_app_state',count(*),sum(pg_column_size(payload)::bigint),null,null from public.ship_dynamics_app_state where workspace_key='ship-dynamics-main'
  union all select 'ship_dynamics_app_revisions',count(*),sum(pg_column_size(payload)::bigint),null,null from public.ship_dynamics_app_revisions where workspace_key='ship-dynamics-main'
  union all select 'ship_dynamics_record_receipts',count(*),sum(pg_column_size(signature)::bigint+pg_column_size(result)),null,null from public.ship_dynamics_record_receipts where workspace_key='ship-dynamics-main'
  union all select 'ship_dynamics_record_prune_operations',count(*),sum(pg_column_size(request_payload)::bigint+coalesce(pg_column_size(result),0)),null,null from public.ship_dynamics_record_prune_operations where workspace_key='ship-dynamics-main'
)
select c.*,u.rel as relation,u.n as rows_now,round(coalesce(u.data_bytes,0)/1048576,2) as live_columns_mib,
  round(pg_total_relation_size(t.oid)::numeric/1048576,2) as allocated_mib,s.n_dead_tup as dead_rows_est,
  case when passed then u.eligible end as eligible_72h,u.linked as matching_revision_keys,
  (select count(*) from public.ship_dynamics_record_receipts where workspace_key='ship-dynamics-main'
     and pg_column_size(signature) between 900 and 1800) as medium_signatures,
  exists(select 1 from pg_extension where extname='pg_cron') as cron_installed,current_setting('cron.timezone',true) as cron_zone
from checks c cross join usage_rows u join pg_class t on t.oid=to_regclass('public.'||u.rel)
left join pg_stat_all_tables s on s.relid=t.oid order by allocated_mib desc;
