import dotenv from 'dotenv';
import ExcelJS from 'exceljs';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import {
  appendManualAlertsToCsv,
  collectCanadaBuys,
  collectColombiaSecop,
  collectManualCsv,
  collectSamGov,
  collectSerpSearch,
  collectSimapCh,
  deleteManualAlert,
  listManualAlerts,
} from './server/extraCollectors.js';
import {
  fetchAndExtractDocumentTexts,
  findPlatformEvidenceSnippets,
  parseBoampStructuredSpecs,
  parseTedNoticeLots,
} from './server/deepDocScanner.js';
import { qualifyCandidatesWithGemini } from './server/rfpScorer.js';
import type {
  ApiSourceStatus,
  BidVerdict,
  EligibilityRisk,
  FetchKeywordMode,
  FetchWindowMode,
  PlatformTag,
  RawCandidate,
  SearchKeyword,
  SimpleRfp,
  WorkType,
} from './server/types.js';
import {
  detectExplicitPlatform,
  detectKeywordsInText,
  formatDateNoDash,
  formatDateYmd,
  formatUtcTimestamp,
  isAwardOrClosedTender,
  isGenuineKeywordMatch,
  isMigratingOffPlatform,
  isPureLicenseOnly,
  normalizeForDedup,
  parseFlexibleDateYmd,
  RFP_KEYWORDS,
  stripHtml,
} from './server/types.js';

// Load .env and fill in keys that are missing or empty/placeholder (e.g. 1-char runtime placeholders)
// while never overriding a real secret set via Settings > Secrets.
const parsedDotEnv = dotenv.config().parsed || {};
for (const [k, v] of Object.entries(parsedDotEnv)) {
  const cur = (process.env[k] || '').trim();
  if ((!cur || cur.length < 4) && v && v.trim().length >= 4) {
    process.env[k] = v.trim();
  }
}

const PORT = 3000;
const ROOT_DIR = path.resolve(process.cwd());
const DATA_DIR = path.join(ROOT_DIR, 'data');
const RFPS_JSON = path.join(DATA_DIR, 'rfps.json');
const RFPS_CSV = path.join(DATA_DIR, 'rfps.csv');
const RFPS_XLSX = path.join(DATA_DIR, 'rfps.xlsx');
const META_JSON = path.join(DATA_DIR, 'simple_status.json');

const TED_API_URL = 'https://api.ted.europa.eu/v3/notices/search';
const BOAMP_API_URL =
  'https://boamp-datadila.opendatasoft.com/api/explore/v2.1/catalog/datasets/boamp/records';
const WB_API_URL = 'https://search.worldbank.org/api/v2/procnotices';
const UK_CF_API_URL = 'https://www.contractsfinder.service.gov.uk/Published/Notices/OCDS/Search';
const UK_CF_SEARCH_API_URL =
  'https://www.contractsfinder.service.gov.uk/api/rest/2/search_notices/json';
const UK_FTS_API_URL = 'https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages';
const NYC_CR_API_URL = 'https://data.cityofnewyork.us/resource/dg92-zbpx.json';
const USER_AGENT = 'TenderScout-RFP-Agent/3.0';

interface LogEntry {
  time: string;
  level: 'ok' | 'info' | 'error';
  message: string;
}

interface AutomationConfig {
  enabled: boolean;
  intervalHours: number;
  keywordMode: FetchKeywordMode;
  windowMode: FetchWindowMode;
  nextRunAt: string | null;
  lastAutoRunAt: string | null;
}

interface SimpleMeta {
  apiName: string;
  apiUrl: string;
  apiStatus: 'idle' | 'working' | 'error';
  lastHttpStatus: number | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  lastKeywordMode: FetchKeywordMode;
  lastWindowMode: FetchWindowMode;
  lastFetchedCount: number;
  lastAddedCount: number;
  googleWebhookUrl: string | null;
  lastWebhookSyncAt: string | null;
  lastWebhookError: string | null;
  lastWebhookSummary: string | null;
  googleSheetUrl: string | null;
  apiSources: ApiSourceStatus[];
  automation: AutomationConfig;
  logs: LogEntry[];
}

const EXCEL_HEADERS = [
  'RFP ID',
  'Fit Score',
  'Bid Verdict',
  'Platform',
  'Matched Services',
  'Deadline',
  'English Title',
  'Buyer Demand (What Buyer Wants)',
  'Extracted Requirements',
  'Matched Open Lot',
  'Evidence Found In',
  'Quoted Platform Evidence',
  'Document Scan Status',
  'Eligibility Risk',
  'Remote OK',
  'Est. Value',
  'Issuing Organisation',
  'Source',
  'Portal Verified',
  'Source URL',
  'Document Links',
  'Published Date',
  'Qualification Reason',
  'First Seen At',
  'Last Seen At',
];

const DEFAULT_API_SOURCES: ApiSourceStatus[] = [
  {
    id: 'ted-eu',
    name: 'TED EU Official API v3',
    region: 'Europe (EU + EEA · 8 Keywords & CPV)',
    status: 'idle',
    httpStatus: null,
    matchedCount: 0,
    scannedCount: 0,
    lastCheckedAt: null,
    error: null,
  },
  {
    id: 'boamp-fr',
    name: 'BOAMP France Open API',
    region: 'France (National + Regional)',
    status: 'idle',
    httpStatus: null,
    matchedCount: 0,
    scannedCount: 0,
    lastCheckedAt: null,
    error: null,
  },
  {
    id: 'world-bank',
    name: 'World Bank Procurement API v2',
    region: 'Global Projects (English)',
    status: 'idle',
    httpStatus: null,
    matchedCount: 0,
    scannedCount: 0,
    lastCheckedAt: null,
    error: null,
  },
  {
    id: 'uk-cf',
    name: 'UK Contracts Finder API',
    region: 'United Kingdom (English)',
    status: 'idle',
    httpStatus: null,
    matchedCount: 0,
    scannedCount: 0,
    lastCheckedAt: null,
    error: null,
  },
  {
    id: 'uk-fts',
    name: 'UK Find a Tender OCDS',
    region: 'UK High-Value (English)',
    status: 'idle',
    httpStatus: null,
    matchedCount: 0,
    scannedCount: 0,
    lastCheckedAt: null,
    error: null,
  },
  {
    id: 'canadabuys',
    name: 'CanadaBuys Open Tenders',
    region: 'Canada (Federal · English)',
    status: 'idle',
    httpStatus: null,
    matchedCount: 0,
    scannedCount: 0,
    lastCheckedAt: null,
    error: null,
  },
  {
    id: 'nyc-cr',
    name: 'NYC City Record Open Data',
    region: 'United States NYC (English)',
    status: 'idle',
    httpStatus: null,
    matchedCount: 0,
    scannedCount: 0,
    lastCheckedAt: null,
    error: null,
  },
  {
    id: 'simap-ch',
    name: 'Switzerland SIMAP.ch API',
    region: 'Switzerland (DE/FR/IT/EN -> EN)',
    status: 'idle',
    httpStatus: null,
    matchedCount: 0,
    scannedCount: 0,
    lastCheckedAt: null,
    error: null,
  },
  {
    id: 'colombia-secop',
    name: 'Colombia SECOP II Open API',
    region: 'Colombia (Spanish -> EN)',
    status: 'idle',
    httpStatus: null,
    matchedCount: 0,
    scannedCount: 0,
    lastCheckedAt: null,
    error: null,
  },
  {
    id: 'sam-gov',
    name: 'SAM.gov US Federal API',
    region: 'United States (Federal · Public Live)',
    status: 'idle',
    httpStatus: null,
    matchedCount: 0,
    scannedCount: 0,
    lastCheckedAt: null,
    error: null,
  },
  {
    id: 'serp-search',
    name: 'SerpAPI Global & India/UAE Portals',
    region: 'Global + India (GeM) + UAE + UN (Live Google Search)',
    status: 'idle',
    httpStatus: null,
    matchedCount: 0,
    scannedCount: 0,
    lastCheckedAt: null,
    error: null,
  },
  {
    id: 'manual-csv',
    name: 'Manual Portal Alerts (CSV Import)',
    region: 'GeM / SAM / UNGM / Email Alerts',
    status: 'working',
    httpStatus: 200,
    matchedCount: 0,
    scannedCount: 0,
    lastCheckedAt: null,
    error: null,
  },
];

const BUYER_LEGAL_TYPE_MAP: Record<string, string> = {
  cga: 'Central Government Authority',
  ra: 'Regional Authority',
  la: 'Local Authority',
  'body-pl': 'Public Law Body',
  'body-pl-cga': 'Public Law Body (Central Gov)',
  'body-pl-ra': 'Public Law Body (Regional)',
  'body-pl-la': 'Public Law Body (Local)',
  'pub-undert': 'Public Undertaking',
  'pub-undert-cga': 'Public Undertaking (Central Gov)',
  'pub-undert-ra': 'Public Undertaking (Regional)',
  'pub-undert-la': 'Public Undertaking (Local)',
  'spec-rights-entity': 'Utility / Special Rights Entity',
  'eu-ins-bod-ag': 'EU Institution / Agency',
  'int-org': 'International Organisation',
  'org-sub': 'Subsidised Organisation',
  'grp-p-aut': 'Group of Public Authorities',
};

const MAIN_ACTIVITY_MAP: Record<string, string> = {
  'gen-pub': 'General Public Services',
  econ: 'Economic & Financial Affairs',
  'econ-aff': 'Economic & Financial Affairs',
  'hc-am': 'Transport / Infrastructure',
  health: 'Healthcare Authority',
  educ: 'Education Sector',
  env: 'Environment Agency',
  electricity: 'Energy / Utility',
  gas: 'Energy / Utility',
  water: 'Water Utility',
  rail: 'Rail / Transport Operator',
  'urb-rl': 'Urban Transit Operator',
  defence: 'Defence Authority',
  'pub-os': 'Public Order & Safety',
  soc: 'Social Protection',
  rcr: 'Culture & Recreation',
};

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJson<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath: string, data: unknown) {
  ensureDataDir();
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmp, filePath);
}

function defaultMeta(): SimpleMeta {
  return {
    apiName: 'Focused RFP Agent · SF, HubSpot, CRM & Web Design',
    apiUrl: TED_API_URL,
    apiStatus: 'idle',
    lastHttpStatus: null,
    lastCheckedAt: null,
    lastError: null,
    lastKeywordMode: 'both',
    lastWindowMode: 'open',
    lastFetchedCount: 0,
    lastAddedCount: 0,
    googleWebhookUrl: null,
    lastWebhookSyncAt: null,
    lastWebhookError: null,
    lastWebhookSummary: null,
    googleSheetUrl: null,
    apiSources: DEFAULT_API_SOURCES.map((s) => ({ ...s })),
    automation: {
      enabled: true,
      intervalHours: 1,
      keywordMode: 'both',
      windowMode: 'open',
      nextRunAt: new Date(Date.now() + 3600 * 1000).toISOString(),
      lastAutoRunAt: null,
    },
    logs: [],
  };
}

const ENV_FILE = path.join(ROOT_DIR, '.env');

function persistEnvVar(
  key: 'GOOGLE_SHEET_URL' | 'GOOGLE_APPS_SCRIPT_WEBHOOK_URL',
  value: string | null,
) {
  try {
    if (value) {
      process.env[key] = value;
    } else {
      delete process.env[key];
    }
    const existing = fs.existsSync(ENV_FILE)
      ? fs.readFileSync(ENV_FILE, 'utf-8')
      : '# Pre-connected Google Sheet & Webhook URLs\n';
    const lines = existing.split(/\r?\n/);
    const nextLine = `${key}=${value || ''}`;
    let replaced = false;
    const updated = lines.map((line) => {
      if (new RegExp(`^\\s*${key}\\s*=`).test(line)) {
        replaced = true;
        return nextLine;
      }
      return line;
    });
    if (!replaced) {
      if (updated.length > 0 && updated[updated.length - 1] !== '') updated.push('');
      updated.push(nextLine);
    }
    fs.writeFileSync(ENV_FILE, `${updated.join('\n').replace(/\n+$/, '\n')}`, 'utf-8');
  } catch {
    // Ignore on read-only serverless filesystems
  }
}

function getEnvGoogleSheetUrl(): string | null {
  const raw = (process.env.GOOGLE_SHEET_URL || process.env.GOOGLE_SHEET_ID || '').trim();
  if (!raw || !isValidGoogleSheetUrl(raw)) return null;
  return normalizeGoogleSheetUrl(raw);
}

function getEnvAppsScriptWebhookUrl(): string | null {
  const raw = (
    process.env.GOOGLE_APPS_SCRIPT_WEBHOOK_URL ||
    process.env.GOOGLE_WEBHOOK_URL ||
    ''
  ).trim();
  if (!raw || !isValidAppsScriptWebhookUrl(raw)) return null;
  return normalizeAppsScriptWebhookUrl(raw);
}

function loadMeta(): SimpleMeta {
  const m = readJson<Partial<SimpleMeta>>(META_JSON, {});
  const def = defaultMeta();
  const savedSources = Array.isArray(m.apiSources) ? m.apiSources : [];
  const mergedSources = DEFAULT_API_SOURCES.map((base) => {
    const found = savedSources.find((s) => s && s.id === base.id);
    if (!found) return { ...base };
    const merged: ApiSourceStatus = { ...base, ...found };
    if (base.requiresKeyEnv && !(process.env[base.requiresKeyEnv] || '').trim()) {
      merged.status = 'needs-key';
    }
    return merged;
  });

  const savedWebhookUrl =
    typeof m.googleWebhookUrl === 'string' && isValidAppsScriptWebhookUrl(m.googleWebhookUrl)
      ? normalizeAppsScriptWebhookUrl(m.googleWebhookUrl)
      : null;
  const savedSheetUrl =
    typeof m.googleSheetUrl === 'string' && isValidGoogleSheetUrl(m.googleSheetUrl)
      ? normalizeGoogleSheetUrl(m.googleSheetUrl)
      : null;

  return {
    ...def,
    ...m,
    apiName: def.apiName,
    googleWebhookUrl: savedWebhookUrl || getEnvAppsScriptWebhookUrl(),
    googleSheetUrl: savedSheetUrl || getEnvGoogleSheetUrl(),
    apiSources: mergedSources,
    automation: {
      ...def.automation,
      ...(m.automation || {}),
      keywordMode: parseKeywordMode(m.automation?.keywordMode || 'both'),
    },
    logs: Array.isArray(m.logs) ? m.logs : [],
  };
}

function saveMeta(meta: SimpleMeta) {
  writeJsonAtomic(META_JSON, { ...meta, logs: meta.logs.slice(0, 50) });
}

