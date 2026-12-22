-- Forward only on the verified records-v1 workspace. Atomic, no historical rewrites,
-- deletes or scheduling at install time. Preserve the exact existing RPCs and grants.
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
  if exists(select 1 from (values ('ship_dynamics_authority_private.record_retention_fence_v1()','e67e7a9e1b9897bcda50d5af39be9cdf'),
       ('ship_dynamics_authority_private.record_retention_v1(bigint,boolean)','92b19f874e447ee456f57eeee8bb4ce5')) z(sig,h)
     join pg_proc r on r.oid=to_regprocedure(z.sig) where md5(replace(r.prosrc,chr(13),''))<>z.h
       or r.prosecdef or r.proowner<>current_user::regrole) then raise exception 'retention-worker-drift'; end if;
  if not exists(select 1 from pg_trigger where tgrelid='public.ship_dynamics_record_versions'::regclass
     and tgname='sd_business_pause_row_v1' and tgenabled in ('O','A')) then raise exception 'retention-guard-missing'; end if;
  for x in select * from (values
    ('public.read_ship_dynamics_record_delta_v1(text,integer,text)'::regprocedure,'c4b2f438fc4e7b6534bca034fd0b3c44','eb489845fe72997bef52cedf99a14f65',
$old$  if b.revision is null then$old$,
$new$  -- Compact bases have an exact token and use the immutable same-workspace version.
  -- If Owner has since pruned it, use the existing complete snapshot, never a partial delta.
  if b.revision is not null and b.orders='null'::jsonb and b.root='null'::jsonb then
    select v.root,v.orders into b.root,b.orders from public.ship_dynamics_record_versions v
      where v.workspace_key=p_workspace_key and v.revision=p_base_revision;
    if not found then b.revision:=null; end if;
  end if;
  if b.revision is null then$new$),
    ('public.ship_dynamics_record_commit_validated_v1(text,jsonb,jsonb,jsonb,text,text,jsonb)'::regprocedure,'2226e7168b6f8066720b294198889198','52fb72c2af892623571b8cfecd982f5e',
$old$    insert into public.ship_dynamics_record_read_bases values(p_workspace_key,workspace.revision,
      md5(jsonb_build_array(p_workspace_key,workspace.import_token,workspace.revision)::text),workspace.root,orders)
      on conflict(workspace_key,revision) do nothing;$old$,
$new$    -- Only share an already published exact match. Keep the independent token.
    if p_workspace_key='ship-dynamics-main' and (select v.orders from public.ship_dynamics_record_versions v
        where v.workspace_key=p_workspace_key and v.revision=workspace.revision and v.root=workspace.root) = orders then
      insert into public.ship_dynamics_record_read_bases values(p_workspace_key,workspace.revision,
        md5(jsonb_build_array(p_workspace_key,workspace.import_token,workspace.revision)::text),'null'::jsonb,'null'::jsonb)
        on conflict(workspace_key,revision) do nothing;
    else
      insert into public.ship_dynamics_record_read_bases values(p_workspace_key,workspace.revision,
        md5(jsonb_build_array(p_workspace_key,workspace.import_token,workspace.revision)::text),workspace.root,orders)
        on conflict(workspace_key,revision) do nothing;
    end if;$new$)
  ) t(id,prior,expected,old_text,new_text) loop
    select * into strict p from pg_proc where oid=x.id;
    if p.proowner<>current_user::regrole or p.prosecdef is distinct from (p.proname='read_ship_dynamics_record_delta_v1')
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

