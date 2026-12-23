// Evidence ids and citation checks — mirrors marketing_agent/core/utils/evidence.py.

export type EvidenceItem = { id: string; field: string; value: unknown };

export function buildEvidence(
  facts: Record<string, unknown>,
  fields: string[],
): EvidenceItem[] {
  const items: EvidenceItem[] = [];
  for (const field of fields) {
    const value = facts[field];
    if (value === null || value === undefined) continue;
    if (typeof value === "string" && value.trim() === "") continue;
    if (Array.isArray(value) && value.length === 0) continue;
    items.push({ id: `E${items.length + 1}`, field, value });
  }
  return items;
}

export function checkCitations(
  result: unknown,
  validIds: Set<string>,
): { ok: boolean; reasons: string[] } {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return { ok: false, reasons: ["response is not a JSON object"] };
  }
  const data = result as Record<string, unknown>;
  const decision = String(data.decision ?? "draft").trim().toLowerCase();
  if (decision !== "draft") {
    return { ok: false, reasons: [`model chose ${decision}`] };
  }
  const used = data.evidence_ids_used;
  if (!Array.isArray(used) || used.length === 0) {
    return { ok: false, reasons: ["no evidence referenced"] };
  }
  const unknown = used.map(String).filter((id) => !validIds.has(id));
  if (unknown.length > 0) {
    return { ok: false, reasons: [`unknown evidence ids: ${unknown.join(", ")}`] };
  }
  return { ok: true, reasons: [] };
}
