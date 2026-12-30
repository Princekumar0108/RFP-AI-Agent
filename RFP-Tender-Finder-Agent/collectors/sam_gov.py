"""US Federal procurement collector and verification script for SAM.gov Opportunities API v2.

Requires ``SAM_GOV_API_KEY`` in ``.env`` or the environment (free key at https://sam.gov
under Account Details). Sends official ``Accept``, ``User-Agent``, and ``X-Api-Key``
authentication headers alongside the required ``api_key`` query parameter (configurable via
``auth_mode``), supports full ``offset``/``totalRecords`` pagination with stalled-page
protection, rate-limit header tracking, HTTP 401/403 auth fail-fast, secret redaction in
logs, injectable request hooks for offline unit testing, and a runnable CLI verification script.

Usage from project root:
    python collectors/sam_gov.py --self-test
    python collectors/sam_gov.py --live --keyword Salesforce --limit 5 --max-pages 2
    python -m collectors.sam_gov --live --days-back 14 --limit 10 --max-pages 3
"""

from __future__ import annotations

import argparse
import logging
import os
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import urlparse

# Allow running directly as `python collectors/sam_gov.py` from Windows/VS Code.
if __package__ in (None, ""):
    _PROJECT_ROOT = str(Path(__file__).resolve().parent.parent)
    if _PROJECT_ROOT not in sys.path:
        sys.path.insert(0, _PROJECT_ROOT)

import requests
from dotenv import load_dotenv

import config
from collectors.tender_collector import RfpItem, redact_secrets, request_with_retry
from processing.cleaner import normalize_date

logger = logging.getLogger(__name__)

SAM_URL = "https://api.sam.gov/opportunities/v2/search"
SAM_MAX_DAYS_BACK = 365
SAM_MAX_LIMIT = 1000
SAM_DEFAULT_PTYPE = "o,k,r"  # solicitation, combined synopsis/solicitation, sources sought
VALID_AUTH_MODES = ("both", "query", "header")


def build_auth_headers(api_key: str, *, include_x_api_key: bool = True) -> dict[str, str]:
    """Build standard JSON and authentication headers for SAM.gov API requests."""
    headers = {
        "Accept": "application/json",
        "User-Agent": config.USER_AGENT,
    }
    key = (api_key or "").strip()
    if include_x_api_key and key:
        headers["X-Api-Key"] = key
    return headers


def _extract_rate_limit(headers: Any) -> tuple[Optional[str], Optional[str]]:
    """Read X-RateLimit-Remaining / Limit headers case-insensitively when returned."""
    if not headers or not hasattr(headers, "get"):
        return None, None
    lower = {str(k).lower(): str(v) for k, v in dict(headers).items()}
    return lower.get("x-ratelimit-remaining"), lower.get("x-ratelimit-limit")


def _safe_url(raw_url: str, notice_id: str) -> str:
    """Validate uiLink scheme or construct the official SAM.gov notice view URL."""
    candidate = (raw_url or "").strip()
    if candidate:
        parsed = urlparse(candidate)
        if parsed.scheme in ("http", "https") and parsed.netloc:
            return candidate
    if notice_id:
        return f"https://sam.gov/opp/{notice_id}/view"
    return ""


def _format_place_of_performance(pop: Any) -> str:
    """Build a concise location label from SAM.gov placeOfPerformance if present."""
    if not isinstance(pop, dict):
        return ""
    city = pop.get("city")
    state = pop.get("state")
    country = pop.get("country")

    parts: list[str] = []
    if isinstance(city, dict) and city.get("name"):
        parts.append(str(city["name"]).strip())
    if isinstance(state, dict) and state.get("code"):
        parts.append(str(state["code"]).strip())
    if isinstance(country, dict) and country.get("name"):
        parts.append(str(country["name"]).strip())
    return ", ".join(p for p in parts if p)


def _extract_value(opp: dict[str, Any]) -> str:
    """Return award amount only when explicitly present and numeric in source payload."""
    award = opp.get("award")
    if isinstance(award, dict):
        amount = award.get("amount")
        try:
            if amount not in (None, ""):
                return f"USD {float(amount):,.0f}"
        except (TypeError, ValueError):
            pass
    return ""


def _build_description(opp: dict[str, Any]) -> str:
    """Combine structured SAM.gov metadata fields without inventing missing details."""
    segments: list[str] = []
    if opp.get("type"):
        segments.append(f"Type: {opp['type']}.")
    if opp.get("solicitationNumber"):
        segments.append(f"Solicitation #: {opp['solicitationNumber']}.")
    if opp.get("typeOfSetAsideDescription"):
        segments.append(f"Set-aside: {opp['typeOfSetAsideDescription']}.")
    if opp.get("naicsCode"):
        segments.append(f"NAICS: {opp['naicsCode']}.")
    if opp.get("classificationCode"):
        segments.append(f"PSC: {opp['classificationCode']}.")
    pop_text = _format_place_of_performance(opp.get("placeOfPerformance"))
    if pop_text:
        segments.append(f"Location: {pop_text}.")
    return " ".join(segments).strip()


