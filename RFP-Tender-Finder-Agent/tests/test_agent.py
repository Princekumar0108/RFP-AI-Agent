"""Unit and integration tests using safe mock data (no live API keys required)."""

from __future__ import annotations

import json
from datetime import date, timedelta
from pathlib import Path

from ai.rfp_scorer import parse_and_validate_ai_response, score_rfps
from collectors.manual_csv import collect_manual
from collectors.tender_collector import RfpItem
from processing.cleaner import filter_expired, is_expired, normalize_date, normalize_title, normalize_url
from processing.deduplicator import deduplicate_items
from storage.csv_exporter import export_csv
from storage.excel_exporter import export_excel
from storage.history import load_seen, save_seen


def _future_date(days: int = 30) -> str:
    return (date.today() + timedelta(days=days)).isoformat()


def _past_date(days: int = 10) -> str:
    return (date.today() - timedelta(days=days)).isoformat()


def test_normalize_date_and_expiry():
    assert normalize_date("2026-12-31T18:00:00Z") == "2026-12-31"
    assert normalize_date("31/12/2026") == "2026-12-31"
    assert normalize_date("20261231") == "2026-12-31"
    assert normalize_date("invalid-date") == ""
    assert is_expired(_past_date(5)) is True
    assert is_expired(_future_date(5)) is False
    assert is_expired("") is False


def test_filter_expired_keeps_active_and_unknown():
    items = [
        RfpItem(source="ted_eu", title="Expired CRM Tender", description="old", url="https://example.com/1", deadline=_past_date(2)),
        RfpItem(source="ted_eu", title="Open Salesforce RFP", description="new", url="https://example.com/2", deadline=_future_date(20)),
        RfpItem(source="manual_csv", title="Unknown Deadline HubSpot RFP", description="tbd", url="https://example.com/3", deadline=""),
    ]
    active, removed = filter_expired(items)
    assert removed == 1
    assert len(active) == 2


def test_deduplicate_by_normalized_url_and_title():
    assert normalize_url("https://Example.com/rfp/1/?utm_source=email&ref=abc") == "https://example.com/rfp/1"
    assert normalize_title("HubSpot CRM — Redesign RFP!!") == "hubspot crm redesign rfp"

    items = [
        RfpItem(source="ted_eu", title="Salesforce CRM Implementation", description="a", url="https://example.com/rfp/1?utm_source=x"),
        RfpItem(source="search", title="Salesforce CRM Implementation Copy", description="b", url="https://example.com/rfp/1/"),
        RfpItem(source="uk_contracts_finder", title="Salesforce CRM Implementation!", description="c", url="https://other.example/99"),
    ]
    unique, removed, seen = deduplicate_items(items, set())
    assert len(unique) == 1
    assert removed == 2
    assert len(seen) >= 2


def test_ai_response_validation_and_scoring():
    item = RfpItem(
        source="uk_contracts_finder",
        title="Salesforce Implementation Partner",
        description="Seeking a Salesforce partner for Sales Cloud rollout.",
        url="https://example.com/sf-rfp",
        buyer="Example Council",
        country="United Kingdom",
        deadline=_future_date(15),
    )

    def fake_llm(_item: RfpItem, _text: str) -> str:
        return json.dumps(
            {
                "title": _item.title,
                "service_category": "Salesforce implementation & consulting",
                "fit_score": 9,
                "summary": "Public buyer seeking a Salesforce implementation partner.",
                "why_it_matches": "Directly matches Salesforce consulting capability.",
                "eligibility_risks": "low",
                "eligibility_notes": "Remote delivery allowed",
                "remote_suitability": True,
                "estimated_value": "",
                "deadline": _future_date(15),
                "deadline_verified": True,
                "recommended_action": "Review & Bid",
            }
        )

    qualified, evaluated, post_expired = score_rfps([item], min_score=6, llm_caller=fake_llm)
    assert evaluated == 1
    assert post_expired == 0
    assert len(qualified) == 1
    assert qualified[0]["Fit Score"] == 9
    assert qualified[0]["Remote Suitability"] == "Suitable"

    invalid = parse_and_validate_ai_response("not json at all", item)
    assert invalid is None


def test_exports_and_history(tmp_path: Path):
    rows = [
        {
            "Title": "Website Redesign RFP",
            "Source": "manual_csv",
            "Buyer": "City Library",
            "Country": "Canada",
            "Service Category": "Website design & redesign",
            "Published Date": date.today().isoformat(),
            "Deadline": _future_date(30),
            "Deadline Verified": "Yes",
            "Estimated Value": "CAD 45,000",
            "Fit Score": 8,
            "Eligibility Risks": "low",
            "Remote Suitability": "Suitable",
            "Summary": "Modern redesign of public library website.",
            "Why It Matches": "Matches website redesign expertise.",
            "Recommended Action": "Review & Bid",
            "Opportunity URL": "https://example.com/library-rfp",
            "Collection Date": date.today().isoformat(),
            "Status": "New",
        }
    ]
    csv_file = export_csv(rows, path=tmp_path / "rfps.csv")
    xlsx_file = export_excel(rows, path=tmp_path / "rfps.xlsx")
    assert csv_file.exists()
    assert xlsx_file.exists()

    seen_file = tmp_path / "rfp_seen.json"
    save_seen({"url:https://example.com/library-rfp"}, path=seen_file)
    assert "url:https://example.com/library-rfp" in load_seen(path=seen_file)


