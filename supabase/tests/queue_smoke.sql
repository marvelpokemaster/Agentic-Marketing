-- Smoke test for phase 1 queue functions.
-- Run against a scratch database that has 20261223120000_queue_infrastructure.sql applied:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/queue_smoke.sql
-- Everything runs inside one transaction and is rolled back at the end.

begin;

do $$
declare
  v_start jsonb;
  v_start_again jsonb;
  v_claim record;
  v_claim2 record;
  v_claim3 record;
  v_count integer;
  v_state text;
  v_job_state text;
  v_pending bigint;
  v_events integer;
  v_first_msg bigint;
  v_job uuid;
begin
  -- campaign_start enqueues campaign.plan once; a second call deduplicates.
  v_start := public.campaign_start('smoke-campaign', 'smoke-user', '{"product_name":"Widget"}'::jsonb, 'hash-1');
  if v_start->>'job_id' is null or (v_start->>'deduplicated')::boolean then
    raise exception 'start should create a job: %', v_start;
  end if;
  v_start_again := public.campaign_start('smoke-campaign', 'smoke-user', '{"product_name":"Widget"}'::jsonb, 'hash-1');
  if not (v_start_again->>'deduplicated')::boolean or v_start_again->>'job_id' is not null then
    raise exception 'second start should deduplicate: %', v_start_again;
  end if;

  select count(*) into v_pending from public.campaign_pending() p where p.stage = 'campaign.plan' and p.pending = 1;
  if v_pending <> 1 then
    raise exception 'campaign.plan pending should be 1, got %', v_pending;
  end if;

  -- Claim the plan job.
  select * into v_claim from public.campaign_claim('campaign.plan', 'llm-worker', 1);
  if v_claim.job_id is null or v_claim.attempt <> 1 then
    raise exception 'plan claim failed: %', row_to_json(v_claim);
  end if;

  -- Complete it and request two research.search shards.
  perform public.campaign_complete(
    v_claim.job_id,
    v_claim.msg_id,
    '{"plan":"ok"}'::jsonb,
    '[{"stage":"research.search","shard":"0"},{"stage":"research.search","shard":"1"}]'::jsonb
  );

  select count(*) into v_count from public.campaign_jobs j
   where j.campaign_id = 'smoke-campaign' and j.stage = 'research.search';
  if v_count <> 2 then
    raise exception 'expected 2 research.search jobs, got %', v_count;
  end if;

  -- Claim both shards. Completing the first must not advance yet.
  select * into v_claim from public.campaign_claim('research.search', 'research-worker', 1);
  select * into v_claim2 from public.campaign_claim('research.search', 'research-worker', 1);
  if v_claim.job_id is null or v_claim2.job_id is null then
    raise exception 'expected two research.search claims';
  end if;

  perform public.campaign_complete(v_claim.job_id, v_claim.msg_id, '{"q":0}'::jsonb,
    '[{"stage":"research.analyze","shard":"0"}]'::jsonb);
  select count(*) into v_count from public.campaign_jobs j
   where j.campaign_id = 'smoke-campaign' and j.stage = 'research.analyze';
  if v_count <> 0 then
    raise exception 'join advanced before all shards finished';
  end if;

  -- Completing the last shard advances exactly once.
  perform public.campaign_complete(v_claim2.job_id, v_claim2.msg_id, '{"q":1}'::jsonb,
    '[{"stage":"research.analyze","shard":"0"}]'::jsonb);
  select count(*) into v_count from public.campaign_jobs j
   where j.campaign_id = 'smoke-campaign' and j.stage = 'research.analyze';
  if v_count <> 1 then
    raise exception 'join should enqueue exactly one analyze job, got %', v_count;
  end if;

  -- Output was persisted.
  select count(*) into v_count from public.campaign_stage_outputs o
   where o.campaign_id = 'smoke-campaign' and o.stage = 'research.search';
  if v_count <> 2 then
    raise exception 'expected 2 stored search outputs, got %', v_count;
  end if;

  -- Retry once, then exhaust retries: attempt 1 fails -> requeued.
  select * into v_claim from public.campaign_claim('research.analyze', 'research-worker', 1);
  v_job := v_claim.job_id;
  v_state := public.campaign_fail(v_claim.job_id, v_claim.msg_id, 'transient', true);
  if v_state <> 'requeued' then
    raise exception 'first failure should requeue, got %', v_state;
  end if;

  -- Make the message visible immediately instead of waiting for the backoff.
  update pgmq.q_research_analyze set vt = now() - interval '1 second'
   where msg_id = v_claim.msg_id;

  -- Attempt 2 fails -> requeued.
  select * into v_claim2 from public.campaign_claim('research.analyze', 'research-worker', 1);
  if v_claim2.job_id <> v_job or v_claim2.attempt <> 2 then
    raise exception 'expected second claim on same job, got %', row_to_json(v_claim2);
  end if;
  v_state := public.campaign_fail(v_claim2.job_id, v_claim2.msg_id, 'transient', true);
  if v_state <> 'requeued' then
    raise exception 'second failure should requeue, got %', v_state;
  end if;
  update pgmq.q_research_analyze set vt = now() - interval '1 second'
   where msg_id = v_claim2.msg_id;

  -- Attempt 3 fails -> dead (archived).
  select * into v_claim3 from public.campaign_claim('research.analyze', 'research-worker', 1);
  if v_claim3.attempt <> 3 then
    raise exception 'expected third attempt, got %', v_claim3.attempt;
  end if;
  v_state := public.campaign_fail(v_claim3.job_id, v_claim3.msg_id, 'permanent', true);
  if v_state <> 'dead' then
    raise exception 'third failure should dead-letter, got %', v_state;
  end if;

  select j.state into v_job_state from public.campaign_jobs j where j.id = v_job;
  if v_job_state <> 'dead' then
    raise exception 'job should be dead, got %', v_job_state;
  end if;

  select count(*) into v_count from pgmq.a_research_analyze where msg_id = v_claim3.msg_id;
  if v_count <> 1 then
    raise exception 'dead message should be archived, got %', v_count;
  end if;

  select count(*) into v_pending from public.campaign_pending() p
   where p.stage = 'research.analyze' and p.pending = 0;
  if v_pending <> 1 then
    raise exception 'research.analyze queue should be empty after dead-lettering';
  end if;

  -- Manual retry copies the stage into generation + 1.
  v_count := public.campaign_retry_stage('smoke-campaign', 'research.analyze');
  if v_count <> 1 then
    raise exception 'retry_stage should enqueue 1 job, got %', v_count;
  end if;

  select * into v_claim from public.campaign_claim('research.analyze', 'research-worker', 1);
  if v_claim.generation <> 1 or v_claim.attempt <> 1 then
    raise exception 'retry should be generation 1 attempt 1, got %', row_to_json(v_claim);
  end if;

  -- Complete the retry with a next stage and confirm the pipeline continues.
  perform public.campaign_complete(v_claim.job_id, v_claim.msg_id, '{"analyzed":true}'::jsonb,
    '[{"stage":"campaign.strategy","shard":"0"}]'::jsonb);
  select count(*) into v_count from public.campaign_jobs j
   where j.campaign_id = 'smoke-campaign' and j.stage = 'campaign.strategy' and j.state = 'queued';
  if v_count <> 1 then
    raise exception 'retry completion should enqueue strategy, got %', v_count;
  end if;

  -- A duplicate complete is a no-op (idempotent ack).
  perform public.campaign_complete(v_claim.job_id, v_claim.msg_id, '{"analyzed":true}'::jsonb, null);

  -- Non-retryable failure dead-letters immediately.
  select * into v_claim from public.campaign_claim('campaign.strategy', 'llm-worker', 1);
  v_state := public.campaign_fail(v_claim.job_id, v_claim.msg_id, 'bad input', false);
  if v_state <> 'dead' then
    raise exception 'non-retryable failure should dead-letter, got %', v_state;
  end if;

  -- Events were written for the dead letters and retries.
  select count(*) into v_events from public.campaign_events e where e.campaign_id = 'smoke-campaign';
  if v_events < 3 then
    raise exception 'expected at least 3 campaign events, got %', v_events;
  end if;

  raise notice 'queue_smoke: all checks passed';
end $$;

rollback;
