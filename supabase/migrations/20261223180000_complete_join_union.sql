-- Reliability fixes found by the live queue tests:
-- 1. Fan-out join lost work: each content shard returned next=[creative <platform>],
--    but only the last shard's next was enqueued. Store next_spec on each job and
--    enqueue the union of all sibling next specs when the join closes.
-- 2. Interrupted worker reclaim left the previous stage_run row in 'running'.
--    Close open runs for the job before opening the new attempt.
-- 3. campaign_retry_stage only blocked running jobs; retrying a queued stage
--    created a second concurrent generation. Block queued jobs too.

alter table public.campaign_jobs add column if not exists next_spec jsonb;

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

    -- A previous attempt is still marked running (worker crash / visibility timeout).
    update public.campaign_stage_runs
       set state = 'failed',
           finished_at = now(),
           duration_ms = (extract(epoch from (now() - started_at)) * 1000)::integer,
           error = coalesce(error, 'worker interrupted or visibility timeout expired')
     where campaign_stage_runs.job_id = v_job.id and campaign_stage_runs.state = 'running';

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
     set state = 'done',
         last_error = null,
         next_spec = case
           when p_next is not null and jsonb_typeof(p_next) = 'array' then p_next
           else next_spec
         end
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

  -- Join: enqueue the union of every sibling's next specs once all siblings are done.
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
      for v_item in
        select distinct t.e
          from public.campaign_jobs j
          cross join lateral jsonb_array_elements(j.next_spec) as t(e)
         where j.campaign_id = v_job.campaign_id
           and j.stage = v_job.stage
           and j.generation = v_job.generation
           and j.state = 'done'
           and j.next_spec is not null
           and jsonb_typeof(j.next_spec) = 'array'
      loop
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
  v_busy integer;
  v_count integer := 0;
  v_job public.campaign_jobs%rowtype;
begin
  select max(j.generation) into v_gen
    from public.campaign_jobs j
   where j.campaign_id = p_campaign_id and j.stage = p_stage;
  if v_gen is null then
    raise exception 'no jobs found for campaign % stage %', p_campaign_id, p_stage using errcode = 'P0002';
  end if;

  select count(*) into v_busy
    from public.campaign_jobs j
   where j.campaign_id = p_campaign_id
     and j.stage = p_stage
     and j.generation = v_gen
     and j.state in ('queued', 'running');
  if v_busy > 0 then
    raise exception 'stage % is still queued or running for campaign %', p_stage, p_campaign_id using errcode = '55000';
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

do $$
declare
  r record;
begin
  for r in
    select p.oid::regprocedure as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname in ('campaign_claim', 'campaign_complete', 'campaign_retry_stage')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', r.sig);
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant execute on function %s to service_role', r.sig);
    end if;
  end loop;
end $$;
