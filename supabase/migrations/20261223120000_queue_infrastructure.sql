-- Phase 1 queue infrastructure (from the Railway -> Supabase migration proposal).
--
-- Scope:
--   * pgsmq-backed stage queues (one queue per stage family)
--   * campaign job state, stage runs, outputs and events
--   * SQL functions that enqueue, claim, complete, fail, retry and report depth
--
-- Auth stays on Firebase, so these tables are service-role only:
-- RLS is enabled with no client policies, and only service_role gets privileges.
--
-- Stage names use dots (e.g. research.search); pgmq queue names use underscores
-- because pgmq restricts queue names to [a-zA-Z0-9_].

create schema if not exists pgmq;
create extension if not exists pgmq with schema pgmq;

-- ---------------------------------------------------------------------------
-- Stage spec: single source of truth for queue name, visibility window, retries
-- ---------------------------------------------------------------------------

create table if not exists public.campaign_stage_spec (
  stage text primary key,
  queue_name text not null unique,
  visibility_seconds integer not null default 120,
  max_attempts integer not null default 3
);

insert into public.campaign_stage_spec (stage, queue_name, visibility_seconds, max_attempts) values
  ('campaign.plan',      'campaign_plan',      120, 3),
  ('research.search',    'research_search',     90, 3),
  ('research.extract',   'research_extract',    90, 3),
  ('research.analyze',   'research_analyze',   120, 3),
  ('campaign.strategy',  'campaign_strategy',  120, 3),
  ('campaign.content',   'campaign_content',   120, 3),
  ('campaign.creative',  'campaign_creative',  150, 3),
  ('campaign.publish',   'campaign_publish',    60, 3),
  ('campaign.schedule',  'campaign_schedule',   60, 3)
on conflict (stage) do update
  set queue_name = excluded.queue_name,
      visibility_seconds = excluded.visibility_seconds,
      max_attempts = excluded.max_attempts;

do $$
declare
  r record;
begin
  for r in select distinct queue_name from public.campaign_stage_spec loop
    if not exists (select 1 from pgmq.list_queues() q where q.queue_name = r.queue_name) then
      perform pgmq.create(r.queue_name);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table if not exists public.campaign_jobs (
  id uuid primary key default gen_random_uuid(),
  campaign_id text not null,
  user_id text,
  stage text not null references public.campaign_stage_spec (stage),
  shard text not null default '0',
  generation integer not null default 0,
  state text not null default 'queued' check (state in ('queued', 'running', 'done', 'dead')),
  attempts integer not null default 0,
  max_attempts integer not null default 3,
  priority integer not null default 100,
  input_hash text,
  payload jsonb not null default '{}'::jsonb,
  worker text,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (campaign_id, stage, shard, generation)
);

create index if not exists campaign_jobs_campaign_stage_gen_idx
  on public.campaign_jobs (campaign_id, stage, generation);

create index if not exists campaign_jobs_active_idx
  on public.campaign_jobs (state, stage)
  where state in ('queued', 'running');

create table if not exists public.campaign_stage_runs (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.campaign_jobs (id) on delete cascade,
  campaign_id text not null,
  stage text not null,
  shard text not null default '0',
  generation integer not null default 0,
  state text not null default 'running' check (state in ('running', 'done', 'failed')),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  duration_ms integer,
  error text,
  output_ref text
);

create index if not exists campaign_stage_runs_campaign_idx
  on public.campaign_stage_runs (campaign_id, stage, started_at desc);

create table if not exists public.campaign_stage_outputs (
  campaign_id text not null,
  stage text not null,
  shard text not null default '0',
  generation integer not null default 0,
  input_hash text,
  payload jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (campaign_id, stage, shard)
);

create table if not exists public.campaign_events (
  id bigserial primary key,
  campaign_id text not null,
  stage text,
  level text not null default 'info' check (level in ('info', 'warn', 'error')),
  message text not null,
  created_at timestamptz not null default now()
);

