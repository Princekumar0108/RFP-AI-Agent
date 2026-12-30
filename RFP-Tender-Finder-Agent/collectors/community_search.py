"""SerpAPI site: search helper for communities & social platforms (PDF Agent 1, Steps 6–7).

Covers Salesforce Trailblazer Community, HubSpot Community, public LinkedIn
pages, Quora, X, StackExchange, and Indie Hackers without direct scraping.
"""

from __future__ import annotations

import logging
import time

import requests

import config

logger = logging.getLogger(__name__)
SERP_URL = "https://serpapi.com/search.json"

TRAILBLAZER_PHRASES = [
    "looking for consultant",
    "need a partner",
    "implementation partner",
    "hire salesforce developer",
    "send SMS from salesforce",
    "AI calling salesforce",
    "integration help",
]

HUBSPOT_PHRASES = [
    "looking for hubspot consultant",
    "need hubspot partner",
    "hubspot implementation",
    "migrate to hubspot",
    "hubspot developer",
    "hubspot salesforce integration",
]

LINKEDIN_JOB_PHRASES = [
    "Salesforce Developer hiring",
    "Salesforce Consultant needed",
    "HubSpot Developer hiring",
    "Salesforce implementation partner",
]

LINKEDIN_POST_PHRASES = [
    "looking for Salesforce consultant",
    "need Salesforce developer",
    "recommend a HubSpot partner",
    "Salesforce implementation help",
]

SOCIAL_SITES = {
    "quora": "quora.com",
    "x": "x.com",
    "stackexchange": "salesforce.stackexchange.com",
    "indiehackers": "indiehackers.com",
}


def serp_search(query: str, num: int = 20, tbs: str = "qdr:m") -> list[dict]:
    """Run a compliant Google Search query via SerpAPI."""
    api_key = getattr(config, "SERPAPI_KEY", "").strip()
    if not api_key:
        return []
    params = {"engine": "google", "q": query, "num": num, "tbs": tbs, "api_key": api_key}
    resp = requests.get(SERP_URL, params=params, timeout=40)
    resp.raise_for_status()
    return resp.json().get("organic_results", [])


def collect_site(source_name: str, site: str, phrases: list[str]) -> list[dict]:
    """Search a public domain via SerpAPI site: queries."""
    if not getattr(config, "SERPAPI_KEY", "").strip():
        logger.info("[%s] Skipped (SERPAPI_KEY not set).", source_name)
        return []
    items: list[dict] = []
    for phrase in phrases:
        query = f'site:{site} "{phrase}"'
        try:
            for res in serp_search(query):
                items.append(
                    {
                        "source": source_name,
                        "title": res.get("title", ""),
                        "text": res.get("snippet", ""),
                        "url": res.get("link", ""),
                        "posted_at": res.get("date", ""),
                    }
                )
        except Exception as exc:
            logger.warning("[%s] %s: %s", source_name, phrase, exc)
        time.sleep(1)
    logger.info("[%s] collected %d items", source_name, len(items))
    return items


def collect_trailblazer() -> list[dict]:
    return collect_site("trailblazer", "trailhead.salesforce.com", TRAILBLAZER_PHRASES)


def collect_hubspot() -> list[dict]:
    return collect_site("hubspot", "community.hubspot.com", HUBSPOT_PHRASES)


def collect_linkedin() -> list[dict]:
    return (
        collect_site("linkedin_jobs", "linkedin.com/jobs", LINKEDIN_JOB_PHRASES)
        + collect_site("linkedin_posts", "linkedin.com/posts", LINKEDIN_POST_PHRASES)
    )


def collect_quora_social() -> list[dict]:
    phrases = [
        "best salesforce consultant",
        "salesforce implementation partner recommend",
        "hubspot vs salesforce which consultant",
        "sms from salesforce",
        "ai cold calling crm",
    ]
    items: list[dict] = []
    for name, site in SOCIAL_SITES.items():
        items.extend(collect_site(name, site, phrases))
    return items
