# AI RFP and Tender Finder Agent (Python + VS Code)

Standalone Python implementation of **Agent 2: RFP and Tender Finder** based on the provided build guide (including Step 12 Compliance, Limits, Costs & Troubleshooting), upgraded with retries, safe date parsing, normalized deduplication, structured validation, Excel styling, Google Sheets upsert, AI proposal drafting, outcome feedback loop, and automated tests.

## Source Integration Status
| Source | Layer | Status | Requirement |
| --- | --- | --- | --- |
| TED (EU) | Official API | **Live official API** | Free, no API key required |
| UK Contracts Finder | Official API | **Live official OCDS API** | Free, no API key required |
| UK Find a Tender | Official API | **Live official OCDS API** | Free, no API key required |
| World Bank Projects | Development Portal | **Live public API** | Free, no API key required |
| SAM.gov (US Federal) | Official API | **Live official API** | Requires `SAM_GOV_API_KEY` in `.env` |
| Global & Country Portals (India GeM/CPPP, UAE, Australia, Canada, UNGM, ADB) | Search & Email Alerts | **Search API + Manual CSV** | Requires `SERPAPI_KEY` in `.env`, or paste email alerts into `data/manual_rfps.csv` |
| Paid Tender Aggregators (DgMarket, GlobalTenders, TendersOnTime, BidNet) | Aggregators | **Optional extension** | Add a collector returning `RfpItem` records if you subscribe to an API/RSS feed |
| AI Opportunity Evaluation & Proposal Drafter | AI Scoring | **Anthropic Claude API** | Requires `ANTHROPIC_API_KEY` in `.env` |
| Google Sheets Export | Storage | **Service Account Sync** | Requires `GOOGLE_SERVICE_ACCOUNT_FILE` and `GOOGLE_SHEET_ID` in `.env` |

## Quick Start on Windows (VS Code)

```cmd
python -m venv venv
venv\Scripts\activate
pip install -r requirements.txt
copy .env.example .env
```

1. Fill in your API keys inside `.env` (never commit `.env` to GitHub).
2. Run unit tests (no live keys needed):
   ```cmd
   pytest -v
   ```
3. Verify the **SAM.gov** collector (pagination, deduplication, 401/403 fail-fast, 429 Retry-After, timeouts, invalid JSON, and secret redaction):
   ```cmd
   python collectors/sam_gov.py --self-test
   python collectors/sam_gov.py --live --keyword Salesforce --limit 5 --max-pages 2
   ```
   Optional environment variables for live testing:
   - `SAM_GOV_API_KEY` (required for `--live`)
   - `SAM_GOV_KEYWORD` (default: `Salesforce`)
   - `SAM_GOV_DAYS_BACK` (default: `14`, max `365`)
   - `SAM_GOV_LIMIT` (default: `5`, max `1000`)
   - `SAM_GOV_MAX_PAGES` (default: `2`)
   - Add `--probe-invalid-key` with `--live` to verify real HTTP `401`/`403` handling.
4. Run the agent once:
   ```cmd
   python main.py --once
   ```
5. Outputs generated:
   - `data/rfps.csv`
   - `data/rfps.xlsx` (deadline urgency & fit score color formatting)
   - `data/rfp_seen.json`
   - `logs/agent.log`

## Email Alerts & Aggregators (Methods B & C)
- **Portal email alerts (free):** Register saved keyword searches on SAM.gov, CanadaBuys, GeM, CPPP, UNGM, TED, and UK portals to a dedicated inbox. Paste new matches into `data/manual_rfps.csv` (columns: `title,url,buyer,country,published,deadline,value,description`), or extend `collectors/manual_csv.py` to read that mailbox via IMAP.
- **Tender aggregators (optional paid):** Services like DgMarket, GlobalTenders, TendersOnTime, or BidNet cover broader global and private-sector RFPs. If your subscription provides an API or RSS/Atom feed, add one small collector returning `RfpItem` records.