create index if not exists campaign_events_campaign_idx
  on public.campaign_events (campaign_id, created_at desc);

-- ---------------------------------------------------------------------------
-- updated_at trigger
-- ---------------------------------------------------------------------------

create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
  new.updated_at = now();
  return new;
end $$;

drop trigger if exists campaign_jobs_set_updated_at on public.campaign_jobs;
create trigger campaign_jobs_set_updated_at
  before update on public.campaign_jobs
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Enqueue (atomic with the job row)
-- ---------------------------------------------------------------------------

create or replace function public.campaign_enqueue(
  p_campaign_id text,
  p_stage text,
  p_shard text default '0',
  p_user_id text default null,
  p_payload jsonb default '{}'::jsonb,
  p_input_hash text default null,
  p_generation integer default 0,
  p_priority integer default 100
) returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public, pgmq
as $$
declare
  v_queue text;
  v_max_attempts integer;
  v_job_id uuid;
begin
  select s.queue_name, s.max_attempts
    into v_queue, v_max_attempts
    from public.campaign_stage_spec s
   where s.stage = p_stage;
  if not found then
    raise exception 'unknown stage: %', p_stage using errcode = '22023';
  end if;

  insert into public.campaign_jobs
    (campaign_id, user_id, stage, shard, generation, input_hash, payload, priority, max_attempts)
  values
    (p_campaign_id, p_user_id, p_stage, p_shard, p_generation, p_input_hash,
     coalesce(p_payload, '{}'::jsonb), coalesce(p_priority, 100), v_max_attempts)
  on conflict (campaign_id, stage, shard, generation) do nothing
  returning id into v_job_id;

  if v_job_id is null then
    return null; -- job already exists for this (campaign, stage, shard, generation)
  end if;

  perform pgmq.send(v_queue, jsonb_build_object(
    'job_id', v_job_id,
    'campaign_id', p_campaign_id,
    'stage', p_stage,
    'shard', p_shard,
    'generation', p_generation
  ));

  return v_job_id;
end $$;

