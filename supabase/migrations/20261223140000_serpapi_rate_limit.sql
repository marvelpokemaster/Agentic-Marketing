-- Shared SerpAPI rate limiter (replaces the per-process list in serpapi_client.py).
-- One row per call in a 60-second sliding window. Workers call
-- serpapi_try_acquire(limit) before each SerpAPI request and fail/retry when false.

create table if not exists public.serpapi_calls (
  id bigserial primary key,
  called_at timestamptz not null default now()
);

create index if not exists serpapi_calls_called_at_idx on public.serpapi_calls (called_at);

alter table public.serpapi_calls enable row level security;

create or replace function public.serpapi_try_acquire(p_limit integer default 30)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_count integer;
begin
  delete from public.serpapi_calls where called_at < now() - interval '60 seconds';
  select count(*) into v_count from public.serpapi_calls;
  if v_count >= greatest(coalesce(p_limit, 30), 1) then
    return false;
  end if;
  insert into public.serpapi_calls default values;
  return true;
end $$;

revoke all on function public.serpapi_try_acquire(integer) from public;

do $$
declare
  r record;
begin
  for r in select rolname from pg_roles where rolname in ('anon', 'authenticated') loop
    execute format('revoke all on public.serpapi_calls from %I', r.rolname);
    execute format('revoke all on sequence public.serpapi_calls_id_seq from %I', r.rolname);
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant all on public.serpapi_calls to service_role;
    grant all on sequence public.serpapi_calls_id_seq to service_role;
    grant execute on function public.serpapi_try_acquire(integer) to service_role;
  end if;
end $$;
