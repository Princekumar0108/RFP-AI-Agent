"""Main pipeline runner for the AI RFP and Tender Finder Agent.

Run once:
    python main.py --once

Run on a daily schedule (default 08:30):
    python main.py
"""

from __future__ import annotations

import argparse
import logging
import time
from datetime import datetime, timezone

import schedule

import config
from ai.rfp_scorer import score_rfps
from collectors.aggregator_feed import collect_aggregator_feed
from collectors.austender import collect_austender
from collectors.imap_alerts import collect_imap_alerts
from collectors.manual_csv import collect_manual
from collectors.sam_gov import collect_sam
from collectors.search_rfps import collect_search_rfps
from collectors.ted_eu import collect_ted
from collectors.uk_tenders import collect_uk
from collectors.world_bank import collect_world_bank
from processing.cleaner import filter_expired
from processing.deduplicator import deduplicate_items
from storage.csv_exporter import export_csv
from storage.excel_exporter import export_excel
from storage.google_sheets import sync_google_sheet
from storage.history import load_seen, save_seen


def setup_logging() -> None:
    """Configure console and file logging under logs/agent.log."""
    config.LOGS_DIR.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s | %(levelname)s | %(message)s",
        handlers=[
            logging.FileHandler(config.LOG_PATH, encoding="utf-8"),
            logging.StreamHandler(),
        ],
    )


COLLECTORS = [
    ("sam_gov", collect_sam),
    ("ted_eu", collect_ted),
    ("uk_tenders", collect_uk),
    ("world_bank", collect_world_bank),
    ("austender_ocds", collect_austender),
    ("search_rfps", collect_search_rfps),
    ("aggregator_feed", collect_aggregator_feed),
    ("imap_alerts", collect_imap_alerts),
    ("manual_csv", collect_manual),
]


def run_once() -> dict:
    """Execute one full collection, cleaning, deduplication, AI scoring, and export run."""
    logger = logging.getLogger(__name__)
    started_at = datetime.now(timezone.utc).isoformat()
    logger.info("=== RFP Agent run started (%s) ===", started_at)

    all_items = []
    source_errors: dict[str, str] = {}
    for name, collector_fn in COLLECTORS:
        try:
            collected = collector_fn()
            all_items.extend(collected)
            logger.info("[pipeline] %s returned %d items", name, len(collected))
        except Exception as exc:
            source_errors[name] = str(exc)
            logger.error("[pipeline] %s failed: %s", name, exc)

    active_items, expired_removed = filter_expired(all_items)
    seen_keys = load_seen()
    fresh_items, duplicates_removed, updated_seen = deduplicate_items(active_items, seen_keys)

    outcome_feedback: list[str] = []
    if config.CSV_PATH.exists():
        try:
            import pandas as pd

            prev_df = pd.read_csv(config.CSV_PATH).fillna("")
            for _, row in prev_df.iterrows():
                st = str(row.get("Status", "")).strip()
                note = str(row.get("Outcome Notes", "")).strip()
                if st in {"Won", "Lost", "No-bid"} and note:
                    outcome_feedback.append(
                        f"[{st}] {row.get('Service Category', '')} ({row.get('Country', '')}): {note}"
                    )
        except Exception as exc:
            logger.warning("[pipeline] Could not load outcome feedback: %s", exc)

    qualified_rows, evaluated_count, post_ai_expired = score_rfps(
        fresh_items,
        outcome_feedback=outcome_feedback,
    )
    total_expired = expired_removed + post_ai_expired

    csv_status = "skipped"
    excel_status = "skipped"
    sheets_result = {"status": "skipped"}

    if qualified_rows:
        try:
            export_csv(qualified_rows)
            csv_status = "ok"
        except Exception as exc:
            csv_status = f"error: {exc}"
            logger.error("[pipeline] CSV export failed: %s", exc)

        try:
            export_excel(qualified_rows)
            excel_status = "ok"
        except Exception as exc:
            excel_status = f"error: {exc}"
            logger.error("[pipeline] Excel export failed: %s", exc)

        sheets_result = sync_google_sheet(qualified_rows)

    save_seen(updated_seen)

    completed_at = datetime.now(timezone.utc).isoformat()
    summary = {
        "started_at": started_at,
        "completed_at": completed_at,
        "collected": len(all_items),
        "duplicates_removed": duplicates_removed,
        "expired_removed": total_expired,
        "ai_evaluated": evaluated_count,
        "qualified": len(qualified_rows),
        "csv_status": csv_status,
        "excel_status": excel_status,
        "sheets_status": sheets_result,
        "source_errors": source_errors,
    }
    logger.info("=== RFP Agent run completed: %s ===", summary)

    for row in qualified_rows[:5]:
        print(
            f"  [{row['Fit Score']}/10] {row['Deadline'] or 'unknown deadline'} | "
            f"{row['Service Category']} | {row['Title'][:70]} | {row['Opportunity URL']}"
        )

    return summary


def main() -> None:
    setup_logging()
    parser = argparse.ArgumentParser(description="AI RFP and Tender Finder Agent")
    parser.add_argument(
        "--once",
        action="store_true",
        help="Run the pipeline once and exit (recommended for Windows Task Scheduler).",
    )
    args = parser.parse_args()

    if args.once:
        run_once()
        return

    run_once()
    schedule.every().day.at(config.DAILY_RUN_TIME).do(run_once)
    logging.getLogger(__name__).info("Scheduled daily execution at %s.", config.DAILY_RUN_TIME)
    while True:
        schedule.run_pending()
        time.sleep(60)


if __name__ == "__main__":
    main()
