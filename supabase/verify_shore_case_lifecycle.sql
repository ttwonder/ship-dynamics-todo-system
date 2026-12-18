-- Catalog-only release readback. No business queries, DDL, RPC calls or writes.
-- PASS requires the release 05 definer/grant profile, not a private test invoker.
with installed as (
 select t.oid as tracking_oid,m.oid as member_oid,
  md5(replace(t.prosrc,E'\r\n',E'\n')) as tracking_md5,
  md5(replace(m.prosrc,E'\r\n',E'\n')) as member_md5,
  not t.prosecdef and t.provolatile='s' and t.proconfig=array['search_path=pg_catalog, public']
   and not has_function_privilege('anon',t.oid,'EXECUTE')
   and not has_function_privilege('authenticated',t.oid,'EXECUTE') as validator_private,
  m.prosecdef and m.provolatile='v' and cardinality(m.proconfig)=2
   and m.proconfig @> array['statement_timeout=8s','search_path=pg_catalog, public, pg_temp']
   and has_function_privilege('anon',m.oid,'EXECUTE')
   and has_function_privilege('authenticated',m.oid,'EXECUTE')
   and not exists(select from aclexplode(coalesce(m.proacl,acldefault('f',m.proowner))) where grantee=0) as member_release_acl,
  w.prosecdef and strpos(w.prosrc,'public.ship_dynamics_actor_guard(auth_payload,p_actor_user_id) is distinct from p_actor_guard')>0
   and strpos(w.prosrc,'public.ship_dynamics_tracking_validate_v1(p_workspace_key,p_operations,p_actor_user_id,p_actor_guard,p_lock_guards)')>0 as writer_guarded,
  r.prosecdef and strpos(r.prosrc,'guard is null or not (guard->''visibleVesselIds'') ? p_vessel_id')>0 as member_read_scoped
 from (values (1)) seed(n)
 left join pg_proc t on t.oid=to_regprocedure('public.ship_dynamics_tracking_validate_v1(text,jsonb,text,jsonb,jsonb)')
 left join pg_proc m on m.oid=to_regprocedure('public.save_ship_dynamics_task_member_v1(text,text,text,text,jsonb,jsonb,text,jsonb,jsonb)')
 left join pg_proc w on w.oid=to_regprocedure('public.apply_ship_dynamics_record_patch_v1(text,text,jsonb,text,text,jsonb,jsonb,jsonb)')
 left join pg_proc r on r.oid=to_regprocedure('public.read_ship_dynamics_task_member_v1(text,text,text,text)')
)
select case when tracking_md5='de287f3f1ccec818c9f33e3a1e0faaed'
 and member_md5='945cff9b3ff28cf97134421548d00555'
 and validator_private and member_release_acl and writer_guarded and member_read_scoped
 then 'PASS' else 'FAIL' end as status, installed.*
from installed;
