"""Jobs Data API collector for JSearch (RapidAPI) and Adzuna (PDF Agent 1, Step 5).

Uses official/licensed APIs instead of scraping Indeed, LinkedIn, or Glassdoor.
"""

from __future__ import annotations

import logging
import time

import requests

import config

logger = logging.getLogger(__name__)

JSEARCH_URL = "https://jsearch.p.rapidapi.com/search"
JOB_QUERIES = [
    "Salesforce Developer",
    "Salesforce Administrator",
    "Salesforce Consultant",
    "HubSpot Specialist",
    "HubSpot Developer",
]
JOB_COUNTRIES = ["us", "gb", "au", "ae", "in", "de", "fr", "nl"]


def collect_jobs_jsearch(date_posted: str = "week", pages: int = 1) -> list[dict]:
    """Collect CRM job postings via JSearch on RapidAPI."""
    rapid_key = getattr(config, "RAPIDAPI_KEY", "").strip()
    if not rapid_key:
        logger.info("[jobs:jsearch] Skipped (RAPIDAPI_KEY not set).")
        return []

    headers = {
        "X-RapidAPI-Key": rapid_key,
        "X-RapidAPI-Host": "jsearch.p.rapidapi.com",
    }
    items: list[dict] = []
    for query in JOB_QUERIES:
        for country in JOB_COUNTRIES:
            params = {
                "query": query,
                "country": country,
                "date_posted": date_posted,
                "num_pages": pages,
            }
            try:
                resp = requests.get(JSEARCH_URL, headers=headers, params=params, timeout=30)
                resp.raise_for_status()
                for job in resp.json().get("data", []):
                    location = ", ".join(filter(None, [job.get("job_city"), job.get("job_state"), job.get("job_country")]))
                    items.append(
                        {
                            "source": "jobs_jsearch",
                            "title": job.get("job_title", ""),
                            "text": (job.get("job_description") or "")[:3000],
                            "url": job.get("job_apply_link") or job.get("job_google_link") or "",
                            "company": job.get("employer_name", ""),
                            "location": location,
                            "posted_at": job.get("job_posted_at_datetime_utc", ""),
                        }
                    )
            except Exception as exc:
                logger.warning("[jobs:jsearch] %s / %s: %s", query, country, exc)
            time.sleep(1)

    logger.info("[jobs:jsearch] collected %d items", len(items))
    return items


def collect_jobs_adzuna(countries: list[str] | None = None) -> list[dict]:
    """Collect CRM job postings via the official Adzuna API (free-tier alternative)."""
    app_id = getattr(config, "ADZUNA_APP_ID", "").strip()
    app_key = getattr(config, "ADZUNA_APP_KEY", "").strip()
    if not app_id or not app_key:
        logger.info("[jobs:adzuna] Skipped (ADZUNA_APP_ID / ADZUNA_APP_KEY not set).")
        return []

    target_countries = countries or ["us", "gb", "au", "in"]
    items: list[dict] = []
    for country in target_countries:
        for query in ["Salesforce", "HubSpot"]:
            url = f"https://api.adzuna.com/v1/api/jobs/{country}/search/1"
            params = {
                "app_id": app_id,
                "app_key": app_key,
                "results_per_page": 20,
                "what": query,
            }
            try:
                resp = requests.get(url, params=params, timeout=30)
                resp.raise_for_status()
                for job in resp.json().get("results", []):
                    items.append(
                        {
                            "source": "jobs_adzuna",
                            "title": job.get("title", ""),
                            "text": (job.get("description") or "")[:3000],
                            "url": job.get("redirect_url", ""),
                            "company": (job.get("company") or {}).get("display_name", ""),
                            "location": (job.get("location") or {}).get("display_name", country.upper()),
                            "posted_at": job.get("created", ""),
                        }
                    )
            except Exception as exc:
                logger.warning("[jobs:adzuna] %s / %s: %s", country, query, exc)
            time.sleep(1)

    logger.info("[jobs:adzuna] collected %d items", len(items))
    return items
