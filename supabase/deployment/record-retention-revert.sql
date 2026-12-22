-- Stop the maintenance schedule first. Revert new writes only. The compatible
-- reader stays installed to resolve existing references. This does not undelete anything.
begin;
set local lock_timeout='350ms';
set local statement_timeout='8s';
set local search_path=pg_catalog,public,pg_temp;
do $patch$
declare
  auth jsonb; x record; p pg_proc%rowtype; before_lf text; after_lf text; definition text;
begin
  if not pg_try_advisory_xact_lock(hashtext('sd-retention-v1'),hashtext('ship-dynamics-main'))
     or not pg_try_advisory_xact_lock_shared(hashtext('record-maintenance-v1'),0) then
    raise exception 'retention-busy-retry-later'; end if;
  auth:=public.read_ship_dynamics_browser_authority_v1('ship-dynamics-main');
  if (auth @> '{"workspace":"ship-dynamics-main","managed":true,"source":"records-v1","pauseState":"resumed","admitted":true}'::jsonb
      and (auth->>'epoch')::bigint>0) is not true then raise exception 'retention-source-not-ready'; end if;
  for x in select * from (values
    ('public.ship_dynamics_record_commit_validated_v1(text,jsonb,jsonb,jsonb,text,text,jsonb)'::regprocedure,'52fb72c2af892623571b8cfecd982f5e','2226e7168b6f8066720b294198889198',
$old$    -- Only share an already published exact match. Keep the independent token.
    if p_workspace_key='ship-dynamics-main' and (select v.orders from public.ship_dynamics_record_versions v
        where v.workspace_key=p_workspace_key and v.revision=workspace.revision and v.root=workspace.root) = orders then
      insert into public.ship_dynamics_record_read_bases values(p_workspace_key,workspace.revision,
        md5(jsonb_build_array(p_workspace_key,workspace.import_token,workspace.revision)::text),'null'::jsonb,'null'::jsonb)
        on conflict(workspace_key,revision) do nothing;
    else
      insert into public.ship_dynamics_record_read_bases values(p_workspace_key,workspace.revision,
        md5(jsonb_build_array(p_workspace_key,workspace.import_token,workspace.revision)::text),workspace.root,orders)
        on conflict(workspace_key,revision) do nothing;
    end if;$old$,
$new$    insert into public.ship_dynamics_record_read_bases values(p_workspace_key,workspace.revision,
      md5(jsonb_build_array(p_workspace_key,workspace.import_token,workspace.revision)::text),workspace.root,orders)
      on conflict(workspace_key,revision) do nothing;$new$)
  ) t(id,prior,expected,old_text,new_text) loop
    select * into strict p from pg_proc where oid=x.id;
    if p.prosecdef is distinct from (p.proname='read_ship_dynamics_record_delta_v1')
       or has_function_privilege('anon',x.id,'execute')<>p.prosecdef
       or has_function_privilege('authenticated',x.id,'execute')<>p.prosecdef
       or exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where a.grantee=0)
       or not exists(select 1 from unnest(p.proconfig) c where replace(c,' ','')=
          case when p.prosecdef then 'search_path=pg_catalog,public,pg_temp' else 'search_path=pg_catalog,public' end)
      then raise exception 'retention-unexpected-permissions:%',x.id; end if;
    before_lf:=replace(p.prosrc,chr(13),'');
    if md5(before_lf)=x.expected then continue; end if;
    after_lf:=replace(before_lf,replace(x.old_text,chr(13),''),replace(x.new_text,chr(13),''));
    if md5(before_lf)<>x.prior or md5(after_lf)<>x.expected then raise exception 'retention-source-drift:%',x.id; end if;
    definition:=pg_get_functiondef(x.id);
    execute replace(definition,p.prosrc,after_lf);
    if not exists(select 1 from pg_proc n where n.oid=x.id and n.prosrc=after_lf and n.proowner=p.proowner
      and n.proacl is not distinct from p.proacl and n.proconfig=p.proconfig and n.prosecdef=p.prosecdef
      and n.provolatile=p.provolatile and n.proargnames=p.proargnames) then raise exception 'retention-postcheck:%',x.id; end if;
  end loop;
end $patch$;
do $$ begin
  if to_regclass('cron.job') is not null then
    if row_security_active('cron.job'::regclass) or exists(select 1 from cron.job where command like '%ship_dynamics_authority_private.record_retention_v1%') then
      raise exception 'retention-stop-job-first'; end if;
  end if;
end $$;
commit;
