-- Read only. Count actual PostgreSQL compression and stored data, never expose signatures,
-- operation IDs or results. Do not assume a lower TOAST target gives better compression.
with sizes as (
  select 'save' as kind, coalesce(pg_column_compression(signature),'uncompressed') as method,
    pg_column_size(signature) request_bytes,pg_column_size(result) response_bytes
  from public.ship_dynamics_record_receipts where workspace_key='ship-dynamics-main'
  union all select 'manual_prune',coalesce(pg_column_compression(request_payload),'uncompressed'),
    pg_column_size(request_payload),coalesce(pg_column_size(result),0)
  from public.ship_dynamics_record_prune_operations where workspace_key='ship-dynamics-main'
)
select kind,method,count(*) as entries,sum(request_bytes) as request_bytes,sum(response_bytes) as response_bytes,
  max(request_bytes) as largest_request_bytes
from sizes group by kind,method order by kind,method;
