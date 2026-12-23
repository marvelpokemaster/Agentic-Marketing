"""
Evidence records and citation checks for LLM-written drafts.

Rules adapted from the cold-outreach handoff:
- the model may cite only facts passed to it (no invented claims);
- a draft must cite at least one known evidence id;
- a model that answers manual_review, cites nothing, or cites unknown ids is rejected
  and the caller falls back to its own template.
"""

from typing import Any


def lead_evidence(lead: Any) -> list[dict]:
    """Build the list of citable facts for a lead, each with a stable id (E1, E2, ...)."""
    items: list[dict] = []
    meta = getattr(lead, "metadata", None) or {}

    def add(field: str, value: Any) -> None:
        if value is None:
            return
        if isinstance(value, str) and not value.strip():
            return
        if isinstance(value, (list, tuple, set)) and not value:
            return
        items.append({"id": f"E{len(items) + 1}", "field": field, "value": value})

    add("name", getattr(lead, "name", None))
    add("category", getattr(lead, "category", None))
    add("address", getattr(lead, "address", None))
    add("rating", getattr(lead, "rating", None))
    add("website", getattr(lead, "website", None))
    add("site_summary", meta.get("site_summary"))
    add("site_services", meta.get("site_services"))
    return items


def check_citations(result: Any, valid_ids: set[str]) -> tuple[bool, list[str]]:
    """Validate an LLM draft against the supplied evidence ids.

    Returns (ok, reasons). ok is True only for a draft that cites at least one
    known evidence id and no unknown ids.
    """
    if not isinstance(result, dict):
        return False, ["response is not a JSON object"]

    decision = str(result.get("decision") or "draft").strip().lower()
    if decision != "draft":
        return False, [f"model chose {decision}"]

    used = result.get("evidence_ids_used")
    if not isinstance(used, list) or not used:
        return False, ["no evidence referenced"]

    unknown = [str(i) for i in used if str(i) not in valid_ids]
    if unknown:
        return False, [f"unknown evidence ids: {', '.join(unknown)}"]

    return True, []
