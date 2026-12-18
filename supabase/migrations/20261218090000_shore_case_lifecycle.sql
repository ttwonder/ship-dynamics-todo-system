-- Forward only: release 05 (including member reopen handover) and tracking
-- completion-close plus BOTH unrelated-patch fast paths must already be installed.
-- No business rows, new RPCs, grants or changes to read or ship portal scope.
begin;
set local search_path=pg_catalog,public;
set local lock_timeout='5s';
select pg_advisory_xact_lock(hashtext('record-maintenance-v1'),0);

do $upgrade$
declare
 tracking regprocedure:=to_regprocedure('public.ship_dynamics_tracking_validate_v1(text,jsonb,text,jsonb,jsonb)');
 member_save regprocedure:=to_regprocedure('public.save_ship_dynamics_task_member_v1(text,text,text,text,jsonb,jsonb,text,jsonb,jsonb)');
 writer regprocedure:=to_regprocedure('public.apply_ship_dynamics_record_patch_v1(text,text,jsonb,text,text,jsonb,jsonb,jsonb)');
 fn regprocedure; previous pg_proc%rowtype; definition text; body_hash text; before_hash text; after_hash text;
begin
 if tracking is null or member_save is null or writer is null or not exists(
  select from pg_proc where oid=writer
   and strpos(prosrc,'public.ship_dynamics_actor_guard(auth_payload,p_actor_user_id) is distinct from p_actor_guard')>0
   and strpos(prosrc,'public.ship_dynamics_tracking_validate_v1(p_workspace_key,p_operations,p_actor_user_id,p_actor_guard,p_lock_guards)')>0
 ) then raise exception 'shore-case-lifecycle-prerequisite-missing';end if;

 foreach fn in array array[tracking,member_save] loop
  select * into strict previous from pg_proc where oid=fn;
  if fn=tracking then
   before_hash:='a4e8072efb82e2c64d87f8d664eb9f58';after_hash:='de287f3f1ccec818c9f33e3a1e0faaed';
   if previous.prosecdef or previous.provolatile<>'s' or previous.proconfig is distinct from array['search_path=pg_catalog, public']
    or has_function_privilege('anon',fn,'EXECUTE') or has_function_privilege('authenticated',fn,'EXECUTE')
   then raise exception 'shore-case-lifecycle-validator-security-drift';end if;
  else
   before_hash:='7a17332e91d36c8476cb6723c6934871';after_hash:='945cff9b3ff28cf97134421548d00555';
   -- The development fixture is a private invoker. Release 05 exposes only
   -- the original definer RPC. Never convert one security profile to another.
   if previous.provolatile<>'v' or previous.prosecdef is distinct from (select prosecdef from pg_proc where oid=writer)
    or previous.prosecdef is distinct from has_function_privilege('anon',fn,'EXECUTE')
    or previous.prosecdef is distinct from has_function_privilege('authenticated',fn,'EXECUTE')
    or not (previous.proconfig @> array['statement_timeout=8s',case when previous.prosecdef
        then 'search_path=pg_catalog, public, pg_temp' else 'search_path=pg_catalog, public' end])
    or cardinality(previous.proconfig) is distinct from 2
    or exists(select from aclexplode(coalesce(previous.proacl,acldefault('f',previous.proowner))) where grantee=0)
   then raise exception 'shore-case-lifecycle-member-security-drift';end if;
  end if;
  body_hash:=md5(replace(previous.prosrc,E'\r\n',E'\n'));
  if body_hash=after_hash then continue;end if;
  if body_hash is distinct from before_hash then raise exception 'shore-case-lifecycle-predecessor-mismatch: %',fn;end if;

  definition:=replace(pg_get_functiondef(fn),E'\r\n',E'\n');
  if fn=tracking then
   definition:=replace(definition,replace($old$  if p_guard#>>'{actor,role}'<>'owner' and coalesce((p_guard->'effectivePermissions'->>permission_name)::boolean,false) is not true then return 'tracking-permission-denied';end if;
  if not coalesce(p_guard->'visibleVesselIds' ? (n->>'vesselId'),false) then return 'tracking-vessel-denied';end if;$old$,E'\r\n',E'\n'),
    replace($new$  -- SD_SHORE_CASE_LIFECYCLE_V1: only the two ordinary denials can be waived.
  -- The records writer already compared the real actor guard and every expected
  -- body under the publication lock. Never change the guard or its read scope.
  declare
   denied text; ev jsonb; event_op text; action_name text; delta jsonb; wanted jsonb;
   endpoint text; target_id text; prior jsonb; proposed jsonb;
  begin
   if p_guard#>>'{actor,role}'<>'owner' and coalesce((p_guard->'effectivePermissions'->>permission_name)::boolean,false) is not true then
    denied:='tracking-permission-denied';
   elsif not coalesce(p_guard->'visibleVesselIds' ? (n->>'vesselId'),false) then
    denied:='tracking-vessel-denied';
   end if;
   if denied is not null then
    if (permission_name='closeTasks' and p_guard#>>'{actor,role}' in ('owner','admin','operator')
        and p_guard#>'{actor,isActive}'='true'::jsonb and p_guard#>'{actor,id}'=to_jsonb(p_actor) and p_actor<>''
        and b->'id'=op->'entityId' and jsonb_typeof(b->'isClosed')='boolean'
        and jsonb_typeof(n->'isClosed')='boolean' and b->'isClosed'<>n->'isClosed'
        and jsonb_typeof(n->'updatedAt')='string' and btrim(n->>'updatedAt')<>''
        and exists(select 1 from public.ship_dynamics_records v where v.workspace_key=p_workspace
          and v.collection='vessels' and v.entity_id=b->>'vesselId' and v.value->'isActive'='true'::jsonb)) is not true
    then return denied;end if;

    action_name:=case when n->'isClosed'='true'::jsonb then 'close' else 'reopen' end;
    ev:=n->'events'->-1;event_op:=ev->>'operationId';
    if (ev->>'entry' in ('tracking','internal-control','task') and jsonb_typeof(ev->'operationId')='string'
        and length(event_op) between 1 and 200 and btrim(event_op)<>''
        and (ev->>'entry'='tracking' or b->>'linkState'='active')) is not true then return denied;end if;
    if ev is distinct from jsonb_build_object(
       'id',event_op||':'||(b->>'id')||':'||action_name,'operationId',event_op,'entry',ev->>'entry',
       'action',action_name,'byUserId',p_actor,'at',n->>'updatedAt',
       'before',jsonb_build_object('isClosed',b->'isClosed','closedDate',coalesce(b->>'closedDate',''),'closedBy',coalesce(b->>'closedBy','')),
       'after',jsonb_build_object('isClosed',n->'isClosed','closedDate',coalesce(n->>'closedDate',''),'closedBy',coalesce(n->>'closedBy','')))
    then return denied;end if;

    -- Rebuild the entire row, preserving even opaque fields, deletion markers
    -- and any previous engineering outcome on reopen. No delivery/completion.
    delta:=jsonb_build_object('isClosed',n->'isClosed','updatedAt',n->>'updatedAt','updatedBy',p_actor);
    if action_name='close' then
     if jsonb_typeof(n->'closedDate') is distinct from 'string' then return denied;end if;
     delta:=delta||jsonb_build_object('closedDate',n->>'closedDate','closedBy',p_actor);
    end if;
    wanted:=(b-array['closedDate','closedBy'])||delta||jsonb_build_object('events',coalesce(b->'events','[]')||jsonb_build_array(ev));
    if action_name='close' and b->>'kind'='engineering' then
     if coalesce(n->>'closureOutcome','') not in ('completed','cancelled') then return denied;end if;
     wanted:=wanted||jsonb_build_object('closureOutcome',n->>'closureOutcome');
    end if;
    if n is distinct from wanted then return denied;end if;

    -- A linked exception needs the same event and nothing else at each existing
    -- endpoint. The only allowed rebind is the existing handover projection.
    if b->>'linkState'='active' then
     target_id:=b->>'linkedCaseId';
     foreach endpoint in array array['internalControlCases','tasks'] loop
      select o->'expected',o->'value' into prior,proposed from jsonb_array_elements(p_ops) o
       where o->>'kind'='entity' and o->>'collection'=endpoint and o->>'entityId'=target_id;
      if prior->>'id' is distinct from target_id or prior->'isClosed' is distinct from b->'isClosed'
       or (action_name='reopen' and prior->'closedDate' is distinct from b->'closedDate') then return denied;end if;
      wanted:=(prior-array['closedDate','closedBy'])||delta||jsonb_build_object('trackingLifecycle',
       coalesce(prior->'trackingLifecycle','[]')||jsonb_build_array(ev));
      if action_name='reopen' and prior->'vesselResponsibilities' is distinct from proposed->'vesselResponsibilities' then
       if jsonb_typeof(prior->'vesselResponsibilities') is distinct from 'array' then return denied;end if;
       wanted:=wanted||jsonb_build_object('vesselResponsibilities',public.ship_dynamics_reopened_responsibilities_v1(p_workspace,endpoint,prior,proposed));
      end if;
      if proposed is distinct from wanted then return denied;end if;
      if endpoint='internalControlCases' then
       target_id:=nullif(prior->>'linkedTaskId','');
       if target_id is null then
        if ev->>'entry'='task' then return denied;end if;
        exit;
       end if;
      end if;
     end loop;
    end if;
   end if;
  end;$new$,E'\r\n',E'\n'));
  else
   definition:=replace(definition,'shared boolean;changed boolean;','shared boolean;changed boolean; shore_transition boolean;');
   definition:=replace(definition,$old$ if changed and not(role='owner' or coalesce((perms->>'closeTasks')$old$,
    replace($new$ -- SD_SHORE_MEMBER_LIFECYCLE_V1: read scope, live guard, edit authority,
 -- graph/CAS and fenced leases have already passed. Do not confer meeting edits.
 shore_transition:=(changed and role in ('owner','admin','operator') and actor->'isActive'='true'::jsonb
   and actor->'id'=to_jsonb(p_actor_user_id) and p_actor_user_id<>'' and jsonb_typeof(old->'isClosed')='boolean') is true;
 if changed and not shore_transition and not(role='owner' or coalesce((perms->>'closeTasks')$new$,E'\r\n',E'\n'));
   definition:=replace(definition,$old$  if not(role='owner' or (coalesce((perms->>'manageMeetings')$old$,$new$  if not shore_transition and not(role='owner' or (coalesce((perms->>'manageMeetings')$new$);
  end if;
  execute definition;
  if not exists(select from pg_proc p where p.oid=fn and p.proowner=previous.proowner
    and p.proacl is not distinct from previous.proacl and p.prosecdef=previous.prosecdef
    and p.proconfig is not distinct from previous.proconfig and p.provolatile=previous.provolatile
    and md5(replace(p.prosrc,E'\r\n',E'\n'))=after_hash)
  then raise exception 'shore-case-lifecycle-install-mismatch: %',fn;end if;
 end loop;
end $upgrade$;
commit;