def _parse_opportunity(opp: Any) -> Optional[tuple[str, RfpItem]]:
    """Validate and map a single SAM.gov API record into (dedup_key, RfpItem)."""
    if not isinstance(opp, dict):
        return None

    notice_id = str(opp.get("noticeId") or "").strip()
    title = str(opp.get("title") or "").strip()
    url = _safe_url(str(opp.get("uiLink") or ""), notice_id)
    if not title or not url:
        return None

    buyer = str(opp.get("fullParentPathName") or opp.get("department") or "").strip()
    published = normalize_date(str(opp.get("postedDate") or ""))
    # Use responseDeadLine only — never substitute archiveDate for submission deadline.
    deadline = normalize_date(str(opp.get("responseDeadLine") or ""))

    dedup_key = notice_id or url
    item = RfpItem(
        source="sam_gov",
        title=title,
        description=_build_description(opp),
        url=url,
        buyer=buyer,
        country="United States",
        published=published,
        deadline=deadline,
        value=_extract_value(opp),
    )
    return dedup_key, item


def _redact_key(message: str, api_key: str) -> str:
    cleaned = redact_secrets(message)
    if api_key and api_key in cleaned:
        cleaned = cleaned.replace(api_key, "[REDACTED]")
    return cleaned


def collect_sam_with_stats(
    days_back: int | None = None,
    limit: int = 50,
    max_pages: int = 5,
    *,
    api_key: str | None = None,
    keywords: list[str] | None = None,
    ptype: str = SAM_DEFAULT_PTYPE,
    naics_code: str = "",
    state: str = "",
    auth_mode: str = "both",
    sleep_seconds: float = 0.5,
    requester: Optional[Callable[..., requests.Response]] = None,
    on_page: Optional[Callable[[dict[str, Any]], None]] = None,
) -> tuple[list[RfpItem], dict[str, Any]]:
    """Fetch open US federal opportunities from SAM.gov and return ``(items, stats)``.

    Handles:
    - Authentication headers (``Accept``, ``User-Agent``, ``X-Api-Key``) plus official
      ``api_key`` query parameter per SAM.gov v2 spec (controlled via ``auth_mode``).
    - ``offset`` / ``totalRecords`` pagination up to ``max_pages`` per keyword with
      stalled-page protection against repeated duplicate pages.
    - Optional filters for notice type (``ptype``), NAICS code, and place-of-performance ``state``.
    - Deduplication by ``noticeId`` (or URL fallback) across pages and keywords.
    - Rate-limit response header capture (``X-RateLimit-Remaining`` / ``X-RateLimit-Limit``).
    - HTTP 401/403 authentication fail-fast to stop repeated bad requests.
    - Graceful recovery from HTTP 5xx/429, network timeouts, invalid JSON, and API ``errorMessage``.
    - Complete redaction of ``SAM_GOV_API_KEY`` from all logs, errors, and page telemetry.
    """
    started = time.perf_counter()
    key = (config.SAM_GOV_API_KEY if api_key is None else api_key).strip()
    mode = auth_mode if auth_mode in VALID_AUTH_MODES else "both"
    stats: dict[str, Any] = {
        "status": "skipped" if not key else "ok",
        "auth_mode": mode,
        "posted_from": "",
        "posted_to": "",
        "pages_fetched": 0,
        "raw_records": 0,
        "unique_records": 0,
        "duplicates_skipped": 0,
        "total_records_reported": None,
        "rate_limit_remaining": None,
        "rate_limit_limit": None,
        "auth_failed": False,
        "errors": [],
        "page_logs": [],
        "elapsed_ms": 0,
    }

    if not key:
        logger.info("[sam_gov] Skipped: SAM_GOV_API_KEY is not set in .env.")
        stats["errors"].append("SAM_GOV_API_KEY is not set.")
        stats["elapsed_ms"] = int((time.perf_counter() - started) * 1000)
        return [], stats

    effective_days = max(1, min(int(days_back or config.RFP_DAYS_BACK), SAM_MAX_DAYS_BACK))
    page_size = max(1, min(int(limit), SAM_MAX_LIMIT))
    page_cap = max(1, int(max_pages))
    search_terms = keywords if keywords is not None else list(config.RFP_KEYWORDS)
    http_get = requester or request_with_retry
    headers = build_auth_headers(key, include_x_api_key=mode in ("both", "header"))

    today = datetime.now(timezone.utc)
    posted_from = (today - timedelta(days=effective_days)).strftime("%m/%d/%Y")
    posted_to = today.strftime("%m/%d/%Y")
    stats["posted_from"] = posted_from
    stats["posted_to"] = posted_to

    items: list[RfpItem] = []
    seen_ids: set[str] = set()
    auth_failed = False

    for keyword in search_terms:
        if auth_failed:
            break

        term = (keyword or "").strip()
        if not term:
            continue

        offset = 0
        consecutive_stalled_pages = 0
        for page in range(1, page_cap + 1):
            params: dict[str, Any] = {
                "postedFrom": posted_from,
                "postedTo": posted_to,
                "title": term,
                "ptype": ptype or SAM_DEFAULT_PTYPE,
                "limit": page_size,
                "offset": offset,
            }
            if mode in ("both", "query"):
                params["api_key"] = key
            if naics_code.strip():
                params["ncode"] = naics_code.strip()
            if state.strip():
                params["state"] = state.strip().upper()

            try:
                resp = http_get("GET", SAM_URL, params=params, headers=headers, timeout=40)
            except requests.HTTPError as exc:
                status = exc.response.status_code if exc.response is not None else None
                safe_msg = _redact_key(str(exc), key)
                if status in (401, 403):
                    msg = (
                        f"Authentication rejected (HTTP {status}). Verify SAM_GOV_API_KEY. "
                        "Stopping SAM.gov collection."
                    )
                    logger.error("[sam_gov] %s", msg)
                    stats["errors"].append(msg)
                    stats["auth_failed"] = True
                    stats["status"] = "auth_error"
                    auth_failed = True
                else:
                    msg = f"HTTP error for keyword '{term}' (offset={offset}): {safe_msg}"
                    logger.error("[sam_gov] %s", msg)
                    stats["errors"].append(msg)
                break
            except Exception as exc:
                safe_msg = _redact_key(str(exc), key)
                msg = f"Request failed for keyword '{term}' (offset={offset}): {safe_msg}"
                logger.error("[sam_gov] %s", msg)
                stats["errors"].append(msg)
                break

            rl_rem, rl_lim = _extract_rate_limit(getattr(resp, "headers", None))
            if rl_rem is not None:
                stats["rate_limit_remaining"] = rl_rem
            if rl_lim is not None:
                stats["rate_limit_limit"] = rl_lim

            try:
                payload = resp.json()
            except ValueError as exc:
                msg = f"Invalid JSON for keyword '{term}' (offset={offset}): {_redact_key(str(exc), key)}"
                logger.warning("[sam_gov] %s", msg)
                stats["errors"].append(msg)
                break

            if not isinstance(payload, dict):
                msg = f"Unexpected JSON structure for keyword '{term}' (offset={offset})."
                logger.warning("[sam_gov] %s", msg)
                stats["errors"].append(msg)
                break

            if payload.get("errorMessage"):
                msg = f"API reported error for keyword '{term}': {_redact_key(str(payload['errorMessage']), key)}"
                logger.error("[sam_gov] %s", msg)
                stats["errors"].append(msg)
                break

            opps = payload.get("opportunitiesData")
            if not isinstance(opps, list):
                msg = f"Missing opportunitiesData list for keyword '{term}' (offset={offset})."
                logger.warning("[sam_gov] %s", msg)
                stats["errors"].append(msg)
                break

            total_records_raw = payload.get("totalRecords")
            total_records: Optional[int]
            try:
                total_records = int(total_records_raw) if total_records_raw is not None else None
            except (TypeError, ValueError):
                total_records = None

            if total_records is not None:
                stats["total_records_reported"] = total_records

            if not opps:
                page_info = {
                    "keyword": term,
                    "page": page,
                    "offset": offset,
                    "fetched": 0,
                    "added": 0,
                    "duplicates": 0,
                    "total_records": total_records,
                }
                stats["page_logs"].append(page_info)
                stats["pages_fetched"] += 1
                if on_page:
                    on_page(page_info)
                break

            added_this_page = 0
            duplicates_this_page = 0
            for raw_opp in opps:
                parsed = _parse_opportunity(raw_opp)
                if not parsed:
                    continue
                dedup_key, item = parsed
                if dedup_key in seen_ids:
                    duplicates_this_page += 1
                    continue
                seen_ids.add(dedup_key)
                items.append(item)
                added_this_page += 1

            page_info = {
                "keyword": term,
                "page": page,
                "offset": offset,
                "fetched": len(opps),
                "added": added_this_page,
                "duplicates": duplicates_this_page,
                "total_records": total_records,
            }
            stats["page_logs"].append(page_info)
            stats["pages_fetched"] += 1
            stats["raw_records"] += len(opps)
            stats["duplicates_skipped"] += duplicates_this_page
            if on_page:
                on_page(page_info)

            if added_this_page == 0:
                consecutive_stalled_pages += 1
            else:
                consecutive_stalled_pages = 0

            offset += len(opps)
            logger.debug(
                "[sam_gov] keyword='%s' page=%d fetched=%d added=%d next_offset=%d total=%s",
                term,
                page,
                len(opps),
                added_this_page,
                offset,
                total_records,
            )

            if len(opps) < page_size:
                break
            if total_records is not None and offset >= total_records:
                break
            if consecutive_stalled_pages >= 2:
                logger.warning(
                    "[sam_gov] Stopping pagination for '%s' after %d consecutive duplicate-only pages.",
                    term,
                    consecutive_stalled_pages,
                )
                break
            if sleep_seconds > 0:
                time.sleep(sleep_seconds)

        if not auth_failed and sleep_seconds > 0:
            time.sleep(sleep_seconds)

    stats["unique_records"] = len(items)
    if stats["errors"] and not stats["auth_failed"] and len(items) == 0 and stats["pages_fetched"] == 0:
        stats["status"] = "error"
    elif stats["errors"] and not stats["auth_failed"]:
        stats["status"] = "partial"
    stats["elapsed_ms"] = int((time.perf_counter() - started) * 1000)

    logger.info("[sam_gov] Collected %d unique opportunities.", len(items))
    return items, stats


