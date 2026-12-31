export interface SimpleRfpRow {
  id: string;
  firstSeenAt: string;
  lastSeenAt: string;
  source: string;
  url: string;
  publishedDate: string;
  issuingOrganisation: string;
  issuerType: string;
  crmPlatform: string;
  serviceScope: string;
  requirementSummary: string;
  fitScore?: number;
}

export interface SheetTabInfo {
  sheetId: number;
  title: string;
}

export interface SpreadsheetMeta {
  spreadsheetId: string;
  title: string;
  spreadsheetUrl: string;
  sheets: SheetTabInfo[];
}

export interface SheetSyncPreview {
  spreadsheetId: string;
  spreadsheetTitle: string;
  sheetTitle: string;
  existingRowCount: number;
  needsHeader: boolean;
  updates: Array<{ rowNumber: number; values: string[] }>;
  appends: string[][];
}

export const SHEET_HEADERS = [
  'RFP ID',
  'First Seen At',
  'Last Seen At',
  'Source',
  'Source URL',
  'Published Date',
  'Issuing Organisation',
  'Issuer Type',
  'CRM Platform',
  'Service Scope',
  'Requirement Summary',
  'Fit Score',
];

export class AuthExpiredError extends Error {
  constructor(message = 'Your Google session expired. Please sign in again.') {
    super(message);
    this.name = 'AuthExpiredError';
  }
}

export function extractSpreadsheetId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (match?.[1]) return match[1];
  if (/^[a-zA-Z0-9-_]{20,}$/.test(trimmed)) return trimmed;
  return null;
}

function quoteSheetName(sheetTitle: string): string {
  return `'${sheetTitle.replace(/'/g, "''")}'`;
}

async function sheetsFetch<T>(url: string, token: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });

  if (resp.status === 401) {
    throw new AuthExpiredError();
  }

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const apiMsg =
      (data as { error?: { message?: string } })?.error?.message ||
      `Google Sheets API returned HTTP ${resp.status}`;
    throw new Error(apiMsg);
  }
  return data as T;
}

export async function fetchSpreadsheetMetadata(
  token: string,
  spreadsheetId: string,
): Promise<SpreadsheetMeta> {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
    spreadsheetId,
  )}?fields=spreadsheetId,properties.title,spreadsheetUrl,sheets.properties(sheetId,title,index)`;

  const data = await sheetsFetch<{
    spreadsheetId: string;
    properties?: { title?: string };
    spreadsheetUrl?: string;
    sheets?: Array<{ properties?: { sheetId?: number; title?: string; index?: number } }>;
  }>(url, token);

  const sheets = (data.sheets || [])
    .map((s) => ({
      sheetId: s.properties?.sheetId ?? 0,
      title: s.properties?.title || '',
      index: s.properties?.index ?? 0,
    }))
    .filter((s) => s.title.length > 0)
    .sort((a, b) => a.index - b.index)
    .map(({ sheetId, title }) => ({ sheetId, title }));

  if (sheets.length === 0) {
    throw new Error('This spreadsheet has no readable tabs.');
  }

  return {
    spreadsheetId: data.spreadsheetId,
    title: data.properties?.title || 'Untitled Spreadsheet',
    spreadsheetUrl:
      data.spreadsheetUrl || `https://docs.google.com/spreadsheets/d/${data.spreadsheetId}/edit`,
    sheets,
  };
}

export async function createRfpSpreadsheet(
  token: string,
  title = 'TenderScout — Open RFPs',
): Promise<SpreadsheetMeta> {
  const tabTitle = 'RFPs';
  const created = await sheetsFetch<{
    spreadsheetId: string;
    properties?: { title?: string };
    spreadsheetUrl?: string;
    sheets?: Array<{ properties?: { sheetId?: number; title?: string } }>;
  }>('https://sheets.googleapis.com/v4/spreadsheets', token, {
    method: 'POST',
    body: JSON.stringify({
      properties: { title },
      sheets: [
        {
          properties: {
            title: tabTitle,
            gridProperties: { frozenRowCount: 1 },
          },
        },
      ],
    }),
  });

  const spreadsheetId = created.spreadsheetId;
  const createdSheetId = created.sheets?.[0]?.properties?.sheetId ?? 0;
  const actualTabTitle = created.sheets?.[0]?.properties?.title || tabTitle;

  const headerRange = `${quoteSheetName(actualTabTitle)}!A1:L1`;
  await sheetsFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      spreadsheetId,
    )}/values/${encodeURIComponent(headerRange)}?valueInputOption=USER_ENTERED`,
    token,
    {
      method: 'PUT',
      body: JSON.stringify({ values: [SHEET_HEADERS] }),
    },
  );

  // Style header row cleanly
  await sheetsFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        requests: [
          {
            repeatCell: {
              range: { sheetId: createdSheetId, startRowIndex: 0, endRowIndex: 1 },
              cell: {
                userEnteredFormat: {
                  backgroundColor: { red: 0.06, green: 0.09, blue: 0.16 },
                  textFormat: { bold: true, foregroundColor: { red: 1, green: 1, blue: 1 } },
                },
              },
              fields: 'userEnteredFormat(backgroundColor,textFormat)',
            },
          },
        ],
      }),
    },
  ).catch(() => undefined);

  return {
    spreadsheetId,
    title: created.properties?.title || title,
    spreadsheetUrl:
      created.spreadsheetUrl || `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
    sheets: [{ sheetId: createdSheetId, title: actualTabTitle }],
  };
}

