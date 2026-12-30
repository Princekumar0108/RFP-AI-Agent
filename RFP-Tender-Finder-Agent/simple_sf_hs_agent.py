"""Automated Salesforce & HubSpot RFP Agent (5 Free No-Key APIs -> Excel & CSV).

Uses 5 free, official, zero-key procurement APIs:
    1. TED EU Official Search API v3   (Europe)
    2. World Bank Procurement API v2   (Global)
    3. UK Contracts Finder OCDS API    (UK)
    4. UK Find a Tender OCDS API       (UK High-Value)
    5. AusTender OCDS API              (Australia)

Appends brand-new RFPs below previous rows with all 11 pitch columns:
    RFP ID, First Seen At, Last Seen At, Source, Source URL, Published Date,
    Issuing Organisation, Issuer Type, CRM Platform, Service Scope, Requirement Summary

Install:
    pip install requests openpyxl

Run once:
    python simple_sf_hs_agent.py

Run automatically on a schedule (e.g., every 24 hours):
    python simple_sf_hs_agent.py --schedule 24
"""

from __future__ import annotations

import argparse
import csv
import html
import re
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote

import requests
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment, Font, PatternFill

TED_API_URL = "https://api.ted.europa.eu/v3/notices/search"
WB_API_URL = "https://search.worldbank.org/api/v2/procnotices"
UK_CF_API_URL = "https://www.contractsfinder.service.gov.uk/Published/Notices/OCDS/Search"
UK_FTS_API_URL = "https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages"
AUSTENDER_API_BASE = "https://api.tenders.gov.au/ocds/findByDates/contractPublished"

OUT_DIR = Path(__file__).resolve().parent / "data"
CSV_PATH = OUT_DIR / "salesforce_hubspot_rfps.csv"
XLSX_PATH = OUT_DIR / "salesforce_hubspot_rfps.xlsx"

HEADERS = [
    "RFP ID",
    "First Seen At",
    "Last Seen At",
    "Source",
    "Source URL",
    "Published Date",
    "Issuing Organisation",
    "Issuer Type",
    "CRM Platform",
    "Service Scope",
    "Requirement Summary",
]

BUYER_LEGAL_TYPE_MAP = {
    "cga": "Central Government Authority",
    "ra": "Regional Authority",
    "la": "Local Authority",
    "body-pl": "Public Law Body",
    "body-pl-cga": "Public Law Body (Central Gov)",
    "body-pl-ra": "Public Law Body (Regional)",
    "body-pl-la": "Public Law Body (Local)",
    "pub-undert": "Public Undertaking",
    "pub-undert-cga": "Public Undertaking (Central Gov)",
    "pub-undert-ra": "Public Undertaking (Regional)",
    "pub-undert-la": "Public Undertaking (Local)",
    "spec-rights-entity": "Utility / Special Rights Entity",
    "eu-ins-bod-ag": "EU Institution / Agency",
    "int-org": "International Organisation",
    "org-sub": "Subsidised Organisation",
}

MAIN_ACTIVITY_MAP = {
    "gen-pub": "General Public Services",
    "econ": "Economic & Financial Affairs",
    "econ-aff": "Economic & Financial Affairs",
    "hc-am": "Transport / Infrastructure",
    "health": "Healthcare Authority",
    "educ": "Education Sector",
    "electricity": "Energy / Utility",
    "water": "Water Utility",
}


def _strip_html(text: str) -> str:
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", text or ""))).strip()


def _parse_ymd(raw: Any) -> str:
    s = str(raw or "").strip()
    if not s:
        return ""
    if re.match(r"^\d{4}-\d{2}-\d{2}", s):
        return s[:10]
    for fmt in ("%d-%b-%Y", "%d/%m/%Y", "%Y-%m-%d"):
        try:
            return datetime.strptime(s[:11], fmt).date().isoformat()
        except ValueError:
            continue
    return ""


