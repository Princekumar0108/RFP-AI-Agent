"""United Kingdom procurement collectors: Contracts Finder & Find a Tender (OCDS).

Both APIs return Open Contracting Data Standard (OCDS) JSON with no API key required.
Supports cursor pagination (links.next) and official portal URL fallbacks.
"""

from __future__ import annotations

import logging
import re
from datetime import datetime, timedelta, timezone
from typing import Any

from collectors.tender_collector import RfpItem, request_with_retry

logger = logging.getLogger(__name__)

CONTRACTS_FINDER_URL = "https://www.contractsfinder.service.gov.uk/Published/Notices/OCDS/Search"
FIND_A_TENDER_URL = "https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages"

TARGET_RE = re.compile(
    r"\b(salesforce|hubspot|crm|website|web\s*design|web\s*app|web\s*application|"
    r"web\s*portal|cms|wordpress|drupal|sharepoint|dynamics|software|digital|"
    r"e-commerce|ecommerce|redesign|ipaas|api\s+integration|cloud|it\s+consult)\b",
    re.IGNORECASE,
)


def _parse_ocds_packages(packages: list[Any], source: str) -> list[RfpItem]:
    items: list[RfpItem] = []
    for pkg in packages:
        if not isinstance(pkg, dict):
            continue
        for rel in pkg.get("releases", []) or []:
            if not isinstance(rel, dict):
                continue
            tender = rel.get("tender") or {}
            title = str(tender.get("title") or "").strip()
            if not title:
                continue
            description = str(tender.get("description") or "").strip()
            if not TARGET_RE.search(f"{title} {description}"):
                continue

            raw_id = str(rel.get("id") or "")
            ocid = str(rel.get("ocid") or "")
            if raw_id.startswith("http"):
                url = raw_id
            elif source == "uk_find_a_tender" and ocid:
                url = f"https://www.find-tender.service.gov.uk/Notice/{ocid}"
            elif source == "uk_contracts_finder" and ocid:
                url = f"https://www.contractsfinder.service.gov.uk/Search/Results?&keywords={ocid}"
            else:
                continue

            value_obj = tender.get("value") or {}
            amount = value_obj.get("amount")
            currency = value_obj.get("currency", "GBP")
            value_str = f"{currency} {amount:,.0f}" if isinstance(amount, (int, float)) else ""

            buyer_obj = rel.get("buyer") or {}
            period_obj = tender.get("tenderPeriod") or {}
            deadline = str(period_obj.get("endDate") or "")[:10]
            published = str(rel.get("date") or "")[:10]

            items.append(
                RfpItem(
                    source=source,
                    title=title,
                    description=description[:2000],
                    url=url,
                    buyer=str(buyer_obj.get("name") or "").strip(),
                    country="United Kingdom",
                    published=published,
                    deadline=deadline,
                    value=value_str,
                )
            )
    return items


def _collect_paginated_ocds(
    base_url: str,
    params: dict[str, Any],
    source: str,
    max_pages: int = 3,
) -> list[RfpItem]:
    items: list[RfpItem] = []
    seen_urls: set[str] = set()
    next_url: str | None = base_url
    first_params: dict[str, Any] | None = params

    for _page in range(max_pages):
        if not next_url:
            break
        try:
            resp = request_with_retry("GET", next_url, params=first_params, timeout=60)
            first_params = None
            data = resp.json()
            packages = [data] if isinstance(data, dict) and "releases" in data else data.get("results", [])
            for item in _parse_ocds_packages(packages or [], source):
                if item.url not in seen_urls:
                    seen_urls.add(item.url)
                    items.append(item)
            links = data.get("links") if isinstance(data, dict) else None
            candidate = str(links.get("next") or "").strip() if isinstance(links, dict) else ""
            next_url = candidate if candidate.startswith("http") and candidate != next_url else None
        except Exception as exc:
            logger.error("[%s] Failed: %s", source, exc)
            break

    logger.info("[%s] Collected %d IT/CRM/web opportunities.", source, len(items))
    return items


def collect_uk_contracts_finder(days_back: int = 14, limit: int = 100, max_pages: int = 3) -> list[RfpItem]:
    """Fetch open IT/web/CRM tender notices from UK Contracts Finder OCDS API."""
    since = (datetime.now(timezone.utc) - timedelta(days=days_back)).strftime("%Y-%m-%dT00:00:00")
    return _collect_paginated_ocds(
        CONTRACTS_FINDER_URL,
        {"publishedFrom": since, "stages": "tender", "limit": limit},
        "uk_contracts_finder",
        max_pages=max_pages,
    )


def collect_uk_find_a_tender(days_back: int = 14, limit: int = 100, max_pages: int = 2) -> list[RfpItem]:
    """Fetch open IT/web/CRM tender notices from UK Find a Tender OCDS API."""
    since = (datetime.now(timezone.utc) - timedelta(days=days_back)).strftime("%Y-%m-%dT00:00:00")
    return _collect_paginated_ocds(
        FIND_A_TENDER_URL,
        {"updatedFrom": since, "stages": "tender", "limit": limit},
        "uk_find_a_tender",
        max_pages=max_pages,
    )


def collect_uk(days_back: int = 14) -> list[RfpItem]:
    """Run both UK OCDS collectors independently so one failure never stops the other."""
    return collect_uk_contracts_finder(days_back=days_back) + collect_uk_find_a_tender(days_back=days_back)
