// Dispatcher — invoked by Supabase Cron, claims due jobs from pgmq stage queues
// and hands each one to its worker Edge Function.
//
// Worker contract (see supabase/migrations/20261223120000_queue_infrastructure.sql):
//   * the worker receives one claimed job as its JSON body
//   * it calls rpc("campaign_complete", { p_job_id, p_msg_id, p_output, p_next })
//     on success, or rpc("campaign_fail", { p_job_id, p_msg_id, p_error, p_retryable })
//     on failure.

import { createClient } from "npm:@supabase/supabase-js@2";

type ClaimedJob = {
  msg_id: number;
  job_id: string;
  campaign_id: string;
  user_id: string | null;
  stage: string;
  shard: string;
  generation: number;
  attempt: number;
  payload: Record<string, unknown>;
  input_hash: string | null;
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const DISPATCHER_SECRET = Deno.env.get("DISPATCHER_SECRET") ?? "";
const BATCH = Math.min(Math.max(Number(Deno.env.get("DISPATCHER_BATCH") ?? "3"), 1), 10);

const WORKER_BY_STAGE: Record<string, string> = {
  "campaign.plan": "llm-worker",
  "research.search": "research-worker",
  "research.extract": "research-worker",
  "research.analyze": "research-worker",
  "campaign.strategy": "llm-worker",
  "campaign.content": "llm-worker",
  "campaign.creative": "media-publish-worker",
  "campaign.publish": "media-publish-worker",
  "campaign.schedule": "media-publish-worker",
};

const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function isAuthorized(req: Request): boolean {
  if (DISPATCHER_SECRET) {
    return req.headers.get("x-dispatcher-secret") === DISPATCHER_SECRET;
  }
  return req.headers.get("authorization") === `Bearer ${SERVICE_ROLE_KEY}`;
}

async function invokeWorker(worker: string, job: ClaimedJob): Promise<number> {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/${worker}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      "x-internal-secret": DISPATCHER_SECRET,
    },
    body: JSON.stringify(job),
  });
  return res.status;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!isAuthorized(req)) return json({ error: "Unauthorized" }, 401);
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
    return json({ error: "Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY" }, 500);
  }

  const { data: pendingRows, error: pendingError } = await admin.rpc("campaign_pending");
  if (pendingError) return json({ error: pendingError.message }, 500);

  const due = ((pendingRows ?? []) as Array<{ stage: string; pending: number }>).filter(
    (row) => Number(row.pending) > 0,
  );
  if (due.length === 0) return json({ dispatched: 0, stages: [] });

  const invocations: Array<Promise<{ stage: string; job_id: string; worker: string; status: number }>> = [];
  const claimedStages: string[] = [];

  for (const row of due) {
    const worker = WORKER_BY_STAGE[row.stage];
    if (!worker) continue;

    const { data: jobs, error: claimError } = await admin.rpc("campaign_claim", {
      p_stage: row.stage,
      p_worker: worker,
      p_limit: BATCH,
    });
    if (claimError) {
      console.error(`[dispatcher] claim failed for ${row.stage}: ${claimError.message}`);
      continue;
    }

    const claimed = (jobs ?? []) as ClaimedJob[];
    if (claimed.length > 0) claimedStages.push(`${row.stage}:${claimed.length}`);

    for (const job of claimed) {
      invocations.push(
        invokeWorker(worker, job)
          .then((status) => ({ stage: row.stage, job_id: job.job_id, worker, status }))
          .catch((err) => {
            console.error(`[dispatcher] invoke ${worker} failed for ${job.job_id}: ${String(err)}`);
            return { stage: row.stage, job_id: job.job_id, worker, status: 599 };
          }),
      );
    }
  }

  if (invocations.length === 0) return json({ dispatched: 0, stages: claimedStages });

  // Let the isolate finish the worker calls without holding the cron HTTP request open.
  const waitUntil = (globalThis as { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } })
    .EdgeRuntime?.waitUntil;
  const all = Promise.all(invocations);
  if (waitUntil) {
    waitUntil.call((globalThis as { EdgeRuntime?: unknown }).EdgeRuntime, all);
    return json({ dispatched: invocations.length, stages: claimedStages });
  }

  const results = await all;
  return json({ dispatched: results.length, stages: claimedStages, results });
});
