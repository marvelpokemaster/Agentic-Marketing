// Supabase queue backend adapter for the campaign routes.
// Mirrors the BackendCampaignState shape the routes already expect from FastAPI.

import { createHash } from "crypto";
import type { Campaign, CampaignAsset, Platform, Product } from "@/lib/types";
import type { Repo } from "@/lib/db/repo";
import { supabaseRpc, supabaseSelect } from "./rest";

export type ExecutionBackend = "railway" | "supabase";

export function executionBackendFor(
  campaign: Pick<Campaign, "workflow"> & { execution_backend?: string | null },
): ExecutionBackend {
  const explicit = campaign.execution_backend;
  if (explicit === "railway" || explicit === "supabase") return explicit;
  // Lead generation still depends on the Python browser/orchestrator path.
  if (campaign.workflow === "lead_generation") return "railway";
  const envDefault = process.env.CAMPAIGN_EXECUTION_BACKEND;
  if (envDefault === "railway" || envDefault === "supabase") return envDefault;
  return "supabase";
}

type JobRow = {
  stage: string;
  shard: string;
  state: "queued" | "running" | "done" | "dead";
  attempts: number;
  last_error: string | null;
  generation: number;
};

type RunRow = {
  stage: string;
  shard: string;
  state: "running" | "done" | "failed";
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  error: string | null;
};

type OutputRow = { stage: string; shard: string; payload: any };

const STAGE_TO_UI: Record<string, string> = {
  "campaign.plan": "planning",
  "research.search": "researching",
  "research.analyze": "analyzing",
  "campaign.strategy": "strategizing",
  "campaign.content": "generating_content",
  "campaign.creative": "generating_images",
};

const UI_STAGE_ORDER = [
  "planning",
  "researching",
  "analyzing",
  "strategizing",
  "generating_content",
  "generating_images",
];

const AGENT_LABELS: Record<string, string> = {
  planning: "🧠 Planner Agent",
  researching: "🔍 Research Agent",
  analyzing: "📊 Intelligence Agent",
  strategizing: "🎯 Strategy Agent",
  generating_content: "✍️ Content Agent",
  generating_images: "🎨 Creative Agent",
  ready: "🏁 Campaign Ready",
  failed: "✕ System Alert",
};

const STAGE_MESSAGES: Record<string, string> = {
  planning: "Building the research plan...",
  researching: "Searching competitors and market trends...",
  analyzing: "Curating the intelligence brief...",
  strategizing: "Building go-to-market strategy...",
  generating_content: "Writing post copy...",
  generating_images: "Generating and verifying visuals...",
  ready: "Campaign assets are ready for review.",
};

export async function startSupabaseCampaign(
  campaign: Campaign,
  product: Product | null,
  opts: { refresh_type?: string; resume?: boolean } = {},
): Promise<{ job_id: string | null; deduplicated: boolean; active?: boolean; generation?: number }> {
  const configData = ((campaign.config as any)?.data ?? {}) as Record<string, any>;
  const productDescription = product?.description ?? configData.product_description ?? "";
  const industry = configData.industry ?? product?.industry ?? "";
  const targetAudience = configData.target_audience ?? product?.target_audience ?? "";
  const payload = {
    product_name: campaign.product_name,
    product_description: productDescription,
    industry,
    target_audience: targetAudience,
    platforms: campaign.platforms ?? [],
    instructions: configData.instructions ?? "",
    workflow: campaign.workflow,
    refresh_type: opts.refresh_type ?? "none",
    resume: !!opts.resume,
  };
  const inputHash = createHash("md5")
    .update(
      [campaign.product_name, productDescription, industry, targetAudience]
        .join("|")
        .trim()
        .toLowerCase(),
    )
    .digest("hex");

  return supabaseRpc("campaign_start", {
    p_campaign_id: campaign.id,
    p_user_id: campaign.user_id,
    p_payload: payload,
    p_input_hash: inputHash,
  });
}

function stageStatusFromJobs(jobs: JobRow[]): "waiting" | "running" | "completed" | "failed" {
  if (jobs.length === 0) return "waiting";
  if (jobs.some((j) => j.state === "dead")) return "failed";
  if (jobs.every((j) => j.state === "done")) return "completed";
  if (jobs.some((j) => j.state === "running" || j.state === "done")) return "running";
  return "waiting";
}

