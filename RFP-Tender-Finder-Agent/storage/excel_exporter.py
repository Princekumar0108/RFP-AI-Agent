"""Excel (.xlsx) exporter using OpenPyXL with formatting and auto-sized columns."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

import pandas as pd
from openpyxl import load_workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

import config

logger = logging.getLogger(__name__)


def export_excel(rows: list[dict[str, Any]], path: Path | None = None) -> Path:
    """Merge new opportunities into data/rfps.xlsx with readable spreadsheet styling."""
    target = path or config.XLSX_PATH
    target.parent.mkdir(parents=True, exist_ok=True)

    new_df = pd.DataFrame(rows).reindex(columns=config.EXPORT_COLUMNS).fillna("")
    if target.exists():
        try:
            old_df = pd.read_excel(target).reindex(columns=config.EXPORT_COLUMNS).fillna("")
            combined = pd.concat([old_df, new_df], ignore_index=True)
        except Exception as exc:
            logger.warning("[excel] Failed reading existing %s (%s); recreating.", target, exc)
            combined = new_df
    else:
        combined = new_df

    combined = combined.drop_duplicates(subset=["Opportunity URL"], keep="last")
    combined.to_excel(target, index=False, sheet_name="RFPs")

    wb = load_workbook(target)
    ws = wb["RFPs"]

    header_fill = PatternFill(start_color="0F172A", end_color="0F172A", fill_type="solid")
    header_font = Font(color="FFFFFF", bold=True)
    for cell in ws[1]:
        cell.fill = header_fill
        cell.font = header_font
        cell.alignment = Alignment(vertical="center", horizontal="left")

    ws.freeze_panes = "A2"
    ws.auto_filter.ref = ws.dimensions

    from datetime import date, timedelta

    today_iso = date.today().isoformat()
    soon_iso = (date.today() + timedelta(days=14)).isoformat()
    overdue_fill = PatternFill(start_color="FEE2E2", end_color="FEE2E2", fill_type="solid")
    overdue_font = Font(color="B91C1C", bold=True)
    soon_fill = PatternFill(start_color="FEF3C7", end_color="FEF3C7", fill_type="solid")
    soon_font = Font(color="B45309", bold=True)
    strong_fill = PatternFill(start_color="D1FAE5", end_color="D1FAE5", fill_type="solid")
    strong_font = Font(color="047857", bold=True)

    deadline_col = config.EXPORT_COLUMNS.index("Deadline") + 1
    score_col = config.EXPORT_COLUMNS.index("Fit Score") + 1

    for row_idx in range(2, ws.max_row + 1):
        d_cell = ws.cell(row=row_idx, column=deadline_col)
        d_val = str(d_cell.value or "").strip()[:10]
        if len(d_val) == 10 and d_val[4] == "-":
            if d_val < today_iso:
                d_cell.fill = overdue_fill
                d_cell.font = overdue_font
            elif d_val <= soon_iso:
                d_cell.fill = soon_fill
                d_cell.font = soon_font

        s_cell = ws.cell(row=row_idx, column=score_col)
        try:
            if int(float(s_cell.value)) >= 8:
                s_cell.fill = strong_fill
                s_cell.font = strong_font
        except (TypeError, ValueError):
            pass

    for idx, col in enumerate(config.EXPORT_COLUMNS, start=1):
        max_len = max(
            [len(str(col))]
            + [min(len(str(cell.value or "")), 50) for cell in ws[get_column_letter(idx)][1:]]
        )
        ws.column_dimensions[get_column_letter(idx)].width = max(14, max_len + 3)

    wb.save(target)
    logger.info("[excel] Wrote %d rows to %s.", len(combined), target)
    return target
