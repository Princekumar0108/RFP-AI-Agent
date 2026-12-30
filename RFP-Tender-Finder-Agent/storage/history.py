"""Persistent tracking of previously collected opportunities (data/rfp_seen.json)."""

from __future__ import annotations

import json
import logging
from pathlib import Path

import config

logger = logging.getLogger(__name__)


def load_seen(path: Path | None = None) -> set[str]:
    """Load previously seen normalized URL/title keys from JSON."""
    target = path or config.SEEN_PATH
    if not target.exists():
        return set()
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
        if isinstance(data, list):
            return {str(k) for k in data if k}
    except Exception as exc:
        logger.warning("[history] Could not read %s (%s); starting fresh.", target, exc)
    return set()


def save_seen(seen_keys: set[str], path: Path | None = None) -> None:
    """Save seen keys atomically to JSON."""
    target = path or config.SEEN_PATH
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.with_suffix(".tmp")
    tmp_path.write_text(json.dumps(sorted(seen_keys), indent=2), encoding="utf-8")
    tmp_path.replace(target)
