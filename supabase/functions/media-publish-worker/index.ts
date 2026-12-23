// media-publish-worker — handles campaign.creative (Pollinations image),
// campaign.publish and campaign.schedule (Meta Graph API).
//
// Mirrors marketing_agent/services/publishing/{image_generator,meta_facebook,meta_instagram}.py.

import { fetchWithTimeout, sleep } from "../_shared/http.ts";
import {
  adminClient,
  completeJob,
  failJob,
  isInternalAuthorized,
  type Job,
  json,
  NonRetryableJobError,
  readStageInput,
  readStageOutput,
} from "../_shared/jobs.ts";

type HandlerResult = { output: unknown; next: null };

const POLLINATIONS_BASE = "https://image.pollinations.ai/prompt";

function platformFromJob(job: Job): string {
  return String(job.payload.platform ?? job.shard ?? "instagram");
}

// ── campaign.creative ──────────────────────────────────────────────────────────

function imageDimensions(platform: string): { width: number; height: number } {
  if (platform === "instagram") return { width: 1080, height: 1080 };
  if (platform === "facebook") return { width: 1200, height: 630 };
  return { width: 1200, height: 627 };
}

function buildImageUrl(prompt: string, width: number, height: number): string {
  const params = new URLSearchParams({
    model: Deno.env.get("POLLINATIONS_MODEL") ?? "flux",
    width: String(width),
    height: String(height),
    nologo: "true",
    seed: String(Math.floor(Math.random() * 2 ** 31)),
  });
  return `${POLLINATIONS_BASE}/${encodeURIComponent(prompt.slice(0, 480))}?${params.toString()}`;
}

async function verifyImage(url: string): Promise<void> {
  const attempts = 3;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetchWithTimeout(url, { method: "GET" }, 30_000);
      if (res.ok) {
        const ctype = (res.headers.get("content-type") ?? "").toLowerCase();
        const buf = await res.arrayBuffer();
        if (ctype.includes("image") || ctype.includes("octet-stream") || buf.byteLength > 500) {
          return;
        }
      }
    } catch (err) {
      console.warn(`[media-publish-worker] image check ${attempt}/${attempts} failed: ${String(err)}`);
    }
    if (attempt < attempts) await sleep(2_000);
  }
  throw new Error("Generated image is unavailable from Pollinations after retries.");
}

async function handleCreative(job: Job): Promise<HandlerResult> {
  const admin = adminClient();
  const platform = platformFromJob(job);
  const content = (await readStageOutput(admin, job.campaign_id, "campaign.content", platform)) as
    | Record<string, any>
    | null;
  if (!content) throw new NonRetryableJobError(`no content output for platform ${platform}`);
  const base = await readStageInput(admin, job.campaign_id, "campaign.plan");
  const productName = String((job.payload.product_name ?? base.product_name) ?? "the product");

  const prompt = String(content.creative_prompt || `Professional product ad for ${productName}`);
  const { width, height } = imageDimensions(platform);
  const url = buildImageUrl(prompt, width, height);
  await verifyImage(url);

  const output = {
    campaign_id: job.campaign_id,
    platform,
    headline: content.headline ?? "",
    body: content.body ?? "",
    hashtags: content.hashtags ?? [],
    cta: content.cta ?? "",
    creative_prompt: prompt,
    creative_url: url,
    status: "ready",
    error: null,
  };
  return { output, next: null };
}

// ── campaign.publish / campaign.schedule (Meta Graph) ──────────────────────────

function captionFor(asset: Record<string, any>): string {
  const tags = (Array.isArray(asset.hashtags) ? asset.hashtags : [])
    .map((h: string) => `#${String(h).replace(/^#/, "")}`)
    .join(" ");
  return [asset.body, asset.cta, tags].filter((s) => s && String(s).trim()).join("\n\n");
}

async function graphPost(url: string, params: Record<string, string>): Promise<any> {
  const body = new URLSearchParams(params);
  const res = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    },
    30_000,
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = data?.error ?? {};
    throw new Error(`Meta API failed (${res.status}): ${err.message ?? JSON.stringify(data)}`);
  }
  return data;
}

async function graphGet(url: string, params: Record<string, string>): Promise<any> {
  const qs = new URLSearchParams(params).toString();
  const res = await fetchWithTimeout(`${url}?${qs}`, { method: "GET" }, 10_000);
  if (!res.ok) return null;
  return await res.json().catch(() => null);
}

