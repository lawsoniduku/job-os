-- Persist up to 50 verification observations in one PostgREST RPC request.
-- Every row remains compare-and-swap guarded by the generated evidence etag.
-- The function is invoker-security and is executable only by the server role.

create or replace function public.persist_job_verifications(p_updates jsonb)
returns table (
  job_id uuid,
  outcome text,
  current_etag text,
  current_verification jsonb
)
language plpgsql
security invoker
set search_path = pg_catalog
as $function$
declare
  v_item jsonb;
  v_link_checked_at timestamptz;
  v_verification_checked_at timestamptz;
  v_key_count integer;
  v_updated_ids uuid[] := array[]::uuid[];
  v_count integer;
begin
  if p_updates is null or jsonb_typeof(p_updates) is distinct from 'array' then
    raise exception 'p_updates must be a JSON array' using errcode = '22023';
  end if;

  v_count := jsonb_array_length(p_updates);
  if v_count > 50 then
    raise exception 'p_updates may contain at most 50 records' using errcode = '22023';
  end if;

  -- Validate each record before typed set-wise processing so one malformed
  -- UUID/timestamp cannot cause an opaque cast failure during the UPDATE.
  for v_item in select value from jsonb_array_elements(p_updates) as e(value) loop
    if jsonb_typeof(v_item) is distinct from 'object' then
      raise exception 'each update must be a JSON object' using errcode = '22023';
    end if;
    select count(*) into v_key_count from jsonb_object_keys(v_item);
    if v_key_count <> 5
      or not (v_item ?& array['job_id','expected_etag','verification','link_status','link_checked_at']) then
      raise exception 'each update must contain exactly job_id, expected_etag, verification, link_status, and link_checked_at' using errcode = '22023';
    end if;
    if coalesce(v_item->>'job_id','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'job_id must be a UUID' using errcode = '22023';
    end if;
    if coalesce(v_item->>'expected_etag','') !~ '^[0-9a-fA-F]{64}$' then
      raise exception 'expected_etag must be a SHA-256 hex etag' using errcode = '22023';
    end if;
    if jsonb_typeof(v_item->'verification') is distinct from 'object'
      or coalesce(v_item->'verification'->>'status','') not in ('ok','dead','unknown')
      or jsonb_typeof(v_item->'verification'->'v') is distinct from 'number'
      or jsonb_typeof(v_item->'verification'->'checked_at') is distinct from 'string' then
      raise exception 'verification must be an observation with numeric version, checked_at, and ok/dead/unknown status' using errcode = '22023';
    end if;
    if coalesce(v_item->>'link_status','') not in ('ok','dead','unknown')
      or coalesce(v_item->>'link_status','') is distinct from coalesce(v_item->'verification'->>'status','') then
      raise exception 'link_status must match verification.status' using errcode = '22023';
    end if;
    if jsonb_typeof(v_item->'link_checked_at') is distinct from 'string' then
      raise exception 'link_checked_at must be a timestamp string' using errcode = '22023';
    end if;

    begin
      v_link_checked_at := (v_item->>'link_checked_at')::timestamptz;
      v_verification_checked_at := (v_item->'verification'->>'checked_at')::timestamptz;
    exception when others then
      raise exception 'link_checked_at and verification.checked_at must be valid timestamps' using errcode = '22023';
    end;
    if v_link_checked_at is distinct from v_verification_checked_at then
      raise exception 'link_checked_at must equal verification.checked_at' using errcode = '22023';
    end if;
  end loop;

  if exists (
    select 1
    from jsonb_array_elements(p_updates) as e(value)
    group by (e.value->>'job_id')::uuid
    having count(*) > 1
  ) then
    raise exception 'p_updates cannot contain duplicate job_id values' using errcode = '22023';
  end if;

  -- One set-wise UPDATE. The etag predicate is evaluated independently for
  -- each row; a concurrent writer causes that row alone to be omitted.
  with input as materialized (
    select x.job_id, x.expected_etag, x.verification, x.link_status, x.link_checked_at
    from jsonb_to_recordset(p_updates) as x(
      job_id uuid,
      expected_etag text,
      verification jsonb,
      link_status text,
      link_checked_at timestamptz
    )
  ), updated as (
    update public.jobs as j
    set elig_signals = jsonb_set(
          coalesce(j.elig_signals, '{}'::jsonb),
          '{verification}', input.verification, true
        ),
        link_status = input.link_status,
        link_checked_at = input.link_checked_at
    from input
    where j.id = input.job_id
      and j.elig_signals_etag = input.expected_etag
      and (j.elig_signals is null or jsonb_typeof(j.elig_signals) = 'object')
    returning j.id
  )
  select coalesce(array_agg(updated.id), array[]::uuid[])
    into v_updated_ids
  from updated;

  return query
    select saved.id, 'saved'::text, null::text, null::jsonb
    from unnest(v_updated_ids) as saved(id);

  -- This is a subsequent statement, so under READ COMMITTED it reloads the
  -- latest committed row after any etag conflict. The caller merges the new
  -- observation with current_verification and retries with current_etag.
  return query
    with input as materialized (
      select x.job_id, x.expected_etag
      from jsonb_to_recordset(p_updates) as x(job_id uuid, expected_etag text)
    )
    select input.job_id,
      case
        when j.id is null then 'not_found'
        when j.elig_signals is not null and jsonb_typeof(j.elig_signals) <> 'object' then 'invalid_shape'
        else 'conflict'
      end::text,
      j.elig_signals_etag,
      j.elig_signals->'verification'
    from input
    left join public.jobs as j on j.id = input.job_id
    where not (input.job_id = any(v_updated_ids));
end;
$function$;

revoke all on function public.persist_job_verifications(jsonb) from public, anon, authenticated;
grant execute on function public.persist_job_verifications(jsonb) to service_role;

comment on function public.persist_job_verifications(jsonb) is
  'CAS-protected set-wise persistence of at most 50 job verification observations; service_role only.';

notify pgrst, 'reload schema';
