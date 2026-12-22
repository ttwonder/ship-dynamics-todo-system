begin;
-- Record-mode statistics only. Existing clients and prune RPC keep their signatures.
set local lock_timeout = '3s';
set local search_path = pg_catalog, public, pg_temp;

do $guard$
begin
  if not exists (
    select 1 from pg_proc p
    where oid = to_regprocedure('public.get_ship_dynamics_record_storage_stats_v1(text,text)')
      and p.prosecdef and p.provolatile = 's' and p.proowner = current_user::regrole
      and md5(replace(p.prosrc,chr(13),'')) = '5d32efd917a546963cb44e4d09c25716'
      and has_function_privilege('anon',p.oid,'execute') and has_function_privilege('authenticated',p.oid,'execute')
  ) or not exists (
    select 1 from pg_proc p
    where oid = to_regprocedure('public.ship_dynamics_record_version_sizes_v1(text)')
      and p.proowner=current_user::regrole and not p.prosecdef and p.provolatile = 's'
      and md5(replace(p.prosrc,chr(13),'')) in ('af7b4b420a644d2253169c9ea578b480','04e603badaf4572220df924bdbb3fc9f')
      and not has_function_privilege('anon',p.oid,'execute') and not has_function_privilege('authenticated',p.oid,'execute')
  ) or not exists (
    select 1 from pg_proc p
    where oid = to_regprocedure('public.ship_dynamics_record_hydrate_v1(text,text,text,jsonb,jsonb,integer)')
      and p.provolatile = 's' and md5(replace(p.prosrc,chr(13),'')) = 'f8e0cb005adb170eb6b2d12c313828ce'
  ) or to_regprocedure('public.get_ship_dynamics_record_storage_stats_part_v1(text,text,text)') is null
    or exists (
    select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace
      and p.proname = 'get_ship_dynamics_record_storage_stats_part_v1'
      and (p.oid is distinct from to_regprocedure('public.get_ship_dynamics_record_storage_stats_part_v1(text,text,text)')
        or md5(replace(p.prosrc,chr(13),'')) not in ('76e99668590313e38b617f98a1ad9dcd','d2707738094e74bdbd6bbf3996420846') or p.proowner <> current_user::regrole
        or p.proargnames is distinct from array['p_workspace_key','p_actor_user_id','p_section']
        or exists (select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where a.grantee=0 and a.privilege_type='EXECUTE')
        or not p.prosecdef or p.provolatile <> 's'
        or not has_function_privilege('anon',p.oid,'execute') or not has_function_privilege('authenticated',p.oid,'execute'))
  ) then
    raise exception 'unexpected storage statistics predecessor or role; stopped without updates';
  end if;
end;
$guard$;