def test_manual_csv_import(tmp_path: Path):
    sample = tmp_path / "manual_rfps.csv"
    sample.write_text(
        f"title,url,buyer,country,published,deadline,value,description\n"
        f"HubSpot Portal Setup,https://example.com/hs,Acme,UAE,{date.today().isoformat()},{_future_date(12)},USD 20000,HubSpot CRM setup\n",
        encoding="utf-8",
    )
    items = collect_manual(sample)
    assert len(items) == 1
    assert items[0].country == "UAE"


def test_proposal_drafter():
    from ai.proposal_drafter import draft_proposal

    row = {
        "Title": "Salesforce Sales Cloud Rollout",
        "Source": "uk_contracts_finder",
        "Buyer": "Example Council",
        "Country": "United Kingdom",
        "Service Category": "Salesforce implementation & consulting",
        "Deadline": _future_date(20),
    }
    draft = draft_proposal(row, llm_caller=lambda prompt: f"## 1. Executive Summary\nDraft for: {prompt[:40]}")
    assert "## 1. Executive Summary" in draft


def test_sam_gov_pagination_dedup_and_error_handling():
    import requests
    from collectors.sam_gov import collect_sam

    # 1. Skips cleanly when API key is missing
    assert collect_sam(api_key="", keywords=["Salesforce"]) == []

    # 2. Multi-page offset pagination + deduplication + fallback URL + award value
    calls = []

    class FakeResp:
        def __init__(self, payload, should_fail_json=False):
            self._payload = payload
            self._should_fail_json = should_fail_json

        def json(self):
            if self._should_fail_json:
                raise ValueError("bad json")
            return self._payload

    def fake_requester(_method, _url, *, params=None, headers=None, timeout=40):
        assert headers and headers.get("Accept") == "application/json"
        assert headers.get("X-Api-Key") == "test-key-123"
        calls.append(dict(params or {}))
        offset = params["offset"]
        if offset == 0:
            return FakeResp(
                {
                    "totalRecords": 3,
                    "opportunitiesData": [
                        {
                            "noticeId": "N1",
                            "title": "Salesforce CRM Modernization",
                            "uiLink": "https://sam.gov/opp/N1/view",
                            "fullParentPathName": "DEPT OF EXAMPLE",
                            "postedDate": "2026-12-10",
                            "responseDeadLine": _future_date(20),
                            "type": "Solicitation",
                            "naicsCode": "541512",
                            "solicitationNumber": "SOL-001",
                            "award": {"amount": 150000},
                        },
                        {
                            "noticeId": "N2",
                            "title": "Web Portal Redesign",
                            "uiLink": "",  # exercises fallback URL construction
                            "postedDate": "2026-12-11",
                            "responseDeadLine": "",
                            "placeOfPerformance": {
                                "city": {"name": "Austin"},
                                "state": {"code": "TX"},
                                "country": {"name": "USA"},
                            },
                        },
                    ],
                }
            )
        return FakeResp(
            {
                "totalRecords": 3,
                "opportunitiesData": [
                    {
                        "noticeId": "N2",  # duplicate across pages
                        "title": "Web Portal Redesign Duplicate",
                        "uiLink": "https://sam.gov/opp/N2/view",
                    },
                    {
                        "noticeId": "N3",
                        "title": "HubSpot Marketing Integration",
                        "uiLink": "https://sam.gov/opp/N3/view",
                        "postedDate": "2026-12-12",
                        "responseDeadLine": _future_date(30),
                    },
                ],
            }
        )

    results = collect_sam(
        days_back=14,
        limit=2,
        max_pages=5,
        api_key="test-key-123",
        keywords=["Salesforce"],
        sleep_seconds=0,
        requester=fake_requester,
    )
    assert [c["offset"] for c in calls] == [0, 2]
    assert len(results) == 3
    assert results[0].value == "USD 150,000"
    assert results[1].url == "https://sam.gov/opp/N2/view"
    assert "Austin, TX, USA" in results[1].description

    # 3. Auth 401 fails fast across remaining keywords
    auth_calls = []

    def fake_401(_method, _url, *, params=None, headers=None, timeout=40):
        assert headers and headers.get("X-Api-Key") == "test-secret"
        auth_calls.append(params["title"])
        resp = requests.Response()
        resp.status_code = 401
        raise requests.HTTPError("401 Unauthorized for api_key=test-secret", response=resp)

    auth_results = collect_sam(
        api_key="test-secret",
        keywords=["Salesforce", "HubSpot"],
        sleep_seconds=0,
        requester=fake_401,
    )
    assert auth_results == []
    assert auth_calls == ["Salesforce"]

    # 4. Invalid JSON is handled gracefully
    bad_json_results = collect_sam(
        api_key="test-key-123",
        keywords=["Salesforce"],
        sleep_seconds=0,
        requester=lambda *_a, **_k: FakeResp({}, should_fail_json=True),
    )
    assert bad_json_results == []