function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function loadSavedRfps(): SimpleRfp[] {
  const raw = readJson<Array<Record<string, unknown>>>(RFPS_JSON, []);
  if (!Array.isArray(raw)) return [];
  const today = formatDateYmd(new Date());

  return raw
    .map((r): SimpleRfp | null => {
      if (!r || typeof r !== 'object') return null;
      const id = typeof r.id === 'string' ? r.id : '';
      const url = typeof r.url === 'string' ? r.url : '';
      const crmRaw = (r.crmPlatform ?? r.platform) as PlatformTag | undefined;
      if (
        !id ||
        !isHttpUrl(url) ||
        (crmRaw !== 'Salesforce' &&
          crmRaw !== 'HubSpot' &&
          crmRaw !== 'Salesforce & HubSpot' &&
          crmRaw !== 'CRM Platform' &&
          crmRaw !== 'Web Design')
      ) {
        return null;
      }

      const deadline = typeof r.deadline === 'string' ? r.deadline : '';
      const source = typeof r.source === 'string' && r.source ? r.source : 'TED EU Official API v3';
      const isUndatedExternal =
        !deadline && (source.startsWith('SerpAPI') || source.startsWith('Manual'));

      return {
        id,
        firstSeenAt:
          typeof r.firstSeenAt === 'string' && r.firstSeenAt
            ? r.firstSeenAt
            : formatUtcTimestamp(new Date()),
        lastSeenAt:
          typeof r.lastSeenAt === 'string' && r.lastSeenAt
            ? r.lastSeenAt
            : formatUtcTimestamp(new Date()),
        source,
        url,
        documentUrls: Array.isArray(r.documentUrls)
          ? r.documentUrls.filter((u): u is string => typeof u === 'string' && isHttpUrl(u))
          : undefined,
        portalVerified: typeof r.portalVerified === 'boolean' ? r.portalVerified : undefined,
        publishedDate: typeof r.publishedDate === 'string' ? r.publishedDate : '',
        issuingOrganisation:
          typeof r.issuingOrganisation === 'string' && r.issuingOrganisation
            ? r.issuingOrganisation
            : 'Public Sector Buyer',
        issuerType:
          typeof r.issuerType === 'string' && r.issuerType
            ? r.issuerType
            : 'Public Sector Buyer',
        crmPlatform: crmRaw,
        serviceScope:
          typeof r.serviceScope === 'string' && r.serviceScope ? r.serviceScope : 'Salesforce / HubSpot Services',
        matchedServices: Array.isArray(r.matchedServices)
          ? r.matchedServices.filter((s): s is string => typeof s === 'string' && s.length > 0)
          : undefined,
        requirementSummary:
          typeof r.requirementSummary === 'string' ? r.requirementSummary : '',
        requirementBullets: Array.isArray(r.requirementBullets)
          ? r.requirementBullets.filter((b): b is string => typeof b === 'string' && b.length > 0)
          : undefined,
        matchedLotId: typeof r.matchedLotId === 'string' && r.matchedLotId ? r.matchedLotId : undefined,
        matchedLotTitle: typeof r.matchedLotTitle === 'string' && r.matchedLotTitle ? r.matchedLotTitle : undefined,
        matchedLotDeadline: typeof r.matchedLotDeadline === 'string' && r.matchedLotDeadline ? r.matchedLotDeadline : undefined,
        lotStatus: r.lotStatus === 'open' || r.lotStatus === 'closed' || r.lotStatus === 'unknown' ? r.lotStatus : undefined,
        matchedEvidence: Array.isArray(r.matchedEvidence)
          ? r.matchedEvidence.filter((e): e is string => typeof e === 'string' && e.length > 0)
          : undefined,
        evidenceSources: Array.isArray(r.evidenceSources)
          ? r.evidenceSources.filter((s): s is string => typeof s === 'string' && s.length > 0)
          : undefined,
        documentsScanned: typeof r.documentsScanned === 'number' ? r.documentsScanned : undefined,
        documentScanNote: typeof r.documentScanNote === 'string' && r.documentScanNote ? r.documentScanNote : undefined,
        title: typeof r.title === 'string' && r.title ? r.title : undefined,
        originalTitle:
          typeof r.originalTitle === 'string' && r.originalTitle ? r.originalTitle : undefined,
        deadline,
        isOpen: isUndatedExternal || Boolean(deadline && deadline >= today),
        englishTitle:
          typeof r.englishTitle === 'string' && r.englishTitle ? r.englishTitle : undefined,
        buyerDemand:
          typeof r.buyerDemand === 'string' && r.buyerDemand ? r.buyerDemand : undefined,
        workType: typeof r.workType === 'string' ? (r.workType as WorkType) : undefined,
        fitScore: typeof r.fitScore === 'number' ? r.fitScore : undefined,
        eligibilityRisk:
          typeof r.eligibilityRisk === 'string'
            ? (r.eligibilityRisk as EligibilityRisk)
            : undefined,
        remoteOk:
          typeof r.remoteOk === 'boolean' || r.remoteOk === null ? r.remoteOk : undefined,
        estimatedValue:
          typeof r.estimatedValue === 'string' ? r.estimatedValue : undefined,
        bidVerdict:
          typeof r.bidVerdict === 'string' ? (r.bidVerdict as BidVerdict) : undefined,
        qualificationReason:
          typeof r.qualificationReason === 'string' ? r.qualificationReason : undefined,
      };
    })
    .filter((r): r is SimpleRfp => r !== null && r.isOpen);
}

function flattenTed(val: unknown, preferEnglish = true): string {
  if (val == null) return '';
  if (typeof val === 'string') return val.replace(/\s+/g, ' ').trim();
  if (Array.isArray(val)) {
    const parts = val.map((item) => flattenTed(item, preferEnglish)).filter(Boolean);
    return [...new Set(parts)].join(' | ');
  }
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    if (preferEnglish) {
      if ('eng' in obj) {
        const eng = flattenTed(obj.eng, true);
        if (eng) return eng;
      }
      if ('ENG' in obj) {
        const eng = flattenTed(obj.ENG, true);
        if (eng) return eng;
      }
    }
    for (const v of Object.values(obj)) {
      const out = flattenTed(v, preferEnglish);
      if (out) return out;
    }
  }
  return String(val).replace(/\s+/g, ' ').trim();
}

function decodeIssuerType(legalRaw: unknown, activityRaw: unknown): string {
  const legalCodes = flattenTed(legalRaw)
    .toLowerCase()
    .split(/[\s,|]+/)
    .filter(Boolean);
  const actCodes = flattenTed(activityRaw)
    .toLowerCase()
    .split(/[\s,|]+/)
    .filter(Boolean);

  for (const code of legalCodes) {
    if (BUYER_LEGAL_TYPE_MAP[code]) {
      const actLabel = actCodes.map((c) => MAIN_ACTIVITY_MAP[c]).find(Boolean);
      return actLabel ? `${BUYER_LEGAL_TYPE_MAP[code]} (${actLabel})` : BUYER_LEGAL_TYPE_MAP[code];
    }
  }

  for (const code of actCodes) {
    if (MAIN_ACTIVITY_MAP[code]) return `${MAIN_ACTIVITY_MAP[code]} Buyer`;
  }

  return 'Public Sector Organisation';
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function formatMoneyAmount(val: unknown, currency = ''): string {
  if (val == null) return '';
  if (Array.isArray(val)) {
    return val.map((v) => formatMoneyAmount(v, currency)).find(Boolean) || '';
  }
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    const amt = obj.amount ?? obj.value ?? obj['#text'];
    const cur = String(obj.currency ?? currency ?? '').trim();
    return formatMoneyAmount(amt, cur);
  }
  const num = Number(val);
  if (Number.isFinite(num) && num > 0) {
    const prefix = currency ? `${currency} ` : '';
    return num >= 1000 ? `${prefix}${Math.round(num / 1000)}k` : `${prefix}${num}`;
  }
  const s = String(val).trim();
  return s && s !== '0' ? `${currency ? `${currency} ` : ''}${s}` : '';
}

function csvCell(val: unknown): string {
  const s = String(val ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function buildCsv(rows: SimpleRfp[]): string {
  const lines = [EXCEL_HEADERS.map(csvCell).join(',')];
  for (const r of rows) {
    const remoteLabel =
      r.remoteOk === true ? 'Yes' : r.remoteOk === false ? 'No' : 'Unclear';
    lines.push(
      [
        r.id,
        r.fitScore != null ? `${r.fitScore}/10` : '',
        r.bidVerdict || '',
        r.crmPlatform,
        (r.matchedServices || []).join(' | ') || r.serviceScope,
        r.deadline || '',
        r.englishTitle || r.title || '',
        r.buyerDemand || r.requirementSummary,
        (r.requirementBullets || []).join(' • '),
        r.matchedLotId ? `${r.matchedLotId}${r.matchedLotTitle ? ` — ${r.matchedLotTitle}` : ''}${r.matchedLotDeadline ? ` (Due ${r.matchedLotDeadline})` : ''}` : 'Notice-level',
        (r.evidenceSources || []).join(' | '),
        (r.matchedEvidence || []).slice(0, 3).join(' | '),
        r.documentScanNote || '',
        r.eligibilityRisk ? r.eligibilityRisk.toUpperCase() : '',
        remoteLabel,
        r.estimatedValue || '',
        r.issuingOrganisation,
        r.source,
        r.portalVerified ? 'Yes' : 'API Record',
        r.url,
        (r.documentUrls || []).join(' | '),
        r.publishedDate,
        r.qualificationReason || '',
        r.firstSeenAt,
        r.lastSeenAt,
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

async function writeExports(rows: SimpleRfp[]): Promise<{
  excelBytes: number;
  csvBytes: number;
  updatedAt: string;
}> {
  ensureDataDir();
  writeJsonAtomic(RFPS_JSON, rows);

  const csvContent = buildCsv(rows);
  fs.writeFileSync(RFPS_CSV, csvContent, 'utf-8');

  const wb = new ExcelJS.Workbook();
  wb.creator = 'TenderScout — H&H Cloud Salesforce & HubSpot RFP Agent';
  wb.created = new Date();
  const ws = wb.addWorksheet('Salesforce & HubSpot RFPs', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  ws.addRow(EXCEL_HEADERS);
  const header = ws.getRow(1);
  header.height = 24;
  header.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    cell.alignment = { vertical: 'middle', horizontal: 'left' };
  });

  for (const r of rows) {
    const remoteLabel =
      r.remoteOk === true ? 'Yes' : r.remoteOk === false ? 'No' : 'Unclear';
    const row = ws.addRow([
      r.id,
      r.fitScore != null ? `${r.fitScore}/10` : '',
      r.bidVerdict || '',
      r.crmPlatform,
      (r.matchedServices || []).join(' | ') || r.serviceScope,
      r.deadline || '',
      r.englishTitle || r.title || '',
      r.buyerDemand || r.requirementSummary,
      (r.requirementBullets || []).join('\n• '),
      r.matchedLotId ? `${r.matchedLotId}${r.matchedLotTitle ? ` — ${r.matchedLotTitle}` : ''}${r.matchedLotDeadline ? ` (Due ${r.matchedLotDeadline})` : ''}` : 'Notice-level',
      (r.evidenceSources || []).join(' | '),
      (r.matchedEvidence || []).slice(0, 3).join('\n'),
      r.documentScanNote || '',
      r.eligibilityRisk ? r.eligibilityRisk.toUpperCase() : '',
      remoteLabel,
      r.estimatedValue || '',
      r.issuingOrganisation,
      r.source,
      r.portalVerified ? 'Yes' : 'API Record',
      r.url,
      (r.documentUrls || []).join('\n'),
      r.publishedDate,
      r.qualificationReason || '',
      r.firstSeenAt,
      r.lastSeenAt,
    ]);

    row.alignment = { vertical: 'top', wrapText: true };

    const urlCell = row.getCell(20);
    if (isHttpUrl(r.url)) {
      urlCell.value = { text: r.url, hyperlink: r.url };
      urlCell.font = { color: { argb: 'FF1D4ED8' }, underline: true };
    }

    const verdictCell = row.getCell(3);
    if (r.bidVerdict === 'Recommended Bid') {
      verdictCell.font = { bold: true, color: { argb: 'FF047857' } };
      verdictCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFECFDF5' } };
    } else if (r.bidVerdict === 'Check Eligibility') {
      verdictCell.font = { bold: true, color: { argb: 'FFB45309' } };
      verdictCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFBEB' } };
    } else {
      verdictCell.font = { color: { argb: 'FF64748B' } };
    }
  }

  ws.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: Math.max(1, rows.length + 1), column: EXCEL_HEADERS.length },
  };

  const widths = [16, 10, 19, 14, 34, 13, 42, 54, 44, 28, 28, 52, 34, 14, 11, 14, 30, 24, 13, 40, 42, 13, 42, 19, 19];
  widths.forEach((w, i) => {
    ws.getColumn(i + 1).width = w;
  });

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  fs.writeFileSync(RFPS_XLSX, buffer);

  return {
    excelBytes: buffer.length,
    csvBytes: Buffer.byteLength(csvContent, 'utf-8'),
    updatedAt: new Date().toISOString(),
  };
}

function getFileInfo(filePath: string) {
  try {
    if (!fs.existsSync(filePath)) {
      return { exists: false, sizeBytes: 0, updatedAt: null as string | null };
    }
    const stat = fs.statSync(filePath);
    return { exists: true, sizeBytes: stat.size, updatedAt: stat.mtime.toISOString() };
  } catch {
    return { exists: false, sizeBytes: 0, updatedAt: null as string | null };
  }
}

async function fetchWithTimeout(
  url: string,
  init?: RequestInit,
  timeoutMs = 20000,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        ...(init?.headers || {}),
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

function isValidAppsScriptWebhookUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname !== 'script.google.com') return false;
    if (parsed.port !== '') return false;
    if (parsed.username || parsed.password) return false;
    return /^\/macros\/s\/[A-Za-z0-9_-]{10,}\/exec$/.test(parsed.pathname);
  } catch {
    return false;
  }
}

function normalizeAppsScriptWebhookUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  return `https://script.google.com${parsed.pathname}`;
}

function extractGoogleSheetId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('script.google.com')) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'docs.google.com') return null;
    const match = /^\/spreadsheets\/d\/([A-Za-z0-9_-]{15,})/.exec(parsed.pathname);
    return match ? match[1] : null;
  } catch {
    return /^[A-Za-z0-9_-]{20,}$/.test(trimmed) ? trimmed : null;
  }
}

function isValidGoogleSheetUrl(raw: string): boolean {
  return extractGoogleSheetId(raw) !== null;
}

function normalizeGoogleSheetUrl(raw: string): string {
  const id = extractGoogleSheetId(raw);
  return id ? `https://docs.google.com/spreadsheets/d/${id}/edit` : '';
}

function isAllowedAppsScriptRedirectTarget(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.port !== '') return false;
    if (parsed.username || parsed.password) return false;
    return (
      parsed.hostname === 'script.google.com' ||
      parsed.hostname === 'script.googleusercontent.com'
    );
  } catch {
    return false;
  }
}