-- This is an EXCLUSIVE upper bound. A revision may have been the live head
-- long after its creation. Keep the last point before the window as well.
-- Even an orphan base must precede a proven old checkpoint; never age it by ID alone.
create or replace function ship_dynamics_authority_private.record_retention_fence_v1()
returns integer language sql stable security invoker set search_path=pg_catalog as $fn$
  with points as (
    select v.revision, v.updated_at, w.revision head
    from public.ship_dynamics_record_versions v
    join public.ship_dynamics_record_workspaces w using(workspace_key)
    where v.workspace_key='ship-dynamics-main'
  ), bounds as (
    select min(revision) filter(where not isfinite(updated_at) or updated_at>=statement_timestamp()-interval '72 hours') recent,
      max(head) head, max(revision) newest, bool_or(revision=head) valid
    from points
  )
  select max(p.revision) from points p cross join bounds b
  where b.valid and b.newest=b.head and (b.recent is null or p.revision<b.recent)
$fn$;
revoke all on function ship_dynamics_authority_private.record_retention_fence_v1() from public,anon,authenticated,service_role;

-- A single independent transaction per tick, fixed workspace, no active writer waits.
-- Only disposable bases + old restore points. No row bodies, task children, receipts or report tables.
create or replace function ship_dynamics_authority_private.record_retention_v1(p_epoch bigint,p_apply boolean default false)
returns jsonb language plpgsql volatile security invoker set search_path=pg_catalog set lock_timeout='100ms' as $fn$
declare
  k constant text:='ship-dynamics-main'; auth jsonb; edge integer; head integer;
  versions integer[]; bases integer[]; affected int; result jsonb;
begin
  if current_setting('transaction_isolation')<>'read committed' then raise exception 'retention-requires-read-committed'; end if;
  if not pg_try_advisory_xact_lock(hashtext('sd-retention-v1'),hashtext(k))
     or not pg_try_advisory_xact_lock_shared(hashtext('record-maintenance-v1'),0)
     or not pg_try_advisory_xact_lock_shared(hashtext('record-writer-v1'),hashtext(k))
     or exists(select 1 from pg_locks where locktype='advisory' and database=(select oid from pg_database where datname=current_database())
       and classid=hashtext('record-writer-v1')::oid and objid=hashtext(k)::oid and objsubid=2 and pid<>pg_backend_pid())
  then return jsonb_build_object('state','busy'); end if;
  auth:=public.read_ship_dynamics_browser_authority_v1(k);
  if (p_epoch>0 and auth @> jsonb_build_object('workspace',k,'managed',true,'admitted',true,
    'source','records-v1','pauseState','resumed','epoch',p_epoch)) is not true
    then return jsonb_build_object('state','inactive'); end if;
  perform ship_dynamics_authority_private.assert_source_v1(k,'records-v1');
  select w.revision into strict head from public.ship_dynamics_record_workspaces w where workspace_key=k;
  edge:=ship_dynamics_authority_private.record_retention_fence_v1();
  if edge>head then return jsonb_build_object('state','changed'); end if;
  versions:=array(select revision from public.ship_dynamics_record_versions where workspace_key=k and revision<edge order by revision limit 25);
  bases:=array(select revision from public.ship_dynamics_record_read_bases where workspace_key=k and revision<edge order by revision limit 25);
  result:=jsonb_build_object('state',case when p_apply then 'applied' else 'preview' end,'head',head,'keepFrom',edge,
    'versions',cardinality(versions),'bases',cardinality(bases));
  if p_apply is not true then return result; end if;
  if cardinality(bases)>0 then
    delete from public.ship_dynamics_record_read_bases where workspace_key=k and revision=any(bases) and revision<head;
    get diagnostics affected=row_count;
    if affected<>cardinality(bases) then raise exception 'retention-bases-changed'; end if;
  end if;
  if cardinality(versions)>0 then
    delete from public.ship_dynamics_record_versions where workspace_key=k and revision=any(versions) and revision<head;
    get diagnostics affected=row_count;
    if affected<>cardinality(versions) then raise exception 'retention-versions-changed'; end if;
  end if;
  return result;
end $fn$;
revoke all on function ship_dynamics_authority_private.record_retention_v1(bigint,boolean) from public,anon,authenticated,service_role;
commit;