def _flatten(val: Any, prefer_english: bool = True) -> str:
    if val is None:
        return ""
    if isinstance(val, str):
        return re.sub(r"\s+", " ", val).strip()
    if isinstance(val, list):
        parts = [p for p in (_flatten(x, prefer_english) for x in val) if p]
        return " | ".join(dict.fromkeys(parts))
    if isinstance(val, dict):
        if prefer_english:
            for key in ("eng", "ENG"):
                if key in val:
                    out = _flatten(val[key], True)
                    if out:
                        return out
        for v in val.values():
            out = _flatten(v, prefer_english)
            if out:
                return out
    return re.sub(r"\s+", " ", str(val)).strip()


def _decode_issuer_type(legal_raw: Any, activity_raw: Any) -> str:
    legal_codes = [c for c in re.split(r"[\s,|]+", _flatten(legal_raw, False).lower()) if c]
    act_codes = [c for c in re.split(r"[\s,|]+", _flatten(activity_raw, False).lower()) if c]
    for code in legal_codes:
        if code in BUYER_LEGAL_TYPE_MAP:
            act_label = next((MAIN_ACTIVITY_MAP[a] for a in act_codes if a in MAIN_ACTIVITY_MAP), "")
            return f"{BUYER_LEGAL_TYPE_MAP[code]} ({act_label})" if act_label else BUYER_LEGAL_TYPE_MAP[code]
    for code in act_codes:
        if code in MAIN_ACTIVITY_MAP:
            return f"{MAIN_ACTIVITY_MAP[code]} Buyer"
    return "Public Sector Organisation"


def _analyze_pitch(platform: str, title: str, desc_proc: str, desc_lot: str, notice_type: str, deadline: str, is_open: bool) -> tuple[str, str]:
    best_desc = desc_proc if len(desc_proc) > 15 and "zie bestek" not in desc_proc.lower() else (desc_lot if len(desc_lot) > 15 else "")
    text = f"{title} {best_desc} {desc_lot}".lower()

    scopes: list[str] = []
    actions: list[str] = []
    rules = [
        (r"\b(ai|gpt|agent|chatbot|copilot|artificial intelligence)\b", "AI Agent / Automation", "build or maintain AI assistant/automation"),
        (r"(licen[cs]|appexchange|sales cloud|marketing cloud|saas|subscription|aankoop|adquisici|loca|suministro)", "Licenses & Subscription", "procure CRM software licenses/subscriptions"),
        (r"(upgrade|migrat|passaggio|replace)", "Migration & Upgrade", "upgrade or migrate CRM applications"),
        (r"(integrat|mulesoft|\bapi\b|conector|connector|middleware|interface|interoperab)", "Integration & API", "integrate CRM with external systems/APIs"),
        (r"(implement|build|develop|desarrollo|développement|sviluppo|kehitys|ontwikkeling|b2b[- ]platform|portail|portal|automate)", "CRM Implementation & Build", "design, build, or implement a CRM/customer platform"),
        (r"(support|maint|manutenzione|mentenanta|suport|onderhoud|ylläpito|exploitation|mtto|administra)", "Support & Maintenance", "provide ongoing CRM support and maintenance"),
        (r"(tableau|dashboard|tableaux de bord|analytics)", "Analytics & Dashboards", "develop CRM analytics and reporting dashboards"),
        (r"(marketing cloud|email marketing|cms|contenidos|content creation)", "Marketing & CMS", "manage CRM marketing automation and CMS"),
        (r"(consult|training|formaci|formation|advisory|advisor|hiring of)", "Consulting & Training", "deliver CRM consulting or user training"),
    ]
    for pattern, scope_label, action_label in rules:
        if re.search(pattern, text):
            if scope_label not in scopes:
                scopes.append(scope_label)
            if action_label not in actions:
                actions.append(action_label)

    if not scopes:
        scopes = ["CRM Services & Delivery"]
        actions = [f"deliver {platform} consulting or technical services"]

    status_tag = f"OPEN (Due {deadline})" if is_open else (f"Closed ({deadline})" if deadline else ("Contract Award / Mod" if "can" in notice_type else "Check portal for deadline"))
    brief = (f"{title} — {best_desc}" if best_desc and best_desc.lower() != title.lower() else title)[:260]
    summary = f"[{status_tag}] Client wants to {' and '.join(actions[:2])} for {platform}. Brief: {brief}"
    return ", ".join(scopes[:4]), summary


