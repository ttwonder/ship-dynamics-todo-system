-- Read only: verify the records-v1 statistics functions, not business data.
with expected(name, signature, fingerprint, exposed, path) as (values
  ('sizes', 'public.ship_dynamics_record_version_sizes_v1(text)',
    'af7b4b420a644d2253169c9ea578b480',false,'search_path=pg_catalog,public'),
  ('parts', 'public.get_ship_dynamics_record_storage_stats_part_v1(text,text,text)',
    '76e99668590313e38b617f98a1ad9dcd',true,'search_path=pg_catalog,public,pg_temp'),
  ('original', 'public.get_ship_dynamics_record_storage_stats_v1(text,text)',
    '5d32efd917a546963cb44e4d09c25716',true,'search_path=pg_catalog,public,pg_temp')
), checks as (
  select e.name, coalesce(p.oid is not null and p.provolatile = 's' and p.prosecdef = e.exposed
    and md5(replace(p.prosrc,chr(13),'')) = e.fingerprint
    and exists (select 1 from unnest(p.proconfig) cfg where replace(cfg,' ','') = e.path)
    and has_function_privilege('anon',p.oid,'execute') = e.exposed
    and has_function_privilege('authenticated',p.oid,'execute') = e.exposed
    and not exists (select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
                    where a.grantee = 0 and a.privilege_type = 'EXECUTE')
    and (e.name <> 'parts' or (p.proargnames = array['p_workspace_key','p_actor_user_id','p_section']
      and p.proowner = (select proowner from pg_proc where oid = to_regprocedure('public.get_ship_dynamics_record_storage_stats_v1(text,text)')))),false) as ok
  from expected e left join pg_proc p on p.oid = to_regprocedure(e.signature)
)
select bool_and(ok) as passed, count(*) as checks,
       coalesce(string_agg(name, ', ' order by name) filter (where not ok),'') as failed_checks
from checks;
