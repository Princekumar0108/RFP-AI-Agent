"""Shared utilities and data model for all RFP/tender collectors."""

from __future__ import annotations

import logging
import re
import time
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from typing import Any, Optional
from urllib import robotparser
from urllib.parse import urlparse

import requests

import config

logger = logging.getLogger(__name__)


def redact_secrets(text: str) -> str:
    """Remove sensitive query parameters and auth headers such as api_key or X-Api-Key from logs."""
    if not text:
        return ""
    cleaned = re.sub(r"(api_key=)[^&\s\"']+", r"\1[REDACTED]", text, flags=re.IGNORECASE)
    cleaned = re.sub(r"(x-api-key['\"]?\s*[:=]\s*['\"]?)[^\s,'\"&}]+", r"\1[REDACTED]", cleaned, flags=re.IGNORECASE)
    return cleaned


@dataclass
class RfpItem:
    """Common opportunity structure returned by every collector."""

    source: str
    title: str
    description: str
    url: str
    buyer: str = ""
    country: str = ""
    published: str = ""
    deadline: str = ""  # Normalized ISO YYYY-MM-DD when known, empty if unknown
    value: str = ""
    collected_at: str = field(
        default_factory=lambda: datetime.now(timezone.utc).date().isoformat()
    )

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def request_with_retry(
    method: str,
    url: str,
    *,
    params: Optional[dict[str, Any]] = None,
    json_body: Optional[dict[str, Any]] = None,
    headers: Optional[dict[str, str]] = None,
    timeout: Optional[int] = None,
    max_retries: Optional[int] = None,
) -> requests.Response:
    """Perform an HTTP request with exponential backoff for temporary errors."""
    timeout = timeout or config.REQUEST_TIMEOUT
    max_retries = max(1, max_retries or config.MAX_RETRIES)
    merged_headers = {"User-Agent": config.USER_AGENT}
    if headers:
        merged_headers.update(headers)

    safe_url = redact_secrets(url)
    last_error: Optional[Exception] = None
    for attempt in range(1, max_retries + 1):
        try:
            response = requests.request(
                method=method.upper(),
                url=url,
                params=params,
                json=json_body,
                headers=merged_headers,
                timeout=timeout,
            )
            if response.status_code == 429 or 500 <= response.status_code < 600:
                retry_after = response.headers.get("Retry-After")
                try:
                    wait = min(int(retry_after), 30) if retry_after else min(2 ** attempt, 16)
                except ValueError:
                    wait = min(2 ** attempt, 16)
                logger.warning(
                    "HTTP %s from %s (attempt %d/%d). Waiting %ss before retry.",
                    response.status_code,
                    safe_url,
                    attempt,
                    max_retries,
                    wait,
                )
                if attempt < max_retries:
                    time.sleep(wait)
                    continue
            response.raise_for_status()
            return response
        except requests.HTTPError as exc:
            # Do not retry client errors such as 400/401/403/404
            last_error = exc
            if exc.response is not None and 400 <= exc.response.status_code < 500 and exc.response.status_code != 429:
                raise
            if attempt < max_retries:
                wait = min(2 ** attempt, 16)
                logger.warning(
                    "HTTP error for %s (attempt %d/%d): %s. Retrying in %ss.",
                    safe_url,
                    attempt,
                    max_retries,
                    redact_secrets(str(exc)),
                    wait,
                )
                time.sleep(wait)
        except requests.RequestException as exc:
            last_error = exc
            if attempt < max_retries:
                wait = min(2 ** attempt, 16)
                logger.warning(
                    "Request error for %s (attempt %d/%d): %s. Retrying in %ss.",
                    safe_url,
                    attempt,
                    max_retries,
                    redact_secrets(str(exc)),
                    wait,
                )
                time.sleep(wait)
            else:
                break

    raise RuntimeError(
        f"Request failed after {max_retries} attempts for {safe_url}: {redact_secrets(str(last_error))}"
    )


def allowed_by_robots(url: str) -> bool:
    """Check whether robots.txt allows fetching the target URL."""
    try:
        parts = urlparse(url)
        if parts.scheme not in ("http", "https") or not parts.netloc:
            return False
        rp = robotparser.RobotFileParser()
        rp.set_url(f"{parts.scheme}://{parts.netloc}/robots.txt")
        rp.read()
        return rp.can_fetch(config.USER_AGENT, url)
    except Exception:
        return False