## Daily RFP Working Routine (Build Guide pp. 32–33)
1. Each morning, open the **RFPs** tab (or `data/rfps.xlsx`) and sort by **Deadline** (nearest first).
2. Open the official portal link and confirm the submission deadline, eligibility rules, and mandatory vendor registrations.
3. Immediately mark **No-bid** for any tender requiring local presence/registration you do not hold (unless partnering with a local firm).
4. For qualified bids, set **Status** to `Bidding` and generate a draft proposal using `ai/proposal_drafter.py` (requirements matrix, approach, team, timeline, pricing, and pre-bid checklist).
5. Record the final outcome (`Won`, `Lost`, or `No-bid`) and brief reason in `Outcome Notes` — `main.py` automatically feeds those notes back into `ai/rfp_scorer.py` on future runs.

## Compliance, Limits, Costs & Troubleshooting (Step 12)

### Compliance & Honesty
- Use **official APIs and public pages only**. Never log in to a site to scrape it, and never scrape LinkedIn directly.
- Read each portal's terms of use and `robots.txt` before fetching pages.
- Follow regional outreach regulations if sending outbound emails or calls: **GDPR / PECR** (EU/UK), **CAN-SPAM / TCPA** (US), **Spam Act** (Australia), and **TRAI / DND** (India).
- Store only necessary opportunity data and delete irrelevant records you will not pursue.
- Submit proposals strictly through the buyer's official channel, and **never claim certifications, clearances, or prior experience you do not hold**.

### Realistic Expectations
- Public portals surface mostly government and public-sector tenders; private-sector RFPs remain mostly invite-only.
- Many government RFPs enforce local presence or registration requirements — use the AI eligibility risk flag before investing proposal effort.
- Portals with CAPTCHAs (such as India's CPPP) should use email alerts + `data/manual_rfps.csv`, never scraping.

### Approximate Monthly Cost (confirm current provider pricing)
| Item | Approximate Monthly Cost |
| --- | --- |
| Claude scoring on a small model | A few dollars to ~$15 |
| Jobs API (if also running Agent 1) | Free tier to ~$25 |
| SerpAPI for global site searches | ~$25 to ~$75 |
| Apollo or Hunter (if enriching contacts) | Free tier to ~$50 |
| Server or scheduler | Free (GitHub Actions / Task Scheduler) to ~$5 |

### Troubleshooting
| Problem | Fix |
| --- | --- |
| Claude returns invalid JSON | Scorer trims to outer `{...}` braces; lower description length or append `"Return only valid JSON."` |
| Too many irrelevant tenders | Tighten `SYSTEM_PROMPT` in `ai/rfp_scorer.py` and raise `RFP_MIN_SCORE` to `7`. |
| Too few opportunities | Add keywords to `RFP_KEYWORDS`, widen `RFP_DAYS_BACK`, or import email alerts into `data/manual_rfps.csv`. |
| Google Sheets write fails | Confirm the Sheet is shared with the service account email as **Editor**, the `RFPs` tab exists, and the Google Sheets API is enabled. |
| SAM.gov returns 401/403 or nothing | Verify `SAM_GOV_API_KEY` is active under SAM.gov Account Details, keep `days_back <= 365`, and run `python collectors/sam_gov.py --live`. |
| Same opportunity appears twice | Check URLs do not contain rotating query parameters; only delete `data/rfp_seen.json` for a full reset. |
| Community/search collector stops | Check your `SERPAPI_KEY` quota; if parsing HTML, verify `robots.txt` and update changed CSS selectors. |

## Windows Task Scheduler (Daily Automation)
1. Open **Task Scheduler** -> **Create Basic Task...**
2. Name: `RFP Tender Finder Agent`
3. Trigger: **Daily** at `08:30`
4. Action: **Start a program**
   - **Program/script:** `C:\path\to\RFP-Tender-Finder-Agent\venv\Scripts\python.exe`
   - **Add arguments:** `main.py --once`
   - **Start in:** `C:\path\to\RFP-Tender-Finder-Agent`
5. Finish, then right-click the task -> **Run** once to verify `logs/agent.log` updates cleanly.