export async function previewSheetSync(
  token: string,
  meta: SpreadsheetMeta,
  sheetTitle: string,
  rfps: SimpleRfpRow[],
): Promise<SheetSyncPreview> {
  const range = `${quoteSheetName(sheetTitle)}!A1:L`;
  const data = await sheetsFetch<{ values?: string[][] }>(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      meta.spreadsheetId,
    )}/values/${encodeURIComponent(range)}`,
    token,
  );

  const existingValues = Array.isArray(data.values) ? data.values : [];
  const headerRow = existingValues[0] || [];
  const needsHeader =
    existingValues.length === 0 ||
    String(headerRow[0] || '').trim().toLowerCase() !== 'rfp id' ||
    String(headerRow[11] || '').trim().toLowerCase() !== 'fit score';

  const existingById = new Map<string, { rowNumber: number; firstSeenAt: string }>();
  const startIdx = needsHeader ? 0 : 1;
  for (let i = startIdx; i < existingValues.length; i++) {
    const row = existingValues[i];
    const id = String(row?.[0] || '').trim();
    if (id) {
      existingById.set(id, {
        rowNumber: i + 1,
        firstSeenAt: String(row?.[1] || '').trim(),
      });
    }
  }

  const updates: Array<{ rowNumber: number; values: string[] }> = [];
  const appends: string[][] = [];

  for (const rfp of rfps) {
    const existing = existingById.get(rfp.id);
    const firstSeen = existing?.firstSeenAt || rfp.firstSeenAt;
    const scoreVal = rfp.fitScore != null ? `${rfp.fitScore}/10 Fit` : '9/10 Fit';
    const rowCells = [
      rfp.id,
      firstSeen,
      rfp.lastSeenAt,
      rfp.source,
      rfp.url,
      rfp.publishedDate,
      rfp.issuingOrganisation,
      rfp.issuerType,
      rfp.crmPlatform,
      rfp.serviceScope,
      rfp.requirementSummary,
      scoreVal,
    ];

    if (existing) {
      updates.push({ rowNumber: existing.rowNumber, values: rowCells });
    } else {
      appends.push(rowCells);
    }
  }

  return {
    spreadsheetId: meta.spreadsheetId,
    spreadsheetTitle: meta.title,
    sheetTitle,
    existingRowCount: existingById.size,
    needsHeader,
    updates,
    appends,
  };
}

export interface ClosedRowsPreview {
  spreadsheetId: string;
  spreadsheetTitle: string;
  sheetId: number;
  sheetTitle: string;
  totalDataRows: number;
  openRemainingCount: number;
  rowsToDelete: Array<{
    rowNumber: number; // 1-indexed sheet row
    id: string;
    platform: string;
    summary: string;
  }>;
}

export function isSheetRowClosed(row: string[], todayIso: string): boolean {
  const joined = row.map((c) => String(c || '')).join(' | ');
  const summary = String(row[10] || '');

  // Explicit [Closed · ...] marker in summary or any column
  if (/^\[\s*Closed\b/i.test(summary) || /\bClosed\s*[·\-]\s*\d{4}-\d{2}-\d{2}/i.test(joined)) {
    return true;
  }

  // Due YYYY-MM-DD strictly before today
  const dueMatch = /\bDue\s+(\d{4}-\d{2}-\d{2})\b/i.exec(summary) || /\bDue\s+(\d{4}-\d{2}-\d{2})\b/i.exec(joined);
  if (dueMatch && dueMatch[1] < todayIso) {
    return true;
  }

  // Explicit Closed marker anywhere near start of summary
  if (/\bClosed\b/i.test(summary.slice(0, 32))) {
    return true;
  }

  return false;
}

export async function previewRemoveClosedRows(
  token: string,
  meta: SpreadsheetMeta,
  sheetTitle: string,
): Promise<ClosedRowsPreview> {
  const tab = meta.sheets.find((s) => s.title === sheetTitle);
  if (!tab) {
    throw new Error(`Tab "${sheetTitle}" was not found in "${meta.title}".`);
  }

  const range = `${quoteSheetName(sheetTitle)}!A1:Z`;
  const data = await sheetsFetch<{ values?: string[][] }>(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      meta.spreadsheetId,
    )}/values/${encodeURIComponent(range)}`,
    token,
  );

  const todayIso = new Date().toISOString().slice(0, 10);
  const allRows = Array.isArray(data.values) ? data.values : [];
  const headerRow = allRows[0] || [];
  const hasHeader =
    allRows.length > 0 && String(headerRow[0] || '').trim().toLowerCase() === 'rfp id';
  const startIdx = hasHeader ? 1 : 0;

  const rowsToDelete: ClosedRowsPreview['rowsToDelete'] = [];
  let totalDataRows = 0;

  for (let i = startIdx; i < allRows.length; i++) {
    const row = allRows[i] || [];
    const id = String(row[0] || '').trim();
    const hasAnyContent = row.some((cell) => String(cell || '').trim().length > 0);
    if (!hasAnyContent) continue;
    totalDataRows += 1;

    if (isSheetRowClosed(row, todayIso)) {
      rowsToDelete.push({
        rowNumber: i + 1,
        id: id || `Row ${i + 1}`,
        platform: String(row[8] || '').trim(),
        summary: String(row[10] || row[6] || '').trim().slice(0, 140),
      });
    }
  }

  return {
    spreadsheetId: meta.spreadsheetId,
    spreadsheetTitle: meta.title,
    sheetId: tab.sheetId,
    sheetTitle,
    totalDataRows,
    openRemainingCount: Math.max(0, totalDataRows - rowsToDelete.length),
    rowsToDelete,
  };
}

