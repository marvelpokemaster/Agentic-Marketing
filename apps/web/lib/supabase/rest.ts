// Minimal Supabase REST helpers for server routes (service role).
// Uses fetch directly so the web app does not need a new dependency.

function config(): { url: string; key: string } {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error("Supabase server env is not configured (NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY).");
  }
  return { url: url.replace(/\/$/, ""), key };
}

function headers(key: string): Record<string, string> {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
}

export async function supabaseRpc<T>(
  fn: string,
  args: Record<string, unknown>,
): Promise<T> {
  const { url, key } = config();
  const res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: headers(key),
    body: JSON.stringify(args),
    cache: "no-store",
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Supabase RPC ${fn} failed (${res.status}): ${body.slice(0, 300)}`);
  }
  return (await res.json()) as T;
}

export async function supabaseSelect<T>(
  table: string,
  params: Record<string, string>,
): Promise<T[]> {
  const { url, key } = config();
  const qs = new URLSearchParams(params);
  const res = await fetch(`${url}/rest/v1/${table}?${qs.toString()}`, {
    method: "GET",
    headers: headers(key),
    cache: "no-store",
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Supabase select ${table} failed (${res.status}): ${body.slice(0, 300)}`);
  }
  return (await res.json()) as T[];
}
