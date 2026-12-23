-- campaign_start: reject a second start while a run is active, and otherwise
-- start a new generation so a completed campaign can be run again.

create or replace function public.campaign_start(
  p_campaign_id text,
  p_user_id text,
  p_payload jsonb default '{}'::jsonb,
  p_input_hash text default null,
  p_generation integer default null,
  p_priority integer default 100
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pgmq
as $$
declare
  v_active integer;
  v_generation integer;
  v_job_id uuid;
begin
  select count(*) into v_active
    from public.campaign_jobs j
   where j.campaign_id = p_campaign_id
     and j.state in ('queued', 'running');

  if v_active > 0 then
    return jsonb_build_object('job_id', null, 'deduplicated', true, 'active', true);
  end if;

  if p_generation is null then
    select coalesce(max(j.generation) + 1, 0) into v_generation
      from public.campaign_jobs j
     where j.campaign_id = p_campaign_id;
  else
    v_generation := p_generation;
  end if;

  v_job_id := public.campaign_enqueue(
    p_campaign_id, 'campaign.plan', '0', p_user_id, p_payload, p_input_hash, v_generation, p_priority
  );

  return jsonb_build_object(
    'job_id', v_job_id,
    'deduplicated', v_job_id is null,
    'active', false,
    'generation', v_generation
  );
end $$;
