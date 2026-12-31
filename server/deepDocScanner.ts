import dns from 'node:dns/promises';
import net from 'node:net';
import JSZip from 'jszip';
import { extractText } from 'unpdf';
import type { SearchKeyword, TenderLotInfo } from './types.js';
import {
  detectExplicitPlatform,
  EXPLICIT_CRM_RE,
  EXPLICIT_WEB_RE,
  parseFlexibleDateYmd,
  stripHtml,
} from './types.js';

const DOC_USER_AGENT = 'TenderScout-RFP-Agent/3.0';
const MAX_DOC_BYTES = 8 * 1024 * 1024; // 8 MB safety limit per document
const MAX_DOCS_PER_CANDIDATE = 2;
const DOC_TIMEOUT_MS = 6_000;
const CANDIDATE_DOC_BUDGET_MS = 9_000;

export interface EvidenceSection {
  label: string;
  text: string;
}

export interface EvidenceMatchResult {
  matchedKeywords: SearchKeyword[];
  evidenceSources: string[];
  matchedEvidence: string[];
  explicitSalesforce: boolean;
  explicitHubspot: boolean;
  explicitCrm: boolean;
  explicitWebDesign: boolean;
}

export interface DeepDocScanResult {
  docsScanned: number;
  docsDownloaded: Array<{ label: string; url: string; text: string }>;
  blockedOrLoginUrls: string[];
  note: string;
}

const STRONG_SF_PATTERNS = [
  /\bsalesforce\b/i,
  /\bmulesoft\b/i,
  /\bagentforce\b/i,
  /\bpardot\b/i,
  /\bsfdc\b/i,
  /\bforce\.com\b/i,
  /\bomnistudio\b/i,
  /\b(sales|service|marketing|experience|commerce|data|health|nonprofit)\s+cloud\b/i,
];

const STRONG_HS_PATTERNS = [
  /\bhubspot\b/i,
  /\bhub\s*spot\b/i,
  /\b(sales|marketing|service|operations|content)\s+hub\b/i,
];

const STRONG_CRM_PATTERNS = [
  EXPLICIT_CRM_RE,
  /\bcrm\b/i,
];

const STRONG_WEB_PATTERNS = [
  EXPLICIT_WEB_RE,
];

function isPrivateIpAddress(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] >= 224) return true;
    return false;
  }
  if (version === 6) {
    const low = ip.toLowerCase();
    return (
      low === '::1' ||
      low === '::' ||
      low.startsWith('fc') ||
      low.startsWith('fd') ||
      low.startsWith('fe80')
    );
  }
  return true;
}

export async function isSafePublicDocUrl(rawUrl: string): Promise<boolean> {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === 'metadata.google.internal'
    ) {
      return false;
    }
    // Skip known WAF-challenge endpoints that return HTTP 202 empty HTML to automated clients
    if (
      host === 'ted.europa.eu' &&
      /\/(pdf|pdfs|xml|html)(\/|$)/i.test(u.pathname)
    ) {
      return false;
    }
    // Skip social/login/app-only hosts unlikely to serve tender specs
    if (/(linkedin\.com|facebook\.com|twitter\.com|x\.com|youtube\.com|accounts\.google\.com)/i.test(host)) {
      return false;
    }
    if (net.isIP(host)) {
      return !isPrivateIpAddress(host);
    }
    const lookedUp = await dns.lookup(host, { all: true }).catch(() => []);
    if (lookedUp.length === 0) return false;
    return lookedUp.every((rec) => !isPrivateIpAddress(rec.address));
  } catch {
    return false;
  }
}

function isLoginOrChallengePage(text: string): boolean {
  if (text.length < 180) return true;
  const low = text.toLowerCase();
  return (
    /(please enable javascript|checking your browser|just a moment\.\.\.|access denied|captcha|cf-browser-verification|sign in to continue|connexion requise|identifiez-vous pour acc[eé]der)/i.test(
      low,
    ) && text.length < 2500
  );
}

function docLabelFromUrl(rawUrl: string, fallbackIdx: number): string {
  try {
    const u = new URL(rawUrl);
    const seg = u.pathname.split('/').filter(Boolean).pop() || '';
    const cleaned = decodeURIComponent(seg).replace(/[^a-zA-Z0-9._-]+/g, ' ').trim();
    if (cleaned.length >= 4 && cleaned.length <= 50) return cleaned;
    return `${u.hostname.replace(/^www\./, '')} doc ${fallbackIdx + 1}`;
  } catch {
    return `Document ${fallbackIdx + 1}`;
  }
}