def _collect_ted_eu(days_back: int) -> list[dict[str, str]]:
    now = datetime.now(timezone.utc)
    since_nodash = (now - timedelta(days=days_back)).strftime("%Y%m%d")
    out: dict[str, dict[str, str]] = {}
    for kw in ("Salesforce", "HubSpot"):
        resp = requests.post(
            TED_API_URL,
            json={
                "query": f'FT ~ "{kw}" AND publication-date>={since_nodash}',
                "fields": [
                    "publication-number", "notice-title", "title-proc", "description-proc",
                    "description-lot", "buyer-name", "buyer-country", "buyer-legal-type",
                    "main-activity", "notice-type", "publication-date", "deadline-receipt-tender-date-lot",
                ],
                "page": 1,
                "limit": 50,
            },
            headers={"Accept": "application/json", "User-Agent": "Simple-SF-HS-RFP/1.0"},
            timeout=25,
        )
        print(f"[TED EU] {kw}: HTTP {resp.status_code}")
        resp.raise_for_status()
        for n in resp.json().get("notices", []):
            nid = _flatten(n.get("publication-number"), False)
            title = _flatten(n.get("title-proc"), True) or _flatten(n.get("notice-title"), True)
            if not nid or not title:
                continue
            if nid in out:
                if kw not in out[nid]["platform"]:
                    out[nid]["platform"] = "Salesforce & HubSpot"
                continue
            raw_dl = n.get("deadline-receipt-tender-date-lot")
            if isinstance(raw_dl, list):
                raw_dl = raw_dl[0] if raw_dl else ""
            buyer = _flatten(n.get("buyer-name"), True)
            ctry = _flatten(n.get("buyer-country"), False) or "EU"
            out[nid] = {
                "id": nid,
                "source": "TED EU Official API v3",
                "url": f"https://ted.europa.eu/en/notice/-/detail/{quote(nid)}",
                "published": _flatten(n.get("publication-date"), False)[:10],
                "deadline": _flatten(raw_dl, False)[:10],
                "org": f"{buyer} ({ctry})" if buyer else f"Public Authority ({ctry})",
                "issuer_type": _decode_issuer_type(n.get("buyer-legal-type"), n.get("main-activity")),
                "platform": kw,
                "title": title,
                "desc_proc": _flatten(n.get("description-proc"), True),
                "desc_lot": _flatten(n.get("description-lot"), True),
                "notice_type": _flatten(n.get("notice-type"), False) or "notice",
            }
    return list(out.values())


def _collect_world_bank() -> list[dict[str, str]]:
    out: dict[str, dict[str, str]] = {}
    for kw in ("Salesforce", "HubSpot"):
        resp = requests.get(f"{WB_API_URL}?format=json&rows=50&qterm={quote(kw)}", timeout=25)
        print(f"[World Bank] {kw}: HTTP {resp.status_code}")
        resp.raise_for_status()
        notices = (resp.json().get("procnotices") or {}).values()
        for n in notices:
            raw_id = str(n.get("id") or "").strip()
            if not raw_id:
                continue
            nid = f"WB-{raw_id}"
            title = _strip_html(str(n.get("bid_description") or n.get("project_name") or ""))
            desc = _strip_html(str(n.get("notice_text") or ""))
            if not re.search(rf"\b{kw}\b", f"{n.get('project_name', '')} {title} {desc}", re.I):
                continue
            if nid in out:
                if kw not in out[nid]["platform"]:
                    out[nid]["platform"] = "Salesforce & HubSpot"
                continue
            org = _strip_html(str(n.get("contact_organization") or n.get("project_name") or "World Bank Project"))
            ctry = _strip_html(str(n.get("project_ctry_name") or n.get("contact_ctry_name") or "Global"))
            out[nid] = {
                "id": nid,
                "source": "World Bank Procurement API v2",
                "url": f"https://projects.worldbank.org/en/projects-operations/procurement-detail/{quote(raw_id)}",
                "published": _parse_ymd(n.get("noticedate")),
                "deadline": _parse_ymd(n.get("submission_deadline_date") or n.get("submission_date")),
                "org": f"{org} ({ctry})",
                "issuer_type": "Multilateral Development Bank / Public Project",
                "platform": kw,
                "title": title or raw_id,
                "desc_proc": desc,
                "desc_lot": _strip_html(str(n.get("project_name") or "")),
                "notice_type": _strip_html(str(n.get("notice_type") or "procurement")),
            }
    return list(out.values())


