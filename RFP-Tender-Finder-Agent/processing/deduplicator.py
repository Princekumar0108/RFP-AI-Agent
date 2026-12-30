"""Duplicate detection using normalized URLs and normalized titles."""

from __future__ import annotations

from collectors.tender_collector import RfpItem
from processing.cleaner import normalize_title, normalize_url


def deduplicate_items(
    items: list[RfpItem],
    seen_keys: set[str] | None = None,
) -> tuple[list[RfpItem], int, set[str]]:
    """Remove duplicates within the batch and against previously seen keys.

    Returns (unique_items, duplicates_removed_count, updated_seen_keys).
    """
    seen = set(seen_keys or set())
    unique: list[RfpItem] = []
    removed = 0

    for item in items:
        norm_url = normalize_url(item.url)
        norm_title = normalize_title(item.title)

        url_key = f"url:{norm_url}" if norm_url else ""
        title_key = f"title:{norm_title}" if norm_title else ""

        if (url_key and url_key in seen) or (title_key and title_key in seen):
            removed += 1
            continue

        if url_key:
            seen.add(url_key)
        if title_key:
            seen.add(title_key)
        unique.append(item)

    return unique, removed, seen
