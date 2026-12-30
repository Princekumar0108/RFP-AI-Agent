"""Claude API opportunity evaluator and strict JSON validator.

Scores every opportunity from 0 to 10 based on the rubric:
  0-3: Not relevant
  4-5: Weak match
  6-7: Relevant
  8-10: Strong match
Only opportunities scoring >= RFP_MIN_SCORE (default 6) are saved as qualified.
"""

from __future__ import annotations

import json
import logging
import re
import time
from datetime import date
from typing import Any, Callable, Optional

import requests
from bs4 import BeautifulSoup

import config
from collectors.tender_collector import RfpItem, allowed_by_robots
from processing.cleaner import is_expired, normalize_date

logger = logging.getLogger(__name__)

VALID_CATEGORIES = {
    "Salesforce implementation & consulting",
    "HubSpot implementation & consulting",
    "CRM development & integration",
    "Website design & redesign",
    "Website development",
    "Web application development",
    "Digital transformation & IT consulting",
    "Not relevant",
}

VALID_RISKS = {"low", "medium", "high"}

SYSTEM_PROMPT = """You evaluate RFPs, tenders, and procurement opportunities for a consulting agency that specializes in:
- Salesforce implementation and consulting
- HubSpot implementation and consulting
- CRM development and integration
- Website design and redesign
- Website development
- Web application development
- Digital transformation and related IT consulting

Return ONLY a valid JSON object (no markdown fences, no extra prose) with these exact keys:
{
  "title": "opportunity title from source",
  "service_category": one of [
    "Salesforce implementation & consulting",
    "HubSpot implementation & consulting",
    "CRM development & integration",
    "Website design & redesign",
    "Website development",
    "Web application development",
    "Digital transformation & IT consulting",
    "Not relevant"
  ],
  "fit_score": integer 0 to 10,
  "summary": "2 concise sentences describing what the buyer needs",
  "why_it_matches": "1 concise sentence explaining why it fits or does not fit",
  "eligibility_risks": "low" | "medium" | "high",
  "eligibility_notes": "short note on local registration, clearance, prior local contracts, or empty",
  "remote_suitability": true | false | null,
  "estimated_value": "only exact value stated in source text, otherwise empty string",
  "deadline": "YYYY-MM-DD if stated in source text, otherwise empty string",
  "deadline_verified": true | false,
  "recommended_action": "short next step, e.g. Review & Bid, Check Eligibility, Partner Locally, or Skip"
}

Scoring guide:
- 0-3: Not relevant (construction, hardware-only, printing, unrelated supplies)
- 4-5: Weak match (generic IT staffing, minor mention of web/CRM)
- 6-7: Relevant (clear CRM, website, web app, or digital consulting fit with manageable risk)
- 8-10: Strong match (direct Salesforce, HubSpot, CRM, web redesign, or web app tender with low eligibility risk)

Never invent facts, budgets, or deadlines that are not present in the source text."""


def fetch_page_text(url: str, max_chars: int = 5000) -> str:
    """Optionally enrich short search snippets with permitted public page text."""
    if not url or not allowed_by_robots(url):
        return ""
    try:
        resp = requests.get(url, headers={"User-Agent": config.USER_AGENT}, timeout=20)
        if resp.status_code != 200:
            return ""
        soup = BeautifulSoup(resp.text, "lxml")
        for tag in soup(["script", "style", "nav", "footer", "header"]):
            tag.decompose()
        return re.sub(r"\s+", " ", soup.get_text(" ")).strip()[:max_chars]
    except Exception:
        return ""


def parse_and_validate_ai_response(raw_text: str, source_item: RfpItem) -> Optional[dict[str, Any]]:
    """Safely parse and strictly validate the AI JSON evaluation."""
    if not raw_text:
        return None
    start = raw_text.find("{")
    end = raw_text.rfind("}")
    if start == -1 or end == -1 or end <= start:
        logger.warning("[scorer] AI response did not contain a JSON object for %s", source_item.url)
        return None

    try:
        parsed = json.loads(raw_text[start : end + 1])
    except json.JSONDecodeError as exc:
        logger.warning("[scorer] Invalid JSON from AI for %s: %s", source_item.url, exc)
        return None

    if not isinstance(parsed, dict):
        return None

    raw_score = parsed.get("fit_score", 0)
    try:
        fit_score = max(0, min(10, int(round(float(raw_score)))))
    except (TypeError, ValueError):
        fit_score = 0

    category = str(parsed.get("service_category") or "Not relevant").strip()
    if category not in VALID_CATEGORIES:
        category = "Digital transformation & IT consulting" if fit_score >= 6 else "Not relevant"

    risk_level = str(parsed.get("eligibility_risks") or "medium").lower().strip()
    if risk_level not in VALID_RISKS:
        risk_level = "medium"

    remote_raw = parsed.get("remote_suitability")
    remote_ok: Optional[bool]
    if isinstance(remote_raw, bool):
        remote_ok = remote_raw
    else:
        remote_ok = None

    ai_deadline = normalize_date(str(parsed.get("deadline") or ""))
    verified_deadline = source_item.deadline or ai_deadline
    deadline_verified = bool(source_item.deadline) or (bool(ai_deadline) and bool(parsed.get("deadline_verified")))

    estimated_value = source_item.value or str(parsed.get("estimated_value") or "").strip()

    risk_notes = str(parsed.get("eligibility_notes") or "").strip()
    eligibility_display = risk_level if not risk_notes else f"{risk_level} — {risk_notes}"

    if remote_ok is True:
        remote_display = "Suitable"
    elif remote_ok is False:
        remote_display = "Local / On-site"
    else:
        remote_display = "Unclear"

    return {
        "Title": source_item.title,
        "Source": source_item.source,
        "Buyer": source_item.buyer,
        "Country": source_item.country,
        "Service Category": category,
        "Published Date": source_item.published,
        "Deadline": verified_deadline,
        "Deadline Verified": "Yes" if deadline_verified else "No",
        "Estimated Value": estimated_value,
        "Fit Score": fit_score,
        "Eligibility Risks": eligibility_display,
        "Remote Suitability": remote_display,
        "Summary": str(parsed.get("summary") or "").strip(),
        "Why It Matches": str(parsed.get("why_it_matches") or "").strip(),
        "Recommended Action": str(parsed.get("recommended_action") or "").strip(),
        "Opportunity URL": source_item.url,
        "Collection Date": source_item.collected_at,
        "Status": "New",
        "Outcome Notes": "",
    }


