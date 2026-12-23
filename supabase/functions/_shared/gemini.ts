// Gemini JSON client — mirrors marketing_agent/services/llm/gemini.py
// (same endpoint, 45s timeout, 2 attempts on 429/500/503, JSON response mode).

import { fetchWithTimeout, sleep } from "./http.ts";

export function geminiApiKey(): string {
  return Deno.env.get("GEMINI_API_KEY") ?? Deno.env.get("AI_PROVIDER_API_KEY") ?? "";
}

export function geminiModel(): string {
  return Deno.env.get("GEMINI_MODEL") ?? Deno.env.get("AI_MODEL") ?? "gemini-2.5-flash";
}

export function stripCodeFence(text: string): string {
  return text
    .trim()
    .replace(/^```json/, "")
    .replace(/^```/, "")
    .replace(/```$/, "")
    .trim();
}

export type GeminiOptions = {
  temperature?: number;
  timeoutMs?: number;
};

export async function generateJson<T = Record<string, unknown>>(
  prompt: string,
  opts: GeminiOptions = {},
): Promise<T | null> {
  const apiKey = geminiApiKey();
  if (!apiKey) {
    console.error("[gemini] API key not set");
    return null;
  }

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${geminiModel()}:generateContent?key=${apiKey}`;
  const payload = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: opts.temperature ?? 0.2,
      responseMimeType: "application/json",
    },
  };

  const maxAttempts = 2;
  const backoffSec = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
        opts.timeoutMs ?? 45_000,
      );

      if (!res.ok) {
        const errBody = (await res.text().catch(() => "")).slice(0, 500);
        if ([429, 500, 503].includes(res.status) && attempt < maxAttempts) {
          console.warn(
            `[gemini] ${res.status} (attempt ${attempt}/${maxAttempts}) — retrying in ${backoffSec * attempt}s`,
          );
          await sleep(backoffSec * attempt * 1000);
          continue;
        }
        console.error(`[gemini] call failed: HTTP ${res.status} — ${errBody}`);
        return null;
      }

      const body = await res.json();
      const text: string | undefined = body?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) return null;
      try {
        return JSON.parse(stripCodeFence(text)) as T;
      } catch {
        console.error("[gemini] response was not valid JSON");
        return null;
      }
    } catch (err) {
      console.error(`[gemini] call failed: ${String(err)}`);
      return null;
    }
  }
  return null;
}