const SHEET_HEADERS = [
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

// Preserves all 11 original field names and adds Fit Score as a separate 12th column
function toSheetRowArray(r: SimpleRfp): string[] {
  const scoreVal = r.fitScore != null ? `${r.fitScore}/10 Fit` : '9/10 Fit';
  const servicesText = (r.matchedServices || []).join(' · ') || r.serviceScope;
  const lotTag = r.matchedLotId ? ` | Lot: ${r.matchedLotId}` : '';
  const summaryText = r.buyerDemand
    ? `[${r.deadline ? `OPEN · Due ${r.deadline}` : 'OPEN · Active Bidding'}] ${r.englishTitle || r.title || ''}${lotTag} — ${r.buyerDemand}`
    : r.requirementSummary;

  return [
    r.id,
    r.firstSeenAt,
    r.lastSeenAt,
    r.source,
    r.url,
    r.publishedDate,
    r.issuingOrganisation,
    r.issuerType,
    r.crmPlatform,
    truncateText(servicesText, 280),
    truncateText(summaryText, 950),
    scoreVal,
  ];
}

// Fallback 11-column row for legacy /exec deployments (embeds Fit Score cleanly into Service Scope until Code.gs is redeployed)
function toSheetRowArray11(r: SimpleRfp): string[] {
  const row12 = toSheetRowArray(r);
  const scoreVal = row12[11] || '9/10 Fit';
  row12[9] = truncateText(`[${scoreVal}] ${row12[9]}`, 280);
  return row12.slice(0, 11);
}

async function postAppsScriptPayload(
  safeUrl: string,
  payloadJson: string,
): Promise<{
  ok: boolean;
  appended?: number;
  updated?: number;
  removedClosed?: number;
  totalRows?: number;
  sheetUrl?: string;
  error?: string;
}> {
  let resp = await fetchWithTimeout(
    safeUrl,
    {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json' },
      body: payloadJson,
    },
    30000,
  );

  let hops = 0;
  while ([301, 302, 303, 307, 308].includes(resp.status) && hops < 3) {
    const location = resp.headers.get('location');
    if (!location || !isAllowedAppsScriptRedirectTarget(location)) {
      return { ok: false, error: 'Unexpected redirect from Google Apps Script.' };
    }
    resp = await fetchWithTimeout(location, { method: 'GET', redirect: 'manual' }, 30000);
    hops += 1;
  }

  const rawText = await resp.text();
  if (!resp.ok) {
    return { ok: false, error: `Google Apps Script returned HTTP ${resp.status}.` };
  }

  try {
    const parsed = JSON.parse(rawText) as {
      ok?: boolean;
      appended?: number;
      updated?: number;
      removedClosed?: number;
      totalRows?: number;
      sheetUrl?: string;
      error?: string;
    };
    return {
      ok: Boolean(parsed.ok),
      appended: parsed.appended,
      updated: parsed.updated,
      removedClosed: parsed.removedClosed,
      totalRows: parsed.totalRows,
      sheetUrl: parsed.sheetUrl,
      error: parsed.error || (parsed.ok ? undefined : 'Apps Script reported an error.'),
    };
  } catch {
    return {
      ok: false,
      error:
        'Apps Script returned HTML instead of JSON. Make sure you deployed as Web App with access set to "Anyone" and pasted the /exec URL.',
    };
  }
}

async function pushRowsToAppsScriptWebhook(
  webhookUrl: string,
  rows: SimpleRfp[],
): Promise<{ ok: boolean; summary?: string; sheetUrl?: string; error?: string }> {
  if (!isValidAppsScriptWebhookUrl(webhookUrl)) {
    return { ok: false, error: 'Invalid Google Apps Script Web App (/exec) URL.' };
  }

  // Push ONLY open, qualified RFPs across our 8 focus topics to Google Sheet
  const sorted = sortRfps(rows.filter((r) => r.isOpen));
  const qualifiedRows = sorted.filter(
    (r) => r.fitScore == null || r.fitScore >= 5 || r.bidVerdict !== 'Low Demand / Skip',
  );
  const rowsToPush = qualifiedRows;

  const safeUrl = normalizeAppsScriptWebhookUrl(webhookUrl);
  const payload12 = JSON.stringify({
    clearAll: true,
    replaceAll: true,
    removeClosed: true,
    headers: SHEET_HEADERS,
    rows: rowsToPush.map(toSheetRowArray),
  });

  try {
    let used11Fallback = false;
    let parsed = await postAppsScriptPayload(safeUrl, payload12);

    const errMsg = parsed.error || '';
    const isColMismatch =
      !parsed.ok &&
      /欄數與範圍|columns?\s+in\s+the\s+data|does\s+not\s+match.*columns?|12.*11|11.*12/i.test(
        errMsg,
      );

    if (isColMismatch) {
      used11Fallback = true;
      const payload11 = JSON.stringify({
        clearAll: true,
        replaceAll: true,
        removeClosed: true,
        headers: SHEET_HEADERS.slice(0, 11),
        rows: rowsToPush.map(toSheetRowArray11),
      });
      parsed = await postAppsScriptPayload(safeUrl, payload11);
    }

    if (!parsed.ok) {
      return { ok: false, error: parsed.error || 'Apps Script reported an error.' };
    }

    const appended = Number(parsed.appended || 0);
    const updated = Number(parsed.updated || 0);
    const removedClosed = Number(parsed.removedClosed || 0);
    const totalRows = Number(parsed.totalRows || rowsToPush.length);
    const detectedSheetUrl =
      typeof parsed.sheetUrl === 'string' && isValidGoogleSheetUrl(parsed.sheetUrl)
        ? normalizeGoogleSheetUrl(parsed.sheetUrl)
        : undefined;
    const removedNote = removedClosed > 0 ? `, removed ${removedClosed} closed` : '';
    const compatNote = used11Fallback
      ? ' (Synced in 11-column mode for your current Apps Script — redeploy updated Code.gs once to put Fit Score into its own Col L.)'
      : '';
    return {
      ok: true,
      sheetUrl: detectedSheetUrl,
      summary: `Synced ${rowsToPush.length} open RFP(s) — appended ${appended} new, refreshed ${updated} existing${removedNote} (${totalRows} total in Google Sheet).${compatNote}`,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// 1. TED EU Official Search API v3 (Free, Zero Key — Strict Salesforce & HubSpot + Document Links)
async function collectTedEu(
  keywords: SearchKeyword[],
  windowMode: FetchWindowMode,
): Promise<{ status: ApiSourceStatus; items: RawCandidate[] }> {
  const now = new Date();
  const checkedAt = now.toISOString();
  const today = formatDateYmd(now);
  const todayNoDash = formatDateNoDash(now);
  const sinceNoDash = formatDateNoDash(
    new Date(now.getTime() - (windowMode === '90d' ? 90 : 180) * 86400 * 1000),
  );
  const byId = new Map<string, RawCandidate>();
  let httpStatus = 200;
  let scanned = 0;

  const queries: Array<{ query: string; fallbackKeywords: SearchKeyword[]; maxPages: number }> = [];
  const deadlineOrPub = (daysFallback: string) =>
    windowMode === 'open'
      ? `(deadline-receipt-tender-date-lot>=${todayNoDash} OR deadline-receipt-request-date-lot>=${todayNoDash})`
      : `publication-date>=${daysFallback}`;

  if (keywords.includes('Salesforce')) {
    for (const term of ['Salesforce', 'MuleSoft', 'Agentforce']) {
      queries.push({
        query: `FT ~ "${term}" AND ${deadlineOrPub(sinceNoDash)}`,
        fallbackKeywords: ['Salesforce'],
        maxPages: 2,
      });
    }
  }
  if (keywords.includes('HubSpot')) {
    queries.push({
      query: `FT ~ "HubSpot" AND ${deadlineOrPub(sinceNoDash)}`,
      fallbackKeywords: ['HubSpot'],
      maxPages: 2,
    });
  }
  if (keywords.includes('CRM implementation') || keywords.includes('CRM platform')) {
    queries.push({
      query: `(FT ~ "CRM" OR FT ~ "customer relationship management" OR FT ~ "relation client") AND ${deadlineOrPub(sinceNoDash)}`,
      fallbackKeywords: ['CRM implementation', 'CRM platform'],
      maxPages: 1,
    });
  }
  if (
    keywords.some(
      (k) =>
        k === 'website design' ||
        k === 'website redesign' ||
        k === 'website development' ||
        k === 'web design services',
    )
  ) {
    queries.push({
      query: `(classification-cpv=72413000) AND ${deadlineOrPub(sinceNoDash)}`,
      fallbackKeywords: [
        'website design',
        'website redesign',
        'website development',
        'web design services',
      ],
      maxPages: 1,
    });
    queries.push({
      query: `(FT ~ "website design" OR FT ~ "website redesign" OR FT ~ "website development" OR FT ~ "web design" OR FT ~ "site internet" OR FT ~ "site web" OR FT ~ "Webdesign" OR FT ~ "diseño web") AND ${deadlineOrPub(sinceNoDash)}`,
      fallbackKeywords: [
        'website design',
        'website redesign',
        'website development',
        'web design services',
      ],
      maxPages: 1,
    });
  }

  try {
    for (const qSpec of queries) {
      for (let page = 1; page <= qSpec.maxPages; page++) {
        const resp = await fetchWithTimeout(TED_API_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: qSpec.query,
            fields: [
              'publication-number',
              'notice-title',
              'title-proc',
              'description-proc',
              'identifier-lot',
              'internal-identifier-lot',
              'title-lot',
              'description-lot',
              'selection-criterion-description-lot',
              'award-criterion-description-lot',
              'contract-conditions-description-lot',
              'option-description-lot',
              'renewal-description-lot',
              'document-url-lot',
              'document-url-part',
              'submission-url-lot',
              'result-lot-identifier',
              'buyer-name',
              'buyer-country',
              'buyer-legal-type',
              'main-activity',
              'notice-type',
              'publication-date',
              'deadline-receipt-tender-date-lot',
              'deadline-receipt-request-date-lot',
              'deadline-date-lot',
              'estimated-value-proc',
              'estimated-value-cur-proc',
              'estimated-value-lot',
              'links',
            ],
            page,
            limit: 100,
          }),
        });
        httpStatus = resp.status;
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const json = (await resp.json()) as { notices?: Array<Record<string, unknown>> };
        const notices = Array.isArray(json.notices) ? json.notices : [];
        scanned += notices.length;

        for (const n of notices) {
          const id = flattenTed(n['publication-number'], false);
          const noticeTypeRaw = flattenTed(n['notice-type'], false).toLowerCase();
          if (
            noticeTypeRaw.startsWith('can') ||
            noticeTypeRaw === 'veat' ||
            noticeTypeRaw.startsWith('pin')
          ) {
            continue;
          }

          const noticeTitleEng = flattenTed(n['notice-title'], true);
          const procTitle = flattenTed(n['title-proc'], true);
          const title = procTitle || noticeTitleEng;
          if (!id || !title) continue;

          const descProc = flattenTed(n['description-proc'], true);
          if (isAwardOrClosedTender(title, descProc, noticeTypeRaw, '', today)) {
            continue;
          }
          const { lots, procUrls } = parseTedNoticeLots(n, today);

          const openLots = lots.filter((l) => !l.isClosed && (!l.deadline || l.deadline >= today));
          const closedLots = lots.filter((l) => l.isClosed || (l.deadline && l.deadline < today));

          const linksObj = (n.links as Record<string, Record<string, string>>) || {};
          const docUrls: string[] = [...procUrls];
          if (linksObj.pdf?.ENG && !docUrls.includes(linksObj.pdf.ENG)) docUrls.push(linksObj.pdf.ENG);
          if (linksObj.pdfs) {
            const firstSignedPdf = Object.values(linksObj.pdfs).find(
              (u) => typeof u === 'string' && u.startsWith('https://'),
            );
            if (firstSignedPdf && !docUrls.includes(firstSignedPdf)) docUrls.push(firstSignedPdf);
          }

          const buyerName = flattenTed(n['buyer-name'], true);
          const buyerCountry = flattenTed(n['buyer-country'], false) || 'EU';
          const cur = flattenTed(n['estimated-value-cur-proc'], false) || 'EUR';
          const estVal =
            formatMoneyAmount(n['estimated-value-proc'], cur) ||
            formatMoneyAmount(n['estimated-value-lot'], cur);
          const pubDate = flattenTed(n['publication-date'], false).slice(0, 10);

          // Check individual open lots first so lot-level deadlines & requirements are exact
          const matchedOpenLots = openLots
            .map((lot) => {
              const ev = findPlatformEvidenceSnippets(
                [
                  { label: `Lot ${lot.lotId} Title`, text: lot.title },
                  { label: `Lot ${lot.lotId} Specs`, text: lot.description },
                  { label: `Lot ${lot.lotId} Criteria`, text: lot.criteria },
                ],
                keywords,
              );
              return { lot, ev };
            })
            .filter(({ lot, ev }) => {
              if (ev.matchedKeywords.length === 0) return false;
              return ev.matchedKeywords.some((k) =>
                isGenuineKeywordMatch(lot.title || title, `${lot.description} ${lot.criteria}`, k),
              );
            });

          // If specific lots explicitly mention SF/HS, ONLY emit those open lots (skip if SF/HS lot is closed!)
          const closedLotsMentionPlatform = closedLots.some((lot) => {
            const ev = findPlatformEvidenceSnippets(
              [
                { label: `Closed Lot ${lot.lotId}`, text: `${lot.title} ${lot.description} ${lot.criteria}` },
              ],
              keywords,
            );
            return ev.matchedKeywords.length > 0;
          });

          if (matchedOpenLots.length > 0) {
            for (const { lot, ev } of matchedOpenLots) {
              const lotKey = matchedOpenLots.length > 1 ? `${id}-${lot.lotId.split(' ')[0]}` : id;
              const lotDeadline = lot.deadline;
              if (!lotDeadline || lotDeadline < today) continue;
              if (byId.has(lotKey)) continue;

              const procEv = findPlatformEvidenceSnippets(
                [
                  { label: 'Notice Title', text: `${title} ${noticeTitleEng}` },
                  { label: 'Procedure Specs', text: descProc },
                ],
                keywords,
              );

              const combinedSources = [...new Set([...ev.evidenceSources, ...procEv.evidenceSources])];
              const combinedEvidence = [...new Set([...ev.matchedEvidence, ...procEv.matchedEvidence])].slice(0, 6);
              const combinedKws = [...new Set<SearchKeyword>([...ev.matchedKeywords, ...procEv.matchedKeywords])];

              byId.set(lotKey, {
                id: lotKey,
                source: 'TED EU Official API v3',
                url: `https://ted.europa.eu/en/notice/-/detail/${encodeURIComponent(id)}`,
                documentUrls: [...new Set([...lot.docUrls, ...docUrls])].slice(0, 8),
                portalVerified: true,
                publishedDate: pubDate,
                deadline: lotDeadline,
                issuingOrganisation: buyerName
                  ? `${buyerName} (${buyerCountry})`
                  : `Public Authority (${buyerCountry})`,
                issuerType: decodeIssuerType(n['buyer-legal-type'], n['main-activity']),
                title: matchedOpenLots.length > 1 && lot.title ? `${title} — ${lot.title}` : title,
                englishCategory: noticeTitleEng,
                descProc: descProc.slice(0, 6000),
                descLot: `${lot.title} | ${lot.description} | ${lot.criteria}`.slice(0, 6000),
                deepSpecsText: `${lot.description} ${lot.criteria}`.slice(0, 12000),
                lots: openLots,
                matchedLotId: lot.lotId,
                matchedLotTitle: lot.title,
                matchedLotDeadline: lotDeadline,
                lotStatus: 'open',
                matchedEvidence: combinedEvidence,
                evidenceSources: combinedSources,
                estimatedValue: estVal,
                noticeType: noticeTypeRaw || 'notice',
                matchedKeywords: combinedKws,
              });
            }
            continue;
          }

          // If the ONLY lot mentioning SF/HS was already closed/awarded, DO NOT emit the tender!
          if (closedLotsMentionPlatform) {
            continue;
          }

          // Otherwise check procedure-level title/specs when at least one open lot (or open notice deadline) exists
          const procEv = findPlatformEvidenceSnippets(
            [
              { label: 'Notice Title', text: `${title} ${noticeTitleEng}` },
              { label: 'Procedure Specs', text: descProc },
            ],
            keywords,
          );
          if (procEv.matchedKeywords.length === 0) continue;
          const genuineKws = procEv.matchedKeywords.filter((k) =>
            isGenuineKeywordMatch(`${title} ${noticeTitleEng}`, descProc, k),
          );
          if (genuineKws.length === 0) continue;

          const openLotDeadlines = openLots.map((l) => l.deadline).filter((d) => d && d >= today).sort();
          const collectDeadlines = (raw: unknown): string[] =>
            Array.isArray(raw)
              ? raw.map((d) => flattenTed(d, false).slice(0, 10)).filter(Boolean)
              : [flattenTed(raw, false).slice(0, 10)].filter(Boolean);
          const fallbackDeadlines = [
            ...collectDeadlines(n['deadline-receipt-tender-date-lot']),
            ...collectDeadlines(n['deadline-receipt-request-date-lot']),
          ].filter((d) => d >= today).sort();
          const deadline = openLotDeadlines[0] || fallbackDeadlines[0] || '';
          if (!deadline || deadline < today) continue;
          if (byId.has(id)) continue;

          const leadLot = openLots[0];
          byId.set(id, {
            id,
            source: 'TED EU Official API v3',
            url: `https://ted.europa.eu/en/notice/-/detail/${encodeURIComponent(id)}`,
            documentUrls: docUrls.slice(0, 8),
            portalVerified: true,
            publishedDate: pubDate,
            deadline,
            issuingOrganisation: buyerName
              ? `${buyerName} (${buyerCountry})`
              : `Public Authority (${buyerCountry})`,
            issuerType: decodeIssuerType(n['buyer-legal-type'], n['main-activity']),
            title,
            englishCategory: noticeTitleEng,
            descProc: descProc.slice(0, 6000),
            descLot: openLots.map((l) => `${l.lotId}: ${l.title} ${l.description}`).join(' | ').slice(0, 4000),
            lots: openLots,
            matchedLotId: leadLot?.lotId,
            matchedLotTitle: leadLot?.title,
            matchedLotDeadline: deadline,
            lotStatus: openLots.length > 0 ? 'open' : 'unknown',
            matchedEvidence: procEv.matchedEvidence,
            evidenceSources: procEv.evidenceSources,
            estimatedValue: estVal,
            noticeType: noticeTypeRaw || 'notice',
            matchedKeywords: genuineKws,
          });
        }

        if (notices.length < 100) break;
      }
    }

    const items = [...byId.values()];
    return {
      status: {
        id: 'ted-eu',
        name: 'TED EU Official API v3',
        region: 'Europe (EU + EEA · Multilingual · 8 Topics)',
        status: 'working',
        httpStatus,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: null,
      },
      items,
    };
  } catch (err) {
    return {
      status: {
        id: 'ted-eu',
        name: 'TED EU Official API v3',
        region: 'Europe (EU + EEA · Multilingual · 8 Topics)',
        status: 'error',
        httpStatus: null,
        matchedCount: 0,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: err instanceof Error ? err.message : String(err),
      },
      items: [],
    };
  }
}

// 2. World Bank Procurement Notices API v2 (Free, Zero Key)
async function collectWorldBank(
  keywords: SearchKeyword[],
  windowMode: FetchWindowMode,
): Promise<{ status: ApiSourceStatus; items: RawCandidate[] }> {
  const now = new Date();
  const checkedAt = now.toISOString();
  const today = formatDateYmd(now);
  const days = windowMode === '90d' ? 90 : 180;
  const fromDateYmd = formatDateYmd(new Date(now.getTime() - days * 86400 * 1000));
  const byId = new Map<string, RawCandidate>();
  let httpStatus = 200;
  let scanned = 0;

  const queryTerms: Array<{ term: string; targetKws: SearchKeyword[] }> = [];
  if (keywords.includes('Salesforce')) {
    queryTerms.push({ term: 'Salesforce', targetKws: ['Salesforce'] });
    queryTerms.push({ term: 'MuleSoft', targetKws: ['Salesforce'] });
  }
  if (keywords.includes('HubSpot')) queryTerms.push({ term: 'HubSpot', targetKws: ['HubSpot'] });
  if (keywords.includes('CRM implementation') || keywords.includes('CRM platform')) {
    queryTerms.push({ term: 'CRM', targetKws: ['CRM implementation', 'CRM platform'] });
  }
  if (
    keywords.some(
      (k) =>
        k === 'website design' ||
        k === 'website redesign' ||
        k === 'website development' ||
        k === 'web design services',
    )
  ) {
    queryTerms.push({
      term: 'website design',
      targetKws: ['website design', 'website redesign', 'web design services'],
    });
    queryTerms.push({
      term: 'website development',
      targetKws: ['website development', 'website redesign', 'website design'],
    });
    queryTerms.push({
      term: 'web portal',
      targetKws: ['website design', 'website development'],
    });
  }

  try {
    for (const qItem of queryTerms) {
      const resp = await fetchWithTimeout(
        `${WB_API_URL}?format=json&rows=60&qterm=${encodeURIComponent(qItem.term)}`,
      );
      httpStatus = resp.status;
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = (await resp.json()) as { procnotices?: Record<string, Record<string, unknown>> };
      const rows = Object.values(json.procnotices || {});
      scanned += rows.length;

      for (const n of rows) {
        const rawId = String(n.id || '').trim();
        if (!rawId) continue;
        const id = `WB-${rawId}`;
        const title = stripHtml(String(n.bid_description || n.project_name || ''));
        const desc = stripHtml(String(n.notice_text || ''));
        const publishedDate = parseFlexibleDateYmd(n.noticedate);
        const deadline = parseFlexibleDateYmd(n.submission_deadline_date || n.submission_date);
        if (windowMode === 'open') {
          if (!deadline || deadline < today) continue;
        } else if (publishedDate && publishedDate < fromDateYmd) {
          continue;
        }
        if (isAwardOrClosedTender(title, desc, String(n.notice_type || ''), deadline, today)) {
          continue;
        }
        const matched = detectKeywordsInText(
          title,
          `${n.project_name || ''} ${desc}`,
          qItem.targetKws,
        );
        if (matched.length === 0) continue;

        const existing = byId.get(id);
        if (existing) {
          for (const mk of matched) {
            if (!existing.matchedKeywords.includes(mk)) existing.matchedKeywords.push(mk);
          }
          continue;
        }

        const org = stripHtml(
          String(n.contact_organization || n.project_name || 'World Bank Project'),
        );
        const ctry = stripHtml(String(n.project_ctry_name || n.contact_ctry_name || 'Global'));

        byId.set(id, {
          id,
          source: 'World Bank Procurement API v2',
          url: `https://projects.worldbank.org/en/projects-operations/procurement-detail/${encodeURIComponent(rawId)}`,
          portalVerified: true,
          publishedDate,
          deadline,
          issuingOrganisation: `${org} (${ctry})`,
          issuerType: 'Multilateral Development Bank / Public Project',
          title: title || String(n.project_name || rawId),
          descProc: desc.slice(0, 4500),
          descLot: stripHtml(String(n.project_name || '')),
          noticeType: stripHtml(String(n.notice_type || 'procurement')),
          matchedKeywords: matched,
        });
      }
    }

    const items = [...byId.values()];
    return {
      status: {
        id: 'world-bank',
        name: 'World Bank Procurement API v2',
        region: 'Global Projects (English)',
        status: 'working',
        httpStatus,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: null,
      },
      items,
    };
  } catch (err) {
    return {
      status: {
        id: 'world-bank',
        name: 'World Bank Procurement API v2',
        region: 'Global Projects (English)',
        status: 'error',
        httpStatus: null,
        matchedCount: 0,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: err instanceof Error ? err.message : String(err),
      },
      items: [],
    };
  }
}

function extractOcdsCandidates(
  releases: Array<Record<string, unknown>>,
  params: {
    sourceLabel: string;
    idPrefix: string;
    urlBuilder: (ocid: string, rel: Record<string, unknown>) => string;
    issuerTypeDefault: string;
    countryLabel: string;
    keywords: SearchKeyword[];
    windowMode: FetchWindowMode;
    today: string;
  },
): RawCandidate[] {
  const out: RawCandidate[] = [];
  for (const rel of releases) {
    const ocid = String(rel.ocid || rel.id || '').trim();
    const tender = (rel.tender as Record<string, unknown>) || {};
    const title = stripHtml(String(tender.title || ''));
    const desc = stripHtml(String(tender.description || ''));
    const itemTexts = Array.isArray(tender.items)
      ? tender.items
          .map((it) => {
            const o = it as Record<string, unknown>;
            return stripHtml(
              `${o.description || ''} ${(o.classification as Record<string, unknown>)?.description || ''}`,
            );
          })
          .join(' ')
      : '';
    const tenderPeriod = (tender.tenderPeriod as Record<string, unknown>) || {};
    const noticeDeadline = parseFlexibleDateYmd(tenderPeriod.endDate);
    const buyer = (rel.buyer as Record<string, unknown>) || {};
    const buyerName = stripHtml(String(buyer.name || 'Public Authority'));
    const valObj = (tender.value as Record<string, unknown>) || {};
    const estVal = formatMoneyAmount(
      valObj.amount,
      String(valObj.currency || (params.countryLabel === 'GBR' ? 'GBP' : '')),
    );
    const docUrls = Array.isArray(tender.documents)
      ? tender.documents
          .map((d) => String((d as Record<string, unknown>)?.url || '').trim())
          .filter((u) => u.startsWith('https://') || u.startsWith('http://'))
          .slice(0, 8)
      : [];

    // Inspect individual OCDS tender.lots[] (status + per-lot deadline + description)
    const rawLots = Array.isArray(tender.lots) ? tender.lots : [];
    const parsedLots = rawLots.map((l, idx) => {
      const lo = l as Record<string, unknown>;
      const lStatus = String(lo.status || '').toLowerCase();
      const lPeriod = (lo.tenderPeriod as Record<string, unknown>) || {};
      const lDeadline = parseFlexibleDateYmd(lPeriod.endDate) || noticeDeadline;
      const isClosed =
        ['complete', 'cancelled', 'unsuccessful', 'withdrawn', 'awarded', 'closed'].includes(lStatus) ||
        Boolean(lDeadline && lDeadline < params.today);
      return {
        lotId: String(lo.id || `LOT-${idx + 1}`),
        title: stripHtml(String(lo.title || `Lot ${idx + 1}`)),
        description: stripHtml(String(lo.description || '')),
        criteria: '',
        deadline: lDeadline,
        isClosed,
        docUrls: [] as string[],
      };
    });

    const openLots = parsedLots.filter((l) => !l.isClosed);
    const closedLots = parsedLots.filter((l) => l.isClosed);

    const matchedOpenLotEntries = openLots
      .map((lot) => ({
        lot,
        ev: findPlatformEvidenceSnippets(
          [
            { label: `Lot ${lot.lotId} Title`, text: lot.title },
            { label: `Lot ${lot.lotId} Specs`, text: lot.description },
          ],
          params.keywords,
        ),
      }))
      .filter(({ lot, ev }) =>
        ev.matchedKeywords.some((k) => isGenuineKeywordMatch(lot.title || title, lot.description, k)),
      );

    if (matchedOpenLotEntries.length > 0 && ocid) {
      for (const { lot, ev } of matchedOpenLotEntries) {
        if (!lot.deadline || lot.deadline < params.today) continue;
        const lotKey =
          matchedOpenLotEntries.length > 1
            ? `${params.idPrefix}-${ocid}-${lot.lotId}`
            : `${params.idPrefix}-${ocid}`;
        out.push({
          id: lotKey,
          source: params.sourceLabel,
          url: params.urlBuilder(ocid, rel),
          documentUrls: docUrls,
          portalVerified: true,
          publishedDate: parseFlexibleDateYmd(rel.date),
          deadline: lot.deadline,
          issuingOrganisation: `${buyerName} (${params.countryLabel})`,
          issuerType: params.issuerTypeDefault,
          title: matchedOpenLotEntries.length > 1 ? `${title} — ${lot.title}` : title || ocid,
          descProc: desc.slice(0, 6000),
          descLot: `${lot.title} | ${lot.description}`.slice(0, 4000),
          deepSpecsText: `${lot.description} ${itemTexts}`.slice(0, 12000),
          lots: openLots,
          matchedLotId: lot.lotId,
          matchedLotTitle: lot.title,
          matchedLotDeadline: lot.deadline,
          lotStatus: 'open',
          matchedEvidence: ev.matchedEvidence,
          evidenceSources: ev.evidenceSources,
          estimatedValue: estVal,
          noticeType: Array.isArray(rel.tag) ? rel.tag.join(', ') : 'tender',
          matchedKeywords: ev.matchedKeywords,
        });
      }
      continue;
    }

    // Reject if the only lot mentioning SF/HS is closed
    const closedLotHasMatch = closedLots.some((lot) => {
      const ev = findPlatformEvidenceSnippets(
        [{ label: `Closed Lot ${lot.lotId}`, text: `${lot.title} ${lot.description}` }],
        params.keywords,
      );
      return ev.matchedKeywords.length > 0;
    });
    if (closedLotHasMatch) continue;

    // Fallback to full notice + items + open lot descriptions
    const allOpenText = openLots.map((l) => `${l.lotId}: ${l.title} ${l.description}`).join(' | ');
    const ev = findPlatformEvidenceSnippets(
      [
        { label: 'Notice Title', text: title },
        { label: 'Notice Description', text: desc },
        { label: 'Tender Items/CPV', text: itemTexts },
        ...(allOpenText ? [{ label: 'Open Lots', text: allOpenText }] : []),
      ],
      params.keywords,
    );
    const matched = detectKeywordsInText(title, `${desc} ${itemTexts} ${allOpenText}`, params.keywords);
    if (matched.length === 0 || ev.matchedKeywords.length === 0 || !ocid) continue;
    if (!noticeDeadline || noticeDeadline < params.today) continue;

    out.push({
      id: `${params.idPrefix}-${ocid}`,
      source: params.sourceLabel,
      url: params.urlBuilder(ocid, rel),
      documentUrls: docUrls,
      portalVerified: true,
      publishedDate: parseFlexibleDateYmd(rel.date),
      deadline: noticeDeadline,
      issuingOrganisation: `${buyerName} (${params.countryLabel})`,
      issuerType: params.issuerTypeDefault,
      title: title || ocid,
      descProc: (desc || itemTexts).slice(0, 6000),
      descLot: (allOpenText || itemTexts).slice(0, 4000),
      lots: openLots,
      matchedLotId: openLots[0]?.lotId,
      matchedLotTitle: openLots[0]?.title,
      matchedLotDeadline: openLots[0]?.deadline || noticeDeadline,
      lotStatus: openLots.length > 0 ? 'open' : 'unknown',
      matchedEvidence: ev.matchedEvidence,
      evidenceSources: ev.evidenceSources,
      estimatedValue: estVal,
      noticeType: Array.isArray(rel.tag) ? rel.tag.join(', ') : 'tender',
      matchedKeywords: matched,
    });
  }
  return out;
}

// 3. UK Contracts Finder API (Free, Zero Key, 100% English)
async function collectUkContractsFinder(
  keywords: SearchKeyword[],
  windowMode: FetchWindowMode,
): Promise<{ status: ApiSourceStatus; items: RawCandidate[] }> {
  const now = new Date();
  const checkedAt = now.toISOString();
  const today = formatDateYmd(now);
  const days = windowMode === '90d' ? 90 : 180;
  const fromDateYmd = formatDateYmd(new Date(now.getTime() - days * 86400 * 1000));
  const fromIso = `${fromDateYmd}T00:00:00Z`;
  let httpStatus = 200;
  let scanned = 0;
  const byId = new Map<string, RawCandidate>();

  const searchTerms: Array<{ term: string; targetKws: SearchKeyword[] }> = [];
  if (keywords.includes('Salesforce')) {
    searchTerms.push({ term: 'Salesforce', targetKws: ['Salesforce'] });
    searchTerms.push({ term: 'MuleSoft', targetKws: ['Salesforce'] });
    searchTerms.push({ term: 'Agentforce', targetKws: ['Salesforce'] });
    searchTerms.push({ term: 'Pardot', targetKws: ['Salesforce'] });
  }
  if (keywords.includes('HubSpot')) {
    searchTerms.push({ term: 'HubSpot', targetKws: ['HubSpot'] });
  }
  if (keywords.includes('CRM implementation')) {
    searchTerms.push({ term: 'CRM implementation', targetKws: ['CRM implementation', 'CRM platform'] });
  }
  if (keywords.includes('CRM platform')) {
    searchTerms.push({ term: 'CRM platform', targetKws: ['CRM platform', 'CRM implementation'] });
  }
  if (keywords.includes('website design')) {
    searchTerms.push({ term: 'website design', targetKws: ['website design', 'web design services'] });
  }
  if (keywords.includes('website redesign')) {
    searchTerms.push({ term: 'website redesign', targetKws: ['website redesign', 'website design'] });
  }
  if (keywords.includes('website development')) {
    searchTerms.push({ term: 'website development', targetKws: ['website development', 'website design'] });
  }
  if (keywords.includes('web design services')) {
    searchTerms.push({ term: 'web design', targetKws: ['web design services', 'website design'] });
  }

  let detailFetchCount = 0;

  try {
    try {
      for (const sItem of searchTerms) {
        const resp = await fetchWithTimeout(
          UK_CF_SEARCH_API_URL,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              searchCriteria: {
                keyword: sItem.term,
                publishedFrom: fromIso,
                statuses: windowMode === 'open' ? ['Open'] : ['Open', 'Closed'],
              },
              size: 100,
            }),
          },
          30000,
        );
        httpStatus = resp.status;
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const json = (await resp.json()) as {
          noticeList?: Array<{ item?: Record<string, unknown> }>;
        };
        const notices = Array.isArray(json.noticeList) ? json.noticeList : [];
        scanned += notices.length;

        for (const entry of notices) {
          const item = entry?.item;
          if (!item || typeof item !== 'object') continue;
          const noticeUuid = String(item.id || item.noticeIdentifier || '').trim();
          if (!noticeUuid) continue;

          const publishedDate = parseFlexibleDateYmd(item.publishedDate);
          const deadline = parseFlexibleDateYmd(item.deadlineDate);
          const noticeStatus = String(item.noticeStatus || '').trim();

          if (windowMode === 'open') {
            if (noticeStatus.toLowerCase() !== 'open') continue;
            if (deadline && deadline < today) continue;
          } else if (publishedDate && publishedDate < fromDateYmd) {
            continue;
          }

          const title = stripHtml(String(item.title || ''));
          const desc = stripHtml(String(item.description || ''));
          const cpv = stripHtml(
            `${item.cpvDescription || ''} ${item.cpvDescriptionExpanded || ''}`,
          );
          if (isAwardOrClosedTender(title, desc, `${item.noticeType || ''} ${noticeStatus}`, deadline, today)) {
            continue;
          }
          const matched = detectKeywordsInText(title, `${desc} ${cpv}`, sItem.targetKws);
          if (matched.length === 0) continue;

          const id = `UKCF-${noticeUuid}`;
          const existing = byId.get(id);
          if (existing) {
            for (const mk of matched) {
              if (!existing.matchedKeywords.includes(mk)) existing.matchedKeywords.push(mk);
            }
            continue;
          }

          const buyerName = stripHtml(String(item.organisationName || 'UK Public Authority'));
          const regionText = stripHtml(String(item.regionText || ''));
          const estVal = formatMoneyAmount(item.valueHigh || item.valueLow, 'GBP');
          let enrichedDesc = desc || cpv;
          let docUrls: string[] = [];
          let portalVerified = false;
          if (detailFetchCount < 20) {
            detailFetchCount += 1;
            try {
              const detailResp = await fetchWithTimeout(
                `https://www.contractsfinder.service.gov.uk/api/rest/2/get_published_notice/json/${encodeURIComponent(noticeUuid)}`,
                undefined,
                7000,
              );
              if (detailResp.ok) {
                const detailJson = (await detailResp.json()) as {
                  isPublished?: boolean;
                  withdrawnDate?: string | null;
                  notice?: { description?: string };
                  additionalDetails?: Array<{ textData?: string; link?: string }>;
                };
                if (detailJson.withdrawnDate || detailJson.isPublished === false) continue;
                portalVerified = true;
                const extraParts = (detailJson.additionalDetails || [])
                  .map((d) => stripHtml(String(d.textData || '')))
                  .filter(Boolean)
                  .join(' ');
                if (detailJson.notice?.description || extraParts) {
                  enrichedDesc = stripHtml(
                    `${detailJson.notice?.description || desc} ${extraParts}`,
                  ).slice(0, 4500);
                }
                docUrls = (detailJson.additionalDetails || [])
                  .map((d) => String(d.link || '').trim())
                  .filter((u) => u.startsWith('https://') || u.startsWith('http://'))
                  .slice(0, 8);
              }
            } catch {
              // keep search result fields cleanly
            }
          }

          byId.set(id, {
            id,
            source: 'UK Contracts Finder API',
            url: `https://www.contractsfinder.service.gov.uk/Notice/${encodeURIComponent(noticeUuid)}`,
            documentUrls: docUrls,
            portalVerified,
            publishedDate,
            deadline,
            issuingOrganisation: `${buyerName} (GBR)`,
            issuerType: 'UK Public Contracting Authority',
            title: title || noticeUuid,
            descProc: enrichedDesc.slice(0, 4500),
            descLot: [cpv, regionText].filter(Boolean).join(' · '),
            estimatedValue: estVal,
            noticeType: stripHtml(String(item.noticeType || noticeStatus || 'tender')),
            matchedKeywords: matched,
          });
        }
      }
    } catch {
      let nextUrl: string | null = `${UK_CF_API_URL}?publishedFrom=${fromIso}&stages=tender&size=50`;
      for (let page = 0; page < 2 && nextUrl; page++) {
        const resp = await fetchWithTimeout(nextUrl, undefined, 30000);
        httpStatus = resp.status;
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const json = (await resp.json()) as {
          releases?: Array<Record<string, unknown>>;
          links?: { next?: string };
        };
        const releases = Array.isArray(json.releases) ? json.releases : [];
        scanned += releases.length;
        for (const cand of extractOcdsCandidates(releases, {
          sourceLabel: 'UK Contracts Finder API',
          idPrefix: 'UKCF',
          urlBuilder: (ocid) =>
            `https://www.contractsfinder.service.gov.uk/Notice/${encodeURIComponent(ocid)}`,
          issuerTypeDefault: 'UK Public Contracting Authority',
          countryLabel: 'GBR',
          keywords,
          windowMode,
          today,
        })) {
          byId.set(cand.id, cand);
        }
        nextUrl = json.links?.next || null;
      }
    }

    const items = [...byId.values()];
    return {
      status: {
        id: 'uk-cf',
        name: 'UK Contracts Finder API',
        region: 'United Kingdom (English)',
        status: 'working',
        httpStatus,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: null,
      },
      items,
    };
  } catch (err) {
    const items = [...byId.values()];
    return {
      status: {
        id: 'uk-cf',
        name: 'UK Contracts Finder API',
        region: 'United Kingdom (English)',
        status: 'error',
        httpStatus: null,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: err instanceof Error ? err.message : String(err),
      },
      items,
    };
  }
}

