// Small fetch helpers shared by Edge Function workers.

export class HttpError extends Error {
  constructor(message: string, public status: number, public body: string) {
    super(message);
    this.name = "HttpError";
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export type RetryOptions = {
  timeoutMs?: number;
  maxAttempts?: number;
  backoffMs?: number;
  retryStatuses?: number[];
};

// JSON POST/GET with timeout and retry on transient HTTP/network errors.
export async function fetchJsonWithRetry<T>(
  url: string,
  init: RequestInit,
  opts: RetryOptions = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const maxAttempts = opts.maxAttempts ?? 3;
  const backoffMs = opts.backoffMs ?? 1_000;
  const retryStatuses = opts.retryStatuses ?? [429, 500, 502, 503, 504];

  let lastError: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetchWithTimeout(url, init, timeoutMs);
      if (!res.ok) {
        const body = (await res.text().catch(() => "")).slice(0, 500);
        if (retryStatuses.includes(res.status) && attempt < maxAttempts) {
          lastError = new HttpError(`HTTP ${res.status}`, res.status, body);
          await sleep(backoffMs * attempt);
          continue;
        }
        throw new HttpError(`HTTP ${res.status}: ${body}`, res.status, body);
      }
      return (await res.json()) as T;
    } catch (err) {
      if (err instanceof HttpError && !retryStatuses.includes(err.status)) throw err;
      lastError = err;
      if (attempt < maxAttempts) {
        await sleep(backoffMs * attempt);
        continue;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