def collect_sam(
    days_back: int | None = None,
    limit: int = 50,
    max_pages: int = 5,
    *,
    api_key: str | None = None,
    keywords: list[str] | None = None,
    ptype: str = SAM_DEFAULT_PTYPE,
    naics_code: str = "",
    state: str = "",
    auth_mode: str = "both",
    sleep_seconds: float = 0.5,
    requester: Optional[Callable[..., requests.Response]] = None,
) -> list[RfpItem]:
    """Fetch open US federal opportunities from SAM.gov with offset pagination and auth headers."""
    items, _stats = collect_sam_with_stats(
        days_back=days_back,
        limit=limit,
        max_pages=max_pages,
        api_key=api_key,
        keywords=keywords,
        ptype=ptype,
        naics_code=naics_code,
        state=state,
        auth_mode=auth_mode,
        sleep_seconds=sleep_seconds,
        requester=requester,
    )
    return items


# ---------------------------------------------------------------------------
# Built-in Test & Live Verification Script (offline self-tests + live probe)
# ---------------------------------------------------------------------------


class _MockResponse:
    """Lightweight mock HTTP response compatible with requests.Response."""

    def __init__(
        self,
        status_code: int = 200,
        payload: Any = None,
        headers: Optional[dict[str, str]] = None,
        invalid_json: bool = False,
    ) -> None:
        self.status_code = status_code
        self._payload = payload
        self.headers = headers or {}
        self._invalid_json = invalid_json

    def json(self) -> Any:
        if self._invalid_json:
            raise ValueError("Invalid JSON payload received from mock server")
        return self._payload

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            resp = requests.Response()
            resp.status_code = self.status_code
            resp.url = f"{SAM_URL}?api_key=REDACTED"
            raise requests.HTTPError(f"HTTP {self.status_code} Error", response=resp)