// 4. UK Find a Tender OCDS API (Free, Zero Key, 100% English)
async function collectUkFindTender(
  keywords: SearchKeyword[],
  windowMode: FetchWindowMode,
): Promise<{ status: ApiSourceStatus; items: RawCandidate[] }> {
  const now = new Date();
  const checkedAt = now.toISOString();
  const today = formatDateYmd(now);
  const days = windowMode === '90d' ? 90 : 180;
  const fromIso = `${formatDateYmd(new Date(now.getTime() - days * 86400 * 1000))}T00:00:00Z`;
  let nextUrl: string | null = `${UK_FTS_API_URL}?updatedFrom=${fromIso}&stages=tender&limit=100`;
  let httpStatus = 200;
  let scanned = 0;
  const items: RawCandidate[] = [];

  try {
    for (let page = 0; page < 8 && nextUrl; page++) {
      const resp = await fetchWithTimeout(nextUrl);
      httpStatus = resp.status;
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = (await resp.json()) as {
        releases?: Array<Record<string, unknown>>;
        links?: { next?: string };
      };
      const releases = Array.isArray(json.releases) ? json.releases : [];
      scanned += releases.length;
      items.push(
        ...extractOcdsCandidates(releases, {
          sourceLabel: 'UK Find a Tender OCDS',
          idPrefix: 'UKFTS',
          urlBuilder: (ocid, rel) =>
            `https://www.find-tender.service.gov.uk/Notice/${encodeURIComponent(String(rel.id || ocid))}`,
          issuerTypeDefault: 'UK High-Value Public Authority',
          countryLabel: 'GBR',
          keywords,
          windowMode,
          today,
        }),
      );
      nextUrl = json.links?.next || null;
    }

    return {
      status: {
        id: 'uk-fts',
        name: 'UK Find a Tender OCDS',
        region: 'UK High-Value (English)',
        status: 'working',
        httpStatus,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: null,
      },
      items,
    };
  } catch (err) {
    return {
      status: {
        id: 'uk-fts',
        name: 'UK Find a Tender OCDS',
        region: 'UK High-Value (English)',
        status: 'error',
        httpStatus: null,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: err instanceof Error ? err.message : String(err),
      },
      items,
    };
  }
}

