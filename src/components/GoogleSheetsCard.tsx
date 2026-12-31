import type { User } from 'firebase/auth';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Download,
  ExternalLink,
  FilePlus2,
  Link2,
  LogOut,
  RefreshCw,
  Table2,
  Trash2,
  Unlink2,
  UploadCloud,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { clearAccessToken, getAccessToken, googleSignIn, initAuth, logout } from '../lib/googleAuth';
import {
  AuthExpiredError,
  createRfpSpreadsheet,
  executeRemoveClosedRows,
  executeSheetSync,
  extractSpreadsheetId,
  fetchSpreadsheetMetadata,
  previewRemoveClosedRows,
  previewSheetSync,
  type ClosedRowsPreview,
  type SheetSyncPreview,
  type SimpleRfpRow,
  type SpreadsheetMeta,
} from '../lib/googleSheets';

export interface GoogleWebhookStatus {
  connected: boolean;
  url: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  lastSummary: string | null;
}

interface GoogleSheetsCardProps {
  rfps: SimpleRfpRow[];
  webhook: GoogleWebhookStatus | null;
  savedSheetUrl: string | null;
  envConfigured?: {
    sheetUrl: boolean;
    webhookUrl: boolean;
  };
  onStatusSync: () => Promise<void> | void;
  onNotify: (tone: 'ok' | 'error', text: string) => void;
}

const SHEET_ID_STORAGE_KEY = 'tenderscout-gsheet-id';
const SHEET_TAB_STORAGE_KEY = 'tenderscout-gsheet-tab';

