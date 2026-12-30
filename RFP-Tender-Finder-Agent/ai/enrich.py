"""Contact enrichment via Apollo.io and Hunter.io (PDF Agent 1, Step 11)."""

from __future__ import annotations

import logging
import time

import requests

import config

logger = logging.getLogger(__name__)

APOLLO_URL = "https://api.apollo.io/api/v1/mixed_people/search"
HUNTER_URL = "https://api.hunter.io/v2/domain-search"
TITLES = [
    "Founder",
    "CEO",
    "CTO",
    "Head of Sales",
    "Sales Operations",
    "Salesforce Administrator",
    "VP Sales",
]


def find_contact_apollo(company: str) -> dict:
    """Look up a decision-maker at a company using Apollo.io."""
    api_key = getattr(config, "APOLLO_API_KEY", "").strip()
    if not company or not api_key:
        return {}
    headers = {"X-Api-Key": api_key, "Content-Type": "application/json"}
    payload = {"q_organization_name": company, "person_titles": TITLES, "page": 1, "per_page": 1}
    try:
        resp = requests.post(APOLLO_URL, headers=headers, json=payload, timeout=30)
        resp.raise_for_status()
        people = resp.json().get("people", [])
        if people:
            p = people[0]
            return {
                "contact_name": f"{p.get('first_name', '')} {p.get('last_name', '')}".strip(),
                "contact_email": p.get("email", "") or "",
                "contact_title": p.get("title", "") or "",
                "enrichment_provider": "Apollo.io",
            }
    except Exception as exc:
        logger.warning("[enrich:apollo] %s: %s", company, exc)
    return {}


def find_contact_hunter(domain: str = "", company: str = "") -> dict:
    """Look up a company contact using Hunter.io domain search."""
    api_key = getattr(config, "HUNTER_API_KEY", "").strip()
    if not api_key or (not domain and not company):
        return {}
    params = {"api_key": api_key, "limit": 1}
    if domain:
        params["domain"] = domain
    else:
        params["company"] = company
    try:
        resp = requests.get(HUNTER_URL, params=params, timeout=30)
        resp.raise_for_status()
        emails = (resp.json().get("data") or {}).get("emails", [])
        if emails:
            e = emails[0]
            return {
                "contact_name": f"{e.get('first_name', '')} {e.get('last_name', '')}".strip(),
                "contact_email": e.get("value", "") or "",
                "contact_title": e.get("position", "") or "",
                "enrichment_provider": "Hunter.io",
            }
    except Exception as exc:
        logger.warning("[enrich:hunter] %s: %s", domain or company, exc)
    return {}


def enrich_leads(leads: list[dict], min_score: int = 7) -> list[dict]:
    """Enrich high-scoring items using Apollo.io first, then Hunter.io."""
    for lead in leads:
        score = int(lead.get("score") or lead.get("fit_score") or 0)
        company = str(lead.get("company") or lead.get("buyer") or "").strip()
        if score >= min_score and company:
            info = find_contact_apollo(company) or find_contact_hunter(company=company)
            if info:
                lead.update(info)
            time.sleep(1)
    return leads