// 5. BOAMP France Official Open Data API (Free, Zero Key — Strict SF/HS + Structured donnees)
async function collectBoampFrance(
  keywords: SearchKeyword[],
  windowMode: FetchWindowMode,
): Promise<{ status: ApiSourceStatus; items: RawCandidate[] }> {
  const now = new Date();
  const checkedAt = now.toISOString();
  const today = formatDateYmd(now);
  const days = windowMode === '90d' ? 90 : 180;
  const fromDateYmd = formatDateYmd(new Date(now.getTime() - days * 86400 * 1000));
  const byId = new Map<string, RawCandidate>();
  let httpStatus = 200;
  let scanned = 0;

  const queryTerms: Array<{ term: string; targetKws: SearchKeyword[]; limit: number }> = [];
  if (keywords.includes('Salesforce')) {
    queryTerms.push({ term: 'Salesforce', targetKws: ['Salesforce'], limit: 100 });
    queryTerms.push({ term: 'MuleSoft', targetKws: ['Salesforce'], limit: 60 });
    queryTerms.push({ term: 'Agentforce', targetKws: ['Salesforce'], limit: 50 });
    queryTerms.push({ term: 'Pardot', targetKws: ['Salesforce'], limit: 50 });
  }
  if (keywords.includes('HubSpot')) {
    queryTerms.push({ term: 'HubSpot', targetKws: ['HubSpot'], limit: 100 });
  }
  if (keywords.includes('CRM implementation') || keywords.includes('CRM platform')) {
    queryTerms.push({
      term: 'CRM',
      targetKws: ['CRM implementation', 'CRM platform'],
      limit: 50,
    });
    queryTerms.push({
      term: 'relation client',
      targetKws: ['CRM implementation', 'CRM platform'],
      limit: 50,
    });
  }
  if (
    keywords.some(
      (k) =>
        k === 'website design' ||
        k === 'website redesign' ||
        k === 'website development' ||
        k === 'web design services',
    )
  ) {
    const webKws: SearchKeyword[] = [
      'website design',
      'website redesign',
      'website development',
      'web design services',
    ];
    queryTerms.push({ term: 'site web', targetKws: webKws, limit: 50 });
    queryTerms.push({ term: 'site internet', targetKws: webKws, limit: 50 });
    queryTerms.push({ term: 'refonte', targetKws: webKws, limit: 50 });
  }

  try {
    for (const qItem of queryTerms) {
      const textClause = `(search(donnees, "${qItem.term}") OR search(objet, "${qItem.term}"))`;
      const whereClause =
        windowMode === 'open' ? `${textClause} AND datelimitereponse >= '${today}'` : textClause;
      const url = `${BOAMP_API_URL}?where=${encodeURIComponent(whereClause)}&order_by=dateparution%20desc&limit=${qItem.limit}`;
      const resp = await fetchWithTimeout(url);
      httpStatus = resp.status;
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = (await resp.json()) as { results?: Array<Record<string, unknown>> };
      const rows = Array.isArray(json.results) ? json.results : [];
      scanned += rows.length;

      for (const r of rows) {
        const idweb = String(r.idweb || '').trim();
        if (!idweb) continue;
        const famille = String(r.famille || '').toLowerCase();
        const typeAvis = String(r.type_avis || '').toLowerCase();
        if (
          famille.includes('attrib') ||
          /\b6\b/.test(typeAvis) ||
          String(r.nature || '').toLowerCase().includes('attribution')
        ) {
          continue;
        }

        const publishedDate = parseFlexibleDateYmd(r.dateparution);
        const deadline = parseFlexibleDateYmd(r.datelimitereponse);
        if (windowMode === 'open') {
          if (!deadline || deadline < today) continue;
        } else if (publishedDate && publishedDate < fromDateYmd) {
          continue;
        }

        const title = stripHtml(String(r.objet || ''));
        if (isAwardOrClosedTender(title, '', `${famille} ${typeAvis}`, deadline, today)) {
          continue;
        }
        const rawDonnees =
          typeof r.donnees === 'string'
            ? r.donnees
            : r.donnees && typeof r.donnees === 'object'
              ? JSON.stringify(r.donnees)
              : '';
        // Parse the COMPLETE structured JSON (all lots + technical specs, NO 4500-char truncation!)
        const parsedSpecs = parseBoampStructuredSpecs(rawDonnees, deadline, today);
        const openLots = parsedSpecs.lots.filter((l) => !l.isClosed);
        const closedLots = parsedSpecs.lots.filter((l) => l.isClosed);
        const cpvLabel = stripHtml(String(r.descripteur_libelle || ''));

        const sections = [
          { label: 'Notice Title', text: title },
          ...openLots.map((l) => ({
            label: `Lot ${l.lotId}${l.title ? `: ${l.title}` : ''}`,
            text: `${l.title} ${l.description}`,
          })),
          { label: 'Full Notice & Technical Specs', text: parsedSpecs.fullText },
          ...(cpvLabel ? [{ label: 'CPV Descriptor', text: cpvLabel }] : []),
        ];
        const ev = findPlatformEvidenceSnippets(sections, qItem.targetKws);
        const matched = detectKeywordsInText(title, parsedSpecs.fullText, qItem.targetKws);
        if (!title || matched.length === 0 || ev.matchedKeywords.length === 0) continue;

        // If lots exist and ONLY closed lots mention SF/HS, skip!
        const matchedOpenLots = openLots.filter((l) =>
          findPlatformEvidenceSnippets(
            [{ label: `Lot ${l.lotId}`, text: `${l.title} ${l.description}` }],
            qItem.targetKws,
          ).matchedKeywords.length > 0,
        );
        const matchedClosedOnly =
          matchedOpenLots.length === 0 &&
          closedLots.some(
            (l) =>
              findPlatformEvidenceSnippets(
                [{ label: `Closed Lot ${l.lotId}`, text: `${l.title} ${l.description}` }],
                qItem.targetKws,
              ).matchedKeywords.length > 0,
          );
        if (matchedClosedOnly) continue;

        const leadLot = matchedOpenLots[0] || openLots[0];
        const id = `BOAMP-${idweb}`;
        const existing = byId.get(id);
        if (existing) {
          for (const mk of matched) {
            if (!existing.matchedKeywords.includes(mk)) existing.matchedKeywords.push(mk);
          }
          continue;
        }

        const buyer = stripHtml(String(r.nomacheteur || 'French Public Authority'));
        const noticeUrl =
          typeof r.url_avis === 'string' && r.url_avis.startsWith('https://www.boamp.fr/')
            ? r.url_avis
            : `https://www.boamp.fr/pages/avis/?q=idweb:${encodeURIComponent(idweb)}`;

        byId.set(id, {
          id,
          source: 'BOAMP France Open API',
          url: noticeUrl,
          documentUrls: parsedSpecs.docUrls,
          portalVerified: true,
          publishedDate,
          deadline: leadLot?.deadline || deadline,
          issuingOrganisation: `${buyer} (FRA)`,
          issuerType: 'French Public Contracting Authority',
          title,
          descProc: parsedSpecs.fullText.slice(0, 6000),
          descLot: (leadLot ? `${leadLot.title} | ${leadLot.description}` : cpvLabel).slice(0, 4000),
          deepSpecsText: parsedSpecs.fullText.slice(0, 12000),
          lots: openLots,
          matchedLotId: leadLot?.lotId,
          matchedLotTitle: leadLot?.title,
          matchedLotDeadline: leadLot?.deadline || deadline,
          lotStatus: leadLot ? 'open' : 'unknown',
          matchedEvidence: ev.matchedEvidence,
          evidenceSources: ev.evidenceSources,
          noticeType: 'boamp-tender',
          matchedKeywords: matched,
        });
      }
    }

    const items = [...byId.values()];
    return {
      status: {
        id: 'boamp-fr',
        name: 'BOAMP France Open API',
        region: 'France (National + Regional)',
        status: 'working',
        httpStatus,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: null,
      },
      items,
    };
  } catch (err) {
    return {
      status: {
        id: 'boamp-fr',
        name: 'BOAMP France Open API',
        region: 'France (National + Regional)',
        status: 'error',
        httpStatus: null,
        matchedCount: 0,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: err instanceof Error ? err.message : String(err),
      },
      items: [],
    };
  }
}