def run_self_tests() -> int:
    """Run offline verification tests for pagination, deduplication, and error handling.

    Returns ``0`` if all checks pass, or ``1`` if any check fails.
    """
    passed = 0
    failed = 0

    def check(name: str, fn: Callable[[], None]) -> None:
        nonlocal passed, failed
        try:
            fn()
            print(f"  [PASS] {name}")
            passed += 1
        except Exception as exc:
            print(f"  [FAIL] {name}: {exc}")
            failed += 1

    print("\nRunning SAM.gov Collector Self-Tests (offline, no API key required)")
    print("-" * 68)

    def test_missing_api_key() -> None:
        called = False

        def fail_if_called(*_a: Any, **_k: Any) -> Any:
            nonlocal called
            called = True
            raise AssertionError("HTTP should not be called without SAM_GOV_API_KEY")

        items, stats = collect_sam_with_stats(api_key="", keywords=["Salesforce"], requester=fail_if_called)
        assert items == [] and not called
        assert stats["status"] == "skipped"

    def test_multipage_pagination_and_dedup() -> None:
        offsets_seen: list[int] = []
        future_deadline = (datetime.now(timezone.utc) + timedelta(days=20)).strftime("%Y-%m-%d")

        def mock_paginated(
            _m: str,
            _u: str,
            *,
            params: dict[str, Any],
            headers: Optional[dict[str, str]] = None,
            timeout: int = 40,
        ) -> _MockResponse:
            assert headers and headers.get("Accept") == "application/json"
            assert headers.get("X-Api-Key") == "dummy-key"
            assert headers.get("User-Agent")
            off = params["offset"]
            offsets_seen.append(off)
            if off == 0:
                return _MockResponse(
                    payload={
                        "totalRecords": 5,
                        "opportunitiesData": [
                            {
                                "noticeId": "OPP-1",
                                "title": "Salesforce CRM Rollout",
                                "uiLink": "https://sam.gov/opp/OPP-1/view",
                                "fullParentPathName": "DEPT OF TREASURY",
                                "postedDate": "2026-12-01",
                                "responseDeadLine": future_deadline,
                                "archiveDate": "2099-01-01",
                                "solicitationNumber": "SOL-101",
                                "naicsCode": "541512",
                                "classificationCode": "DA01",
                                "award": {"amount": 250000},
                            },
                            {
                                "noticeId": "OPP-2",
                                "title": "HubSpot Website Redesign",
                                "uiLink": "",  # exercises fallback URL construction
                                "postedDate": "2026-12-02",
                                "responseDeadLine": "",
                                "archiveDate": "2026-12-29",  # MUST NOT be used as deadline
                                "placeOfPerformance": {
                                    "city": {"name": "Austin"},
                                    "state": {"code": "TX"},
                                    "country": {"name": "USA"},
                                },
                            },
                        ],
                    }
                )
            if off == 2:
                return _MockResponse(
                    payload={
                        "totalRecords": 5,
                        "opportunitiesData": [
                            {
                                "noticeId": "OPP-2",  # duplicate across pages
                                "title": "HubSpot Website Redesign (dup)",
                            },
                            {
                                "noticeId": "OPP-3",
                                "title": "Web Application Modernization",
                                "uiLink": "https://sam.gov/opp/OPP-3/view",
                                "responseDeadLine": future_deadline,
                            },
                        ],
                    }
                )
            return _MockResponse(
                payload={
                    "totalRecords": 5,
                    "opportunitiesData": [
                        {
                            "noticeId": "OPP-4",
                            "title": "Digital Transformation Portal",
                            "uiLink": "https://sam.gov/opp/OPP-4/view",
                            "responseDeadLine": future_deadline,
                        }
                    ],
                }
            )

        items, stats = collect_sam_with_stats(
            days_back=14,
            limit=2,
            max_pages=5,
            api_key="dummy-key",
            keywords=["Salesforce"],
            sleep_seconds=0,
            requester=mock_paginated,
        )
        assert offsets_seen == [0, 2, 4], f"Unexpected offsets: {offsets_seen}"
        assert stats["pages_fetched"] == 3
        assert stats["duplicates_skipped"] == 1
        assert len(items) == 4
        assert items[0].value == "USD 250,000"
        assert "PSC: DA01." in items[0].description
        assert items[1].url == "https://sam.gov/opp/OPP-2/view"
        assert items[1].deadline == "", f"archiveDate leaked into deadline: {items[1].deadline}"
        assert "Austin, TX, USA" in items[1].description

    def test_max_pages_cap() -> None:
        offsets_seen: list[int] = []

        def infinite_pages(
            _m: str,
            _u: str,
            *,
            params: dict[str, Any],
            headers: Optional[dict[str, str]] = None,
            timeout: int = 40,
        ) -> _MockResponse:
            off = params["offset"]
            offsets_seen.append(off)
            return _MockResponse(
                payload={
                    "totalRecords": 100,
                    "opportunitiesData": [
                        {"noticeId": f"CAP-{off}-1", "title": f"Notice {off}-1"},
                        {"noticeId": f"CAP-{off}-2", "title": f"Notice {off}-2"},
                    ],
                }
            )

        items, stats = collect_sam_with_stats(
            limit=2,
            max_pages=2,
            api_key="dummy-key",
            keywords=["CRM"],
            sleep_seconds=0,
            requester=infinite_pages,
        )
        assert offsets_seen == [0, 2]
        assert stats["pages_fetched"] == 2
        assert len(items) == 4

    def test_auth_401_403_fail_fast_and_redaction() -> None:
        secret = "SUPER_SECRET_SAM_KEY_XYZ"
        for code in (401, 403):
            called_terms: list[str] = []

            def fail_auth(
                _m: str,
                _u: str,
                *,
                params: dict[str, Any],
                headers: Optional[dict[str, str]] = None,
                timeout: int = 40,
            ) -> _MockResponse:
                called_terms.append(params["title"])
                resp = requests.Response()
                resp.status_code = code
                raise requests.HTTPError(
                    f"{code} error for {SAM_URL}?api_key={secret} X-Api-Key: {secret}",
                    response=resp,
                )

            items, stats = collect_sam_with_stats(
                api_key=secret,
                keywords=["Salesforce", "HubSpot", "Website"],
                sleep_seconds=0,
                requester=fail_auth,
            )
            assert items == []
            assert called_terms == ["Salesforce"], f"Did not fail fast on HTTP {code}: {called_terms}"
            assert stats["auth_failed"] is True
            assert stats["status"] == "auth_error"
            assert all(secret not in e for e in stats["errors"]), "Secret API key leaked in error!"

    def test_rate_limit_429_retry_with_retry_after() -> None:
        original_request = requests.request
        original_sleep = time.sleep
        calls = 0
        sleeps: list[float] = []

        def fake_requests_request(method: str, url: str, **kwargs: Any) -> _MockResponse:
            nonlocal calls
            calls += 1
            if calls == 1:
                return _MockResponse(status_code=429, headers={"Retry-After": "1"})
            return _MockResponse(
                status_code=200,
                payload={"totalRecords": 1, "opportunitiesData": [{"noticeId": "R1", "title": "Retry OK"}]},
            )

        try:
            requests.request = fake_requests_request  # type: ignore[assignment]
            time.sleep = lambda s: sleeps.append(s)  # type: ignore[assignment]
            resp = request_with_retry("GET", SAM_URL, params={"api_key": "secret"}, max_retries=2)
            assert calls == 2
            assert sleeps == [1]
            assert resp.json()["opportunitiesData"][0]["noticeId"] == "R1"
        finally:
            requests.request = original_request
            time.sleep = original_sleep

    def test_timeout_graceful_recovery() -> None:
        attempts: list[str] = []

        def timeout_first(
            _m: str,
            _u: str,
            *,
            params: dict[str, Any],
            headers: Optional[dict[str, str]] = None,
            timeout: int = 40,
        ) -> _MockResponse:
            attempts.append(params["title"])
            if params["title"] == "Salesforce":
                raise requests.Timeout(f"Timed out calling {SAM_URL}?api_key=MY_SECRET")
            return _MockResponse(
                payload={
                    "totalRecords": 1,
                    "opportunitiesData": [{"noticeId": "T1", "title": "HubSpot Recovered RFP"}],
                }
            )

        items, stats = collect_sam_with_stats(
            api_key="MY_SECRET",
            keywords=["Salesforce", "HubSpot"],
            sleep_seconds=0,
            requester=timeout_first,
        )
        assert attempts == ["Salesforce", "HubSpot"]
        assert len(items) == 1 and items[0].title == "HubSpot Recovered RFP"
        assert stats["status"] == "partial"
        assert all("MY_SECRET" not in e for e in stats["errors"])

    def test_invalid_json_handling() -> None:
        items, stats = collect_sam_with_stats(
            api_key="dummy-key",
            keywords=["Salesforce"],
            sleep_seconds=0,
            requester=lambda *_a, **_k: _MockResponse(invalid_json=True),
        )
        assert items == []
        assert stats["status"] == "error"
        assert any("Invalid JSON" in e for e in stats["errors"])

    def test_api_error_message_handling() -> None:
        items, stats = collect_sam_with_stats(
            api_key="dummy-key",
            keywords=["Salesforce"],
            sleep_seconds=0,
            requester=lambda *_a, **_k: _MockResponse(
                payload={"errorMessage": "Date range exceeds 365 days for api_key=LEAK"}
            ),
        )
        assert items == []
        assert stats["status"] == "error"
        assert any("API reported error" in e for e in stats["errors"])
        assert all("LEAK" not in e for e in stats["errors"])

    def test_auth_modes_and_rate_limit_headers() -> None:
        seen_calls: list[tuple[dict[str, Any], dict[str, str]]] = []

        def capture(
            _m: str,
            _u: str,
            *,
            params: dict[str, Any],
            headers: Optional[dict[str, str]] = None,
            timeout: int = 40,
        ) -> _MockResponse:
            seen_calls.append((dict(params), dict(headers or {})))
            return _MockResponse(
                headers={"X-RateLimit-Remaining": "98", "X-RateLimit-Limit": "100"},
                payload={"totalRecords": 1, "opportunitiesData": [{"noticeId": "H1", "title": "Header OK"}]},
            )

        _items, st_header = collect_sam_with_stats(
            api_key="KEY_HDR", keywords=["CRM"], auth_mode="header", sleep_seconds=0, requester=capture
        )
        p_hdr, h_hdr = seen_calls[-1]
        assert "api_key" not in p_hdr and h_hdr.get("X-Api-Key") == "KEY_HDR"
        assert st_header["rate_limit_remaining"] == "98" and st_header["rate_limit_limit"] == "100"

        _items, _st_query = collect_sam_with_stats(
            api_key="KEY_QRY", keywords=["CRM"], auth_mode="query", sleep_seconds=0, requester=capture
        )
        p_qry, h_qry = seen_calls[-1]
        assert p_qry.get("api_key") == "KEY_QRY" and "X-Api-Key" not in h_qry

    def test_stalled_duplicate_pages_stop_pagination() -> None:
        pages_hit = 0

        def duplicate_forever(
            _m: str,
            _u: str,
            *,
            params: dict[str, Any],
            headers: Optional[dict[str, str]] = None,
            timeout: int = 40,
        ) -> _MockResponse:
            nonlocal pages_hit
            pages_hit += 1
            return _MockResponse(
                payload={
                    "totalRecords": 500,
                    "opportunitiesData": [
                        {"noticeId": "SAME-1", "title": "Repeated Notice 1"},
                        {"noticeId": "SAME-2", "title": "Repeated Notice 2"},
                    ],
                }
            )

        items, stats = collect_sam_with_stats(
            limit=2,
            max_pages=10,
            api_key="dummy-key",
            keywords=["Salesforce"],
            sleep_seconds=0,
            requester=duplicate_forever,
        )
        assert len(items) == 2
        assert pages_hit == 3, f"Expected stalled guard to stop at 3 pages, got {pages_hit}"
        assert stats["pages_fetched"] == 3

    check("Missing SAM_GOV_API_KEY skips cleanly (0 HTTP calls)", test_missing_api_key)
    check("Multi-page offset/totalRecords pagination + dedup + archiveDate safety", test_multipage_pagination_and_dedup)
    check("max_pages cap stops pagination cleanly", test_max_pages_cap)
    check("Authentication modes (header/query/both) and rate-limit header tracking", test_auth_modes_and_rate_limit_headers)
    check("Stalled duplicate-only page pagination guard stops cleanly", test_stalled_duplicate_pages_stop_pagination)
    check("HTTP 401 & 403 fail fast across keywords with secret redaction", test_auth_401_403_fail_fast_and_redaction)
    check("HTTP 429 respects Retry-After and retries cleanly", test_rate_limit_429_retry_with_retry_after)
    check("Network timeout recovers and continues next keyword", test_timeout_graceful_recovery)
    check("Invalid JSON response handled gracefully", test_invalid_json_handling)
    check("API errorMessage JSON payload handled and redacted", test_api_error_message_handling)

    print("-" * 68)
    print(f"Summary: {passed} passed, {failed} failed.")
    return 0 if failed == 0 else 1


