// research-worker — handles research.search (SerpAPI), research.extract
// (page fetch + simple extraction) and research.analyze (Gemini analyst).
//
// Search normalization mirrors research/normalizers/serpapi.py; the analyst
// prompt is ported verbatim from marketing_agent/capabilities/analyst.py.

import { generateJson } from "../_shared/gemini.ts";
import { fetchJsonWithRetry, fetchWithTimeout } from "../_shared/http.ts";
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
  readStageOutputs,
} from "../_shared/jobs.ts";

type Product = {
  productName: string;
  productDescription: string;
  industry: string | null;
  targetAudience: string | null;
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

function dedupe<T>(items: T[], keyFn: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const key = (keyFn(item) ?? "").trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

// ── research.search (SerpAPI) ──────────────────────────────────────────────────

async function handleSearch(job: Job): Promise<HandlerResult> {
  const query = String(job.payload.query ?? "").trim();
  if (!query) throw new NonRetryableJobError("research.search job has no query");
  const apiKey = Deno.env.get("SERPAPI_API_KEY") ?? "";
  if (!apiKey) throw new NonRetryableJobError("SERPAPI_API_KEY is not set");

  // Shared sliding-window limiter in Postgres (replaces the per-process list).
  const admin = adminClient();
  const rawLimit = Number(Deno.env.get("SERPAPI_RATE_LIMIT_PER_MIN") ?? "30");
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 30;
  const { data: allowed, error: rateError } = await admin.rpc("serpapi_try_acquire", {
    p_limit: limit,
  });
  if (rateError) throw new Error(`rate limiter failed: ${rateError.message}`);
  if (allowed === false) throw new Error(`SerpAPI rate limit reached (${limit}/min); retry later`);

  const url = `https://serpapi.com/search.json?q=${encodeURIComponent(query)}&api_key=${apiKey}&num=5`;
  const raw = await fetchJsonWithRetry<Record<string, any>>(
    url,
    { method: "GET" },
    { timeoutMs: 20_000, maxAttempts: 3, backoffMs: 2_000 },
  );
  if (raw?.error) throw new Error(`SerpAPI error: ${String(raw.error)}`);

  const competitors = (raw.organic_results ?? []).filter((r: any) => r && typeof r === "object").map(
    (r: any) => ({
      name: String(r.title ?? "Unknown"),
      domain: String(r.link ?? ""),
      provider: "SerpAPI",
      confidence: Number(r.position ?? 10) <= 3 ? 0.9 : 0.7,
      source_url: String(r.link ?? ""),
    }),
  );
  const news = (raw.news_results ?? []).filter((n: any) => n && typeof n === "object").map((n: any) => ({
    title: String(n.title ?? ""),
    url: String(n.link ?? ""),
    source: String(n.source ?? "Unknown Source"),
    published_at: String(n.date ?? ""),
    provider: "SerpAPI",
    confidence: 0.9,
    source_url: String(n.link ?? ""),
  }));
  const trends = (raw.related_searches ?? []).filter((t: any) => t && typeof t === "object").map(
    (t: any) => ({
      keyword: String(t.query ?? ""),
      volume: null,
      provider: "SerpAPI",
      confidence: 0.8,
      source_url: String(t.link ?? ""),
    }),
  );
  const audience = (raw.people_also_ask ?? []).filter((q: any) => q && typeof q === "object").map(
    (q: any) => ({
      segment: String(q.question ?? "Unknown Interest"),
      provider: "SerpAPI",
      confidence: 0.7,
      source_url: String(q.link ?? ""),
    }),
  );
  const kg = raw.knowledge_graph;
  if (kg && typeof kg === "object" && kg.title) {
    competitors.push({
      name: String(kg.title),
      domain: String(kg.website ?? ""),
      provider: "SerpAPI",
      confidence: 0.95,
      source_url: String(kg.website ?? ""),
    });
  }

  return {
    output: { query, competitors, news, trends, audience, technologies: [] },
    next: [{ stage: "research.analyze", shard: "0" }],
  };
}

// ── research.extract (page text + contact hints) ───────────────────────────────

function stripHtml(html: string): string {
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function handleExtract(job: Job): Promise<HandlerResult> {
  const url = String(job.payload.url ?? "").trim();
  if (!url) throw new NonRetryableJobError("research.extract job has no url");

  const userAgent = Deno.env.get("USER_AGENT") ??
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
  const res = await fetchWithTimeout(
    url,
    { method: "GET", headers: { "User-Agent": userAgent }, redirect: "follow" },
    15_000,
  );
  if (!res.ok) throw new Error(`extract fetch failed: HTTP ${res.status}`);
  const html = (await res.text()).slice(0, 750_000);
  const title = (html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] ?? "").trim();
  const emails = Array.from(
    new Set(html.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) ?? []),
  )
    .filter((e) => !/\.(png|jpg|jpeg|gif|svg|webp)$/i.test(e))
    .slice(0, 5);
  const phones = Array.from(new Set(html.match(/\+?\d[\d\s\-().]{7,}\d/g) ?? [])).slice(0, 5);

  return {
    output: {
      url,
      title: title.slice(0, 200),
      text_excerpt: stripHtml(html).slice(0, 2000),
      emails,
      phones,
    },
    next: null,
  };
}

// ── research.analyze (analyst prompt from analyst.py) ──────────────────────────

function analystPrompt(p: Product, raw: Record<string, any>): string {
  const intel = raw.intelligence ?? {};
  return (
    "You are a Senior Marketing Research Analyst working at a global digital marketing agency.\n" +
    "You are NOT a search engine or simple summarizer. Your goal is to convert noisy search engine output into an executive research brief that a marketing strategist will use.\n\n" +
    "PRODUCT CONTEXT:\n" +
    `- Name: ${p.productName}\n` +
    `- Description: ${p.productDescription}\n` +
    `- Industry: ${p.industry || "General Tech/SaaS"}\n` +
    `- Target Audience: ${p.targetAudience || "General Audience"}\n\n` +
    "RAW UNFILTERED SEARCH RESULTS:\n" +
    `- Competitor Candidates: ${JSON.stringify((intel.competitors ?? []).slice(0, 15))}\n` +
    `- Trend Candidates: ${JSON.stringify((intel.trends ?? []).slice(0, 15))}\n` +
    `- News Items: ${JSON.stringify((intel.news ?? []).slice(0, 10))}\n` +
    `- Audience Candidates: ${JSON.stringify((intel.audience ?? []).slice(0, 10))}\n` +
    `- Tech Items: ${JSON.stringify((intel.technologies ?? []).slice(0, 10))}\n\n` +
    "SELECTION & ANALYST RULES:\n" +
    "1. Search Result != Competitor: PCMag, Reddit, G2, Medium, Capterra, Wikipedia, comparison blogs, and Top 10 lists are INFORMATION SOURCES, NOT competitors. REJECT them as competitors. Infer real product companies selling competing solutions (e.g. ClickUp, Notion, Monday.com, Slack).\n" +
    "2. Quality over Quantity: Select ONLY high-relevance entries.\n" +
    "3. Deduplicate: Merge multiple mentions of the same brand or trend.\n" +
    "4. Reason Required: Every single item MUST contain a concise 1-2 sentence analyst justification ('reason').\n" +
    "5. Limits: Max 5 competitors, Max 5 market_trends, Max 3 industry_news, Max 5 audience_segments, Max 5 technologies, Max 3 opportunities, Max 3 risks.\n\n" +
    "RETURN ONLY VALID JSON WITH THIS EXACT STRUCTURE:\n" +
    "{\n" +
    '  "competitors": [{"name": "...", "website": "...", "reason": "...", "confidence": 0.94}],\n' +
    '  "market_trends": [{"title": "...", "reason": "...", "confidence": 0.90}],\n' +
    '  "industry_news": [{"title": "...", "summary": "...", "source": "...", "reason": "..."}],\n' +
    '  "audience_segments": [{"segment": "...", "reason": "..."}],\n' +
    '  "technologies": [{"name": "...", "reason": "..."}],\n' +
    '  "opportunities": [{"opportunity": "...", "reason": "..."}],\n' +
    '  "risks": [{"risk": "...", "reason": "..."}]\n' +
    "}"
  );
}

function fallbackIntelligence(productName: string, raw: Record<string, any>) {
  const bad = ["pcmag", "reddit", "g2", "medium", "capterra", "wikipedia", "top 10"];
  const competitors = (raw.competitors ?? [])
    .filter((c: any) => c?.name && !bad.some((b) => String(c.name).toLowerCase().includes(b)))
    .slice(0, 5)
    .map((c: any) => ({
      name: String(c.name),
      domain: c.domain ?? null,
      reason: `Direct market competitor for ${productName}.`,
      confidence: 0.85,
      provider: "SerpAPI Analyst",
    }));
  const trends = (raw.trends ?? []).filter((t: any) => t?.keyword).slice(0, 5).map((t: any) => ({
    keyword: String(t.keyword),
    reason: `Emerging industry trend in ${productName} category.`,
    confidence: 0.85,
    provider: "SerpAPI Analyst",
  }));
  const news = (raw.news ?? []).filter((n: any) => n?.title).slice(0, 3).map((n: any) => ({
    title: String(n.title),
    source: n.source ?? "Market News",
    summary: "Key industry announcement.",
    reason: "Relevant news event impacting market dynamics.",
    provider: "SerpAPI Analyst",
  }));
  const audience = (raw.audience ?? []).filter((a: any) => a?.segment).slice(0, 5).map((a: any) => ({
    segment: String(a.segment),
    reason: `Key buyer persona for ${productName}.`,
    provider: "SerpAPI Analyst",
  }));
  const technologies = (raw.technologies ?? []).filter((t: any) => t?.name).slice(0, 5).map((t: any) => ({
    name: String(t.name),
    reason: `Core technology stack element for ${productName}.`,
    provider: "SerpAPI Analyst",
  }));
  return {
    competitors,
    trends,
    news,
    audience,
    technologies,
    opportunities: [{
      opportunity: "AI-driven workflow automation",
      reason: `Unmet user demand for rapid task execution in ${productName} domain.`,
      provider: "SerpAPI Analyst",
    }],
    risks: [{
      risk: "Rapid market entry by incumbent SaaS platforms",
      reason: "Incumbents bundling competing features into existing subscriptions.",
      provider: "SerpAPI Analyst",
    }],
  };
}

async function handleAnalyze(job: Job): Promise<HandlerResult> {
  const admin = adminClient();
  const base = await readStageInput(admin, job.campaign_id, "campaign.plan");
  const p = productFromPayload({ ...base, ...job.payload });
  const outputs = await readStageOutputs(admin, job.campaign_id, "research.search");
  if (outputs.length === 0) throw new NonRetryableJobError("no research.search outputs found");

  const intelligenceRaw = {
    competitors: dedupe(outputs.flatMap((o) => o.competitors ?? []), (c: any) =>
      String(c?.domain || c?.name || "")),
    trends: dedupe(outputs.flatMap((o) => o.trends ?? []), (t: any) => String(t?.keyword ?? "")),
    news: dedupe(outputs.flatMap((o) => o.news ?? []), (n: any) => String(n?.url || n?.title || "")),
    audience: dedupe(outputs.flatMap((o) => o.audience ?? []), (a: any) => String(a?.segment ?? "")),
    technologies: dedupe(outputs.flatMap((o) => o.technologies ?? []), (t: any) => String(t?.name ?? "")),
  };
  const metadata = {
    completed_providers: ["SerpAPI"],
    failed_providers: [],
    partial_providers: [],
    execution_time: 0.0,
    schema_version: "2.0.0",
  };
  const rawReport = { metadata, intelligence: intelligenceRaw };

  const res = await generateJson<Record<string, any>>(analystPrompt(p, rawReport), { temperature: 0.2 });
  let intelligence: Record<string, unknown>;

  if (res && ((res.competitors?.length ?? 0) > 0 || (res.market_trends?.length ?? 0) > 0)) {
    const provider = "SerpAPI Senior Analyst";
    intelligence = {
      competitors: (res.competitors ?? []).slice(0, 5).filter((c: any) => c?.name).map((c: any) => ({
        name: String(c.name),
        domain: c.website ? String(c.website) : null,
        reason: String(c.reason ?? ""),
        confidence: Number(c.confidence ?? 0.9),
        provider,
      })),
      trends: (res.market_trends ?? []).slice(0, 5).filter((t: any) => t?.title).map((t: any) => ({
        keyword: String(t.title),
        reason: String(t.reason ?? ""),
        confidence: Number(t.confidence ?? 0.9),
        provider,
      })),
      news: (res.industry_news ?? []).slice(0, 3).filter((n: any) => n?.title).map((n: any) => ({
        title: String(n.title),
        summary: String(n.summary ?? ""),
        source: String(n.source ?? "Industry News"),
        reason: String(n.reason ?? ""),
        provider,
      })),
      audience: (res.audience_segments ?? []).slice(0, 5).filter((a: any) => a?.segment).map((a: any) => ({
        segment: String(a.segment),
        reason: String(a.reason ?? ""),
        provider,
      })),
      technologies: (res.technologies ?? []).slice(0, 5).filter((t: any) => t?.name).map((t: any) => ({
        name: String(t.name),
        reason: String(t.reason ?? ""),
        provider,
      })),
      opportunities: (res.opportunities ?? []).slice(0, 3).filter((o: any) => o?.opportunity).map(
        (o: any) => ({
          opportunity: String(o.opportunity),
          reason: String(o.reason ?? ""),
          provider,
        }),
      ),
      risks: (res.risks ?? []).slice(0, 3).filter((r: any) => r?.risk).map((r: any) => ({
        risk: String(r.risk),
        reason: String(r.reason ?? ""),
        provider,
      })),
    };
  } else {
    intelligence = fallbackIntelligence(p.productName || "the product", intelligenceRaw);
  }

  return {
    output: { metadata, intelligence },
    next: [{ stage: "campaign.strategy", shard: "0" }],
  };
}

// ── Worker entrypoint ──────────────────────────────────────────────────────────

const HANDLERS: Record<string, (job: Job) => Promise<HandlerResult>> = {
  "research.search": handleSearch,
  "research.extract": handleExtract,
  "research.analyze": handleAnalyze,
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
    await failJob(admin, job, `research-worker has no handler for stage ${job.stage}`, false);
    return json({ ok: false, stage: job.stage, error: "unsupported stage" }, 422);
  }

  try {
    const { output, next } = await handler(job);
    await completeJob(admin, job, output, next);
    return json({ ok: true, job_id: job.job_id, stage: job.stage });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[research-worker] ${job.stage} failed for ${job.job_id}: ${message}`);
    try {
      await failJob(admin, job, message, !(err instanceof NonRetryableJobError));
    } catch (failErr) {
      console.error(`[research-worker] failJob failed for ${job.job_id}: ${String(failErr)}`);
    }
    return json({ ok: false, job_id: job.job_id, error: message }, 500);
  }
});