// 7. NYC City Record Open Data API (Free, Zero Key, 100% English)
async function collectNycCityRecord(
  keywords: SearchKeyword[],
  windowMode: FetchWindowMode,
): Promise<{ status: ApiSourceStatus; items: RawCandidate[] }> {
  const now = new Date();
  const checkedAt = now.toISOString();
  const today = formatDateYmd(now);
  const days = windowMode === '90d' ? 90 : 180;
  const fromDateYmd = formatDateYmd(new Date(now.getTime() - days * 86400 * 1000));
  const byId = new Map<string, RawCandidate>();
  let httpStatus = 200;
  let scanned = 0;

  try {
    const whereClause =
      windowMode === 'open' ? `due_date >= '${today}'` : `start_date >= '${fromDateYmd}'`;
    const orderClause = windowMode === 'open' ? 'due_date ASC' : 'start_date DESC';
    const resp = await fetchWithTimeout(
      `${NYC_CR_API_URL}?$where=${encodeURIComponent(whereClause)}&$order=${encodeURIComponent(orderClause)}&$limit=500`,
      undefined,
      30000,
    );
    httpStatus = resp.status;
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const rows = (await resp.json()) as Array<Record<string, unknown>>;
    if (Array.isArray(rows)) {
      scanned += rows.length;

      for (const r of rows) {
        const reqId = String(r.request_id || '').trim();
        if (!reqId) continue;
        const typeDesc = String(r.type_of_notice_description || '').toLowerCase();
        if (typeDesc.includes('award')) continue;

        const publishedDate = parseFlexibleDateYmd(r.start_date);
        const deadline = parseFlexibleDateYmd(r.due_date || r.end_date);
        if (windowMode === 'open') {
          if (!deadline || deadline < today) continue;
        } else if (publishedDate && publishedDate < fromDateYmd) {
          continue;
        }

        const title = stripHtml(String(r.short_title || ''));
        const desc = stripHtml(
          `${r.additional_description_1 || ''} ${r.additional_description_2 || ''} ${r.category_description || ''}`,
        );
        if (isAwardOrClosedTender(title, desc, typeDesc, deadline, today)) continue;
        const matched = detectKeywordsInText(title, desc, keywords);
        if (!title || matched.length === 0) continue;

        const id = `NYCCR-${reqId}`;
        const buyer = stripHtml(String(r.agency_name || 'NYC Government Agency'));
        byId.set(id, {
          id,
          source: 'NYC City Record Open Data',
          url: `https://a856-cityrecord.nyc.gov/RequestDetail/${encodeURIComponent(reqId)}`,
          portalVerified: true,
          publishedDate,
          deadline,
          issuingOrganisation: `${buyer} (USA)`,
          issuerType: 'US Municipal Government Agency (NYC)',
          title,
          descProc: desc.slice(0, 2200),
          descLot: stripHtml(String(r.category_description || '')),
          noticeType: stripHtml(String(r.type_of_notice_description || 'solicitation')),
          matchedKeywords: matched,
        });
      }
    }

    const items = [...byId.values()];
    return {
      status: {
        id: 'nyc-cr',
        name: 'NYC City Record Open Data',
        region: 'United States NYC (English)',
        status: 'working',
        httpStatus,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: null,
      },
      items,
    };
  } catch (err) {
    return {
      status: {
        id: 'nyc-cr',
        name: 'NYC City Record Open Data',
        region: 'United States NYC (English)',
        status: 'error',
        httpStatus: null,
        matchedCount: 0,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: err instanceof Error ? err.message : String(err),
      },
      items: [],
    };
  }
}

function workTypeToServiceScope(
  workType: WorkType,
  matchedServices: string[],
  platform: PlatformTag,
): string {
  if (matchedServices.length > 0) return matchedServices.slice(0, 2).join(' · ');
  if (platform === 'Salesforce & HubSpot') return 'Salesforce & HubSpot CRM Services';
  if (workType === 'salesforce' || platform === 'Salesforce') {
    return 'Salesforce Implementation, TMA & Integration';
  }
  if (workType === 'hubspot' || platform === 'HubSpot') {
    return 'HubSpot Implementation, CRM & Automation';
  }
  if (workType === 'crm_implementation' || platform === 'CRM Platform') {
    return 'CRM Platform Implementation & Integration';
  }
  return 'Website Design, Redesign & Development';
}

function canonicalizeNoticeUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const keepParams = new URLSearchParams();
    for (const key of ['id', 'idweb', 'q', 'noticeid', 'opportunityid']) {
      const val = parsed.searchParams.get(key);
      if (val) keepParams.set(key, val.toLowerCase());
    }
    const qs = keepParams.toString();
    const pathname = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    return `${parsed.hostname.toLowerCase()}${pathname}${qs ? `?${qs}` : ''}`;
  } catch {
    return raw.trim().toLowerCase();
  }
}

function sourcePriority(source: string): number {
  const s = source.toLowerCase();
  if (s.includes('ted')) return 100;
  if (s.includes('sam.gov')) return 95;
  if (s.includes('uk find a tender')) return 90;
  if (s.includes('uk contracts finder')) return 88;
  if (s.includes('canadabuys')) return 85;
  if (s.includes('world bank')) return 80;
  if (s.includes('nyc city record')) return 78;
  if (s.includes('boamp')) return 70;
  if (s.includes('manual')) return 50;
  return 40;
}

function tokenSet(input: string): Set<string> {
  return new Set(
    normalizeForDedup(input)
      .split(' ')
      .filter((t) => t.length >= 3),
  );
}

function jaccardOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const t of a) {
    if (b.has(t)) shared += 1;
  }
  return shared / (a.size + b.size - shared);
}

function isCrossPortalDuplicate(a: RawCandidate, b: RawCandidate): boolean {
  if (!a.deadline || !b.deadline || a.deadline !== b.deadline) return false;
  const buyerA = normalizeForDedup(a.issuingOrganisation.replace(/\([a-z]{3}\)/gi, ''));
  const buyerB = normalizeForDedup(b.issuingOrganisation.replace(/\([a-z]{3}\)/gi, ''));
  if (!buyerA || !buyerB) return false;
  const buyerOverlap =
    buyerA === buyerB ||
    buyerA.includes(buyerB) ||
    buyerB.includes(buyerA) ||
    jaccardOverlap(tokenSet(buyerA), tokenSet(buyerB)) >= 0.45;
  if (!buyerOverlap) return false;
  const titleOverlap = jaccardOverlap(tokenSet(a.title), tokenSet(b.title));
  if (titleOverlap >= 0.45) return true;
  const normA = normalizeForDedup(a.title);
  const normB = normalizeForDedup(b.title);
  return normA.length >= 15 && normB.length >= 15 && (normA.includes(normB) || normB.includes(normA));
}

function mergeCandidatePair(primary: RawCandidate, secondary: RawCandidate): RawCandidate {
  const pickPrimary =
    sourcePriority(secondary.source) > sourcePriority(primary.source) ||
    (sourcePriority(secondary.source) === sourcePriority(primary.source) &&
      secondary.descProc.length > primary.descProc.length);
  const winner = pickPrimary ? { ...secondary } : { ...primary };
  const other = pickPrimary ? primary : secondary;

  const kwSet = new Set<SearchKeyword>([...winner.matchedKeywords, ...other.matchedKeywords]);
  winner.matchedKeywords = [...kwSet];

  const docSet = new Set<string>([...(winner.documentUrls || []), ...(other.documentUrls || [])]);
  winner.documentUrls = [...docSet].slice(0, 8);
  winner.portalVerified = Boolean(winner.portalVerified || other.portalVerified);

  if (!winner.deadline && other.deadline) winner.deadline = other.deadline;
  if (!winner.estimatedValue && other.estimatedValue) winner.estimatedValue = other.estimatedValue;
  if (!winner.eligibilityNotes && other.eligibilityNotes) {
    winner.eligibilityNotes = other.eligibilityNotes;
  }
  if (!winner.matchedLotId && other.matchedLotId) {
    winner.matchedLotId = other.matchedLotId;
    winner.matchedLotTitle = other.matchedLotTitle;
    winner.matchedLotDeadline = other.matchedLotDeadline;
    winner.lotStatus = other.lotStatus;
  }
  const evSources = new Set<string>([...(winner.evidenceSources || []), ...(other.evidenceSources || [])]);
  winner.evidenceSources = [...evSources];
  const evQuotes = new Set<string>([...(winner.matchedEvidence || []), ...(other.matchedEvidence || [])]);
  winner.matchedEvidence = [...evQuotes].slice(0, 6);
  if (other.deepSpecsText && (!winner.deepSpecsText || other.deepSpecsText.length > winner.deepSpecsText.length)) {
    winner.deepSpecsText = other.deepSpecsText;
  }
  if (other.descProc.length > winner.descProc.length + 120) {
    winner.descProc = `${winner.descProc}\n${other.descProc}`.trim().slice(0, 6000);
  }
  return winner;
}

async function enrichCandidatesWithDeepDocs(
  candidates: RawCandidate[],
  keywords: SearchKeyword[],
): Promise<RawCandidate[]> {
  const results: RawCandidate[] = [...candidates];
  const concurrency = 10;
  for (let i = 0; i < results.length; i += concurrency) {
    const chunk = results.slice(i, i + concurrency);
    await Promise.all(
      chunk.map(async (c, offset) => {
        const targetUrls =
          (c.documentUrls || []).length > 0
            ? c.documentUrls || []
            : c.noticeType === 'web-rfp' || c.noticeType === 'manual-alert'
              ? [c.url]
              : [];
        const needsHttpScan =
          targetUrls.length > 0 &&
          (c.noticeType === 'web-rfp' ||
            c.noticeType === 'manual-alert' ||
            (c.matchedEvidence || []).length === 0 ||
            c.descProc.length < 400);
        const docResult = needsHttpScan
          ? await fetchAndExtractDocumentTexts(targetUrls, { maxDocs: 2 })
          : {
              docsScanned: 0,
              docsDownloaded: [] as Array<{ label: string; url: string; text: string }>,
              blockedOrLoginUrls: [] as string[],
              note: 'Analyzed complete official portal notice, open lots & specs.',
            };

        // Build complete section list across notice, open lots, specs, AND downloaded PDFs/DOCX/ZIPs/HTML
        const sections: Array<{ label: string; text: string }> = [
          { label: 'Notice Title', text: c.title },
          ...(c.descProc ? [{ label: 'Procedure Specs', text: c.descProc }] : []),
          ...(c.matchedLotId
            ? [
                {
                  label: `Lot ${c.matchedLotId}${c.matchedLotTitle ? `: ${c.matchedLotTitle}` : ''}`,
                  text: c.descLot,
                },
              ]
            : c.descLot
              ? [{ label: 'Lot Specifications', text: c.descLot }]
              : []),
          ...(c.deepSpecsText ? [{ label: 'Technical Specifications', text: c.deepSpecsText }] : []),
          ...docResult.docsDownloaded.map((d) => ({
            label: `Document: ${d.label}`,
            text: d.text,
          })),
        ];

        const ev = findPlatformEvidenceSnippets(sections, keywords);
        const downloadedText = docResult.docsDownloaded
          .map((d) => `[${d.label}] ${d.text.slice(0, 6000)}`)
          .join(' ')
          .slice(0, 14_000);

        results[i + offset] = {
          ...c,
          documentsScanned: docResult.docsScanned,
          documentScanNote: docResult.note,
          deepSpecsText: [c.deepSpecsText || '', downloadedText].filter(Boolean).join(' ').slice(0, 16_000),
          evidenceSources: [...new Set([...(c.evidenceSources || []), ...ev.evidenceSources])],
          matchedEvidence: [...new Set([...(c.matchedEvidence || []), ...ev.matchedEvidence])].slice(0, 6),
          matchedKeywords: [...new Set<SearchKeyword>([...c.matchedKeywords, ...ev.matchedKeywords])],
        };
      }),
    );
  }
  return results;
}

function deduplicateCandidates(candidates: RawCandidate[]): RawCandidate[] {
  const byId = new Map<string, RawCandidate>();
  const byUrl = new Map<string, string>();

  for (const c of candidates) {
    const prev = byId.get(c.id);
    if (prev) {
      byId.set(c.id, mergeCandidatePair(prev, c));
      continue;
    }
    const canon = canonicalizeNoticeUrl(c.url);
    const urlKeyOwner = byUrl.get(canon);
    if (urlKeyOwner && byId.has(urlKeyOwner)) {
      byId.set(urlKeyOwner, mergeCandidatePair(byId.get(urlKeyOwner)!, c));
      continue;
    }
    byId.set(c.id, {
      ...c,
      matchedKeywords: [...c.matchedKeywords],
      documentUrls: [...(c.documentUrls || [])],
    });
    if (canon) byUrl.set(canon, c.id);
  }

  const deduped: RawCandidate[] = [];
  for (const item of byId.values()) {
    const dupIdx = deduped.findIndex((existing) => isCrossPortalDuplicate(existing, item));
    if (dupIdx >= 0) {
      deduped[dupIdx] = mergeCandidatePair(deduped[dupIdx], item);
    } else {
      deduped.push(item);
    }
  }
  return deduped;
}

