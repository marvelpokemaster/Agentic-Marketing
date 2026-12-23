// llm-worker — handles the single-call LLM stages: campaign.plan,
// campaign.strategy and campaign.content (one platform per job).
//
// Prompts are ported verbatim from the Python capabilities so both backends
// produce the same JSON shape for the same inputs.

import { generateJson } from "../_shared/gemini.ts";
import {
  adminClient,
  completeJob,
  failJob,
  isInternalAuthorized,
  type Job,
  json,
  type NextJob,
  NonRetryableJobError,
  readStageInput,
  readStageOutput,
} from "../_shared/jobs.ts";

type Product = {
  productName: string;
  productDescription: string;
  industry: string | null;
  targetAudience: string | null;
};

type ResearchPlan = {
  search_queries: string[];
  keywords: string[];
  competitor_hypotheses: string[];
  industry_summary: string;
  research_focus: string;
};

type Strategy = {
  campaign_objective: string;
  target_audience: string;
  value_proposition: string;
  positioning: string;
  messaging_angle: string;
  tone: string;
  content_pillars: string[];
  recommended_platforms: string[];
  organic_vs_paid: string;
  recommended_budget: string;
  cta_strategy: string;
};

type HandlerResult = { output: unknown; next: NextJob[] | null };

function productFromPayload(payload: Record<string, unknown>): Product {
  return {
    productName: String(payload.product_name ?? ""),
    productDescription: String(payload.product_description ?? ""),
    industry: payload.industry ? String(payload.industry) : null,
    targetAudience: payload.target_audience ? String(payload.target_audience) : null,
  };
}

// ── campaign.plan (marketing_agent/capabilities/research_planner.py) ───────────

function plannerPrompt(p: Product): string {
  return (
    "You are an expert market research planner for a digital marketing agency.\n" +
    "Analyze the following product details:\n" +
    `- Product Name: ${p.productName}\n` +
    `- Description: ${p.productDescription}\n` +
    `- Industry: ${p.industry || "General SaaS / Tech"}\n` +
    `- Target Audience: ${p.targetAudience || "General audience"}\n\n` +
    "Generate a strategic research plan for market discovery and competitor analysis.\n" +
    "Return a JSON object with EXACTLY the following keys:\n" +
    "1. 'search_queries': List of 3 to 5 realistic, specific search engine queries to find competitors, industry trends, and user discussions. DO NOT just repeat the raw product name. (e.g. ['top AI workflow automation tools', 'ClickUp alternatives for teams'])\n" +
    "2. 'keywords': List of 5-8 relevant industry/product keywords\n" +
    "3. 'competitor_hypotheses': List of 3 likely competitor types or known companies\n" +
    "4. 'industry_summary': A 1-2 sentence overview of the market segment\n" +
    "5. 'research_focus': A 1-sentence statement on what this research aims to uncover\n"
  );
}

function plannerFallback(p: Product): ResearchPlan {
  const fallbackQueries = [
    `${p.productName} software alternatives`,
    `best ${p.productName} tools`,
    `top ${p.industry || "tech"} platforms 2026`,
    `${p.productName} reviews pricing`,
  ];
  return {
    search_queries: fallbackQueries.slice(0, 5),
    keywords: [p.productName, p.industry || "SaaS", "software", "tools"],
    competitor_hypotheses: ["Direct SaaS competitors", "Alternative tools"],
    industry_summary: `Market segment for ${p.productName} in ${p.industry || "technology"}.`,
    research_focus:
      `Analyze top competitors, target audience sentiment, and market trends for ${p.productName}.`,
  };
}

async function handlePlan(job: Job): Promise<HandlerResult> {
  const p = productFromPayload(job.payload);
  let plan = await generateJson<Partial<ResearchPlan>>(plannerPrompt(p), { temperature: 0.2 });
  let queries = Array.isArray(plan?.search_queries)
    ? plan!.search_queries.map((q) => String(q).trim()).filter(Boolean).slice(0, 5)
    : [];
  if (!plan || queries.length === 0) {
    const fallback = plannerFallback(p);
    plan = fallback;
    queries = fallback.search_queries;
  }
  const output: ResearchPlan = {
    search_queries: queries,
    keywords: Array.isArray(plan.keywords) ? plan.keywords.map(String) : [],
    competitor_hypotheses: Array.isArray(plan.competitor_hypotheses)
      ? plan.competitor_hypotheses.map(String)
      : [],
    industry_summary: String(plan.industry_summary ?? ""),
    research_focus: String(plan.research_focus ?? ""),
  };
  const next: NextJob[] = output.search_queries.map((query, idx) => ({
    stage: "research.search",
    shard: String(idx),
    payload: { query },
  }));
  return { output, next };
}