create or replace function public.ship_dynamics_record_version_sizes_v1(p_workspace_key text)
returns table(revision integer, saved_at timestamptz, logical_bytes bigint)
language sql stable security invoker set search_path = pg_catalog, public as $$
  with bodies(collection, entity_id, value, meta, lo, hi) as (
    select collection, entity_id, value, task_progress_meta, revision, null::integer
    from public.ship_dynamics_records where workspace_key = p_workspace_key and task_progress_meta is not null
    union all
    select collection, entity_id, value, task_progress_meta, valid_from_revision, valid_to_revision
    from public.ship_dynamics_record_history where workspace_key = p_workspace_key and task_progress_meta is not null
  ), measured as materialized (
    -- Null metadata is exactly the identity branch in the guarded hydrator.
    -- Measure the original datum (including short / TOAST representation). No
    -- child cuts, per-body root lookup or PL/pgSQL call on this hot path.
    select revision as lo, null::integer as hi, pg_column_size(value)::bigint as bytes
    from public.ship_dynamics_records where workspace_key=p_workspace_key and task_progress_meta is null
    union all
    select valid_from_revision, valid_to_revision, pg_column_size(value)::bigint
    from public.ship_dynamics_record_history where workspace_key=p_workspace_key and task_progress_meta is null
    union all
    select span.lo, span.hi, pg_column_size(public.ship_dynamics_record_hydrate_v1(
      p_workspace_key, b.collection, b.entity_id, b.value, b.meta, first_root.revision
    ))::bigint as bytes
    from bodies b
    cross join lateral (
      -- Task progress can change without a different parent body. Include both
      -- ends of archived child intervals, even if an entry was later removed.
      select cut as lo, lead(cut, 1, b.hi) over (order by cut) as hi
      from (
        select b.lo as cut
        union
        select p.revision from public.ship_dynamics_record_task_progress p
        where b.meta ->> 'kind' = 'array' and p.workspace_key = p_workspace_key
          and p.task_id = b.entity_id and p.revision > b.lo and (b.hi is null or p.revision < b.hi)
        union
        select edge.rev from public.ship_dynamics_record_task_progress_history h
        cross join lateral (values (h.valid_from_revision), (h.valid_to_revision)) edge(rev)
        where b.meta ->> 'kind' = 'array' and h.workspace_key = p_workspace_key
          and h.task_id = b.entity_id and edge.rev > b.lo and (b.hi is null or edge.rev < b.hi)
      ) cuts
    ) span
    cross join lateral (
      select v.revision from public.ship_dynamics_record_versions v
      where v.workspace_key = p_workspace_key and v.revision >= span.lo
      order by v.revision limit 1
    ) first_root
    -- No reconstruction or validation for intervals with no retained roots.
    where span.hi is null or first_root.revision < span.hi
  ), changes as (
    select lo as rev, bytes as delta from measured
    union all select hi, -bytes from measured where hi is not null
    union all select revision, 0::bigint from public.ship_dynamics_record_versions where workspace_key = p_workspace_key
  ), running as (
    select rev, sum(sum(delta)) over (order by rev) as bytes from changes group by rev
  )
  select v.revision, v.updated_at, (pg_column_size(v.root)::bigint + pg_column_size(v.orders) + r.bytes)::bigint
  from public.ship_dynamics_record_versions v join running r on r.rev = v.revision
  where v.workspace_key = p_workspace_key
$$;

create or replace function public.get_ship_dynamics_record_storage_stats_part_v1(
  p_workspace_key text, p_actor_user_id text, p_section text
) returns jsonb language plpgsql stable security definer
set search_path = pg_catalog, public, pg_temp as $$
declare
  result jsonb;
  current_row public.ship_dynamics_record_workspaces%rowtype;
  physical_groups jsonb;
  actor_role text;
  database_total_bytes bigint := 0;
  app_database_physical_bytes bigint := 0;
  storage_object_bytes bigint := 0;
  storage_object_count bigint := 0;
  current_state_bytes bigint := 0;
  revision_history_bytes bigint := 0;
  revision_history_count bigint := 0;
  revision_rows jsonb := '[]'::jsonb;
  collection_rows jsonb := '[]'::jsonb;
  item_rows_json jsonb := '[]'::jsonb;