export async function executeRemoveClosedRows(
  token: string,
  preview: ClosedRowsPreview,
): Promise<{ deletedCount: number }> {
  if (preview.rowsToDelete.length === 0) {
    return { deletedCount: 0 };
  }

  // Sort strictly descending so deleting higher rows never shifts lower row indexes.
  const descendingRowNumbers = [...preview.rowsToDelete]
    .map((r) => r.rowNumber)
    .sort((a, b) => b - a);

  // Merge contiguous row numbers into fewer deleteDimension requests for speed & reliability.
  const ranges: Array<{ startIndex: number; endIndex: number }> = [];
  for (const rowNum of descendingRowNumbers) {
    const idx = rowNum - 1; // 0-indexed
    const last = ranges[ranges.length - 1];
    if (last && last.startIndex === idx + 1) {
      last.startIndex = idx;
    } else {
      ranges.push({ startIndex: idx, endIndex: idx + 1 });
    }
  }

  const requests = ranges.map((r) => ({
    deleteDimension: {
      range: {
        sheetId: preview.sheetId,
        dimension: 'ROWS',
        startIndex: r.startIndex,
        endIndex: r.endIndex,
      },
    },
  }));

  await sheetsFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      preview.spreadsheetId,
    )}:batchUpdate`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({ requests }),
    },
  );

  return { deletedCount: preview.rowsToDelete.length };
}

export async function executeSheetSync(
  token: string,
  preview: SheetSyncPreview,
): Promise<{ appended: number; updated: number }> {
  const quoted = quoteSheetName(preview.sheetTitle);

  if (preview.needsHeader) {
    const headerRange = `${quoted}!A1:L1`;
    await sheetsFetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        preview.spreadsheetId,
      )}/values/${encodeURIComponent(headerRange)}?valueInputOption=USER_ENTERED`,
      token,
      {
        method: 'PUT',
        body: JSON.stringify({ values: [SHEET_HEADERS] }),
      },
    );
  }

  if (preview.updates.length > 0) {
    await sheetsFetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        preview.spreadsheetId,
      )}/values:batchUpdate`,
      token,
      {
        method: 'POST',
        body: JSON.stringify({
          valueInputOption: 'USER_ENTERED',
          data: preview.updates.map((u) => ({
            range: `${quoted}!A${u.rowNumber}:L${u.rowNumber}`,
            values: [u.values],
          })),
        }),
      },
    );
  }

  if (preview.appends.length > 0) {
    const appendRange = `${quoted}!A:L`;
    await sheetsFetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        preview.spreadsheetId,
      )}/values/${encodeURIComponent(
        appendRange,
      )}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
      token,
      {
        method: 'POST',
        body: JSON.stringify({
          values: preview.appends,
        }),
      },
    );
  }

  return {
    appended: preview.appends.length,
    updated: preview.updates.length,
  };
}