// ── campaign.strategy (marketing_agent/capabilities/strategy.py) ───────────────

function strategyPrompt(
  p: Product,
  reportSummary: string,
  plannerSummary: string,
  platforms: string[],
): string {
  return (
    "You are a Chief Marketing Officer formulating a comprehensive B2B/B2C Go-To-Market strategy.\n" +
    "Analyze the product details, competitive research, and research planner insights:\n" +
    `- Product Name: ${p.productName}\n` +
    `- Description: ${p.productDescription}\n` +
    `- Target Audience: ${p.targetAudience || "General Audience"}\n` +
    `- Preferred Platforms: ${
      platforms.length ? platforms.join(", ") : "Instagram, LinkedIn, Twitter"
    }\n` +
    `- Research Intelligence: ${reportSummary || "Standard market analysis"}\n` +
    `- Planner Direction: ${plannerSummary || "General market entry"}\n\n` +
    "Generate a complete Marketing Strategy. Return a JSON object with EXACTLY the following keys:\n" +
    "1. 'campaign_objective': Primary goal of this marketing push (1-2 sentences)\n" +
    "2. 'target_audience': Synthesized target buyer persona description\n" +
    "3. 'value_proposition': Core value proposition statement\n" +
    "4. 'positioning': Strategic market positioning statement\n" +
    "5. 'messaging_angle': Primary emotional or value hook for creative copy\n" +
    "6. 'tone': Brand voice and tone (e.g., Authoritative, Conversational, Premium)\n" +
    "7. 'content_pillars': List of 3-5 core strategic topic pillars for content generation\n" +
    "8. 'recommended_platforms': List of recommended channels (e.g. ['LinkedIn', 'Instagram', 'X/Twitter'])\n" +
    "9. 'organic_vs_paid': Recommendation on organic content vs paid ads balance\n" +
    "10. 'recommended_budget': Estimated monthly budget allocation recommendation\n" +
    "11. 'cta_strategy': Primary Call To Action strategy (e.g., 'Book a Demo', 'Start Free Trial')\n"
  );
}

function strategyFallback(p: Product, platforms: string[]): Strategy {
  return {
    campaign_objective:
      `Drive brand awareness and high-intent user acquisition for ${p.productName}.`,
    target_audience: p.targetAudience || "Tech-savvy professionals and decision makers.",
    value_proposition: `Transform efficiency with ${p.productName}.`,
    positioning: `The premier solution for modern teams in ${p.productName}.`,
    messaging_angle: "Save time, cut costs, and unlock productivity.",
    tone: "Professional, innovative, and results-oriented",
    content_pillars: ["Product Highlights", "Industry Insights", "Customer Success", "Feature Tutorials"],
    recommended_platforms: platforms.length ? platforms : ["LinkedIn", "Instagram", "Twitter/X"],
    organic_vs_paid: "70% Organic Content for Trust, 30% Paid Ads for Conversion",
    recommended_budget: "$1,500 - $3,000 / month initial testing budget",
    cta_strategy: "Direct call to action to visit product landing page and sign up.",
  };
}

async function handleStrategy(job: Job): Promise<HandlerResult> {
  const admin = adminClient();
  const base = await readStageInput(admin, job.campaign_id, "campaign.plan");
  const merged = { ...base, ...job.payload };
  const p = productFromPayload(merged);
  const platforms = Array.isArray(merged.platforms) && merged.platforms.length > 0
    ? (merged.platforms as unknown[]).map(String)
    : ["instagram", "facebook", "linkedin"];

  const report = (await readStageOutput(admin, job.campaign_id, "research.analyze", "0")) as
    | { intelligence?: Record<string, any> }
    | null;
  const planner = (await readStageOutput(admin, job.campaign_id, "campaign.plan", "0")) as
    | Record<string, any>
    | null;

  let reportSummary = "";
  if (report && report.intelligence) {
    const intel = report.intelligence;
    const comps = (intel.competitors ?? []).map((c: any) => c?.name).filter(Boolean);
    const trends = (intel.trends ?? []).map((t: any) => t?.keyword).filter(Boolean);
    const news = (intel.news ?? []).map((n: any) => n?.title).filter(Boolean);
    reportSummary = `Competitors: ${comps.slice(0, 5).join(", ")}; Trends: ${
      trends.slice(0, 5).join(", ")
    }; News: ${news.slice(0, 3).join(", ")}`;
  }
  const plannerSummary = planner
    ? `Focus: ${planner.research_focus}; Industry Summary: ${planner.industry_summary}`
    : "";

  const res = await generateJson<Partial<Strategy>>(
    strategyPrompt(p, reportSummary, plannerSummary, platforms),
    { temperature: 0.2 },
  );
  if (!res || !res.value_proposition) {
    // Match the Python fallback when the model is unavailable or off-schema.
    const output = strategyFallback(p, platforms);
    const next: NextJob[] = platforms.map((platform) => ({
      stage: "campaign.content",
      shard: platform,
      payload: { platform },
    }));
    return { output, next };
  }

  const output: Strategy = {
    campaign_objective: String(res.campaign_objective ?? ""),
    target_audience: String(res.target_audience ?? ""),
    value_proposition: String(res.value_proposition ?? ""),
    positioning: String(res.positioning ?? ""),
    messaging_angle: String(res.messaging_angle ?? ""),
    tone: String(res.tone ?? ""),
    content_pillars: Array.isArray(res.content_pillars) ? res.content_pillars.map(String) : [],
    recommended_platforms: Array.isArray(res.recommended_platforms)
      ? res.recommended_platforms.map(String)
      : [],
    organic_vs_paid: String(res.organic_vs_paid ?? ""),
    recommended_budget: String(res.recommended_budget ?? ""),
    cta_strategy: String(res.cta_strategy ?? ""),
  };
  const next: NextJob[] = platforms.map((platform) => ({
    stage: "campaign.content",
    shard: platform,
    payload: { platform },
  }));
  return { output, next };
}

