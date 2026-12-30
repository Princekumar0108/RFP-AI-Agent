"""Search engine discovery via SerpAPI for global and country-specific portals.

Requires SERPAPI_KEY in .env. Safely skips when not configured.
"""

from __future__ import annotations

import logging
import time
from typing import Any

import config
from collectors.tender_collector import RfpItem, request_with_retry

logger = logging.getLogger(__name__)

SERP_URL = "https://serpapi.com/search.json"

TOPICS = ["Salesforce", "HubSpot", "CRM implementation", "website redesign", "web design services"]
TERMS = ["request for proposal", "RFP", "invitation to tender", "expression of interest"]


def serp_search(query: str, num: int = 15, tbs: str = "qdr:m") -> list[dict[str, Any]]:
    """Run a Google search through SerpAPI."""
    params = {
        "engine": "google",
        "q": query,
        "num": num,
        "tbs": tbs,
        "api_key": config.SERPAPI_KEY,
    }
    resp = request_with_retry("GET", SERP_URL, params=params, timeout=40)
    data = resp.json()
    return data.get("organic_results", []) if isinstance(data, dict) else []


def collect_search_rfps() -> list[RfpItem]:
    """Search global web and official procurement portals via SerpAPI."""
    if not config.SERPAPI_KEY:
        logger.info("[search] Skipped: SERPAPI_KEY is not set in .env.")
        return []

    items: list[RfpItem] = []
    seen_urls: set[str] = set()

    def _add(results: list[dict[str, Any]], source: str, country: str) -> None:
        for res in results:
            if not isinstance(res, dict):
                continue
            link = str(res.get("link") or "").strip()
            title = str(res.get("title") or "").strip()
            if not link or not title or link in seen_urls:
                continue
            seen_urls.add(link)
            items.append(
                RfpItem(
                    source=source,
                    title=title,
                    description=str(res.get("snippet") or "").strip(),
                    url=link,
                    country=country,
                    published=str(res.get("date") or "").strip(),
                )
            )

    for topic in TOPICS:
        for term in TERMS:
            try:
                _add(serp_search(f'"{topic}" "{term}"', num=15, tbs="qdr:m"), "serpapi_search", "")
            except Exception as exc:
                logger.error("[search] Global query failed (%s / %s): %s", topic, term, exc)
            time.sleep(0.5)

    for country, sites in config.PORTAL_SITES.items():
        for site in sites:
            try:
                query = f"site:{site} (Salesforce OR HubSpot OR CRM OR website) (tender OR RFP)"
                _add(serp_search(query, num=10, tbs="qdr:m"), f"search_{site}", country)
            except Exception as exc:
                logger.error("[search] Portal query failed (%s): %s", site, exc)
            time.sleep(0.5)

    logger.info("[search] Collected %d search results.", len(items))
    return items
