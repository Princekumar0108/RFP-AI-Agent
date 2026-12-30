"""Free open-data Australia Federal AusTender OCDS collector (no API key required).

Endpoint from the Free Salesforce/HubSpot RFP APIs guide:
    GET https://api.tenders.gov.au/ocds/findByDates/contractPublished/{start}/{end}

Note: AusTender's public OCDS endpoint publishes contract award/notice records
rather than open pre-bid RFPs. Results are tagged clearly as ``[Contract Signal]``
with ``deadline=""`` so they help track active government CRM, Salesforce, HubSpot,
software, and web buyers (and upcoming renewals) without mixing contract end dates
with RFP submission deadlines.
"""

from __future__ import annotations

import logging
import re
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

import config
from collectors.tender_collector import RfpItem, request_with_retry

logger = logging.getLogger(__name__)

AUSTENDER_BASE = "https://api.tenders.gov.au/ocds/findByDates/contractPublished"
TARGET_HINT_RE = re.compile(
    r"\b(salesforce|hubspot|crm|customer\s+relationship|website|web\s*dev|web\s*design|web\s*app|web\s*portal|"
    r"cms|wordpress|drupal|sitecore|sharepoint|dynamics\s*365|power\s*platform|software|saas|"
    r"digital\s+(?:transformation|platform|service|portal|solution)|e-government|online\s+portal|"
    r"api\s+integration|system\s+integration|cloud\s+(?:migration|platform|application)|it\s+consult|ict\s+consult)\b",
    re.IGNORECASE,
)


def collect_austender(days_back: int | None = None, max_pages: int = 3) -> list[RfpItem]:
    """Fetch published CRM/Salesforce/HubSpot/web contracts from AusTender OCDS."""
    effective_days = max(1, min(int(days_back or config.RFP_DAYS_BACK), 30))
    end = datetime.now(timezone.utc)
    start = end - timedelta(days=effective_days)
    s_iso = start.strftime("%Y-%m-%dT%H:%M:%SZ")
    e_iso = end.strftime("%Y-%m-%dT%H:%M:%SZ")
    today_iso = end.date().isoformat()

    next_url: str | None = f"{AUSTENDER_BASE}/{s_iso}/{e_iso}"
    items: list[RfpItem] = []
    seen: set[str] = set()

    for _page in range(1, max(1, max_pages) + 1):
        if not next_url:
            break
        try:
            resp = request_with_retry(
                "GET",
                next_url,
                headers={"Accept": "application/json"},
                timeout=config.REQUEST_TIMEOUT,
            )
            payload = resp.json()
        except Exception as exc:
            logger.warning("[austender_ocds] Request failed: %s", exc)
            break

        releases = payload.get("releases") if isinstance(payload, dict) else None
        if not isinstance(releases, list) or not releases:
            break

        for rel in releases:
            if not isinstance(rel, dict):
                continue
            contracts = rel.get("contracts") or []
            c = contracts[0] if isinstance(contracts, list) and contracts and isinstance(contracts[0], dict) else {}
            tender = rel.get("tender") if isinstance(rel.get("tender"), dict) else {}
            contract_id = str(c.get("id") or rel.get("id") or rel.get("ocid") or "").strip()
            desc_raw = str(c.get("description") or tender.get("description") or "").strip()
            title_raw = desc_raw or str(tender.get("title") or c.get("title") or "").strip()
            if not contract_id or not title_raw:
                continue

            parties = rel.get("parties") or []
            buyer = ""
            if isinstance(parties, list):
                for party in parties:
                    if not isinstance(party, dict):
                        continue
                    roles = party.get("roles") or []
                    if isinstance(roles, list) and ("procuringEntity" in roles or "buyer" in roles):
                        buyer = str(party.get("name") or "").strip()
                        if buyer:
                            break

            if not TARGET_HINT_RE.search(f"{title_raw} {desc_raw} {buyer}"):
                continue
            if contract_id in seen:
                continue
            seen.add(contract_id)

            value = ""
            val_obj = c.get("value") if isinstance(c.get("value"), dict) else {}
            raw_amt = val_obj.get("amount")
            try:
                if raw_amt not in (None, ""):
                    value = f"{val_obj.get('currency') or 'AUD'} {float(raw_amt):,.0f}"
            except (TypeError, ValueError):
                value = ""

            period = c.get("period") if isinstance(c.get("period"), dict) else {}
            end_date = str(period.get("endDate") or "")[:10]
            published = str(c.get("dateSigned") or rel.get("date") or "")[:10]
            desc_parts = [
                f"AusTender OCDS published contract notice ({contract_id}).",
                desc_raw or title_raw,
            ]
            if end_date:
                desc_parts.append(f"Contract period ends: {end_date}.")
            if tender.get("procurementMethodDetails"):
                desc_parts.append(f"Method: {tender['procurementMethodDetails']}.")

            items.append(
                RfpItem(
                    source="austender_ocds",
                    title=f"[Contract Signal] {title_raw[:160]}",
                    description=" ".join(desc_parts)[:2000],
                    url=f"https://www.tenders.gov.au/Cn/Show/{quote(contract_id, safe='')}",
                    buyer=buyer or "Australian Federal Government",
                    country="Australia",
                    published=published,
                    deadline="",
                    value=value,
                    collected_at=today_iso,
                )
            )

        links = payload.get("links") if isinstance(payload, dict) else None
        candidate = str(links.get("next") or "").strip() if isinstance(links, dict) else ""
        next_url = candidate if candidate.startswith("https://") and candidate != next_url else None

    logger.info("[austender_ocds] Collected %d matching contract signal(s).", len(items))
    return items
