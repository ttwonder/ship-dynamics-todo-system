-- Standalone readback only. Does not query fleet data or execute the new report.
with f as (
  select to_regprocedure('public.sd_itinerary_record_port_calls_v1(text,text,text,jsonb)') as oid
)
select p.oid is not null as installed,
  p.provolatile='s' and p.prosecdef and 'search_path=pg_catalog, public, pg_temp'=any(p.proconfig) as stable_scoped,
  md5(replace(p.prosrc,chr(13),''))='211f9dfc9d367ecdd25af3e7345eaad2' as expected_body,
  has_function_privilege('anon',p.oid,'execute') as browser_entry,
  has_function_privilege('authenticated',p.oid,'execute') as authenticated_entry,
  p.oid is not null and not exists (select from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
    where a.grantee=0 and a.privilege_type='EXECUTE') as no_public_execute
from f left join pg_proc p on p.oid=f.oid;