def _collect_ocds_portal(name: str, first_url: str, id_prefix: str, issuer_type: str, country: str, url_fn: Any) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    next_url: str | None = first_url
    for _ in range(4):
        if not next_url:
            break
        resp = requests.get(next_url, headers={"Accept": "application/json"}, timeout=25)
        print(f"[{name}] HTTP {resp.status_code}")
        resp.raise_for_status()
        data = resp.json()
        for rel in data.get("releases") or []:
            ocid = str(rel.get("ocid") or rel.get("id") or "").strip()
            tender = rel.get("tender") or {}
            title = _strip_html(str(tender.get("title") or ""))
            desc = _strip_html(str(tender.get("description") or ""))
            full = f"{title} {desc}"
            has_sf = bool(re.search(r"\bsalesforce\b", full, re.I))
            has_hs = bool(re.search(r"\bhubspot\b", full, re.I))
            if not ocid or not (has_sf or has_hs):
                continue
            platform = "Salesforce & HubSpot" if (has_sf and has_hs) else ("Salesforce" if has_sf else "HubSpot")
            buyer = _strip_html(str((rel.get("buyer") or {}).get("name") or "Public Authority"))
            out.append({
                "id": f"{id_prefix}-{ocid}",
                "source": name,
                "url": url_fn(ocid, rel),
                "published": _parse_ymd(rel.get("date")),
                "deadline": _parse_ymd((tender.get("tenderPeriod") or {}).get("endDate")),
                "org": f"{buyer} ({country})",
                "issuer_type": issuer_type,
                "platform": platform,
                "title": title or ocid,
                "desc_proc": desc,
                "desc_lot": "",
                "notice_type": "tender",
            })
        next_url = (data.get("links") or {}).get("next")
    return out


def _load_existing_rows() -> list[dict[str, str]]:
    if XLSX_PATH.exists():
        wb = load_workbook(XLSX_PATH)
        ws = wb.active
        rows_iter = ws.iter_rows(values_only=True)
        header = [str(h or "").strip() for h in next(rows_iter, ())]
        if header == HEADERS:
            out: list[dict[str, str]] = []
            for values in rows_iter:
                row = {HEADERS[i]: str(values[i] or "").strip() if i < len(values) else "" for i in range(len(HEADERS))}
                if row.get("RFP ID"):
                    out.append(row)
            return out
    if CSV_PATH.exists():
        with open(CSV_PATH, "r", newline="", encoding="utf-8-sig") as f:
            return [r for r in csv.DictReader(f) if r.get("RFP ID")]
    return []