async function handlePublish(job: Job): Promise<HandlerResult> {
  const admin = adminClient();
  const platform = platformFromJob(job);
  const content = (await readStageOutput(admin, job.campaign_id, "campaign.content", platform)) as
    | Record<string, any>
    | null;
  const creative = (await readStageOutput(admin, job.campaign_id, "campaign.creative", platform)) as
    | Record<string, any>
    | null;
  if (!content) throw new NonRetryableJobError(`no content output for platform ${platform}`);
  const asset = { ...content, creative_url: job.payload.creative_url ?? creative?.creative_url };
  if (!asset.creative_url) {
    throw new NonRetryableJobError(`no creative_url for platform ${platform}`);
  }

  // Pre-flight: Meta must be able to download the image.
  const imgCheck = await fetchWithTimeout(String(asset.creative_url), { method: "GET" }, 10_000).catch(
    () => null,
  );
  if (!imgCheck || !imgCheck.ok) {
    throw new Error("Creative image reference is unreachable.");
  }

  const graphVersion = Deno.env.get("META_GRAPH_VERSION") ?? "v21.0";
  const scheduledTime = job.payload.scheduled_time ? String(job.payload.scheduled_time) : null;
  const caption = captionFor(asset);

  if (platform === "facebook") {
    const token = Deno.env.get("META_ACCESS_TOKEN") ?? "";
    const pageId = Deno.env.get("META_PAGE_ID") ?? "";
    if (!token || !pageId) throw new NonRetryableJobError("META_ACCESS_TOKEN and META_PAGE_ID are required");
    const base = `https://graph.facebook.com/${graphVersion}`;
    const params: Record<string, string> = {
      url: String(asset.creative_url),
      caption,
      access_token: token,
    };
    if (scheduledTime) {
      const epoch = Math.floor(new Date(scheduledTime).getTime() / 1000);
      if (!Number.isFinite(epoch)) throw new NonRetryableJobError("invalid scheduled_time");
      params.published = "false";
      params.scheduled_publish_time = String(epoch);
    }
    const data = await graphPost(`${base}/${pageId}/photos`, params);
    const externalId = String(data.post_id ?? data.id ?? "");
    let publishedUrl: string | null = null;
    if (externalId) {
      const permalink = await graphGet(`${base}/${externalId}`, {
        fields: "permalink_url,link",
        access_token: token,
      }).catch(() => null);
      publishedUrl = permalink?.permalink_url ?? permalink?.link ?? null;
    }
    if (!publishedUrl) publishedUrl = `https://www.facebook.com/${pageId}`;
    return {
      output: {
        external_id: externalId,
        published_url: publishedUrl,
        platform,
        scheduled: Boolean(scheduledTime),
      },
      next: null,
    };
  }

  if (platform === "instagram") {
    const token = Deno.env.get("INSTAGRAM_ACCESS_TOKEN") || Deno.env.get("META_ACCESS_TOKEN") || "";
    let igUserId = Deno.env.get("META_IG_USER_ID") ?? "";
    if (!token) throw new NonRetryableJobError("INSTAGRAM_ACCESS_TOKEN or META_ACCESS_TOKEN is required");
    const base = `https://graph.instagram.com/${graphVersion}`;
    if (!igUserId) {
      const me = await graphGet(`${base}/me`, { access_token: token });
      if (!me?.id) throw new Error("Instagram /me failed; set META_IG_USER_ID");
      igUserId = String(me.id);
    }
    const container = await graphPost(`${base}/${igUserId}/media`, {
      image_url: String(asset.creative_url),
      caption,
      access_token: token,
    });
    if (!container?.id) throw new Error("Instagram /media did not return a container id");
    const published = await graphPost(`${base}/${igUserId}/media_publish`, {
      creation_id: String(container.id),
      access_token: token,
    });
    const externalId = String(published?.id ?? "");
    let publishedUrl: string | null = null;
    if (externalId) {
      const info = await graphGet(`${base}/${externalId}`, {
        fields: "permalink",
        access_token: token,
      }).catch(() => null);
      publishedUrl = info?.permalink ?? null;
    }
    if (!publishedUrl) {
      const user = await graphGet(`${base}/${igUserId}`, {
        fields: "username",
        access_token: token,
      }).catch(() => null);
      publishedUrl = user?.username ? `https://www.instagram.com/${user.username}` : "https://www.instagram.com/";
    }
    return {
      output: { external_id: externalId, published_url: publishedUrl, platform, scheduled: false },
      next: null,
    };
  }

  throw new NonRetryableJobError(`unsupported platform: ${platform}`);
}

// ── Worker entrypoint ──────────────────────────────────────────────────────────

const HANDLERS: Record<string, (job: Job) => Promise<HandlerResult>> = {
  "campaign.creative": handleCreative,
  "campaign.publish": handlePublish,
  "campaign.schedule": handlePublish,
};

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!isInternalAuthorized(req)) return json({ error: "Unauthorized" }, 401);

  let job: Job;
  try {
    job = (await req.json()) as Job;
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }
  if (!job?.job_id || !job?.msg_id || !job?.stage) {
    return json({ error: "Missing job fields" }, 400);
  }

  const admin = adminClient();
  const handler = HANDLERS[job.stage];
  if (!handler) {
    await failJob(admin, job, `media-publish-worker has no handler for stage ${job.stage}`, false);
    return json({ ok: false, stage: job.stage, error: "unsupported stage" }, 422);
  }

  try {
    const { output, next } = await handler(job);
    await completeJob(admin, job, output, next);
    return json({ ok: true, job_id: job.job_id, stage: job.stage });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[media-publish-worker] ${job.stage} failed for ${job.job_id}: ${message}`);
    try {
      await failJob(admin, job, message, !(err instanceof NonRetryableJobError));
    } catch (failErr) {
      console.error(`[media-publish-worker] failJob failed for ${job.job_id}: ${String(failErr)}`);
    }
    return json({ ok: false, job_id: job.job_id, error: message }, 500);
  }
});
