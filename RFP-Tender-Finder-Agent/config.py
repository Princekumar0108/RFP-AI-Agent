"""Central configuration for the AI RFP and Tender Finder Agent.

All secret API keys are loaded from environment variables (.env) so they are
never hardcoded or committed to version control.
"""

import os
from pathlib import Path
from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")

# Directories
DATA_DIR = BASE_DIR / "data"
LOGS_DIR = BASE_DIR / "logs"

# Export file paths
CSV_PATH = DATA_DIR / "rfps.csv"
XLSX_PATH = DATA_DIR / "rfps.xlsx"
SEEN_PATH = DATA_DIR / "rfp_seen.json"
MANUAL_CSV_PATH = DATA_DIR / "manual_rfps.csv"
LOG_PATH = LOGS_DIR / "agent.log"

# AI (Anthropic Claude)
ANTHROPIC_API_KEY = os.getenv("ANTHROPIC_API_KEY", "").strip()
CLAUDE_MODEL = os.getenv("CLAUDE_MODEL", "claude-3-5-haiku-latest").strip()

# Official APIs & Search API
SAM_GOV_API_KEY = os.getenv("SAM_GOV_API_KEY", "").strip()
SERPAPI_KEY = os.getenv("SERPAPI_KEY", "").strip()

# Google Sheets
GOOGLE_SERVICE_ACCOUNT_FILE = os.getenv("GOOGLE_SERVICE_ACCOUNT_FILE", "").strip()
GOOGLE_SHEET_ID = os.getenv("GOOGLE_SHEET_ID", "").strip()
GOOGLE_WORKSHEET_NAME = os.getenv("GOOGLE_WORKSHEET_NAME", "RFPs").strip()

# Optional Tender Aggregator RSS / JSON API (PDF Agent 2, Step 4 Method C)
AGGREGATOR_RSS_URL = os.getenv("AGGREGATOR_RSS_URL", "").strip()
AGGREGATOR_API_URL = os.getenv("AGGREGATOR_API_URL", "").strip()
AGGREGATOR_API_KEY = os.getenv("AGGREGATOR_API_KEY", "").strip()

# Optional IMAP Portal Email Alerts (PDF Agent 2, Step 4 Method B)
IMAP_HOST = os.getenv("IMAP_HOST", "").strip()
IMAP_PORT = int(os.getenv("IMAP_PORT", "993") or "993")
IMAP_USER = os.getenv("IMAP_USER", "").strip()
IMAP_PASSWORD = os.getenv("IMAP_PASSWORD", "").strip()
IMAP_FOLDER = os.getenv("IMAP_FOLDER", "INBOX").strip() or "INBOX"

# Optional Agent 1 APIs referenced in PDF (Reddit PRAW, JSearch RapidAPI, Adzuna, Apollo, Hunter)
REDDIT_CLIENT_ID = os.getenv("REDDIT_CLIENT_ID", "").strip()
REDDIT_CLIENT_SECRET = os.getenv("REDDIT_CLIENT_SECRET", "").strip()
REDDIT_USER_AGENT = os.getenv("REDDIT_USER_AGENT", "TenderScout-LeadAgent/1.0").strip()
RAPIDAPI_KEY = os.getenv("RAPIDAPI_KEY", "").strip()
ADZUNA_APP_ID = os.getenv("ADZUNA_APP_ID", "").strip()
ADZUNA_APP_KEY = os.getenv("ADZUNA_APP_KEY", "").strip()
APOLLO_API_KEY = os.getenv("APOLLO_API_KEY", "").strip()
HUNTER_API_KEY = os.getenv("HUNTER_API_KEY", "").strip()

# Pipeline tuning
RFP_MIN_SCORE = int(os.getenv("RFP_MIN_SCORE", "6"))
RFP_DAYS_BACK = int(os.getenv("RFP_DAYS_BACK", "14"))
DAILY_RUN_TIME = os.getenv("DAILY_RUN_TIME", "08:30").strip()
REQUEST_TIMEOUT = int(os.getenv("REQUEST_TIMEOUT", "40"))
MAX_RETRIES = int(os.getenv("MAX_RETRIES", "3"))

USER_AGENT = "TenderScout-RFP-Agent/1.0 (compatible; respectful procurement discovery)"

# Target keywords (matches PDF Agent 2 + expanded web app & digital transformation focus)
RFP_KEYWORDS = [
    "Salesforce",
    "HubSpot",
    "CRM implementation",
    "CRM integration",
    "CRM platform",
    "website design",
    "website redesign",
    "web design services",
    "website development",
    "web application development",
    "digital transformation",
]

# EU TED Common Procurement Vocabulary (CPV) codes for IT/web/software services.
# Verify each code on ted.europa.eu before relying on it in production.
TED_CPV_CODES = [
    "72413000",  # World wide web (www) site design services
    "72212000",  # Programming services of application software
    "72200000",  # Software programming and consultancy services
    "72222300",  # Information technology services
]

# Country & international portals searched via SerpAPI when SERPAPI_KEY is configured
PORTAL_SITES = {
    "India": ["gem.gov.in", "eprocure.gov.in", "tenderdetail.com"],
    "UAE": ["dubaipulse.gov.ae", "esupply.dubai.gov.ae", "mof.gov.ae"],
    "Australia": ["tenders.gov.au", "tenders.nsw.gov.au", "tenders.vic.gov.au"],
    "Canada": ["canadabuys.canada.ca", "merx.com"],
    "United Nations": ["ungm.org"],
    "World Bank": ["projects.worldbank.org"],
    "Asian Development Bank": ["adb.org"],
}

# Standard Excel / CSV output columns
EXPORT_COLUMNS = [
    "Title",
    "Source",
    "Buyer",
    "Country",
    "Service Category",
    "Published Date",
    "Deadline",
    "Deadline Verified",
    "Estimated Value",
    "Fit Score",
    "Eligibility Risks",
    "Remote Suitability",
    "Summary",
    "Why It Matches",
    "Recommended Action",
    "Opportunity URL",
    "Collection Date",
    "Status",
    "Outcome Notes",
]
