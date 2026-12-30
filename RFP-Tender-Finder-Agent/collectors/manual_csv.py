"""Manual CSV importer for email alerts from portals that restrict automation
(such as India CPPP, GeM, CanadaBuys, AusTender, UAE portals, UNGM, and ADB).
"""

from __future__ import annotations

import csv
import logging
from pathlib import Path

import config
from collectors.tender_collector import RfpItem

logger = logging.getLogger(__name__)


def collect_manual(csv_path: Path | None = None) -> list[RfpItem]:
    """Load manually imported RFP entries from data/manual_rfps.csv."""
    path = csv_path or config.MANUAL_CSV_PATH
    if not path.exists():
        logger.info("[manual_csv] No file found at %s (skipping).", path)
        return []

    items: list[RfpItem] = []
    try:
        with path.open("r", newline="", encoding="utf-8-sig") as fh:
            reader = csv.DictReader(fh)
            for row in reader:
                title = (row.get("title") or "").strip()
                url = (row.get("url") or "").strip()
                if not title or not url:
                    continue
                items.append(
                    RfpItem(
                        source="manual_csv",
                        title=title,
                        description=(row.get("description") or "").strip(),
                        url=url,
                        buyer=(row.get("buyer") or "").strip(),
                        country=(row.get("country") or "").strip(),
                        published=(row.get("published") or "").strip(),
                        deadline=(row.get("deadline") or "").strip(),
                        value=(row.get("value") or "").strip(),
                    )
                )
    except Exception as exc:
        logger.error("[manual_csv] Failed reading %s: %s", path, exc)
        return []

    logger.info("[manual_csv] Loaded %d opportunities from %s.", len(items), path.name)
    return items