// ── campaign.content (marketing_agent/capabilities/content.py) ─────────────────

function contentPrompt(
  p: Product,
  platform: string,
  plan: Record<string, unknown>,
  strategy: Record<string, any>,
): string {
  let stratContext = "";
  if (strategy && Object.keys(strategy).length > 0) {
    const pillars = Array.isArray(strategy.content_pillars)
      ? strategy.content_pillars.join(", ")
      : "";
    stratContext =
      `Marketing Strategy Context:\n` +
      `- Value Proposition: ${strategy.value_proposition ?? "N/A"}\n` +
      `- Messaging Angle: ${strategy.messaging_angle ?? "N/A"}\n` +
      `- Tone: ${strategy.tone ?? "N/A"}\n` +
      `- Content Pillars: ${pillars}\n` +
      `- CTA Strategy: ${strategy.cta_strategy ?? "N/A"}\n`;
  }
  return (
    `Write post copy for ${platform}.\n` +
    `Product: ${p.productName}\n` +
    `Description: ${p.productDescription}\n` +
    `Audience: ${p.targetAudience || "general"}\n` +
    `${stratContext}\n` +
    `Brief: ${JSON.stringify(plan)}\n\n` +
    "Return JSON with keys: headline, body, hashtags (list), cta, creative_prompt."
  );
}

async function handleContent(job: Job): Promise<HandlerResult> {
  const admin = adminClient();
  const base = await readStageInput(admin, job.campaign_id, "campaign.plan");
  const p = productFromPayload({ ...base, ...job.payload });
  const platform = String(job.payload.platform ?? job.shard ?? "instagram");
  const plan = { platform };
  const strategy = (await readStageOutput(admin, job.campaign_id, "campaign.strategy", "0")) ?? {};

  const data = await generateJson<Record<string, any>>(
    contentPrompt(p, platform, plan, strategy as Record<string, any>),
    { temperature: 0.2 },
  );
  if (!data || typeof data !== "object") {
    throw new Error("content model returned no JSON");
  }

  const output = {
    campaign_id: job.campaign_id,
    platform,
    headline: String(data.headline ?? ""),
    body: String(data.body ?? ""),
    hashtags: Array.isArray(data.hashtags) ? data.hashtags.map(String) : [],
    cta: String(data.cta ?? ""),
    creative_prompt: String(data.creative_prompt ?? ""),
    creative_url: null,
    status: "draft",
  };
  const next: NextJob[] = [{
    stage: "campaign.creative",
    shard: platform,
    payload: { platform },
  }];
  return { output, next };
}

// ── Worker entrypoint ──────────────────────────────────────────────────────────

const HANDLERS: Record<string, (job: Job) => Promise<HandlerResult>> = {
  "campaign.plan": handlePlan,
  "campaign.strategy": handleStrategy,
  "campaign.content": handleContent,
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
    await failJob(admin, job, `llm-worker has no handler for stage ${job.stage}`, false);
    return json({ ok: false, stage: job.stage, error: "unsupported stage" }, 422);
  }

  try {
    const { output, next } = await handler(job);
    await completeJob(admin, job, output, next);
    return json({ ok: true, job_id: job.job_id, stage: job.stage });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[llm-worker] ${job.stage} failed for ${job.job_id}: ${message}`);
    try {
      await failJob(admin, job, message, !(err instanceof NonRetryableJobError));
    } catch (failErr) {
      console.error(`[llm-worker] failJob failed for ${job.job_id}: ${String(failErr)}`);
    }
    return json({ ok: false, job_id: job.job_id, error: message }, 500);
  }
});