function cleanExtractedText(raw: string, maxChars = 45_000): string {
  return raw
    .replace(/\u0000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

function htmlToPlainText(html: string): string {
  return stripHtml(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
      .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
      .replace(/<footer[\s\S]*?<\/footer>/gi, ' '),
  );
}

async function extractTextFromPdfBuffer(buffer: Buffer): Promise<string> {
  try {
    const res = await extractText(new Uint8Array(buffer), { mergePages: true });
    const text = Array.isArray(res.text) ? res.text.join('\n') : String(res.text || '');
    return cleanExtractedText(text, 60_000);
  } catch {
    return '';
  }
}

async function extractTextFromDocxBuffer(buffer: Buffer): Promise<string> {
  try {
    const zip = await JSZip.loadAsync(buffer);
    const xmlFiles = Object.keys(zip.files).filter((name) =>
      /^word\/(document|header\d+|footer\d+)\.xml$/i.test(name),
    );
    const parts: string[] = [];
    for (const f of xmlFiles.slice(0, 4)) {
      const content = await zip.files[f].async('string');
      parts.push(stripHtml(content));
    }
    return cleanExtractedText(parts.join(' '), 60_000);
  } catch {
    return '';
  }
}

async function extractTextFromZipBuffer(buffer: Buffer): Promise<string> {
  try {
    const zip = await JSZip.loadAsync(buffer);
    const entries = Object.values(zip.files)
      .filter((f) => !f.dir && /\.(pdf|docx|txt|xml|html|htm|md)$/i.test(f.name))
      .slice(0, 4);
    const parts: string[] = [];
    for (const entry of entries) {
      const entryBuf = await entry.async('nodebuffer');
      if (entryBuf.byteLength > MAX_DOC_BYTES) continue;
      if (/\.pdf$/i.test(entry.name)) {
        const txt = await extractTextFromPdfBuffer(entryBuf);
        if (txt) parts.push(`[${entry.name}] ${txt.slice(0, 20_000)}`);
      } else if (/\.docx$/i.test(entry.name)) {
        const txt = await extractTextFromDocxBuffer(entryBuf);
        if (txt) parts.push(`[${entry.name}] ${txt.slice(0, 20_000)}`);
      } else {
        const txt = htmlToPlainText(entryBuf.toString('utf-8'));
        if (txt) parts.push(`[${entry.name}] ${txt.slice(0, 20_000)}`);
      }
    }
    return cleanExtractedText(parts.join(' '), 60_000);
  } catch {
    return '';
  }
}

async function fetchDocWithRedirects(startUrl: string): Promise<{
  finalUrl: string;
  contentType: string;
  buffer: Buffer;
} | null> {
  let currentUrl = startUrl;
  for (let hop = 0; hop < 4; hop++) {
    const safe = await isSafePublicDocUrl(currentUrl);
    if (!safe) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DOC_TIMEOUT_MS);
    try {
      const resp = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': DOC_USER_AGENT,
          Accept: 'application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/zip,text/html,application/xml,text/plain,*/*;q=0.5',
        },
      });

      if ([301, 302, 303, 307, 308].includes(resp.status)) {
        const loc = resp.headers.get('location');
        if (!loc) return null;
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }

      if (!resp.ok || resp.status === 202) return null;

      const contentLen = Number(resp.headers.get('content-length') || '0');
      if (contentLen > MAX_DOC_BYTES) return null;

      const contentType = (resp.headers.get('content-type') || '').toLowerCase();
      const arrayBuf = await resp.arrayBuffer();
      if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > MAX_DOC_BYTES) return null;

      return {
        finalUrl: currentUrl,
        contentType,
        buffer: Buffer.from(arrayBuf),
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

export async function fetchAndExtractDocumentTexts(
  urls: string[],
  opts?: { maxDocs?: number },
): Promise<DeepDocScanResult> {
  const uniqueUrls = [...new Set(urls.filter((u) => /^https?:\/\//i.test(u)))];
  const maxDocs = opts?.maxDocs ?? MAX_DOCS_PER_CANDIDATE;
  const startedAt = Date.now();

  const docsDownloaded: Array<{ label: string; url: string; text: string }> = [];
  const blockedOrLoginUrls: string[] = [];

  for (const url of uniqueUrls.slice(0, maxDocs + 2)) {
    if (docsDownloaded.length >= maxDocs) break;
    if (Date.now() - startedAt > CANDIDATE_DOC_BUDGET_MS) break;

    const safe = await isSafePublicDocUrl(url);
    if (!safe) {
      blockedOrLoginUrls.push(url);
      continue;
    }

    const fetched = await fetchDocWithRedirects(url);
    if (!fetched) {
      blockedOrLoginUrls.push(url);
      continue;
    }

    const isPdf =
      fetched.contentType.includes('pdf') ||
      /\.pdf(\?|$)/i.test(fetched.finalUrl) ||
      fetched.buffer.subarray(0, 4).toString('ascii') === '%PDF';
    const isDocx =
      fetched.contentType.includes('wordprocessingml') ||
      /\.docx(\?|$)/i.test(fetched.finalUrl);
    const isZip =
      fetched.contentType.includes('zip') ||
      /\.zip(\?|$)/i.test(fetched.finalUrl);
    const isTextLike =
      fetched.contentType.includes('html') ||
      fetched.contentType.includes('xml') ||
      fetched.contentType.includes('text/') ||
      fetched.contentType.includes('json');

    let text = '';
    if (isPdf) {
      text = await extractTextFromPdfBuffer(fetched.buffer);
    } else if (isDocx) {
      text = await extractTextFromDocxBuffer(fetched.buffer);
    } else if (isZip) {
      text = await extractTextFromZipBuffer(fetched.buffer);
    } else if (isTextLike) {
      text = cleanExtractedText(htmlToPlainText(fetched.buffer.toString('utf-8')), 45_000);
    }

    if (!text || (!isPdf && !isDocx && !isZip && isLoginOrChallengePage(text))) {
      blockedOrLoginUrls.push(url);
      continue;
    }

    docsDownloaded.push({
      label: docLabelFromUrl(fetched.finalUrl, docsDownloaded.length),
      url: fetched.finalUrl,
      text,
    });
  }

  let note = 'No public attachment URLs listed — analyzed complete API notice, lots & specs.';
  if (docsDownloaded.length > 0 && blockedOrLoginUrls.length > 0) {
    note = `Scanned ${docsDownloaded.length} public doc(s); ${blockedOrLoginUrls.length} portal link(s) blocked/login-gated.`;
  } else if (docsDownloaded.length > 0) {
    note = `Scanned ${docsDownloaded.length} complete public tender document(s) + lots & specs.`;
  } else if (blockedOrLoginUrls.length > 0) {
    note = `${blockedOrLoginUrls.length} document link(s) require portal login or block bots (WAF) — analyzed complete API notice, lots & specs.`;
  }

  return {
    docsScanned: docsDownloaded.length,
    docsDownloaded,
    blockedOrLoginUrls,
    note,
  };
}

/**
 * Scan every text section (title, procedure desc, individual lot descriptions/criteria,
 * technical specs, downloaded PDFs/DOCX/ZIP/HTML) for explicit Salesforce & HubSpot mentions.
 */
export function findPlatformEvidenceSnippets(
  sections: EvidenceSection[],
  allowedKeywords: SearchKeyword[],
): EvidenceMatchResult {
  const evidenceSources: string[] = [];
  const matchedEvidence: string[] = [];
  let explicitSalesforce = false;
  let explicitHubspot = false;
  let explicitCrm = false;
  let explicitWebDesign = false;

  const checkSf = allowedKeywords.includes('Salesforce');
  const checkHs = allowedKeywords.includes('HubSpot');
  const checkCrm =
    allowedKeywords.includes('CRM implementation') || allowedKeywords.includes('CRM platform');
  const checkWeb =
    allowedKeywords.includes('website design') ||
    allowedKeywords.includes('website redesign') ||
    allowedKeywords.includes('website development') ||
    allowedKeywords.includes('web design services');

  const seenSnippets = new Set<string>();

  for (const sec of sections) {
    const clean = (sec.text || '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;

    const detected = detectExplicitPlatform(sec.label, clean);
    const hasSfRaw = checkSf && detected.salesforce;
    const hasHsRaw = checkHs && detected.hubspot;
    const hasCrmRaw = checkCrm && detected.crmPlatform;
    const hasWebRaw = checkWeb && detected.webDesign;

    if (!hasSfRaw && !hasHsRaw && !hasCrmRaw && !hasWebRaw) continue;

    if (hasSfRaw) explicitSalesforce = true;
    if (hasHsRaw) explicitHubspot = true;
    if (hasCrmRaw) explicitCrm = true;
    if (hasWebRaw) explicitWebDesign = true;

    if (!evidenceSources.includes(sec.label)) {
      evidenceSources.push(sec.label);
    }

    const patternsToScan: RegExp[] = [];
    if (hasSfRaw) patternsToScan.push(...STRONG_SF_PATTERNS);
    if (hasHsRaw) patternsToScan.push(...STRONG_HS_PATTERNS);
    if (hasCrmRaw) patternsToScan.push(...STRONG_CRM_PATTERNS);
    if (hasWebRaw) patternsToScan.push(...STRONG_WEB_PATTERNS);

    let capturedForSection = 0;
    for (const pat of patternsToScan) {
      if (capturedForSection >= 2 || matchedEvidence.length >= 6) break;
      const m = pat.exec(clean);
      if (!m || m.index == null) continue;
      const start = Math.max(0, m.index - 85);
      const end = Math.min(clean.length, m.index + m[0].length + 140);
      const snippet = clean.slice(start, end).trim();
      const normKey = snippet.toLowerCase().slice(0, 70);
      if (seenSnippets.has(normKey)) continue;
      seenSnippets.add(normKey);
      const prefix = start > 0 ? '…' : '';
      const suffix = end < clean.length ? '…' : '';
      matchedEvidence.push(`[${sec.label}] "${prefix}${snippet}${suffix}"`);
      capturedForSection += 1;
    }
  }

  const matchedKeywords: SearchKeyword[] = [];
  if (explicitSalesforce) matchedKeywords.push('Salesforce');
  if (explicitHubspot) matchedKeywords.push('HubSpot');
  if (explicitCrm) {
    if (allowedKeywords.includes('CRM implementation')) matchedKeywords.push('CRM implementation');
    if (allowedKeywords.includes('CRM platform')) matchedKeywords.push('CRM platform');
  }
  if (explicitWebDesign) {
    if (allowedKeywords.includes('website design')) matchedKeywords.push('website design');
    if (allowedKeywords.includes('website redesign')) matchedKeywords.push('website redesign');
    if (allowedKeywords.includes('website development')) matchedKeywords.push('website development');
    if (allowedKeywords.includes('web design services')) matchedKeywords.push('web design services');
  }

  return {
    matchedKeywords,
    evidenceSources,
    matchedEvidence,
    explicitSalesforce,
    explicitHubspot,
    explicitCrm,
    explicitWebDesign,
  };
}

// =========================================================================
// BOAMP France full structured JSON specs & multi-lot parser
// =========================================================================
export interface BoampParsedSpecs {
  fullText: string;
  lots: TenderLotInfo[];
  docUrls: string[];
}

function collectStringsRecursive(obj: unknown, out: string[], depth = 0): void {
  if (depth > 9 || obj == null) return;
  if (typeof obj === 'string') {
    const cleaned = stripHtml(obj);
    if (cleaned.length >= 3) out.push(cleaned);
    return;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) collectStringsRecursive(item, out, depth + 1);
    return;
  }
  if (typeof obj === 'object') {
    for (const val of Object.values(obj as Record<string, unknown>)) {
      collectStringsRecursive(val, out, depth + 1);
    }
  }
}

function extractUrlsRecursive(obj: unknown, out: Set<string>, depth = 0): void {
  if (depth > 9 || obj == null) return;
  if (typeof obj === 'string') {
    const matches = obj.match(/https?:\/\/[^\s"',;<>)]+/gi) || [];
    for (const u of matches) {
      if (!/boamp\.fr\/pages\/avis/i.test(u)) {
        out.add(u.replace(/[.,;)]+$/, ''));
      }
    }
    return;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) extractUrlsRecursive(item, out, depth + 1);
    return;
  }
  if (typeof obj === 'object') {
    for (const val of Object.values(obj as Record<string, unknown>)) {
      extractUrlsRecursive(val, out, depth + 1);
    }
  }
}

function extractBoampLotsRecursive(
  obj: unknown,
  defaultDeadline: string,
  today: string,
  lots: TenderLotInfo[],
  depth = 0,
): void {
  if (depth > 7 || obj == null || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (const item of obj) extractBoampLotsRecursive(item, defaultDeadline, today, lots, depth + 1);
    return;
  }
  const rec = obj as Record<string, unknown>;
  for (const [k, v] of Object.entries(rec)) {
    const kl = k.toLowerCase();
    if (
      (kl === 'lot' || kl === 'lots' || kl === 'descriptionslots' || kl === 'descriptiflot' || kl === 'desc_lot') &&
      v != null
    ) {
      const lotArr = Array.isArray(v) ? v : [v];
      for (let i = 0; i < lotArr.length; i++) {
        const lotObj = lotArr[i];
        if (!lotObj || typeof lotObj !== 'object') continue;
        const lRec = lotObj as Record<string, unknown>;
        const lotId = stripHtml(
          String(
            lRec.numLot || lRec.numeroLot || lRec.identifiant || lRec.id || lRec.NUM_LOT || `LOT-${lots.length + 1}`,
          ),
        );
        const lotTitle = stripHtml(
          String(lRec.intitule || lRec.titre || lRec.objet || lRec.INTITULE || ''),
        );
        const lotStrings: string[] = [];
        collectStringsRecursive(lotObj, lotStrings, 0);
        const lotDesc = lotStrings.join(' ').slice(0, 6000);
        const lotDeadline =
          parseFlexibleDateYmd(lRec.dateLimiteReponse || lRec.dateLimite || lRec.deadline) ||
          defaultDeadline;
        const lotDocSet = new Set<string>();
        extractUrlsRecursive(lotObj, lotDocSet, 0);
        const isClosed = Boolean(lotDeadline && lotDeadline < today);
        if (lotDesc.length >= 12) {
          lots.push({
            lotId,
            title: lotTitle || `Lot ${lotId}`,
            description: lotDesc,
            criteria: '',
            deadline: lotDeadline,
            isClosed,
            docUrls: [...lotDocSet].slice(0, 4),
          });
        }
      }
    } else if (typeof v === 'object') {
      extractBoampLotsRecursive(v, defaultDeadline, today, lots, depth + 1);
    }
  }
}

export function parseBoampStructuredSpecs(
  rawDonnees: unknown,
  defaultDeadline: string,
  today: string,
): BoampParsedSpecs {
  if (!rawDonnees) return { fullText: '', lots: [], docUrls: [] };

  let parsed: unknown = rawDonnees;
  if (typeof rawDonnees === 'string') {
    const trimmed = rawDonnees.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        const urls = (trimmed.match(/https?:\/\/[^\s"',;<>)]+/gi) || []).filter(
          (u) => !/boamp\.fr\/pages\/avis/i.test(u),
        );
        return {
          fullText: stripHtml(trimmed).slice(0, 40_000),
          lots: [],
          docUrls: [...new Set(urls)].slice(0, 6),
        };
      }
    } else {
      const urls = (trimmed.match(/https?:\/\/[^\s"',;<>)]+/gi) || []).filter(
        (u) => !/boamp\.fr\/pages\/avis/i.test(u),
      );
      return {
        fullText: stripHtml(trimmed).slice(0, 40_000),
        lots: [],
        docUrls: [...new Set(urls)].slice(0, 6),
      };
    }
  }

  const allStrings: string[] = [];
  collectStringsRecursive(parsed, allStrings, 0);
  const urlSet = new Set<string>();
  extractUrlsRecursive(parsed, urlSet, 0);
  const lots: TenderLotInfo[] = [];
  extractBoampLotsRecursive(parsed, defaultDeadline, today, lots, 0);

  return {
    fullText: allStrings.join(' ').slice(0, 40_000),
    lots,
    docUrls: [...urlSet].slice(0, 8),
  };
}

// =========================================================================
// TED EU v3 multi-lot & technical specification parser
// =========================================================================
function flattenTedValueToArray(val: unknown): string[] {
  if (val == null) return [];
  if (typeof val === 'string') return [stripHtml(val)];
  if (Array.isArray(val)) return val.flatMap((v) => flattenTedValueToArray(v));
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    // Prefer English first, otherwise take first non-empty language array
    if (obj.eng) return flattenTedValueToArray(obj.eng);
    if (obj.ENG) return flattenTedValueToArray(obj.ENG);
    for (const v of Object.values(obj)) {
      const arr = flattenTedValueToArray(v);
      if (arr.length > 0) return arr;
    }
  }
  return [stripHtml(String(val))];
}

function flattenTedAllLanguagesToArray(val: unknown): string[] {
  if (val == null) return [];
  if (typeof val === 'string') return [stripHtml(val)];
  if (Array.isArray(val)) return val.flatMap((v) => flattenTedAllLanguagesToArray(v));
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    const langArrays: string[][] = [];
    for (const [k, v] of Object.entries(obj)) {
      const arr = flattenTedValueToArray(v);
      if (arr.length > 0) {
        if (k.toLowerCase() === 'eng') langArrays.unshift(arr);
        else langArrays.push(arr);
      }
    }
    if (langArrays.length === 0) return [];
    const maxLen = Math.max(...langArrays.map((a) => a.length));
    const merged: string[] = [];
    for (let i = 0; i < maxLen; i++) {
      const parts = langArrays.map((a) => a[i] || '').filter(Boolean);
      merged.push([...new Set(parts)].join(' | '));
    }
    return merged;
  }
  return [stripHtml(String(val))];
}

export function parseTedNoticeLots(
  notice: Record<string, unknown>,
  today: string,
): { lots: TenderLotInfo[]; awardedLotIds: Set<string>; procUrls: string[] } {
  const lotIds = flattenTedValueToArray(notice['identifier-lot']);
  const internalIds = flattenTedValueToArray(notice['internal-identifier-lot']);
  const lotTitles = flattenTedAllLanguagesToArray(notice['title-lot']);
  const lotDescs = flattenTedAllLanguagesToArray(notice['description-lot']);
  const lotSelectionCrit = flattenTedAllLanguagesToArray(notice['selection-criterion-description-lot']);
  const lotAwardCrit = flattenTedAllLanguagesToArray(notice['award-criterion-description-lot']);
  const lotConditions = flattenTedAllLanguagesToArray(notice['contract-conditions-description-lot']);
  const lotOptions = flattenTedAllLanguagesToArray(notice['option-description-lot']);
  const lotRenewals = flattenTedAllLanguagesToArray(notice['renewal-description-lot']);
  const lotTenderDeadlines = flattenTedValueToArray(notice['deadline-receipt-tender-date-lot']);
  const lotRequestDeadlines = flattenTedValueToArray(notice['deadline-receipt-request-date-lot']);
  const lotGenericDeadlines = flattenTedValueToArray(notice['deadline-date-lot']);
  const lotDocUrls = flattenTedValueToArray(notice['document-url-lot']);
  const lotSubUrls = flattenTedValueToArray(notice['submission-url-lot']);
  const awardedLotIds = new Set(
    flattenTedValueToArray(notice['result-lot-identifier']).map((s) => s.toLowerCase()),
  );
  const procUrls = [
    ...flattenTedValueToArray(notice['document-url-part']),
    ...lotDocUrls,
    ...lotSubUrls,
  ].filter((u) => /^https?:\/\//i.test(u));

  const lotCount = Math.max(lotIds.length, lotTitles.length, lotDescs.length);
  const lots: TenderLotInfo[] = [];

  for (let i = 0; i < lotCount; i++) {
    const rawId = lotIds[i] || `LOT-${String(i + 1).padStart(4, '0')}`;
    const internalId = internalIds[i] || '';
    const displayId = internalId ? `${rawId} (${internalId})` : rawId;
    const title = lotTitles[i] || '';
    const description = lotDescs[i] || '';
    const criteria = [
      lotSelectionCrit[i] || '',
      lotAwardCrit[i] || '',
      lotConditions[i] || '',
      lotOptions[i] || '',
      lotRenewals[i] || '',
    ]
      .filter(Boolean)
      .join(' | ');

    const dlRaw =
      lotTenderDeadlines[i] ||
      lotRequestDeadlines[i] ||
      lotGenericDeadlines[i] ||
      (lotTenderDeadlines.length === 1 ? lotTenderDeadlines[0] : '') ||
      (lotRequestDeadlines.length === 1 ? lotRequestDeadlines[0] : '') ||
      '';
    const deadline = parseFlexibleDateYmd(dlRaw);
    const isAwarded = awardedLotIds.has(rawId.toLowerCase());
    const isClosed = isAwarded || Boolean(deadline && deadline < today);

    const docUrls = [lotDocUrls[i], lotSubUrls[i]].filter(
      (u): u is string => Boolean(u && /^https?:\/\//i.test(u)),
    );

    if (title || description || criteria || deadline) {
      lots.push({
        lotId: displayId,
        title: title || `Lot ${rawId}`,
        description,
        criteria,
        deadline,
        isClosed,
        docUrls: [...new Set(docUrls)],
      });
    }
  }

  return { lots, awardedLotIds, procUrls: [...new Set(procUrls)].slice(0, 8) };
}