function sortRfps(rows: SimpleRfp[]): SimpleRfp[] {
  return [...rows].sort((a, b) => {
    if (a.isOpen !== b.isOpen) return a.isOpen ? -1 : 1;
    const aGood = (a.fitScore ?? 5) >= 6 ? 1 : 0;
    const bGood = (b.fitScore ?? 5) >= 6 ? 1 : 0;
    if (aGood !== bGood) return bGood - aGood;
    const dlA = a.deadline || '9999-12-31';
    const dlB = b.deadline || '9999-12-31';
    const dlDiff = dlA.localeCompare(dlB);
    if (dlDiff !== 0) return dlDiff;
    return (b.fitScore ?? 0) - (a.fitScore ?? 0);
  });
}

let activeFetchPromise: Promise<{
  ok: boolean;
  status: ReturnType<typeof buildStatusPayload>;
  rfps: SimpleRfp[];
  error?: string;
}> | null = null;

async function runDiscoveryFetch(opts: {
  keywordMode: FetchKeywordMode;
  windowMode: FetchWindowMode;
  replaceExisting?: boolean;
  forceRescore?: boolean;
  trigger: 'manual' | 'auto';
}) {
  if (activeFetchPromise) {
    return activeFetchPromise;
  }

  activeFetchPromise = (async () => {
    const keywords: SearchKeyword[] =
      opts.keywordMode === 'salesforce'
        ? ['Salesforce']
        : opts.keywordMode === 'hubspot'
          ? ['HubSpot']
          : [...RFP_KEYWORDS];

    const meta = loadMeta();
    const nowDate = new Date();
    const nowIso = nowDate.toISOString();
    const nowSeenStamp = formatUtcTimestamp(nowDate);
    const today = formatDateYmd(nowDate);

    try {
      const existingRows: SimpleRfp[] = opts.replaceExisting ? [] : loadSavedRfps();
      const existingById = new Map<string, SimpleRfp>();
      for (const row of existingRows) {
        existingById.set(row.id, row);
      }

      const prevSerp = loadMeta().apiSources.find((a) => a.id === 'serp-search');
      const serpAgeMs = prevSerp?.lastCheckedAt
        ? Date.now() - Date.parse(prevSerp.lastCheckedAt)
        : Infinity;
      const shouldSkipSerpAuto =
        opts.trigger === 'auto' &&
        prevSerp?.status === 'working' &&
        Number.isFinite(serpAgeMs) &&
        serpAgeMs < 12 * 3600 * 1000;

      const tStart = Date.now();
      // Run official free APIs (multilingual + English) + SAM.gov + SerpAPI + Manual CSV
      const collectorResults = await Promise.all([
        collectTedEu(keywords, opts.windowMode),
        collectBoampFrance(keywords, opts.windowMode),
        collectWorldBank(keywords, opts.windowMode),
        collectUkContractsFinder(keywords, opts.windowMode),
        collectUkFindTender(keywords, opts.windowMode),
        collectCanadaBuys(keywords, opts.windowMode),
        collectNycCityRecord(keywords, opts.windowMode),
        collectSimapCh(keywords, opts.windowMode),
        collectColombiaSecop(keywords, opts.windowMode),
        collectSamGov(keywords, opts.keywordMode, opts.windowMode),
        shouldSkipSerpAuto && prevSerp
          ? Promise.resolve({ status: prevSerp, items: [] as RawCandidate[] })
          : collectSerpSearch(keywords, opts.keywordMode),
        Promise.resolve(collectManualCsv(DATA_DIR, keywords, opts.windowMode)),
      ]);
      console.log(`[Fetch] Collectors finished in ${((Date.now() - tStart) / 1000).toFixed(1)}s`);

      const apiSources = collectorResults.map((r) => r.status);
      const rawCollected: RawCandidate[] = [];
      for (const res of collectorResults) {
        for (const c of res.items) {
          rawCollected.push(c);
        }
      }
      const dedupedCandidates = deduplicateCandidates(rawCollected);
      // Prioritize SF/HS -> CRM -> Web Design (up to 65 candidates) so full scan completes reliably in <45s
      const priorityRank = (c: RawCandidate) => {
        const kws = c.matchedKeywords;
        const base =
          kws.includes('Salesforce') || kws.includes('HubSpot')
            ? 300
            : kws.includes('CRM implementation') || kws.includes('CRM platform')
              ? 200
              : 100;
        return base + (c.portalVerified ? 20 : 0) + (c.deadline ? 10 : 0);
      };
      const cappedCandidates = [...dedupedCandidates]
        .sort((a, b) => priorityRank(b) - priorityRank(a) || (a.deadline || '9999').localeCompare(b.deadline || '9999'))
        .slice(0, 65);

      const tDocs = Date.now();
      // Download & inspect public tender PDFs, DOCX, ZIP, HTML documents + full lots & technical specs
      const allCandidates = await enrichCandidatesWithDeepDocs(cappedCandidates, keywords);
      console.log(
        `[Fetch] Deep docs (${allCandidates.length}/${dedupedCandidates.length} candidates) finished in ${((Date.now() - tDocs) / 1000).toFixed(1)}s`,
      );

      const tAi = Date.now();
      // Qualify strictly against the 8 focus topics via Gemini Interactions API
      const { qualified, newlyScoredCount, cachedCount } = await qualifyCandidatesWithGemini(
        allCandidates,
        { dataDir: DATA_DIR, forceRescore: opts.forceRescore },
      );
      console.log(
        `[Fetch] Gemini AI (${newlyScoredCount} new, ${cachedCount} cached) finished in ${((Date.now() - tAi) / 1000).toFixed(1)}s`,
      );

      let addedCount = 0;
      const mergedById = new Map<string, SimpleRfp>(existingById);

      for (const c of allCandidates) {
        const q = qualified.get(c.id);
        if (
          !q ||
          (q.workType !== 'salesforce' &&
            q.workType !== 'hubspot' &&
            q.workType !== 'crm_implementation' &&
            q.workType !== 'web_design')
        ) {
          mergedById.delete(c.id);
          continue;
        }

        // Strict deterministic post-AI verification gate (specs + docs + open lot + zero awards!)
        const combinedText = `${c.descProc} ${c.descLot} ${c.deepSpecsText || ''} ${c.eligibilityNotes || ''}`;
        const explicit = detectExplicitPlatform(c.title, combinedText);
        if (!explicit.salesforce && !explicit.hubspot && !explicit.crmPlatform && !explicit.webDesign) {
          mergedById.delete(c.id);
          continue;
        }
        if ((c.matchedEvidence || []).length === 0) {
          mergedById.delete(c.id);
          continue;
        }
        if (c.lotStatus === 'closed') {
          mergedById.delete(c.id);
          continue;
        }
        if (opts.keywordMode === 'salesforce' && !explicit.salesforce) {
          mergedById.delete(c.id);
          continue;
        }
        if (opts.keywordMode === 'hubspot' && !explicit.hubspot) {
          mergedById.delete(c.id);
          continue;
        }
        if (
          q.workType !== 'web_design' &&
          (isMigratingOffPlatform(c.title, combinedText) || isPureLicenseOnly(c.title, combinedText))
        ) {
          mergedById.delete(c.id);
          continue;
        }
        if (q.fitScore < 5 || q.bidVerdict === 'Low Demand / Skip') {
          mergedById.delete(c.id);
          continue;
        }

        const effectiveDeadline = c.matchedLotDeadline || c.deadline || q.deadline || '';
        if (isAwardOrClosedTender(c.title, combinedText, c.noticeType, effectiveDeadline, today)) {
          mergedById.delete(c.id);
          continue;
        }
        const isUndatedExternal =
          !effectiveDeadline &&
          (c.source.startsWith('SerpAPI') ||
            c.source.startsWith('Manual') ||
            c.source.startsWith('Global') ||
            c.noticeType === 'web-rfp');
        const isOpen = isUndatedExternal || Boolean(effectiveDeadline && effectiveDeadline >= today);

        if (!isOpen) {
          mergedById.delete(c.id);
          continue;
        }

        const prev = existingById.get(c.id);
        if (!prev) addedCount += 1;

        const platform: PlatformTag =
          explicit.salesforce && explicit.hubspot
            ? 'Salesforce & HubSpot'
            : explicit.salesforce
              ? 'Salesforce'
              : explicit.hubspot
                ? 'HubSpot'
                : q.workType === 'crm_implementation'
                  ? 'CRM Platform'
                  : q.workType === 'web_design'
                    ? 'Web Design'
                    : explicit.crmPlatform
                      ? 'CRM Platform'
                      : 'Web Design';
        const matchedServices = q.matchedServices || [];
        const scope = workTypeToServiceScope(q.workType, matchedServices, platform);
        const statusTag = effectiveDeadline
          ? `OPEN · Due ${effectiveDeadline}`
          : 'OPEN · Active Bidding';

        mergedById.set(c.id, {
          id: c.id,
          firstSeenAt: prev?.firstSeenAt || nowSeenStamp,
          lastSeenAt: nowSeenStamp,
          source: c.source,
          url: c.url,
          documentUrls: c.documentUrls || [],
          portalVerified: Boolean(c.portalVerified),
          publishedDate: c.publishedDate,
          issuingOrganisation: c.issuingOrganisation,
          issuerType: c.issuerType,
          crmPlatform: platform,
          serviceScope: scope,
          matchedServices,
          requirementSummary: `[${statusTag}] ${q.englishTitle} — ${q.buyerDemand}`,
          requirementBullets: q.requirementBullets || [],
          matchedLotId: c.matchedLotId,
          matchedLotTitle: c.matchedLotTitle,
          matchedLotDeadline: c.matchedLotDeadline || effectiveDeadline,
          lotStatus: c.lotStatus || (isOpen ? 'open' : 'closed'),
          matchedEvidence: c.matchedEvidence || [],
          evidenceSources: c.evidenceSources || [],
          documentsScanned: c.documentsScanned ?? 0,
          documentScanNote: c.documentScanNote,
          title: q.englishTitle,
          originalTitle: c.title !== q.englishTitle ? c.title : undefined,
          deadline: effectiveDeadline,
          isOpen,
          englishTitle: q.englishTitle,
          buyerDemand: q.buyerDemand,
          workType: q.workType,
          fitScore: q.fitScore,
          eligibilityRisk: q.eligibilityRisk,
          remoteOk: q.remoteOk,
          estimatedValue: q.estimatedValue || c.estimatedValue || '',
          bidVerdict: q.bidVerdict,
          qualificationReason: q.reason,
        });
      }

      // Always drop any closed / expired rows
      for (const [id, row] of mergedById.entries()) {
        if (!row.isOpen) mergedById.delete(id);
      }

      const finalRows = sortRfps([...mergedById.values()]);
      const exportInfo = await writeExports(finalRows);

      const workingApis = apiSources.filter((s) => s.status === 'working').length;
      const freeTotalApis = apiSources.filter((s) => !s.requiresKeyEnv).length;
      meta.apiStatus = workingApis > 0 ? 'working' : 'error';
      meta.lastHttpStatus = workingApis > 0 ? 200 : 502;
      meta.lastCheckedAt = nowIso;
      meta.lastError =
        workingApis === 0 ? `All procurement APIs failed to respond.` : null;
      meta.lastKeywordMode = opts.keywordMode;
      meta.lastWindowMode = opts.windowMode;
      meta.lastFetchedCount = allCandidates.length;
      meta.lastAddedCount = addedCount;
      meta.apiSources = apiSources;
      if (opts.trigger === 'auto') {
        meta.automation.lastAutoRunAt = nowIso;
        if (meta.automation.enabled) {
          meta.automation.nextRunAt = new Date(
            Date.now() + meta.automation.intervalHours * 3600 * 1000,
          ).toISOString();
        }
      }
      meta.logs.unshift({
        time: nowIso,
        level: workingApis > 0 ? 'ok' : 'error',
        message: `[${opts.trigger === 'auto' ? 'Auto-Run' : 'Manual'}] ${workingApis}/${freeTotalApis} free APIs live · Scanned ${allCandidates.length} candidates · AI translated/scored ${newlyScoredCount} new (${cachedCount} cached) -> ${finalRows.length} relevant English RFP(s) saved (${(exportInfo.excelBytes / 1024).toFixed(1)} KB).`,
      });

      if (meta.googleWebhookUrl && isValidAppsScriptWebhookUrl(meta.googleWebhookUrl)) {
        const pushRes = await pushRowsToAppsScriptWebhook(meta.googleWebhookUrl, finalRows);
        const pushTime = new Date().toISOString();
        if (pushRes.ok) {
          meta.lastWebhookSyncAt = pushTime;
          meta.lastWebhookError = null;
          meta.lastWebhookSummary = pushRes.summary || 'Synced to Google Sheet.';
          if (pushRes.sheetUrl && !meta.googleSheetUrl) {
            meta.googleSheetUrl = pushRes.sheetUrl;
            persistEnvVar('GOOGLE_SHEET_URL', pushRes.sheetUrl);
          }
          meta.logs.unshift({
            time: pushTime,
            level: 'ok',
            message: `[Google Sheet Auto-Sync] ${meta.lastWebhookSummary}`,
          });
        } else {
          meta.lastWebhookError = pushRes.error || 'Webhook push failed.';
          meta.logs.unshift({
            time: pushTime,
            level: 'error',
            message: `[Google Sheet Auto-Sync] ${meta.lastWebhookError}`,
          });
        }
      }

      saveMeta(meta);

      return {
        ok: workingApis > 0,
        status: buildStatusPayload(),
        rfps: finalRows,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      meta.apiStatus = 'error';
      meta.lastCheckedAt = nowIso;
      meta.lastError = message;
      meta.logs.unshift({
        time: nowIso,
        level: 'error',
        message: `Fetch / AI qualification failed: ${message}`,
      });
      saveMeta(meta);
      return {
        ok: false,
        error: message,
        status: buildStatusPayload(),
        rfps: loadSavedRfps(),
      };
    } finally {
      activeFetchPromise = null;
    }
  })();

  return activeFetchPromise;
}

function buildStatusPayload() {
  const meta = loadMeta();
  const rfps = loadSavedRfps();
  const excel = getFileInfo(RFPS_XLSX);
  const csv = getFileInfo(RFPS_CSV);

  return {
    apiName: meta.apiName,
    apiUrl: meta.apiUrl,
    apiStatus: meta.apiStatus,
    lastHttpStatus: meta.lastHttpStatus,
    lastCheckedAt: meta.lastCheckedAt,
    lastError: meta.lastError,
    lastKeywordMode: meta.lastKeywordMode,
    lastWindowMode: meta.lastWindowMode,
    lastFetchedCount: meta.lastFetchedCount,
    lastAddedCount: meta.lastAddedCount,
    googleWebhook: {
      connected: Boolean(meta.googleWebhookUrl),
      url: meta.googleWebhookUrl,
      lastSyncAt: meta.lastWebhookSyncAt,
      lastError: meta.lastWebhookError,
      lastSummary: meta.lastWebhookSummary,
    },
    googleSheetUrl: meta.googleSheetUrl,
    envConfigured: {
      sheetUrl: Boolean(getEnvGoogleSheetUrl()),
      webhookUrl: Boolean(getEnvAppsScriptWebhookUrl()),
      gemini: Boolean((process.env.GEMINI_API_KEY || '').trim()),
      samGov: Boolean(
        (process.env.SAM_GOV_API_KEY || '').trim().length >= 10 &&
          !/^(your_|replace_|placeholder|undefined|null)/i.test(
            (process.env.SAM_GOV_API_KEY || '').trim(),
          ),
      ),
      serpApi: Boolean(
        (process.env.SERPAPI_KEY || '').trim().length >= 10 &&
          !/^(your_|replace_|placeholder|undefined|null)/i.test(
            (process.env.SERPAPI_KEY || '').trim(),
          ),
      ),
    },
    apiSources: meta.apiSources,
    automation: meta.automation,
    counts: {
      total: rfps.length,
      open: rfps.filter((r) => r.isOpen).length,
      recommended: rfps.filter((r) => (r.fitScore ?? 0) >= 6 && r.bidVerdict !== 'Low Demand / Skip')
        .length,
      salesforce: rfps.filter((r) => r.crmPlatform.includes('Salesforce')).length,
      hubspot: rfps.filter((r) => r.crmPlatform.includes('HubSpot')).length,
      crmPlatform: rfps.filter((r) => r.crmPlatform === 'CRM Platform').length,
      webDesign: rfps.filter((r) => r.crmPlatform === 'Web Design').length,
    },
    files: {
      excel: { path: 'data/rfps.xlsx', rowCount: rfps.length, ...excel },
      csv: { path: 'data/rfps.csv', rowCount: rfps.length, ...csv },
    },
    logs: meta.logs,
  };
}

function parseKeywordMode(raw: unknown): FetchKeywordMode {
  const s = String(raw || 'both').toLowerCase();
  if (s === 'salesforce' || s === 'hubspot' || s === 'both' || s === 'all') return s;
  return 'both';
}

async function createApp() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, apis: DEFAULT_API_SOURCES.length, focus: 'strict-8-topics-open-rfps' });
  });

  app.get('/api/status', (_req, res) => {
    void triggerAutoFetchIfDue();
    res.json(buildStatusPayload());
  });

  app.get('/api/rfps', (_req, res) => {
    res.json({ rfps: sortRfps(loadSavedRfps()) });
  });

  app.post('/api/fetch', async (req, res) => {
    const keywordMode = parseKeywordMode(req.body?.keyword);
    const windowMode: FetchWindowMode = 'open';
    const replaceExisting = Boolean(req.body?.replace);
    const forceRescore = Boolean(req.body?.forceRescore);

    const out = await runDiscoveryFetch({
      keywordMode,
      windowMode,
      replaceExisting,
      forceRescore,
      trigger: 'manual',
    });
    res.status(out.ok ? 200 : 502).json(out);
  });

  app.get('/api/manual-alerts', (_req, res) => {
    const items = listManualAlerts(DATA_DIR);
    res.json({ ok: true, items, total: items.length });
  });

  app.delete('/api/manual-alerts', (req, res) => {
    const url = typeof req.body?.url === 'string' ? req.body.url : '';
    const result = deleteManualAlert(DATA_DIR, url || undefined);
    const meta = loadMeta();
    meta.logs.unshift({
      time: new Date().toISOString(),
      level: 'info',
      message: url
        ? `[Manual Import] Removed 1 portal alert (${result.remaining} remaining).`
        : `[Manual Import] Cleared ${result.removed} saved portal alert(s).`,
    });
    saveMeta(meta);
    res.json({ ok: true, ...result, items: listManualAlerts(DATA_DIR) });
  });

  app.post('/api/import-csv', async (req, res) => {
    const rawCsv = String(req.body?.csvText || '').trim();
    if (!rawCsv) {
      res.status(400).json({ ok: false, error: 'Paste CSV lines or upload a .csv file first.' });
      return;
    }
    const importRes = appendManualAlertsToCsv(DATA_DIR, rawCsv);
    const meta = loadMeta();
    meta.logs.unshift({
      time: new Date().toISOString(),
      level: 'info',
      message: `[Manual Import] Added ${importRes.added} portal alert(s) to data/manual_rfps.csv (${importRes.totalManual} saved).`,
    });
    saveMeta(meta);

    const out = await runDiscoveryFetch({
      keywordMode: meta.lastKeywordMode,
      windowMode: 'open',
      replaceExisting: false,
      trigger: 'manual',
    });
    res.status(out.ok ? 200 : 502).json({
      ...out,
      importedAdded: importRes.added,
      totalManual: importRes.totalManual,
      manualItems: listManualAlerts(DATA_DIR),
    });
  });

  app.post('/api/automation', (req, res) => {
    const meta = loadMeta();
    const enabled = Boolean(req.body?.enabled);
    const rawHours = Number(req.body?.intervalHours);
    const intervalHours = [1, 6, 12, 24].includes(rawHours) ? rawHours : 1;
    const keywordMode = parseKeywordMode(req.body?.keywordMode || meta.automation.keywordMode);
    const windowMode: FetchWindowMode = 'open';

    const now = new Date();
    meta.automation = {
      enabled,
      intervalHours,
      keywordMode,
      windowMode,
      nextRunAt: enabled
        ? new Date(now.getTime() + intervalHours * 3600 * 1000).toISOString()
        : null,
      lastAutoRunAt: meta.automation.lastAutoRunAt,
    };
    meta.logs.unshift({
      time: now.toISOString(),
      level: 'info',
      message: enabled
        ? `Automation enabled: scans all sources every ${intervalHours} hour(s), translates & scores with AI, and exports to Excel, CSV & Google Sheets.`
        : 'Automatic schedule paused.',
    });
    saveMeta(meta);
    res.json({ ok: true, status: buildStatusPayload() });
  });

  app.post('/api/google-webhook', async (req, res) => {
    const rawUrl = String(req.body?.url || '').trim();
    const meta = loadMeta();

    if (!rawUrl) {
      meta.googleWebhookUrl = null;
      meta.lastWebhookError = null;
      meta.lastWebhookSummary = null;
      persistEnvVar('GOOGLE_APPS_SCRIPT_WEBHOOK_URL', null);
      meta.logs.unshift({
        time: new Date().toISOString(),
        level: 'info',
        message: 'Google Sheet webhook disconnected.',
      });
      saveMeta(meta);
      res.json({ ok: true, status: buildStatusPayload() });
      return;
    }

    if (!isValidAppsScriptWebhookUrl(rawUrl)) {
      res.status(400).json({
        ok: false,
        error:
          'Invalid link. Paste the Google Apps Script Web App URL ending in /exec (https://script.google.com/macros/s/.../exec).',
      });
      return;
    }

    const cleanUrl = normalizeAppsScriptWebhookUrl(rawUrl);
    meta.googleWebhookUrl = cleanUrl;
    meta.lastWebhookError = null;
    persistEnvVar('GOOGLE_APPS_SCRIPT_WEBHOOK_URL', cleanUrl);

    const rfps = loadSavedRfps();
    if (req.body?.syncNow !== false && rfps.length > 0) {
      const pushRes = await pushRowsToAppsScriptWebhook(cleanUrl, rfps);
      const nowIso = new Date().toISOString();
      if (!pushRes.ok) {
        meta.lastWebhookError = pushRes.error || 'Could not reach webhook.';
        meta.logs.unshift({
          time: nowIso,
          level: 'error',
          message: `[Google Sheet Auto-Sync] ${meta.lastWebhookError}`,
        });
        saveMeta(meta);
        res.status(400).json({
          ok: false,
          error: meta.lastWebhookError,
          status: buildStatusPayload(),
        });
        return;
      }
      meta.lastWebhookSyncAt = nowIso;
      meta.lastWebhookSummary = pushRes.summary || 'Synced to Google Sheet.';
      if (pushRes.sheetUrl && !meta.googleSheetUrl) {
        meta.googleSheetUrl = pushRes.sheetUrl;
        persistEnvVar('GOOGLE_SHEET_URL', pushRes.sheetUrl);
      }
      meta.logs.unshift({
        time: nowIso,
        level: 'ok',
        message: `[Google Sheet Auto-Sync] Connected webhook — ${meta.lastWebhookSummary}`,
      });
    } else {
      meta.logs.unshift({
        time: new Date().toISOString(),
        level: 'ok',
        message:
          'Connected Google Sheet webhook (/exec) and saved to .env. New RFPs will sync automatically.',
      });
    }

    saveMeta(meta);
    res.json({ ok: true, status: buildStatusPayload() });
  });

  app.post('/api/google-sheet-link', (req, res) => {
    const rawUrl = String(req.body?.url || '').trim();
    const meta = loadMeta();

    if (!rawUrl) {
      meta.googleSheetUrl = null;
      persistEnvVar('GOOGLE_SHEET_URL', null);
      meta.logs.unshift({
        time: new Date().toISOString(),
        level: 'info',
        message: 'Removed shared Google Sheet link from hub.',
      });
      saveMeta(meta);
      res.json({ ok: true, status: buildStatusPayload() });
      return;
    }

    if (!isValidGoogleSheetUrl(rawUrl)) {
      res.status(400).json({
        ok: false,
        error:
          'Please paste a valid Google Sheet link (https://docs.google.com/spreadsheets/d/...), not a script.google.com link.',
      });
      return;
    }

    const cleanSheetUrl = normalizeGoogleSheetUrl(rawUrl);
    meta.googleSheetUrl = cleanSheetUrl;
    persistEnvVar('GOOGLE_SHEET_URL', cleanSheetUrl);
    meta.logs.unshift({
      time: new Date().toISOString(),
      level: 'ok',
      message:
        'Saved Google Sheet link to the hub and .env — anyone opening this app link can now open Google Sheets, Excel, and CSV in 1 click.',
    });
    saveMeta(meta);
    res.json({ ok: true, status: buildStatusPayload() });
  });

  app.post('/api/google-webhook/sync', async (_req, res) => {
    const meta = loadMeta();
    if (!meta.googleWebhookUrl || !isValidAppsScriptWebhookUrl(meta.googleWebhookUrl)) {
      res.status(400).json({
        ok: false,
        error: 'Save your Google Apps Script /exec webhook URL first.',
      });
      return;
    }
    const rfps = loadSavedRfps();
    if (rfps.length === 0) {
      res.status(400).json({ ok: false, error: 'No RFPs saved yet. Fetch RFPs first.' });
      return;
    }
    const pushRes = await pushRowsToAppsScriptWebhook(meta.googleWebhookUrl, rfps);
    const nowIso = new Date().toISOString();
    if (pushRes.ok) {
      meta.lastWebhookSyncAt = nowIso;
      meta.lastWebhookError = null;
      meta.lastWebhookSummary = pushRes.summary || 'Synced to Google Sheet.';
      if (pushRes.sheetUrl && !meta.googleSheetUrl) {
        meta.googleSheetUrl = pushRes.sheetUrl;
        persistEnvVar('GOOGLE_SHEET_URL', pushRes.sheetUrl);
      }
      meta.logs.unshift({
        time: nowIso,
        level: 'ok',
        message: `[Google Sheet Sync] ${meta.lastWebhookSummary}`,
      });
      saveMeta(meta);
      res.json({
        ok: true,
        summary: meta.lastWebhookSummary,
        status: buildStatusPayload(),
      });
    } else {
      meta.lastWebhookError = pushRes.error || 'Webhook push failed.';
      meta.logs.unshift({
        time: nowIso,
        level: 'error',
        message: `[Google Sheet Sync] ${meta.lastWebhookError}`,
      });
      saveMeta(meta);
      res.status(400).json({
        ok: false,
        error: meta.lastWebhookError,
        status: buildStatusPayload(),
      });
    }
  });

  app.post('/api/clear', async (_req, res) => {
    await writeExports([]);
    const meta = loadMeta();
    meta.lastAddedCount = 0;
    meta.lastFetchedCount = 0;
    meta.logs.unshift({
      time: new Date().toISOString(),
      level: 'info',
      message: 'Cleared saved list and reset data/rfps.xlsx and data/rfps.csv.',
    });
    saveMeta(meta);
    res.json({ ok: true, status: buildStatusPayload(), rfps: [] });
  });

  app.get('/api/export/xlsx', async (_req, res) => {
    try {
      await writeExports(sortRfps(loadSavedRfps()));
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="salesforce_hubspot_rfps.xlsx"',
      );
      res.send(fs.readFileSync(RFPS_XLSX));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/export/csv', (_req, res) => {
    const csv = buildCsv(sortRfps(loadSavedRfps()));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="salesforce_hubspot_rfps.csv"');
    res.send(csv);
  });

  app.get('/api/export/python-script', (_req, res) => {
    const scriptPath = path.join(
      ROOT_DIR,
      'RFP-Tender-Finder-Agent',
      'simple_sf_hs_agent.py',
    );
    if (!fs.existsSync(scriptPath)) {
      res.status(404).json({ error: 'Python script not found.' });
      return;
    }
    res.setHeader('Content-Type', 'text/x-python; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="simple_sf_hs_agent.py"');
    res.send(fs.readFileSync(scriptPath));
  });

  app.get('/api/export/apps-script', (req, res) => {
    const gsPath = path.join(
      ROOT_DIR,
      'RFP-Tender-Finder-Agent',
      'google_sheet_apps_script.gs',
    );
    if (!fs.existsSync(gsPath)) {
      res.status(404).json({ error: 'Apps Script file not found.' });
      return;
    }
    const content = fs.readFileSync(gsPath, 'utf-8');
    if (req.query.raw === '1') {
      res.json({ code: content });
      return;
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="Code.gs"');
    res.send(content);
  });

  function triggerAutoFetchIfDue() {
    if (activeFetchPromise) return;
    const meta = loadMeta();
    if (!meta.automation.enabled || !meta.automation.nextRunAt) return;
    if (Date.now() >= new Date(meta.automation.nextRunAt).getTime()) {
      void runDiscoveryFetch({
        keywordMode: meta.automation.keywordMode,
        windowMode: meta.automation.windowMode,
        replaceExisting: false,
        trigger: 'auto',
      });
    }
  }

  const bootMeta = loadMeta();
  if (bootMeta.googleSheetUrl && !getEnvGoogleSheetUrl()) {
    persistEnvVar('GOOGLE_SHEET_URL', bootMeta.googleSheetUrl);
  }
  if (bootMeta.googleWebhookUrl && !getEnvAppsScriptWebhookUrl()) {
    persistEnvVar('GOOGLE_APPS_SCRIPT_WEBHOOK_URL', bootMeta.googleWebhookUrl);
  }
  const bootRfps = loadSavedRfps();
  if (bootRfps.length === 0 && !bootMeta.lastCheckedAt) {
    void runDiscoveryFetch({
      keywordMode: bootMeta.automation.keywordMode,
      windowMode: bootMeta.automation.windowMode,
      replaceExisting: false,
      trigger: 'auto',
    });
  } else {
    triggerAutoFetchIfDue();
  }
  setInterval(triggerAutoFetchIfDue, 60_000);

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(ROOT_DIR, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`TenderScout RFP Agent listening on http://localhost:${PORT}`);
  });
}

createApp().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
