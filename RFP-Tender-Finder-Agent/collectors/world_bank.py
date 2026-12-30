"""World Bank live Procurement Notices API v2 collector.

Fetches published Invitations for Bids & Requests for Expressions of Interest with real
submission deadlines (no API key required).
"""

from __future__ import annotations

import logging
import re

from collectors.tender_collector import RfpItem, request_with_retry
from processing.cleaner import normalize_date

logger = logging.getLogger(__name__)

WORLD_BANK_NOTICES_URL = "https://search.worldbank.org/api/v2/procnotices"

TARGET_RE = re.compile(
    r"\b(salesforce|hubspot|crm|website|web\s*design|web\s*app|web\s*application|"
    r"web\s*portal|portal|software|digital\s+transformation|digital\s+platform|"
    r"cms|wordpress|drupal|e-government|e-service|application\s+development|"
    r"api\s+integration|cloud\s+platform|it\s+consult|redesign)\b",
    re.IGNORECASE,
)


def collect_world_bank(rows: int = 30) -> list[RfpItem]:
    """Fetch open World Bank procurement notices matching CRM/web/software/digital work."""
    items: list[RfpItem] = []
    seen_ids: set[str] = set()

    for term in ("software", "website", "CRM", "digital portal", "web application", "information system"):
        params = {
            "format": "json",
            "qterm": term,
            "rows": rows,
            "os": 0,
        }
        try:
            resp = request_with_retry("GET", WORLD_BANK_NOTICES_URL, params=params, timeout=40)
            payload = resp.json()
            notices = payload.get("procnotices", []) if isinstance(payload, dict) else []
            if not isinstance(notices, list):
                continue

            for notice in notices:
                if not isinstance(notice, dict):
                    continue
                nid = str(notice.get("id") or "").strip()
                if not nid or nid in seen_ids:
                    continue

                status = str(notice.get("notice_status") or "").strip().lower()
                if status and status not in ("published", "active", "open"):
                    continue

                bid_desc = str(notice.get("bid_description") or "").strip()
                proj_name = str(notice.get("project_name") or "").strip()
                notice_type = str(notice.get("notice_type") or "Procurement Notice").strip()
                raw_text = re.sub(r"<[^>]+>", " ", str(notice.get("notice_text") or ""))
                notice_text = re.sub(r"\s+", " ", raw_text).strip()

                if not TARGET_RE.search(f"{bid_desc} {proj_name} {notice_text[:600]}"):
                    continue

                seen_ids.add(nid)
                title = (bid_desc or proj_name)[:180]
                if not title:
                    continue

                url = f"https://projects.worldbank.org/en/projects-operations/procurement-detail/{nid}"
                description = f"{notice_type}. Project: {proj_name}. {bid_desc}. {notice_text}".strip()[:2000]

                items.append(
                    RfpItem(
                        source="world_bank",
                        title=title,
                        description=description,
                        url=url,
                        buyer=str(notice.get("contact_organization") or proj_name or "World Bank").strip(),
                        country=str(notice.get("project_ctry_name") or "Global").strip(),
                        published=normalize_date(str(notice.get("noticedate") or "")),
                        deadline=normalize_date(str(notice.get("submission_deadline_date") or "")),
                        value="",
                    )
                )
        except Exception as exc:
            logger.error("[world_bank] Error querying '%s': %s", term, exc)

    logger.info("[world_bank] Collected %d open procurement notices.", len(items))
    return items
