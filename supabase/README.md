# Supabase queue layer (phase 1)

This directory implements phase 1 of the migration proposal: the job queue and
execution-state tables on Supabase Postgres (pgmq). Auth stays on Firebase, so
everything here is service-role only. No Railway code, Firestore data or
deployment changed.

## Files

| Path | Purpose |
|---|---|
| `migrations/20261223120000_queue_infrastructure.sql` | Stage queues, `campaign_jobs`, `campaign_stage_runs`, `campaign_stage_outputs`, `campaign_events`, and the enqueue/claim/complete/fail/retry functions |
| `functions/dispatcher/index.ts` | Cron-invoked Edge Function: claims due jobs and calls the stage worker |
| `functions/llm-worker/index.ts` | Handles `campaign.plan`, `campaign.strategy`, `campaign.content` (prompts ported from the Python capabilities) |
| `functions/research-worker/index.ts` | Handles `research.search` (SerpAPI), `research.extract` (page fetch), `research.analyze` (Gemini analyst) |
| `functions/media-publish-worker/index.ts` | Handles `campaign.creative` (Pollinations image), `campaign.publish` and `campaign.schedule` (Meta Graph) |
| `functions/_shared/` | `jobs.ts` (job contract + stage inputs/outputs), `gemini.ts`, `http.ts` (timeout/retry), `evidence.ts` (citation gate) |
| `tests/queue_smoke.sql` | Transactional SQL test of enqueue → claim → join → retry → dead-letter → manual retry |

## Worker contract

Each worker receives one claimed job as its JSON body:

```
{ msg_id, job_id, campaign_id, user_id, stage, shard, generation, attempt, payload, input_hash }
```

It reads upstream stage outputs from `campaign_stage_outputs`, then calls
`campaign_complete(job_id, msg_id, output, next)` or
`campaign_fail(job_id, msg_id, error, retryable)` with the service-role client.
The dispatcher sends `x-internal-secret: DISPATCHER_SECRET` and a service-role
bearer token; workers accept either.

Stage wiring today:

| Stage | Worker | Next stage |
|---|---|---|
| `campaign.plan` | `llm-worker` | `research.search` one shard per query |
| `campaign.strategy` | `llm-worker` | `campaign.content` one shard per platform |
| `campaign.content` | `llm-worker` | `campaign.creative` one shard per platform |
| `research.search` | `research-worker` | `research.analyze` (enqueued by the last finished search shard) |
| `research.extract` | `research-worker` | — |
| `research.analyze` | `research-worker` | `campaign.strategy` |
| `campaign.creative` | `media-publish-worker` | — (assets ready) |
| `campaign.publish` / `campaign.schedule` | `media-publish-worker` | — (publishes through Meta Graph) |

## Status (23 Dec 2026)

Deployed to a new Supabase project `agentic-marketing` (ref `fawbkyuswoyloopiaqkr`, org `marvelt_supabase`, region ap-south-1, Free plan):

- Migration `20261223120000_queue_infrastructure.sql` applied
- Functions `dispatcher` and `llm-worker` deployed with `--no-verify-jwt`
- Secrets set: `DISPATCHER_SECRET`, `DISPATCHER_BATCH`, `GEMINI_API_KEY`, `GEMINI_MODEL`
- `pg_net` and `pg_cron` enabled; cron job `campaign-dispatcher` runs every 15 seconds and only calls the dispatcher when a queue has pending work
- Live smoke test passed: `campaign_start` RPC -> cron -> dispatcher -> `llm-worker` -> `campaign.plan` output stored -> `research.search` jobs queued. Test rows and messages were removed after the check because `research-worker` is not built yet.

### Re-apply / update

```bash
supabase db push --remote --password <db-password>
supabase functions deploy dispatcher llm-worker --no-verify-jwt --use-api
supabase secrets set DISPATCHER_SECRET=<secret> DISPATCHER_BATCH=3 GEMINI_API_KEY=<key> GEMINI_MODEL=gemini-2.5-flash
```

Notes:

- Stage names use dots (`research.search`); pgmq queue names use underscores
  (`research_search`) because pgmq queue names must match `[a-zA-Z0-9_]`.
- Workers must call `campaign_complete` / `campaign_fail` through the
  service-role client. The dispatcher does not ack on the worker's behalf.
- The dispatcher only returns work if the stage queue is non-empty. The cron
  gate below does the same check before spending an invocation.

## Cron gate (already applied; kept for reference)

The cron job reads `project_url`, `dispatcher_secret` and `publishable_key` from Vault, so no secret is stored in the job SQL.

```sql
select vault.create_secret('https://<project-ref>.supabase.co', 'project_url');
select vault.create_secret('<dispatcher-secret>', 'dispatcher_secret');

select cron.schedule('campaign-dispatcher', '15 seconds', $cron$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url')
           || '/functions/v1/dispatcher',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-dispatcher-secret',
      (select decrypted_secret from vault.decrypted_secrets where name = 'dispatcher_secret')
    ),
    body := '{}'::jsonb
  )
  where exists (select 1 from public.campaign_pending() p where p.pending > 0);
$cron$);
```

## BFF wiring (phase 5)

`apps/web/lib/supabase/backend.ts` chooses the execution backend per campaign:

1. `campaign.execution_backend` (`railway` | `supabase`) if set on the campaign document.
2. `lead_generation` campaigns always use `railway` (Python browser/orchestrator path).
3. `CAMPAIGN_EXECUTION_BACKEND` env var if set.
4. Default: `supabase` for content campaigns.

The routes `POST /api/campaigns/[id]/run`, `POST /api/campaigns/[id]/research`, `GET /api/campaigns/[id]` and the SSE stream now call `campaign_start` / read `campaign_jobs` + `campaign_stage_outputs` from Supabase when the backend is `supabase`, and keep the FastAPI path otherwise. Firestore remains the UI store: the routes copy status, `results` and `execution` into the campaign document as before.

Rollback: set `execution_backend: "railway"` on a campaign, or set `CAMPAIGN_EXECUTION_BACKEND=railway` and redeploy the web app. Railway stays alive for lead generation, Playwright scrapers and `/publish`.

## Still open

1. Scheduled publishing needs Pro if the project must stay awake (Free pauses after 7 days of low activity).
2. `POST /publish` still calls the FastAPI publisher; the `campaign.publish` worker exists and is not wired from the UI yet.
3. `campaigns` data still lives in Firestore; Postgres stores job/run/output state keyed by `campaign_id`.
4. The legacy FastAPI path has no shared SerpAPI limiter; the Supabase worker uses `serpapi_try_acquire` in Postgres.
