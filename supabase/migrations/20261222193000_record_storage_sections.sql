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
      and not p.prosecdef and p.provolatile = 's'
      and md5(replace(p.prosrc,chr(13),'')) in ('9627f1a81e7e501b14c953d42b3f5010','af7b4b420a644d2253169c9ea578b480')
      and not has_function_privilege('anon',p.oid,'execute') and not has_function_privilege('authenticated',p.oid,'execute')
  ) or not exists (
    select 1 from pg_proc p
    where oid = to_regprocedure('public.ship_dynamics_record_hydrate_v1(text,text,text,jsonb,jsonb,integer)')
      and p.provolatile = 's' and md5(replace(p.prosrc,chr(13),'')) = 'f8e0cb005adb170eb6b2d12c313828ce'
  ) or exists (
    select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace
      and p.proname = 'get_ship_dynamics_record_storage_stats_part_v1'
      and (p.oid is distinct from to_regprocedure('public.get_ship_dynamics_record_storage_stats_part_v1(text,text,text)')
        or md5(replace(p.prosrc,chr(13),'')) <> '76e99668590313e38b617f98a1ad9dcd' or p.proowner <> current_user::regrole
        or not p.prosecdef or p.provolatile <> 's'
        or not has_function_privilege('anon',p.oid,'execute') or not has_function_privilege('authenticated',p.oid,'execute'))
  ) then
    raise exception 'unexpected storage statistics predecessor or role; stopped without updates';
  end if;
end;
$guard$;

-- Sum each body only once per interval where the hydrated content is constant.
-- Keep the historical metric (root + orders + each hydrated JSONB), not the
-- size of a concatenated payload or of the compressed child rows.
create or replace function public.ship_dynamics_record_version_sizes_v1(p_workspace_key text)
returns table(revision integer, saved_at timestamptz, logical_bytes bigint)
language sql stable security invoker set search_path = pg_catalog, public as $$
  with bodies(collection, entity_id, value, meta, lo, hi) as (
    select collection, entity_id, value, task_progress_meta, revision, null::integer
    from public.ship_dynamics_records where workspace_key = p_workspace_key
    union all
    select collection, entity_id, value, task_progress_meta, valid_from_revision, valid_to_revision
    from public.ship_dynamics_record_history where workspace_key = p_workspace_key
  ), measured as materialized (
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

-- Same caller check as the published full RPC. Each path returns ONLY the
-- requested projection: a missing section is not a zero-byte measurement.
create or replace function public.get_ship_dynamics_record_storage_stats_part_v1(
  p_workspace_key text, p_actor_user_id text, p_section text
) returns jsonb language plpgsql stable security definer
set search_path = pg_catalog, public, pg_temp as $$
declare
  result jsonb;
  current_row public.ship_dynamics_record_workspaces%rowtype;
  current_payload jsonb;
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

    select coalesce(sum(pg_total_relation_size(c.oid)), 0)::bigint
    into app_database_physical_bytes
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind in ('r', 'p', 'm')
      and (
        c.relname like 'ship\_dynamics\_%' escape '\'
        or c.relname like 'sd\_%' escape '\'
      );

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
      'databaseTotalBytes',database_total_bytes,'appDatabasePhysicalBytes',app_database_physical_bytes,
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
    current_payload := public.read_ship_dynamics_records_v1(p_workspace_key) -> 'payload';
    current_state_bytes := pg_column_size(current_payload);
    select coalesce(jsonb_agg(jsonb_build_object(
      'key', definition.collection_key,
      'label', definition.collection_label,
      'itemCount', case
        when jsonb_typeof(current_payload -> definition.collection_key) = 'array'
          then jsonb_array_length(current_payload -> definition.collection_key)
        when current_payload -> definition.collection_key is not null then 1
        else 0
      end,
      'logicalBytes', coalesce(pg_column_size(current_payload -> definition.collection_key), 0)::bigint
    ) order by definition.ordinal), '[]'::jsonb)
    into collection_rows
    from (values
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
    ) definition(collection_key, collection_label, ordinal);

    with current_items(collection_key, collection_label, ordinal, item) as (
      select 'users', '人員帳號', 2, value from jsonb_array_elements(case when jsonb_typeof(current_payload -> 'users') = 'array' then current_payload -> 'users' else '[]'::jsonb end)
      union all
      select 'vessels', '船舶資料', 3, value from jsonb_array_elements(case when jsonb_typeof(current_payload -> 'vessels') = 'array' then current_payload -> 'vessels' else '[]'::jsonb end)
      union all
      select 'tasks', '待辦要事', 4, value from jsonb_array_elements(case when jsonb_typeof(current_payload -> 'tasks') = 'array' then current_payload -> 'tasks' else '[]'::jsonb end)
      union all
      select 'internalControlCases', '內控異常', 5, value from jsonb_array_elements(case when jsonb_typeof(current_payload -> 'internalControlCases') = 'array' then current_payload -> 'internalControlCases' else '[]'::jsonb end)
      union all
      select 'meetings', '臨會／專題', 6, value from jsonb_array_elements(case when jsonb_typeof(current_payload -> 'meetings') = 'array' then current_payload -> 'meetings' else '[]'::jsonb end)
      union all
      select 'agendaReports', '報告歷史', 7, value from jsonb_array_elements(case when jsonb_typeof(current_payload -> 'agendaReports') = 'array' then current_payload -> 'agendaReports' else '[]'::jsonb end)
      union all
      select 'taskDismissals', '個人移除狀態', 8, value from jsonb_array_elements(case when jsonb_typeof(current_payload -> 'taskDismissals') = 'array' then current_payload -> 'taskDismissals' else '[]'::jsonb end)
      union all
      select 'auditLogs', '操作紀錄', 9, value from jsonb_array_elements(case when jsonb_typeof(current_payload -> 'auditLogs') = 'array' then current_payload -> 'auditLogs' else '[]'::jsonb end)
      union all
      select 'notifications', '通知', 10, value from jsonb_array_elements(case when jsonb_typeof(current_payload -> 'notifications') = 'array' then current_payload -> 'notifications' else '[]'::jsonb end)
    ), labeled as (
      select
        collection_key,
        collection_label,
        ordinal,
        coalesce(item ->> 'id', '') as item_id,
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
        end), ''), item ->> 'id', '未命名資料'), 120) as item_label,
        pg_column_size(item)::bigint as logical_bytes
      from current_items
    )
    select coalesce(jsonb_agg(jsonb_build_object(
      'collectionKey', collection_key,
      'collectionLabel', collection_label,
      'id', item_id,
      'label', item_label,
      'logicalBytes', logical_bytes
    ) order by ordinal, logical_bytes desc, item_id), '[]'::jsonb)
    into item_rows_json
    from labeled
    where item_id <> '';
    return result || jsonb_build_object('currentStateBytes',current_state_bytes,
      'collections',collection_rows,'items',item_rows_json);
  end if;
  return jsonb_build_object('ok',false,'error','INVALID_SECTION');
end;
$$;

-- Only the same browser roles as the existing stats RPC; no table/helper grants.
revoke all on function public.get_ship_dynamics_record_storage_stats_part_v1(text,text,text) from public;
grant execute on function public.get_ship_dynamics_record_storage_stats_part_v1(text,text,text) to anon, authenticated;
notify pgrst, 'reload schema';
commit;