def verify_sam_gov_live(
    *,
    keyword: str,
    days_back: int,
    limit: int,
    max_pages: int,
    auth_mode: str = "both",
    probe_invalid_key: bool = False,
) -> int:
    """Verify live SAM.gov pagination and error handling using ``requests`` & env vars."""
    load_dotenv(Path(__file__).resolve().parent.parent / ".env")
    api_key = os.getenv("SAM_GOV_API_KEY", "").strip()

    print("\nSAM.gov Live API Verification")
    print("-" * 68)
    print(f"Endpoint:  {SAM_URL}")
    print(f"Auth mode: {auth_mode} (Accept + User-Agent + X-Api-Key / api_key)")
    print(f"Keyword:   {keyword}")
    print(f"Window:    last {days_back} day(s)  |  Limit/page: {limit}  |  Max pages: {max_pages}")
    print(f"API Key:   {'Configured (redacted)' if api_key else 'NOT SET'}")

    if probe_invalid_key:
        print("\n[Probe] Testing real HTTP 401/403 auth error handling with invalid key...")
        _bad_items, bad_stats = collect_sam_with_stats(
            days_back=days_back,
            limit=1,
            max_pages=1,
            api_key="INVALID_TEST_KEY_FOR_AUTH_CHECK",
            keywords=[keyword],
            auth_mode=auth_mode,
            sleep_seconds=0,
        )
        print(f"  Auth probe status: {bad_stats['status']} | errors: {bad_stats['errors']}")

    if not api_key:
        print("\n[SKIPPED] Set SAM_GOV_API_KEY in .env or your terminal environment to run live checks.")
        print("  Example (Windows CMD):        set SAM_GOV_API_KEY=your_key")
        print("  Example (Windows PowerShell): $env:SAM_GOV_API_KEY='your_key'")
        print("  Then run: python collectors/sam_gov.py --live --keyword Salesforce --limit 5 --max-pages 2")
        return 2

    def print_page(info: dict[str, Any]) -> None:
        print(
            f"  [Page {info['page']}] offset={info['offset']} fetched={info['fetched']} "
            f"added={info['added']} duplicates={info['duplicates']} totalRecords={info['total_records']}"
        )

    print("\nFetching live paginated notices...")
    items, stats = collect_sam_with_stats(
        days_back=days_back,
        limit=limit,
        max_pages=max_pages,
        api_key=api_key,
        keywords=[keyword],
        auth_mode=auth_mode,
        sleep_seconds=0.5,
        on_page=print_page,
    )

    print("-" * 68)
    print(
        f"Status: {stats['status']} | Pages: {stats['pages_fetched']} | "
        f"Raw: {stats['raw_records']} | Unique: {stats['unique_records']} | "
        f"Dupes skipped: {stats['duplicates_skipped']} | "
        f"RateLimit: {stats['rate_limit_remaining'] or '?'}/{stats['rate_limit_limit'] or '?'} | "
        f"Elapsed: {stats['elapsed_ms']}ms"
    )
    if stats["errors"]:
        print("Errors:")
        for err in stats["errors"]:
            print(f"  - {err}")

    if items:
        print(f"\nSample opportunities (showing up to 5 of {len(items)}):")
        for idx, item in enumerate(items[:5], start=1):
            print(
                f"  {idx}. {item.title[:80]}\n"
                f"     Buyer: {item.buyer or 'N/A'} | Deadline: {item.deadline or 'TBD'} | "
                f"Value: {item.value or 'Not stated'}\n"
                f"     URL: {item.url}"
            )
    else:
        print("\nNo opportunities returned for this keyword/date window (API may still be healthy — try wider --days-back).")

    return 0 if stats["status"] in ("ok", "partial") else 1


