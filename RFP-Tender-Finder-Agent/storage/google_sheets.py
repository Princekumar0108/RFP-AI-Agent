"""Google Sheets sync using a service account (gspread + google-auth).

Updates existing rows by Opportunity URL, appends only new qualified rows,
and preserves all existing spreadsheet data. Never logs credentials.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

import config

logger = logging.getLogger(__name__)


def sync_google_sheet(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Sync qualified opportunities to the 'RFPs' worksheet."""
    if not rows:
        return {"status": "skipped", "reason": "No qualified rows to sync."}
    if not config.GOOGLE_SERVICE_ACCOUNT_FILE or not config.GOOGLE_SHEET_ID:
        return {"status": "skipped", "reason": "Google Sheets credentials not configured in .env."}

    cred_path = Path(config.GOOGLE_SERVICE_ACCOUNT_FILE)
    if not cred_path.exists():
        return {"status": "error", "reason": f"Service account file not found: {cred_path.name}"}

    try:
        import gspread
        from google.oauth2.service_account import Credentials

        scopes = ["https://www.googleapis.com/auth/spreadsheets"]
        creds = Credentials.from_service_account_file(str(cred_path), scopes=scopes)
        client = gspread.authorize(creds)
        spreadsheet = client.open_by_key(config.GOOGLE_SHEET_ID)

        try:
            sheet = spreadsheet.worksheet(config.GOOGLE_WORKSHEET_NAME)
        except gspread.WorksheetNotFound:
            sheet = spreadsheet.add_worksheet(
                title=config.GOOGLE_WORKSHEET_NAME, rows=500, cols=len(config.EXPORT_COLUMNS)
            )

        existing = sheet.get_all_values()
        if not existing:
            sheet.append_row(config.EXPORT_COLUMNS, value_input_option="USER_ENTERED")
            existing = [config.EXPORT_COLUMNS]

        header = existing[0]
        url_idx = header.index("Opportunity URL") if "Opportunity URL" in header else -1
        url_to_row = {}
        if url_idx >= 0:
            for r_i, values in enumerate(existing[1:], start=2):
                if url_idx < len(values) and values[url_idx]:
                    url_to_row[values[url_idx].strip()] = r_i

        appended = 0
        updated = 0
        to_append: list[list[str]] = []

        for row in rows:
            ordered = [str(row.get(col, "")) for col in config.EXPORT_COLUMNS]
            url = str(row.get("Opportunity URL", "")).strip()
            if url and url in url_to_row:
                row_num = url_to_row[url]
                sheet.update(f"A{row_num}", [ordered], value_input_option="USER_ENTERED")
                updated += 1
            else:
                to_append.append(ordered)
                appended += 1

        if to_append:
            sheet.append_rows(to_append, value_input_option="USER_ENTERED")

        logger.info("[sheets] Synced RFPs tab: %d appended, %d updated.", appended, updated)
        return {"status": "ok", "appended": appended, "updated": updated}
    except Exception as exc:
        logger.error("[sheets] Sync failed: %s", exc)
        return {"status": "error", "reason": str(exc)}
