"""CSV exporter writing qualified opportunities to data/rfps.csv without duplicates."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

import pandas as pd

import config

logger = logging.getLogger(__name__)


def export_csv(rows: list[dict[str, Any]], path: Path | None = None) -> Path:
    """Merge new qualified opportunities with existing CSV and deduplicate by URL."""
    target = path or config.CSV_PATH
    target.parent.mkdir(parents=True, exist_ok=True)

    new_df = pd.DataFrame(rows).reindex(columns=config.EXPORT_COLUMNS).fillna("")
    if target.exists():
        try:
            old_df = pd.read_csv(target).reindex(columns=config.EXPORT_COLUMNS).fillna("")
            combined = pd.concat([old_df, new_df], ignore_index=True)
        except Exception as exc:
            logger.warning("[csv] Failed reading existing %s (%s); recreating.", target, exc)
            combined = new_df
    else:
        combined = new_df

    combined = combined.drop_duplicates(subset=["Opportunity URL"], keep="last")
    combined.to_csv(target, index=False, encoding="utf-8-sig")
    logger.info("[csv] Wrote %d rows to %s.", len(combined), target)
    return target
