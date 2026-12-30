"""Optional Tender Aggregator RSS / JSON API collector (PDF Agent 2, Step 4 Method C).

Supports services such as DgMarket, GlobalTenders, TendersOnTime, or BidNet
when configured via AGGREGATOR_RSS_URL or AGGREGATOR_API_URL in .env.
"""

from __future__ import annotations

import logging
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from urllib.parse import urlparse

import requests

import config
from collectors.tender_collector import RfpItem

logger = logging.getLogger(__name__)


def _is_safe_http_url(url: str) -> bool:
    parsed = urlparse((url or "").strip())
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return False
    host = parsed.hostname.lower()
    if host in {"localhost"} or host.startswith(("127.", "10.", "192.168.", "169.254.")):
        return False
    return True


def collect_aggregator_feed() -> list[RfpItem]:
    """Fetch opportunities from a configured RSS/Atom feed or JSON aggregator API."""
    rss_url = getattr(config, "AGGREGATOR_RSS_URL", "").strip()
    api_url = getattr(config, "AGGREGATOR_API_URL", "").strip()
    api_key = getattr(config, "AGGREGATOR_API_KEY", "").strip()

    if not rss_url and not api_url:
        logger.info("[aggregator_feed] Skipped (AGGREGATOR_RSS_URL / AGGREGATOR_API_URL not set).")
        return []

    today = datetime.now(timezone.utc).date().isoformat()
    items: list[RfpItem] = []
    seen: set[str] = set()
    headers = {"User-Agent": config.USER_AGENT}

    if rss_url and _is_safe_http_url(rss_url):
        try:
            resp = requests.get(rss_url, headers=headers, timeout=config.REQUEST_TIMEOUT)
            resp.raise_for_status()
            root = ET.fromstring(resp.text)
            for node in root.findall(".//item") + root.findall(".//{http://www.w3.org/2005/Atom}entry"):
                title = (
                    node.findtext("title")
                    or node.findtext("{http://www.w3.org/2005/Atom}title")
                    or ""
                ).strip()
                link = (node.findtext("link") or "").strip()
                if not link:
                    atom_link = node.find("{http://www.w3.org/2005/Atom}link")
                    if atom_link is not None:
                        link = (atom_link.attrib.get("href") or "").strip()
                if not title or not link or link in seen:
                    continue
                seen.add(link)
                desc = (
                    node.findtext("description")
                    or node.findtext("{http://www.w3.org/2005/Atom}summary")
                    or ""
                ).strip()
                pub = (
                    node.findtext("pubDate")
                    or node.findtext("{http://www.w3.org/2005/Atom}updated")
                    or ""
                ).strip()[:10]
                items.append(
                    RfpItem(
                        source="aggregator_feed",
                        title=title[:200],
                        description=desc[:2000],
                        url=link,
                        country="Global",
                        published=pub,
                        collected_at=today,
                    )
                )
        except Exception as exc:
            logger.warning("[aggregator_feed] RSS fetch failed: %s", exc)

    if api_url and _is_safe_http_url(api_url):
        api_headers = dict(headers)
        api_headers["Accept"] = "application/json"
        if api_key:
            api_headers["Authorization"] = f"Bearer {api_key}"
        try:
            resp = requests.get(api_url, headers=api_headers, timeout=config.REQUEST_TIMEOUT)
            resp.raise_for_status()
            payload = resp.json()
            rows = (
                payload
                if isinstance(payload, list)
                else payload.get("items") or payload.get("results") or payload.get("data") or []
            )
            for row in rows:
                if not isinstance(row, dict):
                    continue
                title = str(row.get("title") or row.get("name") or "").strip()
                link = str(row.get("url") or row.get("link") or "").strip()
                if not title or not link or link in seen:
                    continue
                seen.add(link)
                items.append(
                    RfpItem(
                        source="aggregator_feed",
                        title=title[:200],
                        description=str(row.get("description") or row.get("summary") or "")[:2000],
                        url=link,
                        buyer=str(row.get("buyer") or row.get("organization") or "").strip(),
                        country=str(row.get("country") or "Global").strip(),
                        published=str(row.get("published") or row.get("publishedDate") or "")[:10],
                        deadline=str(row.get("deadline") or row.get("closingDate") or "")[:10],
                        value=str(row.get("value") or row.get("estimatedValue") or "").strip(),
                        collected_at=today,
                    )
                )
        except Exception as exc:
            logger.warning("[aggregator_feed] API fetch failed: %s", exc)

    logger.info("[aggregator_feed] collected %d item(s)", len(items))
    return items
