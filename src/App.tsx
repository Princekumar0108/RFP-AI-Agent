import {
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  Globe2,
  Moon,
  RefreshCw,
  Search,
  Sparkles,
  Sun,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { GoogleSheetsCard, type GoogleWebhookStatus } from './components/GoogleSheetsCard';

type PlatformTag =
  | 'Salesforce'
  | 'HubSpot'
  | 'Salesforce & HubSpot'
  | 'CRM Platform'
  | 'Web Design';
type KeywordMode = 'both' | 'all' | 'salesforce' | 'hubspot';
type WindowMode = 'open';
type FilterTab =
  | 'recommended'
  | 'open'
  | 'Salesforce'
  | 'HubSpot'
  | 'CRM Platform'
  | 'Web Design'
  | 'all';

interface SimpleRfp {
  id: string;
  firstSeenAt: string;
  lastSeenAt: string;
  source: string;
  url: string;
  documentUrls?: string[];
  portalVerified?: boolean;
  publishedDate: string;
  issuingOrganisation: string;
  issuerType: string;
  crmPlatform: PlatformTag;
  serviceScope: string;
  matchedServices?: string[];
  requirementSummary: string;
  requirementBullets?: string[];
  matchedLotId?: string;
  matchedLotTitle?: string;
  matchedLotDeadline?: string;
  lotStatus?: 'open' | 'closed' | 'unknown';
  matchedEvidence?: string[];
  evidenceSources?: string[];
  documentsScanned?: number;
  documentScanNote?: string;
  title?: string;
  originalTitle?: string;
  deadline: string;
  isOpen: boolean;
  englishTitle?: string;
  buyerDemand?: string;
  workType?: 'salesforce' | 'hubspot' | 'crm_implementation' | 'web_design' | 'not_relevant';
  fitScore?: number;
  eligibilityRisk?: 'low' | 'medium' | 'high';
  remoteOk?: boolean | null;
  estimatedValue?: string;
  bidVerdict?: 'Recommended Bid' | 'Check Eligibility' | 'Low Demand / Skip';
  qualificationReason?: string;
}

interface LogEntry {
  time: string;
  level: 'ok' | 'info' | 'error';
  message: string;
}

interface FileMeta {
  path: string;
  rowCount: number;
  exists: boolean;
  sizeBytes: number;
  updatedAt: string | null;
}

interface ApiSourceStatus {
  id: string;
  name: string;
  region: string;
  status: 'idle' | 'working' | 'error' | 'needs-key';
  httpStatus: number | null;
  matchedCount: number;
  scannedCount: number;
  lastCheckedAt: string | null;
  error: string | null;
  requiresKeyEnv?: string;
}

interface AutomationConfig {
  enabled: boolean;
  intervalHours: number;
  keywordMode: KeywordMode;
  windowMode: WindowMode;
  nextRunAt: string | null;
  lastAutoRunAt: string | null;
}

interface StatusPayload {
  apiName: string;
  apiUrl: string;
  apiStatus: 'idle' | 'working' | 'error';
  lastHttpStatus: number | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  lastKeywordMode: KeywordMode;
  lastWindowMode: WindowMode;
  lastFetchedCount: number;
  lastAddedCount: number;
  googleWebhook?: GoogleWebhookStatus;
  googleSheetUrl?: string | null;
  envConfigured?: {
    sheetUrl: boolean;
    webhookUrl: boolean;
    gemini?: boolean;
    samGov?: boolean;
    serpApi?: boolean;
  };
  apiSources: ApiSourceStatus[];
  automation: AutomationConfig;
  counts: {
    total: number;
    open: number;
    recommended?: number;
    salesforce: number;
    hubspot: number;
    crmPlatform?: number;
    webDesign?: number;
  };
  files: {
    excel: FileMeta;
    csv: FileMeta;
  };
  logs: LogEntry[];
}

function formatTime(iso: string | null): string {
  if (!iso) return 'Not checked yet';
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function formatKb(bytes: number): string {
  if (!bytes) return '0 KB';
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function safeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : '#';
  } catch {
    return '#';
  }
}

export default function App() {
  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [rfps, setRfps] = useState<SimpleRfp[]>([]);
  const [keywordMode, setKeywordMode] = useState<KeywordMode>('both');
  const [windowMode, setWindowMode] = useState<WindowMode>('open');
  const [activeTab, setActiveTab] = useState<FilterTab>('recommended');
  const [search, setSearch] = useState('');
  const [fetching, setFetching] = useState(false);
  const [savingAuto, setSavingAuto] = useState(false);
  const [showImportPanel, setShowImportPanel] = useState(false);
  const [csvImportText, setCsvImportText] = useState('');
  const [importingCsv, setImportingCsv] = useState(false);
  const [manualAlerts, setManualAlerts] = useState<
    Array<{ title: string; url: string; country: string; deadline: string; description: string }>
  >([]);
  const [banner, setBanner] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    if (typeof window === 'undefined') return 'light';
    return window.localStorage.getItem('tenderscout-theme') === 'dark' ? 'dark' : 'light';
  });

  const isDark = theme === 'dark';

  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDark);
    try {
      window.localStorage.setItem('tenderscout-theme', theme);
    } catch {
      // ignore
    }
  }, [isDark, theme]);

  const loadData = useCallback(async () => {
    try {
      const [stRes, rfpRes, manRes] = await Promise.all([
        fetch('/api/status'),
        fetch('/api/rfps'),
        fetch('/api/manual-alerts'),
      ]);
      if (stRes.ok) {
        const st: StatusPayload = await stRes.json();
        setStatus(st);
      }
      if (rfpRes.ok) {
        const data = await rfpRes.json();
        setRfps(Array.isArray(data.rfps) ? data.rfps : []);
      }
      if (manRes.ok) {
        const man = await manRes.json();
        setManualAlerts(Array.isArray(man.items) ? man.items : []);
      }
    } catch {
      setBanner({ tone: 'error', text: 'Could not reach the backend server. Please refresh.' });
    }
  }, []);

  useEffect(() => {
    loadData();
    const poll = setInterval(loadData, 30000);
    return () => clearInterval(poll);
  }, [loadData]);

  const handleFetch = async (replace = false, forceRescore = false) => {
    setFetching(true);
    setBanner(null);
    try {
      const resp = await fetch('/api/fetch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keyword: keywordMode, window: windowMode, replace, forceRescore }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        if (data.status) setStatus(data.status);
        setBanner({ tone: 'error', text: data.error || 'Procurement scan failed.' });
        return;
      }
      setStatus(data.status);
      setRfps(Array.isArray(data.rfps) ? data.rfps : []);
      const s: StatusPayload = data.status;
      const freeApis = (s.apiSources || []).filter((a) => !a.requiresKeyEnv && a.id !== 'manual-csv');
      const liveApis = freeApis.filter((a) => a.status === 'working').length;
      const recCount = s.counts.recommended ?? 0;
      setBanner({
        tone: 'ok',
        text: `${liveApis}/${freeApis.length} free APIs live — AI translated & qualified ${s.counts.total} open English RFP(s) (${recCount} Recommended Bids). Synced Excel, CSV & Google Sheets.`,
      });
    } catch (err) {
      setBanner({ tone: 'error', text: err instanceof Error ? err.message : 'Network error.' });
    } finally {
      setFetching(false);
    }
  };

  const handleImportCsv = async () => {
    if (!csvImportText.trim()) return;
    setImportingCsv(true);
    setBanner(null);
    try {
      const resp = await fetch('/api/import-csv', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ csvText: csvImportText }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        setBanner({ tone: 'error', text: data.error || 'Could not import alerts.' });
        return;
      }
      setStatus(data.status);
      setRfps(Array.isArray(data.rfps) ? data.rfps : []);
      if (Array.isArray(data.manualItems)) {
        setManualAlerts(data.manualItems);
      }
      setCsvImportText('');
      setBanner({
        tone: 'ok',
        text: `Imported ${data.importedAdded ?? 0} alert(s) (${data.totalManual ?? 0} saved), scanned linked pages & qualified open matches.`,
      });
    } catch (err) {
      setBanner({ tone: 'error', text: err instanceof Error ? err.message : 'Network error.' });
    } finally {
      setImportingCsv(false);
    }
  };

  const handleCsvFileUpload = async (file: File | null) => {
    if (!file) return;
    try {
      const text = await file.text();
      setCsvImportText(text);
      setBanner({
        tone: 'ok',
        text: `Loaded "${file.name}". Review the rows below and click "Import & Score with AI".`,
      });
    } catch {
      setBanner({ tone: 'error', text: 'Could not read the selected CSV file.' });
    }
  };

  const handleDownloadTemplateCsv = () => {
    const content = 'title,url,country,deadline,description\r\n';
    const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
    const dlUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = dlUrl;
    a.download = 'manual_rfps_template.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(dlUrl);
  };

  const handleDeleteManualAlert = async (url?: string) => {
    try {
      const resp = await fetch('/api/manual-alerts', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(url ? { url } : {}),
      });
      const data = await resp.json();
      if (resp.ok && data.ok) {
        setManualAlerts(Array.isArray(data.items) ? data.items : []);
        setBanner({
          tone: 'ok',
          text: url ? 'Removed portal alert.' : `Cleared ${data.removed ?? 0} saved portal alert(s).`,
        });
      }
    } catch {
      setBanner({ tone: 'error', text: 'Could not remove portal alert.' });
    }
  };

  const handleAutomationChange = async (enabled: boolean, intervalHours: number) => {
    setSavingAuto(true);
    try {
      const resp = await fetch('/api/automation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled,
          intervalHours,
          keywordMode,
          windowMode,
        }),
      });
      const data = await resp.json();
      if (resp.ok && data.status) {
        setStatus(data.status);
        setBanner({
          tone: 'ok',
          text: enabled
            ? `Automation active: scans all APIs every ${intervalHours} hour(s), translates RFPs to English, and syncs Excel, CSV & Google Sheets automatically.`
            : 'Automatic schedule turned off.',
        });
      }
    } catch {
      setBanner({ tone: 'error', text: 'Could not update automation schedule.' });
    } finally {
      setSavingAuto(false);
    }
  };

  const handleClear = async () => {
    try {
      const resp = await fetch('/api/clear', { method: 'POST' });
      if (!resp.ok) return;
      const data = await resp.json();
      setStatus(data.status);
      setRfps([]);
      setBanner({ tone: 'ok', text: 'Cleared list and reset the Excel & CSV files.' });
    } catch {
      setBanner({ tone: 'error', text: 'Could not clear saved data.' });
    }
  };

  const recommendedCount = useMemo(
    () => rfps.filter((r) => (r.fitScore ?? 0) >= 6 && r.bidVerdict !== 'Low Demand / Skip').length,
    [rfps],
  );

  const filteredRfps = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = rfps.filter((r) => {
      if (activeTab === 'recommended') {
        if ((r.fitScore ?? 0) < 6 || r.bidVerdict === 'Low Demand / Skip') return false;
      } else if (activeTab === 'open') {
        if (!r.isOpen) return false;
      } else if (activeTab === 'Salesforce') {
        if (!r.crmPlatform.includes('Salesforce')) return false;
      } else if (activeTab === 'HubSpot') {
        if (!r.crmPlatform.includes('HubSpot')) return false;
      } else if (activeTab === 'CRM Platform') {
        if (r.crmPlatform !== 'CRM Platform') return false;
      } else if (activeTab === 'Web Design') {
        if (r.crmPlatform !== 'Web Design') return false;
      }

      if (q) {
        const hay = `${r.id} ${r.source} ${r.crmPlatform} ${r.issuingOrganisation} ${r.serviceScope} ${(r.matchedServices || []).join(' ')} ${(r.requirementBullets || []).join(' ')} ${r.matchedLotId || ''} ${r.matchedLotTitle || ''} ${(r.evidenceSources || []).join(' ')} ${(r.matchedEvidence || []).join(' ')} ${r.englishTitle || r.title || ''} ${r.buyerDemand || ''} ${r.qualificationReason || ''} ${r.requirementSummary}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return [...list].sort((a, b) => {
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
  }, [rfps, activeTab, search]);

  const freeApis = (status?.apiSources || []).filter((a) => !a.requiresKeyEnv && a.id !== 'manual-csv');
  const workingFreeCount = freeApis.filter((a) => a.status === 'working').length;
  const apiWorking = status?.apiStatus === 'working';
  const apiError = status?.apiStatus === 'error';
  const excelReady = Boolean(status?.files.excel.exists && (status?.files.excel.rowCount ?? 0) > 0);
  const autoCfg = status?.automation;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100 transition-colors">
      {/* Minimal Header */}
      <header className="border-b border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-4 px-4 sm:px-6">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-slate-900 text-white dark:bg-indigo-600">
              <FileSpreadsheet className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h1 className="font-display text-base font-bold tracking-tight text-slate-900 dark:text-white truncate">
                TenderScout — Open RFP &amp; Tender Agent
              </h1>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                Salesforce · HubSpot · CRM Implementation &amp; Platform · Website Design, Redesign &amp; Development (Open Bidding Only)
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {status?.googleSheetUrl && (
              <a
                href={safeUrl(status.googleSheetUrl)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 transition-colors"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                Open Google Sheet
              </a>
            )}
            <a
              href="/api/export/python-script"
              className="hidden sm:inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 transition-colors"
            >
              <Download className="h-3.5 w-3.5" />
              Python Script
            </a>
            <button
              type="button"
              onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
              aria-label={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-amber-300 dark:hover:bg-slate-700 transition-colors"
            >
              {isDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-6 px-4 py-8 sm:px-6">
        {/* Feedback Banner */}
        {banner && (
          <div
            role="status"
            className={`flex items-center justify-between gap-4 rounded-xl border px-4 py-3 text-sm ${
              banner.tone === 'ok'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200'
                : 'border-rose-200 bg-rose-50 text-rose-900 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-200'
            }`}
          >
            <span>{banner.text}</span>
            <button
              type="button"
              onClick={() => setBanner(null)}
              className="text-xs font-semibold underline underline-offset-2 shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* 3-Step Summary Cards */}
        <section className="grid grid-cols-1 gap-4 md:grid-cols-3" aria-label="Pipeline verification status">
          {/* Card 1: APIs + AI Qualifier */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                1. Global APIs &amp; English AI Translator
              </span>
              {apiWorking ? (
                <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
              ) : apiError ? (
                <XCircle className="h-4 w-4 text-rose-600 dark:text-rose-400" />
              ) : (
                <Globe2 className="h-4 w-4 text-slate-400" />
              )}
            </div>
            <div
              className={`mt-2 text-xl font-bold ${
                apiWorking
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : apiError
                    ? 'text-rose-700 dark:text-rose-400'
                    : 'text-slate-700 dark:text-slate-200'
              }`}
            >
              {apiWorking
                ? `${workingFreeCount}/${freeApis.length || 8} Free APIs Live`
                : apiError
                  ? 'Check Error Log'
                  : `${freeApis.length || 8} Free APIs Ready`}
            </div>
            <p className="mt-1.5 text-xs text-slate-600 dark:text-slate-400">
              TED EU · BOAMP · SIMAP · Colombia · SAM · UK · Canada · WB · NYC
            </p>
            <p className="mt-1 font-mono text-[11px] text-slate-500 dark:text-slate-400">
              Last checked: {formatTime(status?.lastCheckedAt ?? null)}
            </p>
          </div>

          {/* Card 2: Bid-Ready Counts */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                2. Open Qualified RFPs (8 Topics)
              </span>
              <Sparkles className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            </div>
            <div className="mt-2 font-mono text-xl font-bold tabular-nums text-slate-900 dark:text-white">
              {recommendedCount} Best Bids{' '}
              <span className="text-sm font-normal text-slate-500 dark:text-slate-400">
                / {status?.counts.open ?? 0} open
              </span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600 dark:text-slate-400 tabular-nums">
              <span className="font-semibold text-sky-700 dark:text-sky-400">
                Salesforce: {status?.counts.salesforce ?? 0}
              </span>
              <span className="font-semibold text-orange-700 dark:text-orange-400">
                HubSpot: {status?.counts.hubspot ?? 0}
              </span>
              <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                CRM: {status?.counts.crmPlatform ?? 0}
              </span>
              <span className="font-semibold text-violet-700 dark:text-violet-400">
                Web Design: {status?.counts.webDesign ?? 0}
              </span>
            </div>
          </div>

          {/* Card 3: Google Sheet, Excel & CSV Hub */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                3. Google Sheet, Excel &amp; CSV
              </span>
              {excelReady && <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />}
            </div>
            <div
              className={`mt-2 text-xl font-bold ${
                excelReady ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-700 dark:text-slate-200'
              }`}
            >
              {excelReady ? 'All Exports Ready' : 'Not Created Yet'}
            </div>
            <p className="mt-1.5 font-mono text-[11px] text-slate-600 dark:text-slate-400">
              {status?.files.excel.exists
                ? `${status.files.excel.path} · ${status.files.excel.rowCount} rows · ${formatKb(status.files.excel.sizeBytes)}`
                : 'Click Fetch below to write data/rfps.xlsx'}
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {status?.googleSheetUrl ? (
                <a
                  href={safeUrl(status.googleSheetUrl)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 transition-colors"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Google Sheet
                </a>
              ) : (
                <a
                  href="#sheet-hub"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-600 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 dark:border-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300 transition-colors"
                >
                  Attach Google Sheet
                </a>
              )}
              <a
                href="/api/export/xlsx"
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 dark:bg-indigo-600 dark:hover:bg-indigo-500 transition-colors"
              >
                <FileSpreadsheet className="h-3.5 w-3.5" />
                Excel
              </a>
              <a
                href="/api/export/csv"
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700 transition-colors"
              >
                <Download className="h-3.5 w-3.5" />
                CSV
              </a>
            </div>
          </div>
        </section>

        {/* Live Per-Source Status Breakdown (Free + PDF Collectors) */}
        <section
          aria-label="Procurement API sources"
          className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4"
        >
          {(status?.apiSources || []).map((src) => (
            <div
              key={src.id}
              className="rounded-xl border border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                  {src.name}
                </span>
                <span
                  className={`font-mono text-[11px] font-semibold shrink-0 ${
                    src.status === 'working'
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : src.status === 'error'
                        ? 'text-rose-700 dark:text-rose-400'
                        : src.status === 'needs-key'
                          ? 'text-amber-700 dark:text-amber-400'
                          : 'text-slate-400'
                  }`}
                >
                  {src.status === 'working'
                    ? `HTTP ${src.httpStatus ?? 200}`
                    : src.status === 'error'
                      ? 'Error'
                      : src.status === 'needs-key'
                        ? `${src.requiresKeyEnv} in .env`
                        : 'Ready'}
                </span>
              </div>
              <div className="mt-1 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                <span className="truncate">{src.region}</span>
                <span className="font-mono tabular-nums shrink-0 ml-2">
                  {src.matchedCount} match{src.matchedCount === 1 ? '' : 'es'}
                </span>
              </div>
            </div>
          ))}
        </section>

        {/* Automatic Every-1-Hour Google Sheets Sync & Shared Link Hub */}
        <GoogleSheetsCard
          rfps={rfps}
          webhook={status?.googleWebhook ?? null}
          savedSheetUrl={status?.googleSheetUrl ?? null}
          envConfigured={status?.envConfigured}
          onStatusSync={loadData}
          onNotify={(tone, text) => setBanner({ tone, text })}
        />

        {/* Fetch, AI Translation & Manual CSV Import Controls */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-5 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
            <div className="flex flex-wrap items-end gap-4">
              <div>
                <label
                  htmlFor="kw-mode"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-400"
                >
                  Focused Keyword Scope (No Digital Transformation)
                </label>
                <select
                  id="kw-mode"
                  value={keywordMode}
                  onChange={(e) => setKeywordMode(e.target.value as KeywordMode)}
                  className="mt-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                >
                  <option value="both">All 8 Focus Topics (SF · HubSpot · CRM · Web Design)</option>
                  <option value="salesforce">Salesforce Only</option>
                  <option value="hubspot">HubSpot Only</option>
                </select>
              </div>

              <div>
                <label
                  htmlFor="win-mode"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-400"
                >
                  Deadline Window
                </label>
                <select
                  id="win-mode"
                  value="open"
                  onChange={() => setWindowMode('open')}
                  className="mt-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                >
                  <option value="open">Open deadlines only (Closed RFPs removed)</option>
                </select>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                disabled={fetching}
                onClick={() => handleFetch(false, false)}
                className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-5 py-2.5 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-indigo-600 dark:hover:bg-indigo-500 transition-colors"
              >
                <RefreshCw className={`h-4 w-4 ${fetching ? 'animate-spin' : ''}`} />
                {fetching ? 'Scanning & Translating RFPs...' : 'Fetch & Qualify Open RFPs'}
              </button>

              <button
                type="button"
                disabled={fetching}
                onClick={() => handleFetch(true, true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 transition-colors"
              >
                <Sparkles className="h-3.5 w-3.5" />
                Fresh Re-Scan
              </button>

              <button
                type="button"
                onClick={() => setShowImportPanel((prev) => !prev)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 transition-colors"
              >
                <Upload className="h-3.5 w-3.5" />
                Import Portal Alerts (CSV)
              </button>

              {rfps.length > 0 && (
                <button
                  type="button"
                  disabled={fetching}
                  onClick={handleClear}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-xs font-medium text-slate-700 hover:bg-rose-50 hover:text-rose-700 hover:border-rose-200 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-rose-950/40 dark:hover:text-rose-300 transition-colors"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Clear
                </button>
              )}
            </div>
          </div>

          {/* PDF Step 7 Manual Portal Email Alerts CSV Importer */}
          {showImportPanel && (
            <div className="rounded-lg border border-indigo-200 bg-indigo-50/40 p-4 space-y-3 dark:border-indigo-900/60 dark:bg-indigo-950/20">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="text-xs font-bold text-slate-900 dark:text-white">
                    Manual Portal Alerts (CSV Import) — GeM India, SAM.gov, UNGM, CanadaBuys
                  </h3>
                  <p className="text-[11px] text-slate-600 dark:text-slate-300">
                    Upload a <span className="font-mono">.csv</span> file or paste rows (<span className="font-mono">title,url,country,deadline,description</span>) from portal email alerts. Each linked page/PDF is scanned for explicit Salesforce/HubSpot requirements and open deadlines.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <label className="cursor-pointer inline-flex items-center gap-1.5 rounded-lg border border-indigo-300 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-50 dark:border-indigo-800 dark:bg-slate-900 dark:text-indigo-300">
                    <Upload className="h-3 w-3" />
                    Upload .CSV
                    <input
                      type="file"
                      accept=".csv,text/csv"
                      className="hidden"
                      onChange={(e) => {
                        void handleCsvFileUpload(e.target.files?.[0] ?? null);
                        e.currentTarget.value = '';
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    onClick={handleDownloadTemplateCsv}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                  >
                    <Download className="h-3 w-3" />
                    Template
                  </button>
                </div>
              </div>
              <textarea
                rows={4}
                value={csvImportText}
                onChange={(e) => setCsvImportText(e.target.value)}
                placeholder={'title,url,country,deadline,description\nSalesforce CRM Implementation,https://sam.gov/opp/...,United States,2027-02-15,Full CRM customization'}
                className="w-full rounded-lg border border-slate-300 bg-white p-2.5 font-mono text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-slate-500 dark:text-slate-400">
                  {manualAlerts.length} saved alert{manualAlerts.length === 1 ? '' : 's'} in <span className="font-mono">data/manual_rfps.csv</span>
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowImportPanel(false)}
                    className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                  >
                    Close
                  </button>
                  <button
                    type="button"
                    disabled={importingCsv || !csvImportText.trim()}
                    onClick={handleImportCsv}
                    className="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                  >
                    {importingCsv ? 'Importing & Scoring...' : 'Import & Score with AI'}
                  </button>
                </div>
              </div>

              {manualAlerts.length > 0 && (
                <div className="border-t border-indigo-200/80 pt-3 space-y-1.5 dark:border-indigo-900/60">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                      Saved Manual Alerts
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleDeleteManualAlert()}
                      className="text-[11px] font-medium text-rose-600 hover:underline dark:text-rose-400"
                    >
                      Clear All
                    </button>
                  </div>
                  <ul className="max-h-40 overflow-y-auto space-y-1">
                    {manualAlerts.map((item) => (
                      <li
                        key={item.url}
                        className="flex items-center justify-between gap-2 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] dark:border-slate-700 dark:bg-slate-900"
                      >
                        <div className="min-w-0">
                          <a
                            href={safeUrl(item.url)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="font-medium text-indigo-700 hover:underline dark:text-indigo-300 truncate block"
                          >
                            {item.title}
                          </a>
                          <span className="text-slate-500 dark:text-slate-400">
                            {item.country}
                            {item.deadline ? ` · Due ${item.deadline}` : ''}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleDeleteManualAlert(item.url)}
                          className="shrink-0 text-rose-600 hover:underline dark:text-rose-400"
                        >
                          Remove
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {/* Built-in Automation Scheduler Bar */}
          <div className="flex flex-col gap-3 border-t border-slate-200 pt-4 dark:border-slate-800 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-2.5">
              <Clock className="mt-0.5 h-4 w-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
              <div>
                <div className="text-xs font-semibold text-slate-900 dark:text-white">
                  Automatic Schedule (Server Auto-Run)
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {autoCfg?.enabled
                    ? `Active every ${autoCfg.intervalHours}h · Next run: ${formatTime(autoCfg.nextRunAt)}${autoCfg.lastAutoRunAt ? ` · Last auto-run: ${formatTime(autoCfg.lastAutoRunAt)}` : ''}`
                    : 'Paused — choose a schedule to automatically scan all APIs, translate to English, and sync Google Sheets.'}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <select
                aria-label="Automation schedule interval"
                disabled={savingAuto}
                value={autoCfg?.enabled ? String(autoCfg.intervalHours) : 'off'}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === 'off') {
                    void handleAutomationChange(false, autoCfg?.intervalHours || 1);
                  } else {
                    void handleAutomationChange(true, Number(val));
                  }
                }}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                <option value="off">Auto-Run: Off</option>
                <option value="1">Auto-Run: Every 1 hour</option>
                <option value="6">Auto-Run: Every 6 hours</option>
                <option value="12">Auto-Run: Every 12 hours</option>
                <option value="24">Auto-Run: Daily (24h)</option>
              </select>
            </div>
          </div>
        </section>

        {/* Results Table with Plain-English Buyer Demand */}
        <section className="rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 overflow-hidden">
          <div className="flex flex-col gap-3 border-b border-slate-200 px-5 py-4 dark:border-slate-800 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-4 text-xs font-medium">
              {(['recommended', 'open', 'Salesforce', 'HubSpot', 'CRM Platform', 'Web Design', 'all'] as FilterTab[]).map((tab) => {
                const active = activeTab === tab;
                const tabCount =
                  tab === 'recommended'
                    ? recommendedCount
                    : tab === 'open'
                      ? rfps.filter((r) => r.isOpen).length
                      : tab === 'Salesforce'
                        ? rfps.filter((r) => r.crmPlatform.includes('Salesforce')).length
                        : tab === 'HubSpot'
                          ? rfps.filter((r) => r.crmPlatform.includes('HubSpot')).length
                          : tab === 'CRM Platform'
                            ? rfps.filter((r) => r.crmPlatform === 'CRM Platform').length
                            : tab === 'Web Design'
                              ? rfps.filter((r) => r.crmPlatform === 'Web Design').length
                              : rfps.length;

                const label =
                  tab === 'recommended'
                    ? `Best Bids (Score ≥ 6) (${tabCount})`
                    : tab === 'open'
                      ? `Open Now (${tabCount})`
                      : tab === 'all'
                        ? `All Qualified (${tabCount})`
                        : `${tab} (${tabCount})`;

                return (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setActiveTab(tab)}
                    className={`border-b-2 pb-1 transition-colors ${
                      active
                        ? 'border-slate-900 text-slate-900 dark:border-indigo-400 dark:text-white font-semibold'
                        : 'border-transparent text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>

            <div className="relative w-full sm:w-72">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search buyer, demand, country..."
                className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-xs text-slate-900 focus:border-indigo-500 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              />
            </div>
          </div>

          {filteredRfps.length === 0 ? (
            <div className="px-6 py-14 text-center">
              <p className="text-sm font-medium text-slate-900 dark:text-white">
                {rfps.length === 0 ? 'No qualified RFPs loaded yet' : 'No matching RFPs in this tab'}
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {rfps.length === 0
                  ? 'Click "Fetch & Qualify Open RFPs" above to scan all live APIs and translate tenders into plain English.'
                  : 'Try switching to "All Fetched" or clearing the search filter.'}
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1100px] text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-600 dark:border-slate-800 dark:bg-slate-800/60 dark:text-slate-300">
                    <th className="px-4 py-3 w-32 text-center">Fit Score</th>
                    <th className="px-4 py-3 w-40">Verdict &amp; Eligibility</th>
                    <th className="px-4 py-3 w-44">Platform &amp; Open Deadline</th>
                    <th className="px-4 py-3">Plain-English Title &amp; What Buyer Wants (Demand)</th>
                    <th className="px-4 py-3 w-56">Buyer &amp; Country</th>
                    <th className="px-4 py-3 w-40">Source &amp; Link</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {filteredRfps.map((rfp) => {
                    const score = rfp.fitScore ?? 0;
                    const scoreBadgeStyle =
                      score >= 8
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-300 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800'
                        : score >= 6
                          ? 'bg-indigo-50 text-indigo-700 border-indigo-300 dark:bg-indigo-950/60 dark:text-indigo-300 dark:border-indigo-800'
                          : 'bg-amber-50 text-amber-700 border-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800';

                    const platformColor =
                      rfp.crmPlatform === 'Salesforce'
                        ? 'text-sky-700 dark:text-sky-400'
                        : rfp.crmPlatform === 'HubSpot'
                          ? 'text-orange-700 dark:text-orange-400'
                          : rfp.crmPlatform === 'CRM Platform'
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : rfp.crmPlatform === 'Web Design'
                              ? 'text-violet-700 dark:text-violet-400'
                              : 'text-indigo-700 dark:text-indigo-400';

                    const displayTitle = rfp.englishTitle || rfp.title || rfp.id;

                    return (
                      <tr
                        key={rfp.id}
                        className="align-top hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                      >
                        {/* Separate Dedicated Fit Score Column */}
                        <td className="px-4 py-3 whitespace-nowrap text-center">
                          <span
                            className={`inline-flex items-center justify-center rounded-lg border px-3 py-1.5 font-mono text-sm font-bold tabular-nums shadow-xs ${scoreBadgeStyle}`}
                          >
                            {rfp.fitScore != null ? `${rfp.fitScore}/10 Fit` : 'Scored'}
                          </span>
                        </td>

                        {/* Verdict & Eligibility Column */}
                        <td className="px-4 py-3 whitespace-nowrap">
                          <div className="text-xs font-bold text-slate-900 dark:text-white">
                            {rfp.bidVerdict || 'Review Bid'}
                          </div>
                          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                            Risk:{' '}
                            <span
                              className={`font-semibold uppercase ${
                                rfp.eligibilityRisk === 'low'
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : rfp.eligibilityRisk === 'high'
                                    ? 'text-rose-700 dark:text-rose-400'
                                    : 'text-amber-700 dark:text-amber-400'
                              }`}
                            >
                              {rfp.eligibilityRisk || 'medium'}
                            </span>
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                            {rfp.remoteOk === true
                              ? 'Remote OK'
                              : rfp.remoteOk === false
                                ? 'On-site / Local'
                                : 'Remote unclear'}
                          </div>
                        </td>

                        {/* Platform & Open Deadline Column */}
                        <td className="px-4 py-3 whitespace-nowrap">
                          <div className={`text-xs font-bold ${platformColor}`}>{rfp.crmPlatform}</div>
                          <div className="mt-0.5 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                            {rfp.id}
                          </div>
                          <div className="mt-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                            {rfp.deadline ? `OPEN · Due ${rfp.deadline}` : 'OPEN · Active Bidding'}
                          </div>
                          {rfp.estimatedValue && (
                            <div className="mt-1 font-mono text-[11px] font-medium text-slate-700 dark:text-slate-300">
                              Est. {rfp.estimatedValue}
                            </div>
                          )}
                        </td>

                        <td className="px-4 py-3 max-w-xl text-xs leading-relaxed">
                          <div className="font-semibold text-slate-900 dark:text-white text-[13px]">
                            {displayTitle}
                          </div>
                          {rfp.matchedLotId && (
                            <p className="mt-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                              Open Lot: {rfp.matchedLotId}
                              {rfp.matchedLotTitle ? ` — ${rfp.matchedLotTitle}` : ''}
                              {rfp.matchedLotDeadline ? ` (Due ${rfp.matchedLotDeadline})` : ''}
                            </p>
                          )}
                          {rfp.matchedServices && rfp.matchedServices.length > 0 && (
                            <p className="mt-1 text-[11px] font-medium text-sky-800 dark:text-sky-300">
                              Service Match: {rfp.matchedServices.join(' · ')}
                            </p>
                          )}
                          {rfp.buyerDemand ? (
                            <p className="mt-1.5 text-slate-700 dark:text-slate-300">
                              <span className="font-semibold text-slate-900 dark:text-slate-100">
                                What Buyer Wants:{' '}
                              </span>
                              {rfp.buyerDemand}
                            </p>
                          ) : (
                            <p className="mt-1.5 text-slate-700 dark:text-slate-300">
                              {rfp.requirementSummary}
                            </p>
                          )}
                          {rfp.requirementBullets && rfp.requirementBullets.length > 0 && (
                            <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-[11px] text-slate-600 dark:text-slate-300">
                              {rfp.requirementBullets.map((b, i) => (
                                <li key={i}>{b}</li>
                              ))}
                            </ul>
                          )}
                          {rfp.matchedEvidence && rfp.matchedEvidence.length > 0 && (
                            <div className="mt-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-slate-800/50 dark:text-slate-300">
                              <div className="font-semibold text-slate-800 dark:text-slate-200">
                                Explicit Evidence ({(rfp.evidenceSources || []).slice(0, 3).join(', ') || 'Specs'})
                              </div>
                              <p className="mt-0.5 italic">{rfp.matchedEvidence[0]}</p>
                            </div>
                          )}
                          {rfp.documentScanNote && (
                            <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                              <span className="font-medium">Document Check:</span> {rfp.documentScanNote}
                            </p>
                          )}
                          {rfp.qualificationReason && (
                            <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                              <span className="font-medium">AI Verdict:</span> {rfp.qualificationReason}
                            </p>
                          )}
                          {rfp.originalTitle && (
                            <p className="mt-1 text-[11px] italic text-slate-400 dark:text-slate-500">
                              Original portal title: {rfp.originalTitle}
                            </p>
                          )}
                        </td>

                        <td className="px-4 py-3 max-w-[230px]">
                          <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                            {rfp.issuingOrganisation}
                          </div>
                          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                            {rfp.issuerType}
                          </div>
                          <div className="mt-1 font-mono text-[11px] text-slate-400">
                            Pub: {rfp.publishedDate || '—'}
                          </div>
                        </td>

                        <td className="px-4 py-3 whitespace-nowrap">
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            {rfp.source}
                          </div>
                          {rfp.portalVerified && (
                            <div className="mt-0.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-700 dark:text-emerald-400">
                              Verified Portal
                            </div>
                          )}
                          <div className="mt-1.5 flex flex-col items-start gap-1">
                            <a
                              href={safeUrl(rfp.url)}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-700 hover:underline dark:text-indigo-400"
                            >
                              Open Notice
                              <ExternalLink className="h-3 w-3" />
                            </a>
                            {(rfp.documentUrls || []).slice(0, 2).map((docUrl, idx) => (
                              <a
                                key={`${docUrl}-${idx}`}
                                href={safeUrl(docUrl)}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 hover:text-indigo-700 hover:underline dark:text-slate-300 dark:hover:text-indigo-400"
                              >
                                <FileText className="h-3 w-3" />
                                {idx === 0 ? 'PDF / Tender Doc' : `Document ${idx + 1}`}
                              </a>
                            ))}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Activity Log */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              API, AI Translation &amp; Google Sheet Activity Log
            </h2>
            <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
              {status?.apiSources?.length || 11} Configured Collectors
            </span>
          </div>
          {!status?.logs?.length ? (
            <p className="mt-3 text-xs text-slate-500 dark:text-slate-400">
              No checks recorded yet. Click Fetch &amp; Qualify Open RFPs above.
            </p>
          ) : (
            <ul className="mt-3 divide-y divide-slate-100 dark:divide-slate-800 text-xs">
              {status.logs.slice(0, 10).map((entry, idx) => (
                <li
                  key={`${entry.time}-${idx}`}
                  className="flex flex-col gap-1 py-2 sm:flex-row sm:items-center sm:gap-3"
                >
                  <span className="font-mono text-[11px] text-slate-400 shrink-0 tabular-nums">
                    {formatTime(entry.time)}
                  </span>
                  <span
                    className={
                      entry.level === 'error'
                        ? 'text-rose-700 dark:text-rose-400 font-medium'
                        : entry.level === 'ok'
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-slate-600 dark:text-slate-300'
                    }
                  >
                    {entry.message}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </main>
    </div>
  );
}