def fetch_all_free_apis(days_back: int = 180) -> list[dict[str, str]]:
    now = datetime.now(timezone.utc)
    today_iso = now.date().isoformat()
    seen_stamp = now.strftime("%Y-%m-%d %H:%M UTC")
    from_uk = f"{(now - timedelta(days=days_back)).date().isoformat()}T00:00:00Z"
    s_aus = (now - timedelta(days=min(days_back, 90))).strftime("%Y-%m-%dT%H:%M:%SZ")
    e_aus = now.strftime("%Y-%m-%dT%H:%M:%SZ")

    candidates: list[dict[str, str]] = []
    collectors = [
        lambda: _collect_ted_eu(days_back),
        lambda: _collect_world_bank(),
        lambda: _collect_ocds_portal(
            "UK Contracts Finder OCDS",
            f"{UK_CF_API_URL}?publishedFrom={from_uk}&stages=tender&size=100",
            "UKCF",
            "UK Public Contracting Authority",
            "GBR",
            lambda ocid, _r: f"https://www.contractsfinder.service.gov.uk/Notice/{quote(ocid)}",
        ),
        lambda: _collect_ocds_portal(
            "UK Find a Tender OCDS",
            f"{UK_FTS_API_URL}?updatedFrom={from_uk}&stages=tender&limit=100",
            "UKFTS",
            "UK High-Value Public Authority",
            "GBR",
            lambda ocid, rel: f"https://www.find-tender.service.gov.uk/Notice/{quote(str(rel.get('id') or ocid))}",
        ),
        lambda: _collect_ocds_portal(
            "AusTender OCDS API",
            f"{AUSTENDER_API_BASE}/{s_aus}/{e_aus}",
            "AUS",
            "Australian Federal Government Agency",
            "AUS",
            lambda ocid, _r: f"https://www.tenders.gov.au/Cn/Show/{quote(ocid)}",
        ),
    ]

    for fn in collectors:
        try:
            candidates.extend(fn())
        except Exception as exc:
            print(f"[WARN] Source error (continuing): {exc}")

    existing_rows = _load_existing_rows()
    existing_idx = {r["RFP ID"]: i for i, r in enumerate(existing_rows)}
    new_rows: list[dict[str, str]] = []
    new_idx: dict[str, int] = {}

    for c in candidates:
        nid = c["id"]
        is_open = bool(c["deadline"] and c["deadline"] >= today_iso)
        scope, summary = _analyze_pitch(
            c["platform"], c["title"], c["desc_proc"], c["desc_lot"], c["notice_type"], c["deadline"], is_open
        )
        prev = existing_rows[existing_idx[nid]] if nid in existing_idx else (new_rows[new_idx[nid]] if nid in new_idx else None)
        rec = {
            "RFP ID": nid,
            "First Seen At": prev["First Seen At"] if prev and prev.get("First Seen At") else seen_stamp,
            "Last Seen At": seen_stamp,
            "Source": c["source"],
            "Source URL": c["url"],
            "Published Date": c["published"],
            "Issuing Organisation": c["org"],
            "Issuer Type": c["issuer_type"],
            "CRM Platform": c["platform"],
            "Service Scope": scope,
            "Requirement Summary": summary,
        }
        if nid in existing_idx:
            existing_rows[existing_idx[nid]] = rec
        elif nid in new_idx:
            new_rows[new_idx[nid]] = rec
        else:
            new_idx[nid] = len(new_rows)
            new_rows.append(rec)

    print(f"Previous rows: {len(existing_rows)} | Newly appended below: {len(new_rows)}")
    return existing_rows + new_rows


def save_csv_and_excel(rows: list[dict[str, str]]) -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    with open(CSV_PATH, "w", newline="", encoding="utf-8-sig") as f:
        writer = csv.DictWriter(f, fieldnames=HEADERS)
        writer.writeheader()
        writer.writerows(rows)

    wb = Workbook()
    ws = wb.active
    ws.title = "Salesforce & HubSpot RFPs"
    ws.append(HEADERS)
    for cell in ws[1]:
        cell.font = Font(bold=True, color="FFFFFF")
        cell.fill = PatternFill("solid", fgColor="0F172A")
    for r in rows:
        ws.append([r[h] for h in HEADERS])
    for row in ws.iter_rows(min_row=2):
        for cell in row:
            cell.alignment = Alignment(vertical="top", wrap_text=True)
    ws.freeze_panes = "A2"
    wb.save(XLSX_PATH)
    print(f"Saved {len(rows)} RFP(s) to:\n  - {XLSX_PATH}\n  - {CSV_PATH}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Automated 5-Free-API Salesforce & HubSpot RFP Agent")
    parser.add_argument("--schedule", type=float, default=0, help="Repeat automatically every N hours (e.g. --schedule 24)")
    parser.add_argument("--days", type=int, default=180, help="Days lookback window (default: 180)")
    args = parser.parse_args()

    while True:
        results = fetch_all_free_apis(days_back=args.days)
        save_csv_and_excel(results)
        if args.schedule <= 0:
            break
        print(f"Sleeping {args.schedule} hour(s) until next automated run...")
        time.sleep(args.schedule * 3600)
