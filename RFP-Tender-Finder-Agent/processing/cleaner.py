"""Date normalization, expired-tender filtering, and record sanitization."""

from __future__ import annotations

import re
from datetime import date, datetime
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

from collectors.tender_collector import RfpItem

DATE_FORMATS = (
    "%Y-%m-%d",
    "%Y/%m/%d",
    "%Y%m%d",
    "%d-%m-%Y",
    "%d/%m/%Y",
    "%m/%d/%Y",
    "%d %b %Y",
    "%d %B %Y",
    "%b %d, %Y",
    "%B %d, %Y",
)

TRACKING_PARAMS = {
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_term",
    "utm_content",
    "gclid",
    "fbclid",
    "ref",
}


def normalize_url(raw_url: str) -> str:
    """Normalize URLs so tracking parameters and trailing slashes don't cause duplicates."""
    raw = (raw_url or "").strip()
    if not raw:
        return ""
    try:
        parsed = urlparse(raw)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            return raw.lower()
        clean_params = [
            (k, v)
            for k, v in parse_qsl(parsed.query, keep_blank_values=False)
            if k.lower() not in TRACKING_PARAMS
        ]
        path = parsed.path.rstrip("/")
        return urlunparse(
            (
                parsed.scheme.lower(),
                parsed.netloc.lower(),
                path,
                "",
                urlencode(sorted(clean_params)),
                "",
            )
        )
    except Exception:
        return raw.lower()


def normalize_title(title: str) -> str:
    """Normalize titles for duplicate comparison."""
    cleaned = re.sub(r"[^a-z0-9\s]+", " ", (title or "").lower())
    return re.sub(r"\s+", " ", cleaned).strip()


def normalize_date(raw_date: str) -> str:
    """Convert common date strings into ISO YYYY-MM-DD format, or return empty string."""
    text = (raw_date or "").strip()
    if not text:
        return ""

    # Handle ISO timestamps such as 2026-12-31T17:00:00Z
    iso_candidate = text[:10]
    if re.match(r"^\d{4}-\d{2}-\d{2}$", iso_candidate):
        try:
            datetime.strptime(iso_candidate, "%Y-%m-%d")
            return iso_candidate
        except ValueError:
            pass

    for fmt in DATE_FORMATS:
        try:
            return datetime.strptime(text, fmt).date().isoformat()
        except ValueError:
            continue

    return ""


def is_expired(deadline_str: str, today: date | None = None) -> bool:
    """Return True only when a valid deadline date is strictly before today."""
    normalized = normalize_date(deadline_str)
    if not normalized:
        return False
    ref = today or date.today()
    try:
        return datetime.strptime(normalized, "%Y-%m-%d").date() < ref
    except ValueError:
        return False


def clean_item(item: RfpItem) -> RfpItem:
    """Return a sanitized copy of an RfpItem with normalized dates and whitespace."""
    return RfpItem(
        source=(item.source or "unknown").strip(),
        title=re.sub(r"\s+", " ", item.title or "").strip(),
        description=re.sub(r"\s+", " ", item.description or "").strip(),
        url=(item.url or "").strip(),
        buyer=re.sub(r"\s+", " ", item.buyer or "").strip(),
        country=re.sub(r"\s+", " ", item.country or "").strip(),
        published=normalize_date(item.published),
        deadline=normalize_date(item.deadline),
        value=(item.value or "").strip(),
        collected_at=normalize_date(item.collected_at) or date.today().isoformat(),
    )


def filter_expired(items: list[RfpItem], today: date | None = None) -> tuple[list[RfpItem], int]:
    """Split items into active (or unknown-deadline) items and count of expired items removed."""
    active: list[RfpItem] = []
    expired_count = 0
    for item in items:
        cleaned = clean_item(item)
        if not cleaned.title:
            continue
        if is_expired(cleaned.deadline, today=today):
            expired_count += 1
            continue
        active.append(cleaned)
    return active, expired_count
