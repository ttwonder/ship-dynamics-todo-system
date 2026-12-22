-- Proposed read-only main-site report. Install separately from the frontend.
-- Same records actor and browser callers as vessel history. No table access grants,
-- alternative plans, author data, notes, scheduler changes or business-data writes.
begin;
create function public.sd_itinerary_record_port_calls_v1(
  p_workspace_key text, p_actor_user_id text, p_vessel_id text default null, p_ranges jsonb default null
) returns jsonb language plpgsql stable security definer
set search_path = pg_catalog, public, pg_temp
as $calls$
declare
  v_actor jsonb := public.sd_itinerary_record_actor_v1(p_workspace_key,p_actor_user_id);
  v_workspace uuid := nullif(v_actor->>'workspaceId','')::uuid;
  v_result jsonb;
begin
  if v_workspace is null or coalesce(v_actor->>'role','') not in ('owner','admin','operator','vessel') then
    return jsonb_build_object('ok',false,'error','FORBIDDEN');
  end if;
  if p_ranges is null then
    -- Count saved versions (not the maximum revision). Legacy imports can have gaps.
    with heads as (
      select h.vessel_id,h.revision from public.sd_itinerary_history h
      where h.workspace_id=v_workspace and (p_vessel_id is null or h.vessel_id=p_vessel_id)
      union all
      select d.vessel_id,d.revision from public.sd_itinerary_documents d
      where d.workspace_id=v_workspace and d.revision>0 and (p_vessel_id is null or d.vessel_id=p_vessel_id)
        and not exists (select 1 from public.sd_itinerary_history h where h.workspace_id=v_workspace
          and h.vessel_id=d.vessel_id and h.revision=d.revision)
    ), totals as (
      select vessel_id,max(revision) as latest,count(*) as n from heads group by vessel_id
    )
    select jsonb_agg(jsonb_build_object('id',t.vessel_id,'name',coalesce(nullif(v.full_name,''),v.name),
      'latest',t.latest,'count',t.n) order by t.vessel_id) into v_result
    from totals t left join public.sd_vessels v on v.workspace_id=v_workspace and v.id=t.vessel_id;
    return jsonb_build_object('ok',true,'heads',coalesce(v_result,'[]'::jsonb));
  end if;
  if jsonb_typeof(p_ranges)<>'array' or jsonb_array_length(p_ranges) not between 1 and 100 then
    return jsonb_build_object('ok',false,'error','INVALID_PAYLOAD');
  end if;
  -- The client pins each upper revision from the manifest. Concurrent new saves
  -- belong to the next refresh, never to the tail of an in-flight query.
  with bounds as (
    select distinct id,lo,hi from jsonb_to_recordset(p_ranges) as r(id text,lo bigint,hi bigint)
    where lo>=0 and hi>lo and (p_vessel_id is null or id=p_vessel_id)
  ), sources as (
    select h.vessel_id,h.revision,h.created_at,h.rows_payload from bounds b
    join public.sd_itinerary_history h on h.workspace_id=v_workspace and h.vessel_id=b.id
      and h.revision>b.lo and h.revision<=b.hi
    union all
    select d.vessel_id,d.revision,d.updated_at,d.rows_payload from bounds b
    join public.sd_itinerary_documents d on d.workspace_id=v_workspace and d.vessel_id=b.id
      and d.revision>b.lo and d.revision<=b.hi
    where not exists (select 1 from public.sd_itinerary_history h where h.workspace_id=v_workspace
      and h.vessel_id=d.vessel_id and h.revision=d.revision)
  ), page as materialized (
    select * from sources order by vessel_id,revision limit 128
  )
  select jsonb_agg(jsonb_build_object('id',p.vessel_id,'revision',p.revision,'at',p.created_at,
    'rows',coalesce((
      select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'token',leg->>'rowId','port',leg->>'portDockName','portZone',leg->>'portTimeZone','voy',leg->>'voyageNumber',
        'eta',leg->>'etaUtc','etb',leg->>'etbUtc','etd',leg->>'etdUtc',
        'etaZone',leg->>'etaTimeZone','etbZone',leg->>'etbTimeZone','etdZone',leg->>'etdTimeZone',
        'purpose',leg->>'operation','cargo',leg->>'cargoQuantityText','planMt',leg->'operationQuantityMt',
        'draftIn',leg->>'arrivalDraftText','draftOut',leg->>'departureDraftText',
        'prev',leg->>'previousPortName','position',leg#>>'{currentVesselState,location}',
        'navigation',leg#>>'{currentVesselState,navigationStatus}','loadState',leg#>>'{currentVesselState,loadStatus}',
        'status',leg#>'{currentVesselState,statusList}'
      )) order by rank_key,ordinal)
      from (
        select leg,ordinal,case when leg->>'sortOrder' ~ '^[0-9]{1,9}$' then (leg->>'sortOrder')::int end as rank_key
        from jsonb_array_elements(p.rows_payload) with ordinality as l(leg,ordinal)
        order by rank_key,ordinal limit 2
      ) ranked
    ),'[]'::jsonb)) order by p.vessel_id,p.revision) into v_result from page p;
  return jsonb_build_object('ok',true,'versions',coalesce(v_result,'[]'::jsonb));
end;
$calls$;
revoke all on function public.sd_itinerary_record_port_calls_v1(text,text,text,jsonb) from public;
grant execute on function public.sd_itinerary_record_port_calls_v1(text,text,text,jsonb) to anon, authenticated;
notify pgrst, 'reload schema';
commit;
