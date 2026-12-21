-- Avoid downloading full job descriptions during native-source refresh snapshots.
-- The byte count preserves the RSS/summary guard without returning the body.
alter table public.jobs
  add column if not exists description_bytes integer
  generated always as (coalesce(octet_length(description), 0)) stored;
