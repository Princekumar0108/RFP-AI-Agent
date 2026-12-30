"""European Union TED (Tenders Electronic Daily) official Search API v3 collector.

No API key is required for public TED notice searches.
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from typing import Any

import config
from collectors.tender_collector import RfpItem, request_with_retry

logger = logging.getLogger(__name__)

TED_URL = "https://api.ted.europa.eu/v3/notices/search"


def _flatten_ted_value(value: Any) -> str:
    """TED v3 fields can return a string, list, or language-keyed dict."""
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, list):
        return ", ".join(_flatten_ted_value(v) for v in value if v)
    if isinstance(value, dict):
        if "eng" in value:
            return _flatten_ted_value(value["eng"])
        if "ENG" in value:
            return _flatten_ted_value(value["ENG"])
        for val in value.values():
            text = _flatten_ted_value(val)
            if text:
                return text
    return str(value).strip()


def collect_ted(days_back: int | None = None, limit: int = 50, max_pages: int = 2) -> list[RfpItem]:
    """Fetch recent EU tenders matching IT/web/software CPV codes."""
    days_back = days_back or config.RFP_DAYS_BACK
    since = (datetime.now(timezone.utc) - timedelta(days=days_back)).strftime("%Y%m%d")
    cpv_expr = " OR ".join(f"classification-cpv={code}" for code in config.TED_CPV_CODES)
    query = f"({cpv_expr}) AND publication-date>={since}"

    items: list[RfpItem] = []
    seen_pubs: set[str] = set()

    for page in range(1, max_pages + 1):
        body = {
            "query": query,
            "fields": [
                "publication-number",
                "notice-title",
                "buyer-name",
                "buyer-country",
                "deadline-receipt-tender-date-lot",
                "publication-date",
                "description-glo",
            ],
            "page": page,
            "limit": limit,
        }
        try:
            resp = request_with_retry("POST", TED_URL, json_body=body, timeout=60)
            payload = resp.json()
            notices = payload.get("notices", []) if isinstance(payload, dict) else []
            if not notices:
                break

            for notice in notices:
                if not isinstance(notice, dict):
                    continue
                pub = _flatten_ted_value(notice.get("publication-number"))
                if not pub or pub in seen_pubs:
                    continue
                seen_pubs.add(pub)

                title = _flatten_ted_value(notice.get("notice-title"))
                if not title:
                    continue

                deadline_raw = notice.get("deadline-receipt-tender-date-lot")
                if isinstance(deadline_raw, list):
                    deadline_raw = deadline_raw[0] if deadline_raw else ""
                deadline = _flatten_ted_value(deadline_raw)[:10]

                published = _flatten_ted_value(notice.get("publication-date"))[:10]
                buyer = _flatten_ted_value(notice.get("buyer-name"))
                country = _flatten_ted_value(notice.get("buyer-country")) or "European Union"
                description = _flatten_ted_value(notice.get("description-glo")) or (
                    "EU TED tender notice matching IT/web/software CPV classification."
                )

                items.append(
                    RfpItem(
                        source="ted_eu",
                        title=title,
                        description=description[:2500],
                        url=f"https://ted.europa.eu/en/notice/-/detail/{pub}",
                        buyer=buyer,
                        country=country,
                        published=published,
                        deadline=deadline,
                        value="",
                    )
                )

            if len(notices) < limit:
                break
        except Exception as exc:
            logger.error("[ted_eu] Page %d failed: %s", page, exc)
            break

    logger.info("[ted_eu] Collected %d opportunities.", len(items))
    return items