-- Entry point the BFF calls when a campaign run starts.
create or replace function public.campaign_start(
  p_campaign_id text,
  p_user_id text,
  p_payload jsonb default '{}'::jsonb,
  p_input_hash text default null,
  p_generation integer default 0,
  p_priority integer default 100
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pgmq
as $$
declare
  v_job_id uuid;
begin
  v_job_id := public.campaign_enqueue(
    p_campaign_id, 'campaign.plan', '0', p_user_id, p_payload, p_input_hash, p_generation, p_priority
  );
  return jsonb_build_object('job_id', v_job_id, 'deduplicated', v_job_id is null);
end $$;

-- ---------------------------------------------------------------------------
-- Claim (increments attempts, opens a stage run)
-- ---------------------------------------------------------------------------

create or replace function public.campaign_claim(
  p_stage text,
  p_worker text,
  p_limit integer default 1
) returns table (
  msg_id bigint,
  job_id uuid,
  campaign_id text,
  user_id text,
  stage text,
  shard text,
  generation integer,
  attempt integer,
  payload jsonb,
  input_hash text
)
language plpgsql
security definer
set search_path = pg_catalog, public, pgmq
as $$
#variable_conflict use_column
declare
  v_queue text;
  v_vt integer;
  v_i integer;
  v_msg_id bigint;
  v_message jsonb;
  v_job public.campaign_jobs%rowtype;
begin
  select s.queue_name, s.visibility_seconds
    into v_queue, v_vt
    from public.campaign_stage_spec s
   where s.stage = p_stage;
  if not found then
    raise exception 'unknown stage: %', p_stage using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 50 then
    raise exception 'p_limit must be between 1 and 50' using errcode = '22023';
  end if;

  for v_i in 1..p_limit loop
    v_msg_id := null;
    v_message := null;

    select r.msg_id, r.message
      into v_msg_id, v_message
      from pgmq.read(v_queue, v_vt, 1) r;
    exit when v_msg_id is null;

    v_job.id := null;
    if v_message ? 'job_id' then
      select j.* into v_job
        from public.campaign_jobs j
       where j.id = (v_message->>'job_id')::uuid
       for update;
    end if;
    if v_job.id is null then
      perform pgmq.archive(v_queue, v_msg_id);
      continue;
    end if;

    if v_job.state = 'done' then
      perform pgmq.delete(v_queue, v_msg_id);
      continue;
    end if;

    if v_job.attempts >= v_job.max_attempts then
      perform pgmq.archive(v_queue, v_msg_id);
      update public.campaign_jobs
         set state = 'dead',
             last_error = coalesce(last_error, 'max attempts exceeded')
       where id = v_job.id;
      update public.campaign_stage_runs
         set state = 'failed',
             finished_at = now(),
             duration_ms = (extract(epoch from (now() - started_at)) * 1000)::integer,
             error = coalesce(error, 'max attempts exceeded')
       where campaign_stage_runs.job_id = v_job.id and campaign_stage_runs.state = 'running';
      insert into public.campaign_events (campaign_id, stage, level, message)
        values (v_job.campaign_id, v_job.stage, 'error',
                format('job %s dead-lettered: max attempts exceeded', v_job.id));
      continue;
    end if;

    update public.campaign_jobs j
       set state = 'running',
           attempts = j.attempts + 1,
           worker = p_worker
     where j.id = v_job.id
     returning j.* into v_job;

    insert into public.campaign_stage_runs (job_id, campaign_id, stage, shard, generation, state)
      values (v_job.id, v_job.campaign_id, v_job.stage, v_job.shard, v_job.generation, 'running');

    msg_id := v_msg_id;
    job_id := v_job.id;
    campaign_id := v_job.campaign_id;
    user_id := v_job.user_id;
    stage := v_job.stage;
    shard := v_job.shard;
    generation := v_job.generation;
    attempt := v_job.attempts;
    payload := v_job.payload;
    input_hash := v_job.input_hash;
    return next;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Complete (persist output, ack, enqueue next stage once all siblings are done)
-- ---------------------------------------------------------------------------

create or replace function public.campaign_complete(
  p_job_id uuid,
  p_msg_id bigint,
  p_output jsonb default null,
  p_next jsonb default null
) returns void
language plpgsql
security definer
set search_path = pg_catalog, public, pgmq
as $$
declare
  v_job public.campaign_jobs%rowtype;
  v_queue text;
  v_remaining integer;
  v_dead integer;
  v_item jsonb;
begin
  select j.* into v_job
    from public.campaign_jobs j
   where j.id = p_job_id
   for update;
  if not found then
    raise exception 'job not found: %', p_job_id using errcode = 'P0002';
  end if;

  select s.queue_name into v_queue from public.campaign_stage_spec s where s.stage = v_job.stage;

  if v_job.state = 'done' then
    perform pgmq.delete(v_queue, p_msg_id);
    return;
  end if;

  update public.campaign_jobs
     set state = 'done', last_error = null
   where id = v_job.id;

  update public.campaign_stage_runs
     set state = 'done',
         finished_at = now(),
         duration_ms = (extract(epoch from (now() - started_at)) * 1000)::integer
   where campaign_stage_runs.job_id = v_job.id and campaign_stage_runs.state = 'running';

  if p_output is not null then
    insert into public.campaign_stage_outputs
      (campaign_id, stage, shard, generation, input_hash, payload)
    values
      (v_job.campaign_id, v_job.stage, v_job.shard, v_job.generation, v_job.input_hash, p_output)
    on conflict (campaign_id, stage, shard) do update
      set payload = excluded.payload,
          generation = excluded.generation,
          input_hash = excluded.input_hash,
          updated_at = now();
  end if;

  perform pgmq.delete(v_queue, p_msg_id);

  -- Join: enqueue the next stage only when no sibling is queued/running and none is dead.
  if p_next is not null and jsonb_typeof(p_next) = 'array' then
    select count(*) into v_remaining
      from public.campaign_jobs j
     where j.campaign_id = v_job.campaign_id
       and j.stage = v_job.stage
       and j.generation = v_job.generation
       and j.id <> v_job.id
       and j.state in ('queued', 'running');

    select count(*) into v_dead
      from public.campaign_jobs j
     where j.campaign_id = v_job.campaign_id
       and j.stage = v_job.stage
       and j.generation = v_job.generation
       and j.state = 'dead';

    if v_remaining = 0 and v_dead = 0 then
      for v_item in select t.e from jsonb_array_elements(p_next) as t(e) loop
        perform public.campaign_enqueue(
          v_job.campaign_id,
          v_item->>'stage',
          coalesce(v_item->>'shard', '0'),
          v_job.user_id,
          coalesce(v_item->'payload', '{}'::jsonb),
          coalesce(v_item->>'input_hash', v_job.input_hash),
          v_job.generation,
          coalesce((v_item->>'priority')::integer, v_job.priority)
        );
      end loop;
    end if;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Fail (retry with backoff via set_vt, or archive to dead letter)
-- ---------------------------------------------------------------------------

create or replace function public.campaign_fail(
  p_job_id uuid,
  p_msg_id bigint,
  p_error text,
  p_retryable boolean default true
) returns text
language plpgsql
security definer
set search_path = pg_catalog, public, pgmq
as $$
declare
  v_job public.campaign_jobs%rowtype;
  v_queue text;
  v_delay integer;
begin
  select j.* into v_job
    from public.campaign_jobs j
   where j.id = p_job_id
   for update;
  if not found then
    raise exception 'job not found: %', p_job_id using errcode = 'P0002';
  end if;

  select s.queue_name into v_queue from public.campaign_stage_spec s where s.stage = v_job.stage;

  if v_job.state = 'done' then
    perform pgmq.delete(v_queue, p_msg_id);
    return 'done';
  end if;

  update public.campaign_stage_runs
     set state = 'failed',
         finished_at = now(),
         duration_ms = (extract(epoch from (now() - started_at)) * 1000)::integer,
         error = coalesce(p_error, 'unknown error')
   where campaign_stage_runs.job_id = v_job.id and campaign_stage_runs.state = 'running';

  if p_retryable and v_job.attempts < v_job.max_attempts then
    v_delay := least(300, (5 * power(2, greatest(v_job.attempts - 1, 0)))::integer);
    update public.campaign_jobs
       set state = 'queued', last_error = coalesce(p_error, 'unknown error')
     where id = v_job.id;
    perform pgmq.set_vt(v_queue, p_msg_id, v_delay);
    insert into public.campaign_events (campaign_id, stage, level, message)
      values (v_job.campaign_id, v_job.stage, 'warn',
              format('job %s attempt %s failed, retry in %ss: %s',
                     v_job.id, v_job.attempts, v_delay, coalesce(p_error, 'unknown error')));
    return 'requeued';
  end if;

  perform pgmq.archive(v_queue, p_msg_id);
  update public.campaign_jobs
     set state = 'dead', last_error = coalesce(p_error, 'unknown error')
   where id = v_job.id;
  insert into public.campaign_events (campaign_id, stage, level, message)
    values (v_job.campaign_id, v_job.stage, 'error',
            format('job %s dead after %s attempts: %s',
                   v_job.id, v_job.attempts, coalesce(p_error, 'unknown error')));
  return 'dead';
end $$;

-- ---------------------------------------------------------------------------
-- Manual retry: copy the latest generation of a stage into generation + 1
-- ---------------------------------------------------------------------------

create or replace function public.campaign_retry_stage(
  p_campaign_id text,
  p_stage text
) returns integer
language plpgsql
security definer
set search_path = pg_catalog, public, pgmq
as $$
declare
  v_gen integer;
  v_new_gen integer;
  v_running integer;
  v_count integer := 0;
  v_job public.campaign_jobs%rowtype;
begin
  select max(j.generation) into v_gen
    from public.campaign_jobs j
   where j.campaign_id = p_campaign_id and j.stage = p_stage;
  if v_gen is null then
    raise exception 'no jobs found for campaign % stage %', p_campaign_id, p_stage using errcode = 'P0002';
  end if;

  select count(*) into v_running
    from public.campaign_jobs j
   where j.campaign_id = p_campaign_id
     and j.stage = p_stage
     and j.generation = v_gen
     and j.state = 'running';
  if v_running > 0 then
    raise exception 'stage % is still running for campaign %', p_stage, p_campaign_id using errcode = '55000';
  end if;

  v_new_gen := v_gen + 1;
  for v_job in
    select j.* from public.campaign_jobs j
     where j.campaign_id = p_campaign_id
       and j.stage = p_stage
       and j.generation = v_gen
     order by j.shard
  loop
    if public.campaign_enqueue(
      p_campaign_id, p_stage, v_job.shard, v_job.user_id, v_job.payload,
      v_job.input_hash, v_new_gen, v_job.priority
    ) is not null then
      v_count := v_count + 1;
    end if;
  end loop;

  return v_count;
end $$;

-- ---------------------------------------------------------------------------
-- Queue depth (used by the cron gate so the dispatcher is only called when needed)
-- ---------------------------------------------------------------------------

create or replace function public.campaign_pending()
returns table (stage text, pending bigint)
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pgmq
as $$
declare
  r record;
  v_count bigint;
begin
  for r in select s.stage, s.queue_name from public.campaign_stage_spec s order by s.stage loop
    execute format('select count(*) from pgmq.%I', 'q_' || r.queue_name) into v_count;
    stage := r.stage;
    pending := v_count;
    return next;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Privileges: service role only, no anon/authenticated access
-- ---------------------------------------------------------------------------

alter table public.campaign_stage_spec enable row level security;
alter table public.campaign_jobs enable row level security;
alter table public.campaign_stage_runs enable row level security;
alter table public.campaign_stage_outputs enable row level security;
alter table public.campaign_events enable row level security;

do $$
declare
  r record;
begin
  for r in select rolname from pg_roles where rolname in ('anon', 'authenticated') loop
    execute format(
      'revoke all on public.campaign_stage_spec, public.campaign_jobs, public.campaign_stage_runs, public.campaign_stage_outputs, public.campaign_events from %I',
      r.rolname);
    execute format('revoke all on sequence public.campaign_events_id_seq from %I', r.rolname);
  end loop;

  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant all on public.campaign_stage_spec, public.campaign_jobs, public.campaign_stage_runs,
                 public.campaign_stage_outputs, public.campaign_events to service_role;
    grant all on sequence public.campaign_events_id_seq to service_role;
  end if;
end $$;

revoke all on function public.campaign_enqueue(text, text, text, text, jsonb, text, integer, integer) from public;
revoke all on function public.campaign_start(text, text, jsonb, text, integer, integer) from public;
revoke all on function public.campaign_claim(text, text, integer) from public;
revoke all on function public.campaign_complete(uuid, bigint, jsonb, jsonb) from public;
revoke all on function public.campaign_fail(uuid, bigint, text, boolean) from public;
revoke all on function public.campaign_retry_stage(text, text) from public;
revoke all on function public.campaign_pending() from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.campaign_enqueue(text, text, text, text, jsonb, text, integer, integer) to service_role;
    grant execute on function public.campaign_start(text, text, jsonb, text, integer, integer) to service_role;
    grant execute on function public.campaign_claim(text, text, integer) to service_role;
    grant execute on function public.campaign_complete(uuid, bigint, jsonb, jsonb) to service_role;
    grant execute on function public.campaign_fail(uuid, bigint, text, boolean) to service_role;
    grant execute on function public.campaign_retry_stage(text, text) to service_role;
    grant execute on function public.campaign_pending() to service_role;
  end if;
end $$;