def _call_claude(item: RfpItem, text: str, outcome_feedback: list[str] | None = None) -> str:
    """Invoke Anthropic Messages API via the official anthropic SDK with retry."""
    import anthropic

    system_prompt = SYSTEM_PROMPT
    if outcome_feedback:
        bullets = "\n".join(f"- {note}" for note in outcome_feedback[:12])
        system_prompt += f"\n\nHistorical Win/Loss/No-bid lessons:\n{bullets}"

    client = anthropic.Anthropic(api_key=config.ANTHROPIC_API_KEY)
    user_content = (
        f"Source: {item.source}\n"
        f"Title: {item.title}\n"
        f"Buyer: {item.buyer}\n"
        f"Country: {item.country}\n"
        f"Published: {item.published}\n"
        f"Deadline: {item.deadline}\n"
        f"Estimated Value (source): {item.value}\n"
        f"Today's date: {date.today().isoformat()}\n"
        f"Description:\n{text[:4500]}\n\n"
        "Return only valid JSON."
    )
    last_err: Optional[Exception] = None
    for attempt in range(1, config.MAX_RETRIES + 1):
        try:
            response = client.messages.create(
                model=config.CLAUDE_MODEL,
                max_tokens=700,
                system=system_prompt,
                messages=[{"role": "user", "content": user_content}],
            )
            return response.content[0].text.strip()
        except Exception as exc:
            last_err = exc
            if attempt < config.MAX_RETRIES:
                wait = min(2 ** attempt, 16)
                logger.warning("[scorer] Claude error (attempt %d/%d): %s. Retrying in %ss.", attempt, config.MAX_RETRIES, exc, wait)
                time.sleep(wait)
    raise RuntimeError(f"Claude scoring failed after retries: {last_err}")


def score_rfps(
    items: list[RfpItem],
    *,
    min_score: int | None = None,
    llm_caller: Optional[Callable[[RfpItem, str], str]] = None,
    outcome_feedback: Optional[list[str]] = None,
) -> tuple[list[dict[str, Any]], int, int]:
    """Evaluate items with Claude (or injected llm_caller for testing).

    Returns (qualified_rows, evaluated_count, post_ai_expired_count).
    """
    threshold = config.RFP_MIN_SCORE if min_score is None else min_score
    caller = llm_caller or (lambda it, tx: _call_claude(it, tx, outcome_feedback=outcome_feedback))

    if llm_caller is None and not config.ANTHROPIC_API_KEY:
        logger.warning("[scorer] ANTHROPIC_API_KEY is not set in .env; skipping AI evaluation.")
        return [], 0, 0

    qualified: list[dict[str, Any]] = []
    evaluated = 0
    post_ai_expired = 0

    for item in items:
        text = item.description
        if item.source.startswith("search") and len(text) < 400:
            extra = fetch_page_text(item.url)
            if extra:
                text = f"{text} {extra}".strip()

        try:
            raw = caller(item, text)
            evaluated += 1
        except Exception as exc:
            logger.error("[scorer] Failed evaluating '%s': %s", item.title, exc)
            continue

        record = parse_and_validate_ai_response(raw, item)
        if not record:
            continue

        # Re-check expiry in case the deadline was extracted from body text
        if is_expired(record["Deadline"]):
            post_ai_expired += 1
            continue

        if record["Service Category"] == "Not relevant":
            continue

        if record["Fit Score"] >= threshold:
            qualified.append(record)

    qualified.sort(key=lambda r: (r["Deadline"] or "9999-12-31", -r["Fit Score"]))
    logger.info(
        "[scorer] Evaluated %d items -> %d qualified (score >= %d), %d expired after AI check.",
        evaluated,
        len(qualified),
        threshold,
        post_ai_expired,
    )
    return qualified, evaluated, post_ai_expired