function formatSyncTime(iso: string | null): string {
  if (!iso) return 'Not synced yet';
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

function GoogleSignInButton({
  onClick,
  disabled,
}: {
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="gsi-material-button"
    >
      <div className="gsi-material-button-state" />
      <div className="gsi-material-button-content-wrapper">
        <div className="gsi-material-button-icon">
          <svg
            version="1.1"
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 48 48"
            style={{ display: 'block' }}
          >
            <path
              fill="#EA4335"
              d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
            />
            <path
              fill="#4285F4"
              d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
            />
            <path
              fill="#FBBC05"
              d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
            />
            <path
              fill="#34A853"
              d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
            />
            <path fill="none" d="M0 0h48v48H0z" />
          </svg>
        </div>
        <span className="gsi-material-button-contents">Sign in with Google</span>
      </div>
    </button>
  );
}

export function GoogleSheetsCard({
  rfps,
  webhook,
  savedSheetUrl,
  envConfigured,
  onStatusSync,
  onNotify,
}: GoogleSheetsCardProps) {
  const [isCheckingAuth, setIsCheckingAuth] = useState(true);
  const [needsAuth, setNeedsAuth] = useState(true);
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [showManualOAuth, setShowManualOAuth] = useState(true);

  const [publicSheetInput, setPublicSheetInput] = useState('');
  const [savingSheetLink, setSavingSheetLink] = useState(false);
  const [sheetLinkError, setSheetLinkError] = useState<string | null>(null);

  const [webhookInput, setWebhookInput] = useState('');
  const [savingWebhook, setSavingWebhook] = useState(false);
  const [syncingWebhook, setSyncingWebhook] = useState(false);
  const [webhookError, setWebhookError] = useState<string | null>(null);

  const [sheetInput, setSheetInput] = useState<string>(() => {
    try {
      return window.localStorage.getItem(SHEET_ID_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  });
  const [sheetMeta, setSheetMeta] = useState<SpreadsheetMeta | null>(null);
  const [selectedTab, setSelectedTab] = useState<string>(() => {
    try {
      return window.localStorage.getItem(SHEET_TAB_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  });

  const [loadingSheet, setLoadingSheet] = useState(false);
  const [creatingSheet, setCreatingSheet] = useState(false);
  const [preparingSync, setPreparingSync] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [pendingPreview, setPendingPreview] = useState<SheetSyncPreview | null>(null);
  const [checkingClosed, setCheckingClosed] = useState(false);
  const [deletingClosed, setDeletingClosed] = useState(false);
  const [pendingDeletePreview, setPendingDeletePreview] = useState<ClosedRowsPreview | null>(null);
  const [lastSyncInfo, setLastSyncInfo] = useState<string | null>(null);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [copiedScript, setCopiedScript] = useState(false);

  useEffect(() => {
    if (webhook?.url) {
      setWebhookInput(webhook.url);
    }
  }, [webhook?.url]);

  useEffect(() => {
    if (savedSheetUrl) {
      setPublicSheetInput(savedSheetUrl);
      setSheetInput((prev) => prev || savedSheetUrl);
    }
  }, [savedSheetUrl]);

  const handleSavePublicSheetLink = async () => {
    const trimmed = publicSheetInput.trim();
    if (!trimmed) {
      setSheetLinkError('Paste your Google Sheet URL (https://docs.google.com/spreadsheets/d/...).');
      return;
    }
    setSavingSheetLink(true);
    setSheetLinkError(null);
    try {
      const resp = await fetch('/api/google-sheet-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: trimmed }),
      });
      const data = (await resp.json()) as { ok?: boolean; error?: string };
      if (!resp.ok || !data.ok) {
        setSheetLinkError(data.error || 'Could not save Google Sheet link.');
        return;
      }
      await onStatusSync();
      onNotify(
        'ok',
        'Google Sheet link saved! Anyone opening this single app link can now open Google Sheets, Excel, and CSV from one place.',
      );
    } catch (err) {
      setSheetLinkError(err instanceof Error ? err.message : 'Network error.');
    } finally {
      setSavingSheetLink(false);
    }
  };

  const handleClearPublicSheetLink = async () => {
    setSavingSheetLink(true);
    setSheetLinkError(null);
    try {
      await fetch('/api/google-sheet-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: '' }),
      });
      setPublicSheetInput('');
      await onStatusSync();
      onNotify('ok', 'Removed Google Sheet link from hub.');
    } finally {
      setSavingSheetLink(false);
    }
  };

  const handleCopyAppsScript = async () => {
    try {
      const resp = await fetch('/api/export/apps-script?raw=1');
      if (!resp.ok) throw new Error('Could not load Apps Script');
      const data = (await resp.json()) as { code?: string };
      if (!data.code) throw new Error('Empty Apps Script');
      await navigator.clipboard.writeText(data.code);
      setCopiedScript(true);
      onNotify(
        'ok',
        'Copied updated Code.gs! Paste it in Google Sheet -> Extensions -> Apps Script, save, and run enableHourlyAutoRun.',
      );
      setTimeout(() => setCopiedScript(false), 3000);
    } catch {
      onNotify('error', 'Could not copy automatically. Click Download Code.gs instead.');
    }
  };

  const handleSaveWebhook = async () => {
    const trimmed = webhookInput.trim();
    if (!trimmed) {
      setWebhookError(
        'Paste your Google Apps Script Web App URL (https://script.google.com/macros/s/.../exec).',
      );
      return;
    }
    setSavingWebhook(true);
    setWebhookError(null);
    try {
      const resp = await fetch('/api/google-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: trimmed, syncNow: true }),
      });
      const data = (await resp.json()) as {
        ok?: boolean;
        error?: string;
        status?: { googleWebhook?: GoogleWebhookStatus };
      };
      await onStatusSync();
      if (!resp.ok || !data.ok) {
        setWebhookError(data.error || 'Could not verify Apps Script webhook URL.');
        return;
      }
      onNotify(
        'ok',
        data.status?.googleWebhook?.lastSummary ||
          'Google Sheet webhook connected! New RFPs will now append every 1 hour without signing in.',
      );
    } catch (err) {
      setWebhookError(err instanceof Error ? err.message : 'Network error.');
    } finally {
      setSavingWebhook(false);
    }
  };

  const handleSyncWebhookNow = async () => {
    setSyncingWebhook(true);
    setWebhookError(null);
    try {
      const resp = await fetch('/api/google-webhook/sync', { method: 'POST' });
      const data = (await resp.json()) as { ok?: boolean; summary?: string; error?: string };
      await onStatusSync();
      if (!resp.ok || !data.ok) {
        setWebhookError(data.error || 'Could not push RFPs to Google Sheet.');
        return;
      }
      onNotify('ok', data.summary || 'Google Sheet synced!');
    } catch (err) {
      setWebhookError(err instanceof Error ? err.message : 'Network error.');
    } finally {
      setSyncingWebhook(false);
    }
  };

  const handleDisconnectWebhook = async () => {
    setSavingWebhook(true);
    setWebhookError(null);
    try {
      await fetch('/api/google-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: '' }),
      });
      setWebhookInput('');
      await onStatusSync();
      onNotify('ok', 'Disconnected Google Sheet webhook.');
    } catch {
      setWebhookError('Could not disconnect webhook.');
    } finally {
      setSavingWebhook(false);
    }
  };

  const loadMetadataForId = useCallback(async (accessToken: string, id: string) => {
    setLoadingSheet(true);
    setSheetError(null);
    try {
      const meta = await fetchSpreadsheetMetadata(accessToken, id);
      setSheetMeta(meta);
      setSheetInput(meta.spreadsheetId);
      try {
        window.localStorage.setItem(SHEET_ID_STORAGE_KEY, meta.spreadsheetId);
      } catch {
        // ignore
      }
      if (meta.spreadsheetUrl) {
        void fetch('/api/google-sheet-link', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: meta.spreadsheetUrl }),
        }).then(() => onStatusSync());
      }
      setSelectedTab((prev) => {
        const validPrev = meta.sheets.some((s) => s.title === prev) ? prev : meta.sheets[0].title;
        try {
          window.localStorage.setItem(SHEET_TAB_STORAGE_KEY, validPrev);
        } catch {
          // ignore
        }
        return validPrev;
      });
    } catch (err) {
      if (err instanceof AuthExpiredError) {
        clearAccessToken();
        setToken(null);
        setNeedsAuth(true);
        setAuthNotice(err.message);
      } else {
        setSheetError(err instanceof Error ? err.message : 'Could not open that spreadsheet.');
      }
    } finally {
      setLoadingSheet(false);
    }
  }, []);

  useEffect(() => {
    const unsubscribe = initAuth(
      (signedInUser, accessToken) => {
        setUser(signedInUser);
        setToken(accessToken);
        setNeedsAuth(false);
        setIsCheckingAuth(false);
        setAuthNotice(null);
        setShowManualOAuth(true);
      },
      () => {
        setUser(null);
        setToken(null);
        setNeedsAuth(true);
        setIsCheckingAuth(false);
      },
    );
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (!needsAuth && token && sheetInput && !sheetMeta && !loadingSheet) {
      const parsed = extractSpreadsheetId(sheetInput);
      if (parsed) {
        void loadMetadataForId(token, parsed);
      }
    }
  }, [needsAuth, token, sheetInput, sheetMeta, loadingSheet, loadMetadataForId]);

  const handleLogin = async () => {
    if (isLoggingIn) return;
    setIsLoggingIn(true);
    setAuthNotice(null);
    setSheetError(null);
    try {
      const outcome = await googleSignIn();
      if (outcome.status === 'ok') {
        setUser(outcome.user);
        setToken(outcome.accessToken);
        setNeedsAuth(false);
      } else {
        setAuthNotice(outcome.message);
      }
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleLogout = async () => {
    await logout();
    setUser(null);
    setToken(null);
    setSheetMeta(null);
    setPendingPreview(null);
    setNeedsAuth(true);
  };

  const handleConnectSheet = async () => {
    const activeToken = token || (await getAccessToken());
    if (!activeToken) {
      setNeedsAuth(true);
      return;
    }
    if (sheetInput.includes('script.google.com')) {
      setSheetError(
        'That is a Google Apps Script link, not a Google Sheet link. Click "Create New Google Sheet" or paste a docs.google.com/spreadsheets/d/... URL.',
      );
      return;
    }
    const parsedId = extractSpreadsheetId(sheetInput);
    if (!parsedId) {
      setSheetError('Please paste a valid Google Sheets URL or Spreadsheet ID.');
      return;
    }
    await loadMetadataForId(activeToken, parsedId);
  };

  const handleCreateNewSheet = async () => {
    const activeToken = token || (await getAccessToken());
    if (!activeToken) {
      setNeedsAuth(true);
      return;
    }
    setCreatingSheet(true);
    setSheetError(null);
    try {
      const meta = await createRfpSpreadsheet(activeToken, 'Salesforce & HubSpot RFPs');
      setSheetMeta(meta);
      setSheetInput(meta.spreadsheetId);
      setSelectedTab(meta.sheets[0].title);
      try {
        window.localStorage.setItem(SHEET_ID_STORAGE_KEY, meta.spreadsheetId);
        window.localStorage.setItem(SHEET_TAB_STORAGE_KEY, meta.sheets[0].title);
      } catch {
        // ignore
      }
      if (meta.spreadsheetUrl) {
        void fetch('/api/google-sheet-link', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: meta.spreadsheetUrl }),
        }).then(() => onStatusSync());
      }
      onNotify(
        'ok',
        `Created Google Sheet "${meta.title}". Click "Save RFPs to Google Sheet" to add your rows.`,
      );
    } catch (err) {
      if (err instanceof AuthExpiredError) {
        clearAccessToken();
        setToken(null);
        setNeedsAuth(true);
        setAuthNotice(err.message);
      } else {
        setSheetError(err instanceof Error ? err.message : 'Could not create Google Sheet.');
      }
    } finally {
      setCreatingSheet(false);
    }
  };

  const handlePrepareSync = async () => {
    const activeToken = token || (await getAccessToken());
    if (!activeToken) {
      setNeedsAuth(true);
      return;
    }
    if (!sheetMeta || !selectedTab) {
      setSheetError('Connect or create a Google Sheet first.');
      return;
    }
    if (rfps.length === 0) {
      setSheetError('Fetch RFPs first before saving to Google Sheets.');
      return;
    }

    setPreparingSync(true);
    setSheetError(null);
    try {
      const preview = await previewSheetSync(activeToken, sheetMeta, selectedTab, rfps);
      setPendingPreview(preview);
    } catch (err) {
      if (err instanceof AuthExpiredError) {
        clearAccessToken();
        setToken(null);
        setNeedsAuth(true);
        setAuthNotice(err.message);
      } else {
        setSheetError(err instanceof Error ? err.message : 'Could not inspect the Google Sheet.');
      }
    } finally {
      setPreparingSync(false);
    }
  };

  const handleConfirmSync = async () => {
    if (!pendingPreview) return;
    const activeToken = token || (await getAccessToken());
    if (!activeToken) {
      setPendingPreview(null);
      setNeedsAuth(true);
      return;
    }

    setSyncing(true);
    setSheetError(null);
    try {
      const res = await executeSheetSync(activeToken, pendingPreview);
      const summary = `Google Sheet updated — appended ${res.appended} new row(s) below previous rows and refreshed ${res.updated} existing row(s) in "${pendingPreview.sheetTitle}".`;
      setLastSyncInfo(summary);
      onNotify('ok', summary);
      setPendingPreview(null);
    } catch (err) {
      if (err instanceof AuthExpiredError) {
        clearAccessToken();
        setToken(null);
        setPendingPreview(null);
        setNeedsAuth(true);
        setAuthNotice(err.message);
      } else {
        setSheetError(err instanceof Error ? err.message : 'Failed writing rows to Google Sheets.');
      }
    } finally {
      setSyncing(false);
    }
  };

  const handlePreviewDeleteClosed = async () => {
    const activeToken = token || (await getAccessToken());
    if (!activeToken) {
      setNeedsAuth(true);
      return;
    }
    if (!sheetMeta || !selectedTab) {
      setSheetError('Load your Google Sheet first.');
      return;
    }
    setCheckingClosed(true);
    setSheetError(null);
    try {
      const preview = await previewRemoveClosedRows(activeToken, sheetMeta, selectedTab);
      if (preview.rowsToDelete.length === 0) {
        const msg = `Checked ${preview.totalDataRows} row(s) in "${preview.sheetTitle}" — no closed or expired RFPs found.`;
        setLastSyncInfo(msg);
        onNotify('ok', msg);
        return;
      }
      setPendingDeletePreview(preview);
    } catch (err) {
      if (err instanceof AuthExpiredError) {
        clearAccessToken();
        setToken(null);
        setNeedsAuth(true);
        setAuthNotice(err.message);
      } else {
        setSheetError(err instanceof Error ? err.message : 'Could not scan the Google Sheet.');
      }
    } finally {
      setCheckingClosed(false);
    }
  };

  const handleConfirmDeleteClosed = async () => {
    if (!pendingDeletePreview) return;
    const activeToken = token || (await getAccessToken());
    if (!activeToken) {
      setPendingDeletePreview(null);
      setNeedsAuth(true);
      return;
    }
    setDeletingClosed(true);
    setSheetError(null);
    try {
      const res = await executeRemoveClosedRows(activeToken, pendingDeletePreview);
      const summary = `Deleted ${res.deletedCount} closed RFP row(s) from "${pendingDeletePreview.sheetTitle}" — ${pendingDeletePreview.openRemainingCount} row(s) remaining.`;
      setLastSyncInfo(summary);
      onNotify('ok', summary);
      setPendingDeletePreview(null);
    } catch (err) {
      if (err instanceof AuthExpiredError) {
        clearAccessToken();
        setToken(null);
        setPendingDeletePreview(null);
        setNeedsAuth(true);
        setAuthNotice(err.message);
      } else {
        setSheetError(err instanceof Error ? err.message : 'Failed deleting closed rows from Google Sheet.');
      }
    } finally {
      setDeletingClosed(false);
    }
  };

  return (
    <section
      id="sheet-hub"
      aria-label="Google Sheets live sync"
      className="rounded-xl border border-slate-200 bg-white p-5 space-y-5 dark:border-slate-800 dark:bg-slate-900"
    >
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400">
            <Table2 className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              4. One-Link Manager Hub &amp; Automatic Every-1-Hour Google Sheet Sync
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Attach your Google Sheet link once below so anyone opening this single web link can access Google Sheets, Excel, and CSV in one click.
            </p>
          </div>
        </div>

        {webhook?.connected && (
          <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400 shrink-0">
            <CheckCircle2 className="h-4 w-4" />
            Webhook Auto-Sync Active
          </div>
        )}
      </div>

      {/* Single-Link Hub: Attach Your Google Sheet URL Once */}
      <div className="rounded-lg border border-indigo-200 bg-indigo-50/50 p-4 dark:border-indigo-900/60 dark:bg-indigo-950/20">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
          <div className="flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-bold text-slate-900 dark:text-white">
                Attach Your Google Sheet Link Once (Gives Your Manager 1-Click Access From This Single App Link)
              </span>
              {envConfigured?.sheetUrl && (
                <span className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                  · Auto-loaded from .env
                </span>
              )}
            </div>
            <p className="mt-1 text-xs text-slate-600 dark:text-slate-300">
              Paste your Google Sheet link (<span className="font-mono">https://docs.google.com/spreadsheets/d/...</span>) below, or set <span className="font-mono">GOOGLE_SHEET_URL</span> (plus optional <span className="font-mono">GOOGLE_APPS_SCRIPT_WEBHOOK_URL</span>) in <span className="font-mono">.env</span> so it stays pre-connected permanently across restarts and deployments.
            </p>
            <div className="mt-2.5 flex flex-col gap-2 sm:flex-row">
              <input
                type="url"
                aria-label="Your Google Sheet link"
                value={publicSheetInput}
                onChange={(e) => setPublicSheetInput(e.target.value)}
                placeholder="https://docs.google.com/spreadsheets/d/..."
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
              <button
                type="button"
                disabled={savingSheetLink || !publicSheetInput.trim()}
                onClick={handleSavePublicSheetLink}
                className="shrink-0 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-indigo-600 dark:hover:bg-indigo-500 transition-colors"
              >
                {savingSheetLink ? 'Saving...' : 'Save Sheet Link'}
              </button>
            </div>
            {sheetLinkError && (
              <p className="mt-1.5 text-xs font-medium text-rose-700 dark:text-rose-400">
                {sheetLinkError}
              </p>
            )}
          </div>

          {savedSheetUrl && savedSheetUrl.startsWith('https://docs.google.com/spreadsheets/d/') && (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <a
                href={savedSheetUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 transition-colors"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                Open Google Sheet
              </a>
              <button
                type="button"
                disabled={savingSheetLink}
                onClick={handleClearPublicSheetLink}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs font-medium text-slate-600 hover:text-rose-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
              >
                Remove
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Primary Two-Option Hands-Free Setup (Never Asks Sign-In on Reload) */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Option A: Pure Google Sheets 1-Hour Trigger */}
        <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-4 flex flex-col justify-between gap-3 dark:border-emerald-900/60 dark:bg-emerald-950/20">
          <div>
            <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-white">
              <Clock className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
              Option A (Easiest): Auto-Run Every 1 Hour Inside Google Sheets
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              Runs inside Google&apos;s own cloud every <span className="font-semibold">1 hour</span> even when your laptop or this tab is closed, and <span className="font-semibold">never asks to sign in again</span>:
            </p>
            <ol className="mt-2 space-y-1 text-xs text-slate-700 dark:text-slate-300">
              <li>
                1. Click <span className="font-semibold">Copy Updated Code.gs</span> below.
              </li>
              <li>
                2. In your Google Sheet click <span className="font-semibold">Extensions → Apps Script</span>, replace <span className="font-mono">Code.gs</span>, and click <span className="font-semibold">Save</span>.
              </li>
              <li>
                3. Select <span className="font-mono font-semibold">enableHourlyAutoRun</span> and click <span className="font-semibold">Run</span> once (or click <span className="font-semibold">RFP Agent → Enable Every 1 Hour Auto-Run</span> inside your sheet).
              </li>
            </ol>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={handleCopyAppsScript}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 dark:bg-indigo-600 dark:hover:bg-indigo-500 transition-colors"
            >
              {copiedScript ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedScript ? 'Copied Code.gs' : 'Copy Updated Code.gs'}
            </button>
            <a
              href="/api/export/apps-script"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700 transition-colors"
            >
              <Download className="h-3.5 w-3.5" />
              Download Code.gs
            </a>
          </div>
        </div>

        {/* Option B: Persistent Webhook URL Connected to Server Hourly Auto-Run */}
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 flex flex-col justify-between gap-3 dark:border-slate-800 dark:bg-slate-800/40">
          <div>
            <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-white">
              <Link2 className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
              Option B: Connect Sheet Link Here Once (Auto-Pushes Every 1 Hour)
              {envConfigured?.webhookUrl && (
                <span className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                  · Auto-loaded from .env
                </span>
              )}
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              In Apps Script click <span className="font-semibold">Deploy → New deployment → Web app</span> (Execute as: <span className="font-semibold">Me</span> · Access: <span className="font-semibold">Anyone</span>), paste the <span className="font-mono">/exec</span> link once, and reload will never ask to sign in again:
            </p>

            <div className="mt-2.5 flex flex-col gap-2 sm:flex-row">
              <input
                type="url"
                aria-label="Google Apps Script Web App /exec URL"
                value={webhookInput}
                onChange={(e) => setWebhookInput(e.target.value)}
                placeholder="https://script.google.com/macros/s/.../exec"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
              <button
                type="button"
                disabled={savingWebhook || !webhookInput.trim()}
                onClick={handleSaveWebhook}
                className="shrink-0 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 transition-colors"
              >
                {savingWebhook ? 'Connecting...' : 'Save & Sync Now'}
              </button>
            </div>

            {webhookError && (
              <p className="mt-2 text-xs font-medium text-rose-700 dark:text-rose-400">
                {webhookError}
              </p>
            )}
            {webhook?.lastError && !webhookError && (
              <p className="mt-2 text-xs font-medium text-rose-700 dark:text-rose-400">
                Last sync issue: {webhook.lastError}
              </p>
            )}
          </div>

          {webhook?.connected && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-2.5 text-[11px] dark:border-slate-700">
              <div className="text-slate-600 dark:text-slate-300">
                <span className="font-semibold text-emerald-700 dark:text-emerald-400">Connected</span>
                {' · '}Last sync: {formatSyncTime(webhook.lastSyncAt)}
                {webhook.lastSummary && (
                  <div className="mt-0.5 text-slate-500 dark:text-slate-400">{webhook.lastSummary}</div>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={syncingWebhook || rfps.length === 0}
                  onClick={handleSyncWebhookNow}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                >
                  <RefreshCw className={`h-3 w-3 ${syncingWebhook ? 'animate-spin' : ''}`} />
                  {syncingWebhook ? 'Syncing...' : 'Sync Now'}
                </button>
                <button
                  type="button"
                  disabled={savingWebhook}
                  onClick={handleDisconnectWebhook}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:text-rose-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                >
                  <Unlink2 className="h-3 w-3" />
                  Disconnect
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Secondary Collapsible Browser OAuth Option */}
      <div className="border-t border-slate-200 pt-3 dark:border-slate-800">
        <button
          type="button"
          onClick={() => setShowManualOAuth((prev) => !prev)}
          className="flex w-full items-center justify-between text-left text-xs font-medium text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
        >
          <span>
            Delete Closed RFPs &amp; Direct Google Sheet Sign-In (Sign in once to remove expired rows directly from your connected sheet)
          </span>
          {showManualOAuth ? (
            <ChevronUp className="h-4 w-4 shrink-0" />
          ) : (
            <ChevronDown className="h-4 w-4 shrink-0" />
          )}
        </button>

        {showManualOAuth && (
          <div className="mt-3">
            {isCheckingAuth ? (
              <div className="h-14 animate-pulse rounded-lg bg-slate-100 dark:bg-slate-800" />
            ) : needsAuth ? (
              <div className="flex flex-col gap-4 rounded-lg border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-800/40 sm:flex-row sm:items-center sm:justify-between">
                <div className="max-w-2xl text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                  Sign in with Google to inspect your connected Google Sheet and permanently delete all closed/expired RFP rows (with a confirmation preview before deleting).
                  {authNotice && (
                    <p className="mt-2 font-medium text-rose-700 dark:text-rose-400">{authNotice}</p>
                  )}
                </div>
                <div className="shrink-0">
                  <GoogleSignInButton onClick={handleLogin} disabled={isLoggingIn} />
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                {user && (
                  <div className="flex items-center justify-end gap-3 text-xs">
                    <span className="text-slate-600 dark:text-slate-300">
                      Signed in as <span className="font-semibold">{user.email}</span>
                    </span>
                    <button
                      type="button"
                      onClick={handleLogout}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      <LogOut className="h-3 w-3" />
                      Sign out
                    </button>
                  </div>
                )}

                <div className="flex flex-col gap-3 lg:flex-row lg:items-end">
                  <div className="flex-1">
                    <label
                      htmlFor="gsheet-url"
                      className="block text-xs font-medium text-slate-600 dark:text-slate-400"
                    >
                      Google Sheet URL or Spreadsheet ID
                    </label>
                    <div className="mt-1 flex gap-2">
                      <input
                        id="gsheet-url"
                        type="text"
                        value={sheetInput}
                        onChange={(e) => setSheetInput(e.target.value)}
                        placeholder="Paste https://docs.google.com/spreadsheets/d/... or create a new sheet ->"
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                      />
                      <button
                        type="button"
                        disabled={loadingSheet || !sheetInput.trim()}
                        onClick={handleConnectSheet}
                        className="shrink-0 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
                      >
                        {loadingSheet ? 'Loading...' : 'Load Sheet'}
                      </button>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={creatingSheet || loadingSheet}
                    onClick={handleCreateNewSheet}
                    className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border border-emerald-600 bg-emerald-50 px-3.5 py-2 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 disabled:opacity-50 dark:border-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300 dark:hover:bg-emerald-900/50"
                  >
                    <FilePlus2 className="h-3.5 w-3.5" />
                    {creatingSheet ? 'Creating...' : 'Create New Google Sheet'}
                  </button>
                </div>

                {sheetError && (
                  <div className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-200">
                    {sheetError}
                  </div>
                )}

                {sheetMeta && (
                  <div className="flex flex-col gap-4 rounded-lg border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-800/40 sm:flex-row sm:items-center sm:justify-between">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                        <span className="font-semibold text-slate-900 dark:text-white">{sheetMeta.title}</span>
                        <a
                          href={sheetMeta.spreadsheetUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 font-medium text-indigo-700 hover:underline dark:text-indigo-400"
                        >
                          Open in Google Sheets
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 pt-1 text-xs text-slate-600 dark:text-slate-300">
                        <label htmlFor="gsheet-tab" className="font-medium">
                          Tab:
                        </label>
                        <select
                          id="gsheet-tab"
                          value={selectedTab}
                          onChange={(e) => {
                            const val = e.target.value;
                            setSelectedTab(val);
                            try {
                              window.localStorage.setItem(SHEET_TAB_STORAGE_KEY, val);
                            } catch {
                              // ignore
                            }
                          }}
                          className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                        >
                          {sheetMeta.sheets.map((tab) => (
                            <option key={tab.sheetId} value={tab.title}>
                              {tab.title}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={checkingClosed || deletingClosed || preparingSync || syncing}
                        onClick={handlePreviewDeleteClosed}
                        className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-rose-300 bg-rose-50 px-3.5 py-2 text-xs font-semibold text-rose-800 hover:bg-rose-100 disabled:opacity-50 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-200 dark:hover:bg-rose-900/50 transition-colors"
                      >
                        {checkingClosed ? (
                          <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="h-3.5 w-3.5" />
                        )}
                        {checkingClosed ? 'Scanning Closed Rows...' : 'Delete Closed RFPs'}
                      </button>

                      <button
                        type="button"
                        disabled={preparingSync || syncing || checkingClosed || deletingClosed || rfps.length === 0}
                        onClick={handlePrepareSync}
                        className="inline-flex items-center justify-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 transition-colors"
                      >
                        {preparingSync ? (
                          <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <UploadCloud className="h-3.5 w-3.5" />
                        )}
                        {preparingSync ? 'Checking Sheet...' : `Save ${rfps.length} RFPs to Google Sheet`}
                      </button>
                    </div>
                  </div>
                )}

                {lastSyncInfo && (
                  <p className="text-xs font-medium text-emerald-700 dark:text-emerald-400">{lastSyncInfo}</p>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Mandatory Confirmation Modal Before Mutating Google Sheet via OAuth */}
      {pendingPreview && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="gsheet-confirm-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-xl dark:border-slate-800 dark:bg-slate-900">
            <h3
              id="gsheet-confirm-title"
              className="text-base font-bold text-slate-900 dark:text-white"
            >
              Confirm Google Sheet Update
            </h3>
            <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              You are about to write RFP data to spreadsheet{' '}
              <span className="font-semibold text-slate-900 dark:text-white">
                {pendingPreview.spreadsheetTitle}
              </span>{' '}
              (tab <span className="font-mono font-semibold">{pendingPreview.sheetTitle}</span>):
            </p>

            <ul className="mt-4 space-y-1.5 rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-xs text-slate-700 dark:border-slate-800 dark:bg-slate-800/50 dark:text-slate-200">
              <li>
                • <span className="font-semibold text-emerald-700 dark:text-emerald-400">{pendingPreview.appends.length} new RFP(s)</span>{' '}
                will be appended below the existing {pendingPreview.existingRowCount} row(s).
              </li>
              <li>
                • <span className="font-semibold">{pendingPreview.updates.length} existing row(s)</span>{' '}
                will have <span className="font-mono">Last Seen At</span> updated in place.
              </li>
              {pendingPreview.needsHeader && (
                <li>• Column headers (12 columns including Fit Score) will be written to Row 1.</li>
              )}
            </ul>

            <div className="mt-5 flex items-center justify-end gap-2.5">
              <button
                type="button"
                disabled={syncing}
                onClick={() => setPendingPreview(null)}
                className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={syncing}
                onClick={handleConfirmSync}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {syncing ? 'Saving...' : 'Confirm & Save to Google Sheet'}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Mandatory Confirmation Modal Before Deleting Closed Rows from Google Sheet */}
      {pendingDeletePreview && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="gsheet-delete-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
        >
          <div className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-6 shadow-xl dark:border-slate-800 dark:bg-slate-900">
            <h3
              id="gsheet-delete-title"
              className="text-base font-bold text-slate-900 dark:text-white"
            >
              Delete {pendingDeletePreview.rowsToDelete.length} Closed RFP Row(s)?
            </h3>
            <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              This will permanently delete{' '}
              <span className="font-semibold text-rose-700 dark:text-rose-400">
                {pendingDeletePreview.rowsToDelete.length} closed/expired row(s)
              </span>{' '}
              from <span className="font-semibold text-slate-900 dark:text-white">{pendingDeletePreview.spreadsheetTitle}</span>{' '}
              (tab <span className="font-mono font-semibold">{pendingDeletePreview.sheetTitle}</span>) and keep{' '}
              <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                {pendingDeletePreview.openRemainingCount} remaining row(s)
              </span>
              .
            </p>

            <div className="mt-4 max-h-56 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-800 dark:bg-slate-800/50">
              <ul className="space-y-1.5 text-slate-700 dark:text-slate-200">
                {pendingDeletePreview.rowsToDelete.slice(0, 50).map((row) => (
                  <li key={row.rowNumber} className="truncate">
                    <span className="font-mono text-[11px] text-slate-500">#{row.rowNumber}</span>{' '}
                    <span className="font-semibold">{row.id}</span>
                    {row.platform ? ` (${row.platform})` : ''} — {row.summary}
                  </li>
                ))}
                {pendingDeletePreview.rowsToDelete.length > 50 && (
                  <li className="pt-1 font-medium text-slate-500">
                    …and {pendingDeletePreview.rowsToDelete.length - 50} more closed row(s).
                  </li>
                )}
              </ul>
            </div>

            <div className="mt-5 flex items-center justify-end gap-2.5">
              <button
                type="button"
                disabled={deletingClosed}
                onClick={() => setPendingDeletePreview(null)}
                className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deletingClosed}
                onClick={handleConfirmDeleteClosed}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {deletingClosed
                  ? 'Deleting...'
                  : `Confirm & Delete ${pendingDeletePreview.rowsToDelete.length} Closed Row(s)`}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