begin
  select * into current_row
  from public.ship_dynamics_record_workspaces
  where workspace_key = p_workspace_key;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'WORKSPACE_NOT_FOUND');
  end if;

  select r.value ->> 'role' into actor_role
  from public.ship_dynamics_records r
  where r.workspace_key=p_workspace_key and r.collection='users' and r.entity_id=p_actor_user_id
    and r.value -> 'isActive' = 'true'::jsonb;
  if actor_role is null or actor_role not in ('owner', 'admin') then
    return jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
  end if;
  result := jsonb_build_object('ok',true,'section',p_section,'currentRevision',current_row.revision,
    'generatedAt',clock_timestamp());
  if p_section = 'overview' then
    select pg_database_size(current_database())::bigint
    into database_total_bytes;

    -- Group the exact same relations as the app total, including indexes
    -- and TOAST. No row data, relation names or per-workspace claims.
    with categories as (
      select case
        when c.relname='ship_dynamics_record_versions' then 'versions'
        when c.relname='ship_dynamics_record_read_bases' then 'bases'
        when c.relname in ('ship_dynamics_record_history','ship_dynamics_record_task_progress_history') then 'archive'
        when c.relname in ('ship_dynamics_records','ship_dynamics_record_collections','ship_dynamics_record_workspaces','ship_dynamics_record_task_progress') then 'current'
        when c.relname in ('ship_dynamics_record_receipts','ship_dynamics_record_prune_operations') then 'receipts'
        when c.relname in ('ship_dynamics_app_state','ship_dynamics_app_revisions') then 'legacy'
        when c.relname like 'sd\_itinerary\_%' escape '\' then 'itinerary'
        else 'other' end as category, sum(pg_total_relation_size(c.oid))::bigint as bytes
      from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relkind in ('r','p','m')
        and (c.relname like 'ship\_dynamics\_%' escape '\' or c.relname like 'sd\_%' escape '\')
      group by 1
    )
    select coalesce(sum(bytes),0)::bigint,
      coalesce(jsonb_agg(jsonb_build_object('key',category,'bytes',bytes) order by bytes desc,category),'[]'::jsonb)
    into app_database_physical_bytes, physical_groups from categories;

    if to_regclass('storage.objects') is not null then
      execute $storage$
        select
          count(*)::bigint,
          coalesce(sum(
            case
              when coalesce(metadata ->> 'size', '') ~ '^[0-9]+$'
                then (metadata ->> 'size')::bigint
              else 0
            end
          ), 0)::bigint
        from storage.objects
      $storage$
      into storage_object_count, storage_object_bytes;
    end if;
    return result || jsonb_build_object(
      'physicalGroups',physical_groups,'databaseTotalBytes',database_total_bytes,'appDatabasePhysicalBytes',app_database_physical_bytes,
      'storageObjectBytes',storage_object_bytes,'storageObjectCount',storage_object_count,
      'staticSiteHost','GitHub Pages','staticSiteInSupabase',false);
  elsif p_section = 'history' then
    select coalesce(sum(r.logical_bytes),0)::bigint, count(*)::bigint,
      coalesce(jsonb_agg(jsonb_build_object(
        'revision',r.revision,'savedAt',r.saved_at,
        'savedBy',case when r.revision=current_row.revision then current_row.updated_by else '未記錄' end,
        'logicalBytes',r.logical_bytes,'current',r.revision=current_row.revision
      ) order by r.revision desc),'[]'::jsonb)
    into revision_history_bytes, revision_history_count, revision_rows
    from public.ship_dynamics_record_version_sizes_v1(p_workspace_key) r;
    return result || jsonb_build_object('revisionHistoryBytes',revision_history_bytes,
      'revisionHistoryCount',revision_history_count,'revisions',revision_rows);
  elsif p_section = 'items' then
    -- Only materialize small projections. An object concatenated with the
    -- empty object gives its expanded JSONB size (not its TOAST pointer or
    -- short header), matching extraction from the old full payload.
    with definitions(collection_key,collection_label,ordinal) as (values
      ('settings', '系統設定', 1),
      ('users', '人員帳號', 2),
      ('vessels', '船舶資料', 3),
      ('tasks', '待辦要事', 4),
      ('internalControlCases', '內控異常', 5),
      ('meetings', '臨會／專題', 6),
      ('agendaReports', '報告歷史', 7),
      ('taskDismissals', '個人移除狀態', 8),
      ('auditLogs', '操作紀錄', 9),
      ('notifications', '通知', 10)
    ), source_rows as (
      select c.collection as collection_key, requested.ordinal as position,
        r.entity_id as item_id, r.value as item,
        pg_column_size(case when r.task_progress_meta is null then r.value || '{}'::jsonb
          else public.ship_dynamics_record_hydrate_v1(r.workspace_key,r.collection,r.entity_id,
            r.value,r.task_progress_meta,r.revision) || '{}'::jsonb end)::bigint as logical_bytes
      from public.ship_dynamics_record_collections c
      cross join lateral jsonb_array_elements_text(c.ids) with ordinality requested(id,ordinal)
      join public.ship_dynamics_records r on r.workspace_key=c.workspace_key
        and r.collection=c.collection and r.entity_id=requested.id
      where c.workspace_key=p_workspace_key
    ), measured as materialized (
      select collection_key, position, item_id, logical_bytes,
        -- jsonb_array_elements in the released report packs a short varlena
        -- header (1 rather than 4 bytes if the packed size fits in 127).
        -- Only the standalone row metric is packed, not its array or root.
        case when logical_bytes-3<=127 then logical_bytes-3 else logical_bytes end as row_bytes,
        left(coalesce(nullif(btrim(case collection_key
          when 'users' then coalesce(item ->> 'name', item ->> 'username')
          when 'vessels' then coalesce(item ->> 'shortName', item ->> 'name', item ->> 'fullName')
          when 'tasks' then item ->> 'description'
          when 'internalControlCases' then item ->> 'description'
          when 'meetings' then item ->> 'subject'
          when 'agendaReports' then item ->> 'title'
          when 'taskDismissals' then concat(item ->> 'itemKind', '｜', item ->> 'itemId')
          when 'auditLogs' then coalesce(item ->> 'action', item ->> 'detail')
          when 'notifications' then coalesce(item ->> 'title', item ->> 'message')
          else null
        end), ''), item_id, '未命名資料'), 120) as item_label,
        -- JSONB containers align to four bytes. Retain only the length
        -- modulo four so PostgreSQL itself computes all array, root and
        -- trailing alignment. Each removed length is a multiple of four.
        jsonb_build_object('',repeat('x',(logical_bytes%4)::integer)) as stub
      from source_rows
    ), shapes as (
      select c.collection, coalesce(jsonb_agg(m.stub order by m.position)
        filter (where m.item_id is not null),'[]'::jsonb) as shape,
        coalesce(sum(m.logical_bytes-pg_column_size(m.stub || '{}'::jsonb)),0)::bigint as extra
      from public.ship_dynamics_record_collections c left join measured m on m.collection_key=c.collection
      where c.workspace_key=p_workspace_key group by c.collection
    ), envelope as (
      select current_row.root || coalesce(jsonb_object_agg(collection,shape),'{}'::jsonb) as payload,
        coalesce(sum(extra),0)::bigint as extra from shapes
    )
    select pg_column_size(e.payload)::bigint+e.extra,
      (select jsonb_agg(jsonb_build_object('key',d.collection_key,'label',d.collection_label,
        'itemCount',case when jsonb_typeof(e.payload->d.collection_key)='array' then jsonb_array_length(e.payload->d.collection_key)
          when e.payload ? d.collection_key then 1 else 0 end,
        'logicalBytes',coalesce(pg_column_size(e.payload->d.collection_key),0)::bigint+coalesce(s.extra,0)
      ) order by d.ordinal) from definitions d left join shapes s on s.collection=d.collection_key),
      (select coalesce(jsonb_agg(jsonb_build_object('collectionKey',d.collection_key,'collectionLabel',d.collection_label,
        'id',m.item_id,'label',m.item_label,'logicalBytes',m.row_bytes
      ) order by d.ordinal,m.row_bytes desc,m.item_id),'[]'::jsonb)
       from measured m join definitions d using(collection_key))
    into current_state_bytes,collection_rows,item_rows_json from envelope e;
    return result || jsonb_build_object('currentStateBytes',current_state_bytes,
      'collections',collection_rows,'items',item_rows_json);
  end if;
  return jsonb_build_object('ok',false,'error','INVALID_SECTION');
end;
$$;

-- Both existing signatures and their ACLs are preserved. No change to grants or data.
commit;