def main(argv: Optional[list[str]] = None) -> int:
    """CLI entry point for testing SAM.gov collector offline or against the live API."""
    load_dotenv(Path(__file__).resolve().parent.parent / ".env")
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s | %(levelname)s | %(message)s",
    )

    parser = argparse.ArgumentParser(
        description="Verify SAM.gov Opportunities API v2 pagination and error handling."
    )
    parser.add_argument(
        "--self-test",
        action="store_true",
        help="Run offline unit tests using mocked requests responses (no API key required).",
    )
    parser.add_argument(
        "--live",
        action="store_true",
        help="Run a live paginated request against SAM.gov using SAM_GOV_API_KEY.",
    )
    parser.add_argument(
        "--probe-invalid-key",
        action="store_true",
        help="With --live, also send one bogus-key call to verify real 401/403 handling.",
    )
    parser.add_argument(
        "--keyword",
        default=os.getenv("SAM_GOV_KEYWORD", "Salesforce"),
        help="Search title keyword for --live (default: SAM_GOV_KEYWORD or 'Salesforce').",
    )
    parser.add_argument(
        "--days-back",
        type=int,
        default=int(os.getenv("SAM_GOV_DAYS_BACK", str(config.RFP_DAYS_BACK))),
        help="Lookback window in days, max 365 (default: SAM_GOV_DAYS_BACK or config.RFP_DAYS_BACK).",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=int(os.getenv("SAM_GOV_LIMIT", "5")),
        help="Records per page, 1-1000 (default: SAM_GOV_LIMIT or 5).",
    )
    parser.add_argument(
        "--max-pages",
        type=int,
        default=int(os.getenv("SAM_GOV_MAX_PAGES", "2")),
        help="Maximum pages to fetch during --live verification (default: SAM_GOV_MAX_PAGES or 2).",
    )
    parser.add_argument(
        "--auth-mode",
        choices=VALID_AUTH_MODES,
        default=os.getenv("SAM_GOV_AUTH_MODE", "both"),
        help="Send API key via 'both' (header + query, default), 'query', or 'header'.",
    )
    args = parser.parse_args(argv)

    # Default to offline self-test when no explicit mode flag is given.
    if not args.self_test and not args.live:
        args.self_test = True

    exit_code = 0
    if args.self_test:
        exit_code = max(exit_code, run_self_tests())

    if args.live:
        live_code = verify_sam_gov_live(
            keyword=args.keyword,
            days_back=args.days_back,
            limit=args.limit,
            max_pages=args.max_pages,
            auth_mode=args.auth_mode,
            probe_invalid_key=args.probe_invalid_key,
        )
        if live_code != 0:
            exit_code = live_code

    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
