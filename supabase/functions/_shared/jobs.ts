// Shared job contract for worker Edge Functions.

import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";

export type Job = {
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

export type NextJob = {
  stage: string;
  shard?: string;
  payload?: Record<string, unknown>;
  input_hash?: string;
  priority?: number;
};

export function adminClient(): SupabaseClient {
  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!url || !key) throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
  return createClient(url, key, { auth: { persistSession: false } });
}

export function isInternalAuthorized(req: Request): boolean {
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const secret = Deno.env.get("DISPATCHER_SECRET") ?? "";
  if (!serviceKey) return false;
  if (req.headers.get("authorization") === `Bearer ${serviceKey}`) return true;
  return Boolean(secret) && req.headers.get("x-internal-secret") === secret;
}

export class NonRetryableJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NonRetryableJobError";
  }
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export async function readStageOutput<T = Record<string, unknown>>(
  admin: SupabaseClient,
  campaignId: string,
  stage: string,
  shard = "0",
): Promise<T | null> {
  const { data, error } = await admin
    .from("campaign_stage_outputs")
    .select("payload")
    .eq("campaign_id", campaignId)
    .eq("stage", stage)
    .eq("shard", shard)
    .maybeSingle();
  if (error) throw new Error(`readStageOutput failed: ${error.message}`);
  return (data?.payload as T) ?? null;
}

// Canonical stage input (product context etc.) is stored on the campaign.plan job payload.
export async function readStageInput(
  admin: SupabaseClient,
  campaignId: string,
  stage: string,
  shard = "0",
): Promise<Record<string, unknown>> {
  const { data, error } = await admin
    .from("campaign_jobs")
    .select("payload, generation")
    .eq("campaign_id", campaignId)
    .eq("stage", stage)
    .eq("shard", shard)
    .order("generation", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`readStageInput failed: ${error.message}`);
  return (data?.payload as Record<string, unknown>) ?? {};
}

export async function readStageOutputs(
  admin: SupabaseClient,
  campaignId: string,
  stage: string,
): Promise<Array<Record<string, any>>> {
  const { data, error } = await admin
    .from("campaign_stage_outputs")
    .select("shard, payload")
    .eq("campaign_id", campaignId)
    .eq("stage", stage)
    .order("shard", { ascending: true });
  if (error) throw new Error(`readStageOutputs failed: ${error.message}`);
  return ((data ?? []).map((row) => row.payload)) as Array<Record<string, any>>;
}

export async function completeJob(
  admin: SupabaseClient,
  job: Job,
  output: unknown,
  next: NextJob[] | null,
): Promise<void> {
  const { error } = await admin.rpc("campaign_complete", {
    p_job_id: job.job_id,
    p_msg_id: job.msg_id,
    p_output: output,
    p_next: next,
  });
  if (error) throw new Error(`campaign_complete failed: ${error.message}`);
}

export async function failJob(
  admin: SupabaseClient,
  job: Job,
  message: string,
  retryable = true,
): Promise<void> {
  const { error } = await admin.rpc("campaign_fail", {
    p_job_id: job.job_id,
    p_msg_id: job.msg_id,
    p_error: message.slice(0, 2000),
    p_retryable: retryable,
  });
  if (error) throw new Error(`campaign_fail failed: ${error.message}`);
}