// Copy fresh Supabase stage outputs into the campaign's top-level Firestore
// assets (matched by platform), so the UI cards and the publish route use the
// new copy and creative instead of the older assets created at campaign start.
export async function mirrorSupabaseAssets(
  repo: Repo,
  campaign: Campaign,
  assets: any[],
): Promise<boolean> {
  if (!Array.isArray(assets) || assets.length === 0) return false;
  let changed = false;
  for (const ai of assets) {
    const platform = ai?.platform as Platform | undefined;
    if (!platform) continue;
    const base = campaign.assets?.find((a) => a.platform === platform);
    if (!base) continue;
    // Never overwrite an asset that is already published, publishing or scheduled.
    if (base.status === "published" || base.status === "publishing" || base.status === "scheduled") continue;

    const patch: Partial<CampaignAsset> = {};
    if (typeof ai.headline === "string" && ai.headline) patch.headline = ai.headline;
    if (typeof ai.body === "string" && ai.body) patch.body = ai.body;
    if (typeof ai.cta === "string" && ai.cta) patch.cta = ai.cta;
    if (Array.isArray(ai.hashtags)) {
      patch.hashtags = ai.hashtags
        .map((h: unknown) => String(h).replace(/^#/, "").trim())
        .filter(Boolean);
    }
    if (typeof ai.creative_prompt === "string" && ai.creative_prompt) patch.creative_prompt = ai.creative_prompt;
    if (typeof ai.creative_url === "string" && ai.creative_url) {
      patch.creative_url = ai.creative_url;
      patch.status = "ready" as any;
    }
    if (Object.keys(patch).length === 0) continue;
    await repo.updateAsset(campaign.id, base.id, { ...patch, error: null });
    changed = true;
  }
  return changed;
}

export async function getSupabaseCampaignState(campaignId: string): Promise<any | null> {
  const [jobs, runs, outputs] = await Promise.all([
    supabaseSelect<JobRow>("campaign_jobs", {
      select: "stage,shard,state,attempts,last_error,generation",
      campaign_id: `eq.${campaignId}`,
      order: "generation.desc",
    }),
    supabaseSelect<RunRow>("campaign_stage_runs", {
      select: "stage,shard,state,started_at,finished_at,duration_ms,error",
      campaign_id: `eq.${campaignId}`,
      order: "started_at.desc",
    }),
    supabaseSelect<OutputRow>("campaign_stage_outputs", {
      select: "stage,shard,payload",
      campaign_id: `eq.${campaignId}`,
    }),
  ]);

  if (jobs.length === 0) return null;

  // Pick the latest generation per stage. A manual stage retry creates a new
  // generation for one stage only, so a single global generation would hide
  // the other stages from the UI.
  const latestGenByStage = new Map<string, number>();
  for (const job of jobs) {
    const prev = latestGenByStage.get(job.stage);
    if (prev === undefined || job.generation > prev) latestGenByStage.set(job.stage, job.generation);
  }
  const currentJobs = jobs.filter((j) => j.generation === latestGenByStage.get(j.stage));
  const latestRunByKey = new Map<string, RunRow>();
  for (const run of runs) {
    const key = `${run.stage}:${run.shard}`;
    if (!latestRunByKey.has(key)) latestRunByKey.set(key, run);
  }

  const stages: Record<string, any> = {};
  const failedJob = currentJobs.find((j) => j.state === "dead");

  for (const uiStage of UI_STAGE_ORDER) {
    const matching = currentJobs.filter((j) => STAGE_TO_UI[j.stage] === uiStage);
    const status = stageStatusFromJobs(matching);
    const matchingRuns = matching
      .map((j) => latestRunByKey.get(`${j.stage}:${j.shard}`))
      .filter((r): r is RunRow => Boolean(r));
    const startedAt = matchingRuns.length
      ? matchingRuns.reduce((min, r) => (r.started_at < min ? r.started_at : min), matchingRuns[0].started_at)
      : undefined;
    const finishedAt = status === "completed"
      ? matchingRuns
          .map((r) => r.finished_at ?? r.started_at)
          .reduce((max, t) => (t > max ? t : max), matchingRuns[0]?.finished_at ?? startedAt ?? "")
      : undefined;
    const durationMs = matchingRuns.reduce((sum, r) => sum + (r.duration_ms ?? 0), 0);

    const info: Record<string, any> = { status };
    if (startedAt) info.started_at = startedAt;
    if (finishedAt) info.finished_at = finishedAt;
    if (status === "completed" && durationMs > 0) info.duration = Math.round(durationMs / 100) / 10;
    if (status === "failed") {
      const err = matching.find((j) => j.state === "dead")?.last_error;
      if (err) info.error = err;
    }
    stages[uiStage] = info;
  }

  const allCreativeDone =
    currentJobs.some((j) => j.stage === "campaign.creative") &&
    currentJobs.filter((j) => j.stage === "campaign.creative").every((j) => j.state === "done");
  const allDone = UI_STAGE_ORDER.every((s) => stages[s].status === "completed") && allCreativeDone;

  let currentStage: string;
  if (failedJob) currentStage = STAGE_TO_UI[failedJob.stage] ?? "planning";
  else if (allDone) currentStage = "ready";
  else currentStage = UI_STAGE_ORDER.find((s) => stages[s].status !== "completed") ?? "planning";

  const status = failedJob ? "failed" : allDone ? "ready" : "running";

  const outputFor = (stage: string, shard = "0") =>
    outputs.find((o) => o.stage === stage && o.shard === shard)?.payload ?? null;

  const planner = outputFor("campaign.plan");
  const researchReport = outputFor("research.analyze");
  const strategy = outputFor("campaign.strategy");
  const assets = outputs
    .filter((o) => o.stage === "campaign.creative" && o.payload)
    .map((o) => ({ id: o.shard, campaign_id: campaignId, ...o.payload }));

  const results: Record<string, any> = {};
  if (planner) results.planner = planner;
  if (researchReport) results.research_report = researchReport;
  if (strategy) results.strategy = strategy;
  if (assets.length > 0) results.assets = assets;

  const execution = {
    current_agent: AGENT_LABELS[currentStage] ?? "System",
    current_message: failedJob
      ? `Failed at stage '${currentStage}': ${failedJob.last_error ?? "unknown error"}`
      : STAGE_MESSAGES[currentStage] ?? "Working...",
    stage: currentStage === "ready" || failedJob ? currentStage : currentStage,
    stages,
    failed_stage: failedJob ? currentStage : null,
    error_message: failedJob?.last_error ?? null,
  };

  return {
    campaign_id: campaignId,
    status,
    assets,
    leads: [],
    results,
    research_report: researchReport ?? undefined,
    execution,
  };
}
