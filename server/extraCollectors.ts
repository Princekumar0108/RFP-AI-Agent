import { GoogleGenAI } from '@google/genai';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ApiSourceStatus,
  FetchKeywordMode,
  FetchWindowMode,
  RawCandidate,
  SearchKeyword,
} from './types.js';
import {
  detectKeywordsInText,
  formatDateYmd,
  isAwardOrClosedTender,
  parseFlexibleDateYmd,
  stripHtml,
} from './types.js';

const CANADABUYS_OPEN_CSV_URL =
  'https://canadabuys.canada.ca/opendata/pub/openTenderNotice-ouvertAvisAppelOffres.csv';
const SAM_GOV_URL = 'https://api.sam.gov/opportunities/v2/search';
const SAM_PUBLIC_SEARCH_URL = 'https://sam.gov/api/prod/sgs/v1/search/';
const SERP_API_URL = 'https://serpapi.com/search.json';
const GEMINI_SEARCH_MODEL = 'gemini-helium';

function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let inQ = false;
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQ) {
      if (ch === '"' && clean[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        inQ = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQ = true;
    } else if (ch === ',') {
      row.push(cur);
      cur = '';
    } else if (ch === '\n') {
      row.push(cur);
      rows.push(row);
      row = [];
      cur = '';
    } else if (ch !== '\r') {
      cur += ch;
    }
  }
  if (cur || row.length > 0) {
    row.push(cur);
    rows.push(row);
  }
  return rows;
}

function formatMmDdYyyy(date: Date): string {
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const yyyy = date.getUTCFullYear();
  return `${mm}/${dd}/${yyyy}`;
}

function extractUrlsFromText(raw: string): string[] {
  if (!raw) return [];
  const matches = raw.match(/https?:\/\/[^\s"',;<>)]+/gi) || [];
  const unique = new Set<string>();
  for (const m of matches) {
    const cleaned = m.replace(/[.)\]]+$/, '');
    if (cleaned.startsWith('https://') || cleaned.startsWith('http://')) {
      unique.add(cleaned);
    }
  }
  return [...unique].slice(0, 8);
}

function buildSearchTermsForMode(keywordMode: FetchKeywordMode): string[] {
  if (keywordMode === 'salesforce') {
    return ['Salesforce', 'MuleSoft', 'Agentforce'];
  }
  if (keywordMode === 'hubspot') {
    return ['HubSpot'];
  }
  return [
    'Salesforce',
    'HubSpot',
    'CRM implementation',
    'CRM platform',
    'website design',
    'website redesign',
    'website development',
    'web design services',
    'CRM',
  ];
}

function getRealApiKey(envName: string): string {
  const val = (process.env[envName] || '').trim();
  if (!val || val.length < 10 || /^(your_|replace_|placeholder|undefined|null)/i.test(val)) {
    return '';
  }
  return val;
}

// CanadaBuys Federal Open Tenders CSV (Free, Zero Key, 100% English + attachment links & eligibility fields)
export async function collectCanadaBuys(
  keywords: SearchKeyword[],
  windowMode: FetchWindowMode,
): Promise<{ status: ApiSourceStatus; items: RawCandidate[] }> {
  const now = new Date();
  const checkedAt = now.toISOString();
  const today = formatDateYmd(now);
  const days = windowMode === '90d' ? 90 : 180;
  const fromDate = formatDateYmd(new Date(now.getTime() - days * 86400 * 1000));
  let httpStatus = 200;
  let scanned = 0;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    let csvText = '';
    try {
      const resp = await fetch(CANADABUYS_OPEN_CSV_URL, {
        signal: controller.signal,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'text/csv,text/plain,*/*',
        },
      });
      httpStatus = resp.status;
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      csvText = await resp.text();
    } finally {
      clearTimeout(timer);
    }

    const rows = parseCsvRows(csvText);
    if (rows.length < 2) {
      return {
        status: {
          id: 'canadabuys',
          name: 'CanadaBuys Open Tenders',
          region: 'Canada (Federal · English)',
          status: 'working',
          httpStatus,
          matchedCount: 0,
          scannedCount: 0,
          lastCheckedAt: checkedAt,
          error: null,
        },
        items: [],
      };
    }

    const hdr = rows[0].map((h) => h.toLowerCase());
    const idx = (part: string) => hdr.findIndex((h) => h.includes(part));
    const iTitle = idx('title-titre-eng');
    const iRef = idx('referencenumber');
    const iPub = idx('publicationdate');
    const iClose = idx('tenderclosingdate');
    const iStatus = idx('tenderstatus-appeloffresstatut-eng');
    const iOrg = idx('contractingentityname-nomentit');
    const iUrl = idx('noticeurl-urlavis-eng');
    const iDesc = idx('tenderdescription-descriptionappeloffres-eng');
    const iCat = idx('gsindescription-nibsdescription-eng');
    const iAttach = idx('attachment-piecesjointes-eng');
    const iMethod = idx('procurementmethod-methodeapprovisionnement-eng');
    const iCriteria = idx('selectioncriteria-criteresselection-eng');
    const iLimited = idx('limitedtenderingreason-raisonappeloffreslimite-eng');
    const iTrade = idx('tradeagreements-accordscommerciaux-eng');

    const byId = new Map<string, RawCandidate>();
    scanned = rows.length - 1;

    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      const ref = String(row[iRef] || '').trim();
      if (!ref) continue;

      const statusText = String(row[iStatus] || '').trim().toLowerCase();
      if (statusText && statusText !== 'open') continue;

      const publishedDate = parseFlexibleDateYmd(row[iPub]);
      const deadline = parseFlexibleDateYmd(row[iClose]);
      if (windowMode === 'open') {
        if (!deadline || deadline < today) continue;
      } else if (publishedDate && publishedDate < fromDate) {
        continue;
      }

      const title = stripHtml(String(row[iTitle] || ''));
      const desc = stripHtml(String(row[iDesc] || ''));
      const cat = stripHtml(String(row[iCat] || ''));
      if (!title || isAwardOrClosedTender(title, `${desc} ${cat}`, statusText, deadline, today)) continue;

      const matched = detectKeywordsInText(title, `${desc} ${cat}`, keywords);
      if (matched.length === 0) continue;

      const rawUrl = String(row[iUrl] || '').trim();
      const noticeUrl = rawUrl.startsWith('https://canadabuys.canada.ca/')
        ? rawUrl
        : `https://canadabuys.canada.ca/en/tender-opportunities/tender-notice/${encodeURIComponent(ref)}`;
      const buyer = stripHtml(String(row[iOrg] || 'Government of Canada'));
      const id = `CB-${ref}`;

      const eligibilityNotes = [
        iMethod >= 0 && row[iMethod] ? `Method: ${stripHtml(String(row[iMethod]))}` : '',
        iCriteria >= 0 && row[iCriteria] ? `Criteria: ${stripHtml(String(row[iCriteria]))}` : '',
        iLimited >= 0 && row[iLimited] ? `Limited reason: ${stripHtml(String(row[iLimited]))}` : '',
        iTrade >= 0 && row[iTrade] ? `Trade agreements: ${stripHtml(String(row[iTrade]))}` : '',
      ]
        .filter(Boolean)
        .join(' | ');

      const documentUrls = iAttach >= 0 ? extractUrlsFromText(String(row[iAttach] || '')) : [];

      byId.set(id, {
        id,
        source: 'CanadaBuys Open Tenders',
        url: noticeUrl,
        documentUrls,
        portalVerified: true,
        publishedDate,
        deadline,
        issuingOrganisation: `${buyer} (CAN)`,
        issuerType: 'Canadian Federal Contracting Authority',
        title,
        descProc: desc.slice(0, 4500),
        descLot: cat,
        eligibilityNotes,
        noticeType: 'open-tender',
        matchedKeywords: matched,
      });
    }

    const items = [...byId.values()];
    return {
      status: {
        id: 'canadabuys',
        name: 'CanadaBuys Open Tenders',
        region: 'Canada (Federal · English)',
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
        id: 'canadabuys',
        name: 'CanadaBuys Open Tenders',
        region: 'Canada (Federal · English)',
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

// SAM.gov Public Keyless Search fallback (official sam.gov UI search API, requires Accept: application/hal+json)
async function collectSamGovPublic(
  keywords: SearchKeyword[],
  keywordMode: FetchKeywordMode,
  windowMode: FetchWindowMode,
): Promise<{ status: ApiSourceStatus; items: RawCandidate[] }> {
  const checkedAt = new Date().toISOString();
  const today = formatDateYmd(new Date());
  const searchTerms = buildSearchTermsForMode(keywordMode).map((t) => t.toLowerCase());
  const byId = new Map<string, RawCandidate>();
  let httpStatus = 200;
  let scanned = 0;

  try {
    for (const term of searchTerms) {
      const qs = new URLSearchParams({
        index: 'opp',
        page: '0',
        sort: '-modifiedDate',
        size: '25',
        q: term,
        mode: 'search',
        is_active: 'true',
      });
      const resp = await fetch(`${SAM_PUBLIC_SEARCH_URL}?${qs.toString()}`, {
        signal: AbortSignal.timeout(15000),
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'application/hal+json',
        },
      });
      httpStatus = resp.status;
      if (!resp.ok) throw new Error(`SAM.gov public search HTTP ${resp.status}`);
      const json = (await resp.json()) as {
        _embedded?: { results?: Array<Record<string, unknown>> };
      };
      const results = Array.isArray(json._embedded?.results) ? json._embedded!.results! : [];
      scanned += results.length;

      for (const opp of results) {
        const nid = String(opp._id || '').trim();
        if (!nid) continue;
        if (opp.isActive === false || opp.isCanceled === true) continue;

        const deadline = parseFlexibleDateYmd(opp.responseDate || opp.responseDateActual);
        if (windowMode === 'open' && (!deadline || deadline < today)) continue;

        const title = stripHtml(String(opp.title || ''));
        const descs = Array.isArray(opp.descriptions) ? opp.descriptions : [];
        const fullDesc = descs
          .map((d) =>
            d && typeof d === 'object' ? stripHtml(String((d as Record<string, unknown>).content || '')) : '',
          )
          .filter(Boolean)
          .join('\n');
        const typeObj =
          opp.type && typeof opp.type === 'object' ? (opp.type as Record<string, unknown>) : null;
        const typeVal = stripHtml(String(typeObj?.value || 'solicitation'));
        const naicsArr = Array.isArray(opp.naics) ? opp.naics : [];
        const naicsText = naicsArr
          .map((n) =>
            n && typeof n === 'object'
              ? `${String((n as Record<string, unknown>).code || '')} ${String((n as Record<string, unknown>).value || '')}`.trim()
              : '',
          )
          .filter(Boolean)
          .join(', ');
        const orgArr = Array.isArray(opp.organizationHierarchy) ? opp.organizationHierarchy : [];
        const orgName =
          orgArr
            .map((o) => (o && typeof o === 'object' ? stripHtml(String((o as Record<string, unknown>).name || '')) : ''))
            .filter(Boolean)
            .slice(0, 2)
            .join(' · ') || 'US Federal Agency';

        const combinedDesc = [
          `Type: ${typeVal}.`,
          opp.solicitationNumber ? `Solicitation: ${stripHtml(String(opp.solicitationNumber))}.` : '',
          naicsText ? `NAICS: ${naicsText}.` : '',
          fullDesc,
        ]
          .filter(Boolean)
          .join(' ');

        if (isAwardOrClosedTender(title, combinedDesc, typeVal, deadline, today)) continue;

        const matched = detectKeywordsInText(title, combinedDesc, keywords);
        if (!title || matched.length === 0) continue;

        const id = `SAM-${nid}`;
        byId.set(id, {
          id,
          source: 'SAM.gov US Federal API',
          url: `https://sam.gov/opp/${encodeURIComponent(nid)}/view`,
          documentUrls: [],
          portalVerified: true,
          publishedDate: parseFlexibleDateYmd(opp.publishDate || opp.modifiedDate),
          deadline,
          issuingOrganisation: `${orgName} (USA)`,
          issuerType: 'US Federal Government Agency',
          title,
          descProc: combinedDesc.slice(0, 9000),
          descLot: '',
          eligibilityNotes: typeVal,
          noticeType: typeVal,
          matchedKeywords: matched,
        });
      }
    }

    const items = [...byId.values()];
    return {
      status: {
        id: 'sam-gov',
        name: 'SAM.gov US Federal API',
        region: 'United States (Federal · Public Live)',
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
        id: 'sam-gov',
        name: 'SAM.gov US Federal API',
        region: 'United States (Federal · Public Live)',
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

// SAM.gov US Federal Opportunities API (uses official API key if set, otherwise live public search API)
export async function collectSamGov(
  keywords: SearchKeyword[],
  keywordMode: FetchKeywordMode,
  windowMode: FetchWindowMode,
): Promise<{ status: ApiSourceStatus; items: RawCandidate[] }> {
  const checkedAt = new Date().toISOString();
  const apiKey = getRealApiKey('SAM_GOV_API_KEY');
  if (!apiKey) {
    return collectSamGovPublic(keywords, keywordMode, windowMode);
  }

  const now = new Date();
  const today = formatDateYmd(now);
  const daysBack = windowMode === 'open' ? 45 : windowMode === '90d' ? 90 : 180;
  const postedFrom = formatMmDdYyyy(new Date(now.getTime() - daysBack * 86400 * 1000));
  const postedTo = formatMmDdYyyy(now);
  const searchTerms = buildSearchTermsForMode(keywordMode);
  const byId = new Map<string, RawCandidate>();
  let httpStatus = 200;
  let scanned = 0;

  try {
    for (const term of searchTerms) {
      const qs = new URLSearchParams({
        api_key: apiKey,
        postedFrom,
        postedTo,
        title: term,
        ptype: 'o,k,r',
        limit: '50',
      });
      const resp = await fetch(`${SAM_GOV_URL}?${qs.toString()}`, {
        signal: AbortSignal.timeout(15000),
        headers: { Accept: 'application/json' },
      });
      httpStatus = resp.status;
      if (resp.status === 401 || resp.status === 403) {
        return {
          status: {
            id: 'sam-gov',
            name: 'SAM.gov US Federal API',
            region: 'United States (Federal · English)',
            status: 'needs-key',
            httpStatus: resp.status,
            matchedCount: 0,
            scannedCount: 0,
            lastCheckedAt: checkedAt,
            error: `SAM.gov API key invalid/unauthorized (HTTP ${resp.status}). Update SAM_GOV_API_KEY in .env.`,
            requiresKeyEnv: 'SAM_GOV_API_KEY',
          },
          items: [],
        };
      }
      if (!resp.ok) throw new Error(`SAM.gov HTTP ${resp.status}`);
      const json = (await resp.json()) as {
        opportunitiesData?: Array<Record<string, unknown>>;
      };
      const opps = Array.isArray(json.opportunitiesData) ? json.opportunitiesData : [];
      scanned += opps.length;

      for (const opp of opps) {
        const nid = String(opp.noticeId || '').trim();
        if (!nid) continue;
        const deadline = parseFlexibleDateYmd(opp.responseDeadLine);
        if (windowMode === 'open' && (!deadline || deadline < today)) continue;

        const title = stripHtml(String(opp.title || ''));
        const desc = stripHtml(
          `Type: ${opp.type || ''}. Set-aside: ${opp.typeOfSetAsideDescription || ''}. NAICS: ${opp.naicsCode || ''}. ${opp.description || ''}`,
        );
        if (isAwardOrClosedTender(title, desc, String(opp.type || ''), deadline, today)) continue;
        const matched = detectKeywordsInText(title, desc, keywords);
        if (matched.length === 0) continue;

        const id = `SAM-${nid}`;
        const rawLink = String(opp.uiLink || '').trim();
        const url = rawLink.startsWith('https://sam.gov/')
          ? rawLink
          : `https://sam.gov/opp/${encodeURIComponent(nid)}/view`;
        const resourceLinks = Array.isArray(opp.resourceLinks)
          ? opp.resourceLinks
              .map((l) => String(l || '').trim())
              .filter((l) => l.startsWith('https://') || l.startsWith('http://'))
              .slice(0, 8)
          : [];

        byId.set(id, {
          id,
          source: 'SAM.gov US Federal API',
          url,
          documentUrls: resourceLinks,
          portalVerified: true,
          publishedDate: parseFlexibleDateYmd(opp.postedDate),
          deadline,
          issuingOrganisation: `${stripHtml(String(opp.fullParentPathName || 'US Federal Agency'))} (USA)`,
          issuerType: 'US Federal Government Agency',
          title,
          descProc: desc.slice(0, 4500),
          descLot: String(opp.typeOfSetAsideDescription || ''),
          eligibilityNotes: String(opp.typeOfSetAsideDescription || ''),
          noticeType: stripHtml(String(opp.type || 'solicitation')),
          matchedKeywords: matched,
        });
      }
    }

    const items = [...byId.values()];
    return {
      status: {
        id: 'sam-gov',
        name: 'SAM.gov US Federal API',
        region: 'United States (Federal · English)',
        status: 'working',
        httpStatus,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: null,
        requiresKeyEnv: 'SAM_GOV_API_KEY',
      },
      items,
    };
  } catch (err) {
    return {
      status: {
        id: 'sam-gov',
        name: 'SAM.gov US Federal API',
        region: 'United States (Federal · English)',
        status: 'error',
        httpStatus: null,
        matchedCount: 0,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: err instanceof Error ? err.message : String(err),
        requiresKeyEnv: 'SAM_GOV_API_KEY',
      },
      items: [],
    };
  }
}

const NON_TENDER_HOST_RE =
  /(^|\.)(youtube\.com|youtu\.be|tiktok\.com|pinterest\.com|linkedin\.com|facebook\.com|instagram\.com|x\.com|twitter\.com|reddit\.com|wikipedia\.org|medium\.com|trailhead\.salesforce\.com|help\.salesforce\.com|developer\.salesforce\.com|salesforce\.com|knowledge\.hubspot\.com|community\.hubspot\.com|hubspot\.com|g2\.com|capterra\.com|glassdoor\.com|indeed\.com|upwork\.com|fiverr\.com|clutch\.co|gartner\.com|kpmg\.com|accenture\.com|deloitte\.com|pwc\.com|ey\.com|capgemini\.com|infosys\.com|tcs\.com|wipro\.com|cognizant\.com)$/i;

function isLikelyTenderSearchUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (NON_TENDER_HOST_RE.test(host)) return false;
    if (/\/(partnerships|alliances|case-studies)\//i.test(parsed.pathname)) return false;
    return true;
  } catch {
    return false;
  }
}

function inferPortalRegion(hostname: string): { source: string; country: string } {
  const h = hostname.toLowerCase();
  if (h.includes('gem.gov.in') || h.includes('eprocure.gov.in') || h.endsWith('.gov.in') || h.endsWith('.nic.in')) {
    return { source: 'Global Search · India Portals (GeM / CPPP)', country: 'India' };
  }
  if (h.includes('dubai.gov.ae') || h.endsWith('.gov.ae')) {
    return { source: 'Global Search · UAE Portals', country: 'UAE' };
  }
  if (h.includes('ungm.org') || h.includes('un.org') || h.includes('undp.org')) {
    return { source: 'Global Search · UNGM (United Nations)', country: 'United Nations' };
  }
  if (h.includes('sam.gov')) {
    return { source: 'Global Search · US Federal (SAM.gov)', country: 'United States' };
  }
  if (h.includes('ted.europa.eu')) {
    return { source: 'Global Search · TED EU', country: 'European Union' };
  }
  if (h.includes('tenders.gov.au') || h.endsWith('.gov.au')) {
    return { source: 'Global Search · Australia', country: 'Australia' };
  }
  return { source: 'Global & Portal Search (Google Grounding)', country: 'Global' };
}

// Live Google Search Grounding fallback via Gemini (uses server-side GEMINI_API_KEY, no SERPAPI_KEY needed)
async function collectGoogleGroundedSearch(
  keywords: SearchKeyword[],
  keywordMode: FetchKeywordMode,
): Promise<{ status: ApiSourceStatus; items: RawCandidate[] }> {
  const checkedAt = new Date().toISOString();
  const geminiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!geminiKey) {
    return {
      status: {
        id: 'serp-search',
        name: 'SerpAPI Global & India/UAE Portals',
        region: 'Global + India (GeM) + UAE + UN',
        status: 'needs-key',
        httpStatus: null,
        matchedCount: 0,
        scannedCount: 0,
        lastCheckedAt: checkedAt,
        error: 'Set SERPAPI_KEY or GEMINI_API_KEY in environment to enable Global/India/UAE web search.',
        requiresKeyEnv: 'SERPAPI_KEY',
      },
      items: [],
    };
  }

  const ai = new GoogleGenAI({
    apiKey: geminiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });

  const today = formatDateYmd(new Date());
  const prompts: Array<{ label: string; platform: string; prompt: string }> = [];
  if (keywordMode === 'both' || keywordMode === 'all' || keywordMode === 'salesforce') {
    prompts.push({
      label: 'Salesforce',
      platform: 'Salesforce',
      prompt: `Search the web for currently OPEN public tenders and RFPs (submission deadline on or after ${today}) explicitly requesting Salesforce services (implementation, customization, development, administration, integration, APIs, migration, maintenance/TMA, support, automation, or AI). Prioritize official portals including India (gem.gov.in, eprocure.gov.in), UAE (esupply.dubai.gov.ae), UNGM (ungm.org), Australia, UK, US, EU, and open non-profit/enterprise RFP pages. Return ONLY genuine open RFP/tender pages, no contract awards or blog templates.`,
    });
  }
  if (keywordMode === 'both' || keywordMode === 'all' || keywordMode === 'hubspot') {
    prompts.push({
      label: 'HubSpot',
      platform: 'HubSpot',
      prompt: `Search the web for currently OPEN public tenders and RFPs (submission deadline on or after ${today}) explicitly requesting HubSpot services (implementation, onboarding, CRM development, customization, integrations, APIs, migration, workflows, automation, maintenance, support, or AI). Prioritize official portals including India (gem.gov.in, eprocure.gov.in), UAE (esupply.dubai.gov.ae), UNGM (ungm.org), Australia, UK, US, EU, and open non-profit/enterprise RFP pages. Return ONLY genuine open RFP/tender pages, no contract awards or blog templates.`,
    });
  }
  if (keywordMode === 'both' || keywordMode === 'all') {
    prompts.push(
      {
        label: 'CRM implementation',
        platform: 'CRM implementation',
        prompt: `Search the web for currently OPEN public tenders and RFPs (submission deadline on or after ${today}) explicitly requesting "CRM implementation" or "CRM platform" deployment/integration/migration. Ignore generic "digital transformation" strategy tenders and ignore contract awards.`,
      },
      {
        label: 'website redesign',
        platform: 'website redesign',
        prompt: `Search the web for currently OPEN RFPs and tenders (submission deadline on or after ${today}) explicitly requesting "website design", "website redesign", "website development", or "web design services" from municipalities, nonprofits, universities, UN agencies, or governments. Ignore contract awards and blog templates.`,
      },
    );
  }

  const byUrl = new Map<string, RawCandidate>();
  let scanned = 0;

  try {
    for (const p of prompts) {
      const interaction = await ai.interactions.create({
        model: GEMINI_SEARCH_MODEL,
        input: p.prompt,
        tools: [{ type: 'google_search' }],
        store: false,
      });

      const responseText = (interaction.output_text || '').trim();
      const citedMap = new Map<string, { url: string; title: string }>();
      for (const step of interaction.steps ?? []) {
        if (step.type === 'model_output') {
          for (const block of step.content ?? []) {
            if (block.type === 'text') {
              for (const ann of block.annotations ?? []) {
                if (ann.type === 'url_citation' && ann.url) {
                  const cleanUrl = String(ann.url).trim();
                  if (!isLikelyTenderSearchUrl(cleanUrl)) continue;
                  if (!citedMap.has(cleanUrl)) {
                    citedMap.set(cleanUrl, {
                      url: cleanUrl,
                      title: stripHtml(String(ann.title || '')),
                    });
                  }
                }
              }
            }
          }
        }
      }

      const limitedCitations = [...citedMap.values()].slice(0, 8);
      scanned += limitedCitations.length;

      for (const cited of limitedCitations) {
        if (byUrl.has(cited.url)) continue;
        let hostname = 'portal';
        try {
          hostname = new URL(cited.url).hostname.replace(/^www\./, '');
        } catch {
          continue;
        }
        // Reject obvious closed/award/homepage URLs before adding
        if (/\/(awards?|closed|archive|blog|news|careers|jobs|login|signin)\b/i.test(cited.url)) {
          continue;
        }

        const regionInfo = inferPortalRegion(hostname);
        const title = cited.title || `Tender Notice (${hostname})`;
        const matched = detectKeywordsInText(title, '', keywords);
        const effectiveMatched: SearchKeyword[] =
          matched.length > 0 ? matched : [p.platform as SearchKeyword];

        const idHash = Buffer.from(cited.url).toString('base64url').slice(0, 12);
        byUrl.set(cited.url, {
          id: `GSR-${idHash}`,
          source: regionInfo.source,
          url: cited.url,
          documentUrls: [cited.url],
          publishedDate: today,
          deadline: '',
          issuingOrganisation: `${hostname} (${regionInfo.country})`,
          issuerType: 'Grounded Google Web Search Result',
          title,
          descProc: '',
          descLot: '',
          noticeType: 'web-rfp',
          matchedKeywords: effectiveMatched,
        });
      }
    }

    const items = [...byUrl.values()];
    return {
      status: {
        id: 'serp-search',
        name: 'SerpAPI Global & India/UAE Portals',
        region: 'Global + India (GeM) + UAE + UN (Live Google Search)',
        status: 'working',
        httpStatus: 200,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: null,
      },
      items,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const isQuota429 = /\b429\b|RESOURCE_EXHAUSTED|quota/i.test(rawMsg);
    return {
      status: {
        id: 'serp-search',
        name: 'SerpAPI Global & India/UAE Portals',
        region: 'Global + India (GeM) + UAE + UN',
        status: isQuota429 ? 'needs-key' : 'error',
        httpStatus: isQuota429 ? 429 : null,
        matchedCount: 0,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: isQuota429
          ? 'Live web search quota exceeded on free tier — add SERPAPI_KEY (or select a billing-enabled Gemini key in Settings > Secrets) to enable Global/India/UAE search.'
          : rawMsg,
        ...(isQuota429 ? { requiresKeyEnv: 'SERPAPI_KEY' } : {}),
      },
      items: [],
    };
  }
}

// SerpAPI Global & Portal Search — uses SERPAPI_KEY if set, otherwise live Gemini Google Search grounding
export async function collectSerpSearch(
  keywords: SearchKeyword[],
  keywordMode: FetchKeywordMode,
): Promise<{ status: ApiSourceStatus; items: RawCandidate[] }> {
  const checkedAt = new Date().toISOString();
  const apiKey = getRealApiKey('SERPAPI_KEY');
  if (!apiKey) {
    return collectGoogleGroundedSearch(keywords, keywordMode);
  }

  const queries: Array<{ q: string; source: string; country: string }> = [];
  if (keywordMode === 'both' || keywordMode === 'all' || keywordMode === 'salesforce') {
    queries.push({
      q: `("Salesforce" OR "MuleSoft" OR "Agentforce") ("request for proposal" OR "RFP" OR "invitation to tender" OR "solicitation") (implementation OR customization OR integration OR migration OR support OR maintenance OR development OR AI OR automation) -"contract award" -"awarded"`,
      source: 'SerpAPI Global Search',
      country: 'Global',
    });
  }
  if (keywordMode === 'both' || keywordMode === 'all' || keywordMode === 'hubspot') {
    queries.push({
      q: `"HubSpot" ("request for proposal" OR "RFP" OR "invitation to tender" OR "solicitation" OR "call for proposals") (implementation OR onboarding OR CRM OR integration OR migration OR workflow OR automation OR support OR AI) -"contract award" -"awarded"`,
      source: 'SerpAPI Global Search',
      country: 'Global',
    });
  }
  if (keywordMode === 'both' || keywordMode === 'all') {
    queries.push(
      {
        q: `("CRM implementation" OR "CRM platform") ("request for proposal" OR "RFP" OR "invitation to tender" OR "solicitation") -"digital transformation" -"contract award" -"awarded"`,
        source: 'SerpAPI Global CRM Search',
        country: 'Global',
      },
      {
        q: `("website design" OR "website redesign" OR "website development" OR "web design services") ("request for proposal" OR "RFP" OR "invitation to tender" OR "call for proposals") -"rfp template" -"contract award" -"awarded"`,
        source: 'SerpAPI Global Web Design Search',
        country: 'Global',
      },
      {
        q: `("refonte site internet" OR "création site web" OR "desarrollo sitio web" OR "diseño web" OR "Website Relaunch" OR "Webdesign") ("appel d'offres" OR "licitación" OR "Ausschreibung" OR "RFP" OR "tender") -"attribution" -"awarded"`,
        source: 'SerpAPI Multilingual Search',
        country: 'Global (Multi-Lang)',
      },
    );
  }
  const kwOr =
    keywordMode === 'salesforce'
      ? '("Salesforce" OR "MuleSoft" OR "Agentforce")'
      : keywordMode === 'hubspot'
        ? '"HubSpot"'
        : '("Salesforce" OR "HubSpot" OR "CRM implementation" OR "CRM platform" OR "website design" OR "website redesign" OR "website development" OR "web design services")';
  queries.push(
    {
      q: `(site:gem.gov.in OR site:eprocure.gov.in) ${kwOr} tender -"award"`,
      source: 'SerpAPI India Portals (GeM / CPPP)',
      country: 'India',
    },
    {
      q: `(site:esupply.dubai.gov.ae OR site:dubaipulse.gov.ae OR site:ungm.org) ${kwOr} -"award"`,
      source: 'SerpAPI UAE & UNGM Portals',
      country: 'UAE / UN',
    },
    {
      q: `(site:tenders.gov.au OR site:tenders.nsw.gov.au OR site:tenders.vic.gov.au OR site:canadabuys.canada.ca OR site:merx.com) ${kwOr} -"award"`,
      source: 'SerpAPI Australia & Canada Portals',
      country: 'AU / CA',
    },
  );

  const byUrl = new Map<string, RawCandidate>();
  let httpStatus = 200;
  let scanned = 0;

  try {
    const queryResults = await Promise.allSettled(
      queries.map(async (qItem) => {
        const qs = new URLSearchParams({
          engine: 'google',
          q: qItem.q,
          num: '20',
          tbs: 'qdr:m',
          api_key: apiKey,
        });
        const resp = await fetch(`${SERP_API_URL}?${qs.toString()}`, {
          signal: AbortSignal.timeout(25000),
        });
        if (resp.status === 401 || resp.status === 403) {
          throw new Error(`AUTH_${resp.status}`);
        }
        if (!resp.ok) {
          throw new Error(`SerpAPI HTTP ${resp.status}`);
        }
        const json = (await resp.json()) as {
          organic_results?: Array<Record<string, unknown>>;
        };
        return {
          qItem,
          httpStatus: resp.status,
          results: Array.isArray(json.organic_results) ? json.organic_results : [],
        };
      }),
    );

    let authErrorStatus: number | null = null;
    let successQueries = 0;
    let lastErr = '';

    for (const settled of queryResults) {
      if (settled.status === 'rejected') {
        const msg = settled.reason instanceof Error ? settled.reason.message : String(settled.reason);
        if (msg === 'AUTH_401' || msg === 'AUTH_403') {
          authErrorStatus = Number(msg.slice(5));
        } else {
          lastErr = msg;
        }
        continue;
      }

      successQueries += 1;
      httpStatus = settled.value.httpStatus;
      const { qItem, results } = settled.value;
      scanned += results.length;

      for (const res of results) {
        const link = String(res.link || '').trim();
        if (!isLikelyTenderSearchUrl(link)) continue;
        if (/\/(awards?|closed|archive|blog|news|careers|jobs|login|signin)\b/i.test(link)) continue;
        if (/(rfp-template|sample-rfp|rfp-guide|rfp-checklist|how-to-write|scorecard|evaluation-template)/i.test(link)) continue;
        if (byUrl.has(link)) continue;
        const title = stripHtml(String(res.title || ''));
        const snippet = stripHtml(String(res.snippet || ''));
        if (/\b(rfp template|sample rfp|template &|how to write an? rfp|guide to rfp|rfp checklist|rfp example|scorecard)\b/i.test(`${title} ${snippet}`)) {
          continue;
        }
        if (isAwardOrClosedTender(title, snippet, '', '', '')) continue;
        const matched = detectKeywordsInText(title, snippet, keywords);
        if (!title || matched.length === 0) continue;

        const idHash = Buffer.from(link).toString('base64url').slice(0, 12);
        byUrl.set(link, {
          id: `SERP-${idHash}`,
          source: qItem.source,
          url: link,
          documentUrls: [link],
          publishedDate: parseFlexibleDateYmd(res.date),
          deadline: '',
          issuingOrganisation: `${new URL(link).hostname.replace(/^www\./, '')} (${qItem.country})`,
          issuerType: 'Portal / Web RFP Search Result',
          title,
          descProc: snippet,
          descLot: '',
          noticeType: 'web-rfp',
          matchedKeywords: matched,
        });
      }
    }

    if (authErrorStatus && successQueries === 0) {
      return {
        status: {
          id: 'serp-search',
          name: 'SerpAPI Global & India/UAE Portals',
          region: 'Global + India (GeM) + UAE + UN',
          status: 'needs-key',
          httpStatus: authErrorStatus,
          matchedCount: 0,
          scannedCount: 0,
          lastCheckedAt: checkedAt,
          error: `SerpAPI key invalid/unauthorized (HTTP ${authErrorStatus}). Update SERPAPI_KEY.`,
          requiresKeyEnv: 'SERPAPI_KEY',
        },
        items: [],
      };
    }

    if (successQueries === 0) {
      throw new Error(lastErr || 'All SerpAPI queries failed');
    }

    const items = [...byUrl.values()];
    return {
      status: {
        id: 'serp-search',
        name: 'SerpAPI Global & India/UAE Portals',
        region: 'Global + India (GeM) + UAE + UN',
        status: 'working',
        httpStatus,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: null,
        requiresKeyEnv: 'SERPAPI_KEY',
      },
      items,
    };
  } catch (err) {
    return {
      status: {
        id: 'serp-search',
        name: 'SerpAPI Global & India/UAE Portals',
        region: 'Global + India (GeM) + UAE + UN',
        status: 'error',
        httpStatus: null,
        matchedCount: 0,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: err instanceof Error ? err.message : String(err),
        requiresKeyEnv: 'SERPAPI_KEY',
      },
      items: [],
    };
  }
}

// Manual Portal Email Alert CSV Collector — strictly Salesforce & HubSpot only
export function getManualCsvPath(dataDir: string): string {
  return path.join(dataDir, 'manual_rfps.csv');
}

export interface ManualAlertRow {
  title: string;
  url: string;
  country: string;
  deadline: string;
  description: string;
}

export function ensureManualCsvFile(dataDir: string): string {
  fs.mkdirSync(dataDir, { recursive: true });
  const filePath = getManualCsvPath(dataDir);
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, 'title,url,country,deadline,description\r\n', 'utf-8');
  }
  return filePath;
}

export function listManualAlerts(dataDir: string): ManualAlertRow[] {
  const filePath = ensureManualCsvFile(dataDir);
  try {
    const rows = parseCsvRows(fs.readFileSync(filePath, 'utf-8'));
    if (rows.length < 2) return [];
    const hdr = rows[0].map((h) => h.trim().toLowerCase());
    const iTitle = hdr.findIndex((h) => h.includes('title'));
    const iUrl = hdr.findIndex((h) => h.includes('url') || h.includes('link'));
    const iCountry = hdr.findIndex((h) => h.includes('country') || h.includes('region'));
    const iDeadline = hdr.findIndex((h) => h.includes('deadline') || h.includes('due'));
    const iDesc = hdr.findIndex((h) => h.includes('desc') || h.includes('note'));
    const out: ManualAlertRow[] = [];
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      const title = String(row[iTitle >= 0 ? iTitle : 0] || '').trim();
      const url = String(row[iUrl >= 0 ? iUrl : 1] || '').trim();
      if (!title || !url) continue;
      out.push({
        title,
        url,
        country: String(row[iCountry >= 0 ? iCountry : 2] || 'Portal').trim(),
        deadline: parseFlexibleDateYmd(row[iDeadline >= 0 ? iDeadline : 3]),
        description: String(iDesc >= 0 ? row[iDesc] || '' : '').trim(),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function deleteManualAlert(dataDir: string, urlToRemove?: string): { removed: number; remaining: number } {
  const filePath = ensureManualCsvFile(dataDir);
  const current = listManualAlerts(dataDir);
  const next = urlToRemove
    ? current.filter((r) => r.url.trim() !== urlToRemove.trim())
    : [];
  const csvCell = (val: string) =>
    /[",\r\n]/.test(val) ? `"${val.replace(/"/g, '""')}"` : val;
  const outLines = [
    'title,url,country,deadline,description',
    ...next.map((r) =>
      [r.title, r.url, r.country, r.deadline, r.description].map(csvCell).join(','),
    ),
  ];
  fs.writeFileSync(filePath, `${outLines.join('\r\n')}\r\n`, 'utf-8');
  return { removed: current.length - next.length, remaining: next.length };
}

export function collectManualCsv(
  dataDir: string,
  keywords: SearchKeyword[],
  windowMode: FetchWindowMode,
): { status: ApiSourceStatus; items: RawCandidate[] } {
  const checkedAt = new Date().toISOString();
  const today = formatDateYmd(new Date());
  const filePath = ensureManualCsvFile(dataDir);

  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const rows = parseCsvRows(raw);
    if (rows.length < 2) {
      return {
        status: {
          id: 'manual-csv',
          name: 'Manual Portal Alerts (CSV Import)',
          region: 'GeM / SAM / UNGM / Email Alerts',
          status: 'working',
          httpStatus: 200,
          matchedCount: 0,
          scannedCount: 0,
          lastCheckedAt: checkedAt,
          error: null,
        },
        items: [],
      };
    }

    const hdr = rows[0].map((h) => h.trim().toLowerCase());
    const iTitle = hdr.findIndex((h) => h.includes('title'));
    const iUrl = hdr.findIndex((h) => h.includes('url') || h.includes('link'));
    const iCountry = hdr.findIndex((h) => h.includes('country') || h.includes('region'));
    const iDeadline = hdr.findIndex((h) => h.includes('deadline') || h.includes('due'));
    const iDesc = hdr.findIndex((h) => h.includes('desc') || h.includes('note'));

    const items: RawCandidate[] = [];
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      const title = stripHtml(String(row[iTitle >= 0 ? iTitle : 0] || ''));
      const url = String(row[iUrl >= 0 ? iUrl : 1] || '').trim();
      const country = stripHtml(String(row[iCountry >= 0 ? iCountry : 2] || 'Portal Alert'));
      const deadline = parseFlexibleDateYmd(row[iDeadline >= 0 ? iDeadline : 3]);
      const desc = stripHtml(String(iDesc >= 0 ? row[iDesc] || '' : ''));

      if (!title || (!url.startsWith('https://') && !url.startsWith('http://'))) continue;
      if (windowMode === 'open' && deadline && deadline < today) continue;

      const matched = detectKeywordsInText(title, desc, keywords);
      if (matched.length === 0) continue;

      const idHash = Buffer.from(url).toString('base64url').slice(0, 12);
      items.push({
        id: `MANUAL-${idHash}`,
        source: 'Manual Portal Alert',
        url,
        documentUrls: /\.pdf(\?|$)/i.test(url) ? [url] : [],
        publishedDate: today,
        deadline,
        issuingOrganisation: `${country || 'Portal Alert'} Buyer`,
        issuerType: 'Imported Portal Email Alert',
        title,
        descProc: desc,
        descLot: '',
        noticeType: 'manual-alert',
        matchedKeywords: matched,
      });
    }

    return {
      status: {
        id: 'manual-csv',
        name: 'Manual Portal Alerts (CSV Import)',
        region: 'GeM / SAM / UNGM / Email Alerts',
        status: 'working',
        httpStatus: 200,
        matchedCount: items.length,
        scannedCount: rows.length - 1,
        lastCheckedAt: checkedAt,
        error: null,
      },
      items,
    };
  } catch (err) {
    return {
      status: {
        id: 'manual-csv',
        name: 'Manual Portal Alerts (CSV Import)',
        region: 'GeM / SAM / UNGM / Email Alerts',
        status: 'error',
        httpStatus: null,
        matchedCount: 0,
        scannedCount: 0,
        lastCheckedAt: checkedAt,
        error: err instanceof Error ? err.message : String(err),
      },
      items: [],
    };
  }
}

export function appendManualAlertsToCsv(
  dataDir: string,
  csvOrRowsText: string,
): { added: number; totalManual: number } {
  fs.mkdirSync(dataDir, { recursive: true });
  const filePath = getManualCsvPath(dataDir);
  const existingRows = fs.existsSync(filePath)
    ? parseCsvRows(fs.readFileSync(filePath, 'utf-8')).slice(1)
    : [];
  const seenUrls = new Set(existingRows.map((r) => String(r[1] || '').trim()));

  const parsedInput = parseCsvRows(csvOrRowsText.trim());
  const firstRow = parsedInput[0] || [];
  const hasHeader =
    firstRow.some((c) => /title/i.test(c)) && firstRow.some((c) => /url|link/i.test(c));
  const incoming = hasHeader ? parsedInput.slice(1) : parsedInput;

  let added = 0;
  for (const row of incoming) {
    const title = String(row[0] || '').trim();
    const url = String(row[1] || '').trim();
    const country = String(row[2] || 'Portal').trim();
    const deadline = parseFlexibleDateYmd(row[3] || '');
    const desc = String(row[4] || '').trim();
    if (!title || (!url.startsWith('https://') && !url.startsWith('http://'))) continue;
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    existingRows.push([title, url, country, deadline, desc]);
    added += 1;
  }

  const csvCell = (val: string) =>
    /[",\r\n]/.test(val) ? `"${val.replace(/"/g, '""')}"` : val;
  const outLines = [
    ['title', 'url', 'country', 'deadline', 'description'].join(','),
    ...existingRows.map((r) =>
      [r[0] || '', r[1] || '', r[2] || '', r[3] || '', r[4] || ''].map(csvCell).join(','),
    ),
  ];
  fs.writeFileSync(filePath, `${outLines.join('\r\n')}\r\n`, 'utf-8');
  return { added, totalManual: existingRows.length };
}

// Switzerland SIMAP.ch Official Procurement API (Free, Zero Key, DE/FR/IT/EN -> translated to English by Gemini)
const SIMAP_SEARCH_URL = 'https://www.simap.ch/api/publications/v2/project/project-search';
const SIMAP_DETAIL_URL = 'https://www.simap.ch/api/publications/v1/project';

function pickSimapText(obj: unknown): string {
  if (!obj) return '';
  if (typeof obj === 'string') return stripHtml(obj);
  if (typeof obj === 'object') {
    const rec = obj as Record<string, unknown>;
    for (const lang of ['en', 'de', 'fr', 'it']) {
      const val = rec[lang];
      if (typeof val === 'string' && val.trim()) return stripHtml(val);
    }
    for (const val of Object.values(rec)) {
      if (typeof val === 'string' && val.trim()) return stripHtml(val);
    }
  }
  return '';
}

export async function collectSimapCh(
  keywords: SearchKeyword[],
  windowMode: FetchWindowMode,
): Promise<{ status: ApiSourceStatus; items: RawCandidate[] }> {
  const checkedAt = new Date().toISOString();
  const today = formatDateYmd(new Date());
  const byId = new Map<string, RawCandidate>();
  let httpStatus = 200;
  let scanned = 0;

  const queries: Array<{ search: string; lang: string; kws: SearchKeyword[] }> = [];
  if (keywords.includes('Salesforce')) {
    queries.push({ search: 'Salesforce', lang: 'de', kws: ['Salesforce'] });
    queries.push({ search: 'Salesforce', lang: 'fr', kws: ['Salesforce'] });
    queries.push({ search: 'Salesforce', lang: 'en', kws: ['Salesforce'] });
  }
  if (keywords.includes('HubSpot')) {
    queries.push({ search: 'HubSpot', lang: 'de', kws: ['HubSpot'] });
    queries.push({ search: 'HubSpot', lang: 'fr', kws: ['HubSpot'] });
    queries.push({ search: 'HubSpot', lang: 'en', kws: ['HubSpot'] });
  }
  if (keywords.includes('CRM implementation') || keywords.includes('CRM platform')) {
    queries.push({ search: 'CRM', lang: 'de', kws: ['CRM implementation', 'CRM platform'] });
    queries.push({ search: 'CRM', lang: 'fr', kws: ['CRM implementation', 'CRM platform'] });
    queries.push({ search: 'CRM', lang: 'en', kws: ['CRM implementation', 'CRM platform'] });
  }
  if (
    keywords.includes('website design') ||
    keywords.includes('website redesign') ||
    keywords.includes('website development') ||
    keywords.includes('web design services')
  ) {
    queries.push({ search: 'Website', lang: 'de', kws: ['website design', 'website development'] });
    queries.push({ search: 'site web', lang: 'fr', kws: ['website design', 'website development'] });
    queries.push({ search: 'website', lang: 'en', kws: ['website design', 'website development'] });
  }

  try {
    const seenProjectPubs = new Map<
      string,
      { proj: Record<string, unknown>; kws: SearchKeyword[] }
    >();

    for (const q of queries) {
      const qs = new URLSearchParams({
        search: q.search,
        lang: q.lang,
        pageSize: '20',
      });
      const resp = await fetch(`${SIMAP_SEARCH_URL}?${qs.toString()}`, {
        signal: AbortSignal.timeout(12000),
        headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
      });
      httpStatus = resp.status;
      if (!resp.ok) continue;
      const json = (await resp.json()) as {
        projects?: Array<Record<string, unknown>>;
      };
      const projects = Array.isArray(json.projects) ? json.projects : [];
      scanned += projects.length;

      for (const proj of projects) {
        const pid = String(proj.id || '').trim();
        const pubId = String(proj.publicationId || '').trim();
        if (!pid || !pubId) continue;
        const pubType = String(proj.pubType || '').toLowerCase();
        // Open tenders only: skip awards, direct awards, abandonments, and advance notices
        if (windowMode === 'open' && pubType !== 'tender') continue;
        if (pubType === 'award' || pubType === 'direct_award' || pubType === 'abandonment') continue;
        const key = `${pid}:${pubId}`;
        if (!seenProjectPubs.has(key)) {
          seenProjectPubs.set(key, { proj, kws: q.kws });
        }
      }
    }

    for (const { proj, kws } of seenProjectPubs.values()) {
      const pid = String(proj.id || '').trim();
      const pubId = String(proj.publicationId || '').trim();
      const title = pickSimapText(proj.title);
      const buyer = pickSimapText(proj.procOfficeName) || 'Swiss Contracting Authority';
      const pubDate = parseFlexibleDateYmd(proj.publicationDate);
      let deadline = '';
      let desc = '';

      try {
        const detailResp = await fetch(
          `${SIMAP_DETAIL_URL}/${encodeURIComponent(pid)}/publication-details/${encodeURIComponent(pubId)}`,
          {
            signal: AbortSignal.timeout(10000),
            headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
          },
        );
        if (detailResp.ok) {
          const detail = (await detailResp.json()) as Record<string, unknown>;
          const proc = (detail.procurement || detail) as Record<string, unknown>;
          const terms = (detail.terms || {}) as Record<string, unknown>;
          deadline = parseFlexibleDateYmd(
            terms.offerDeadline || proc.offerDeadline || detail.offerDeadline || detail.deadline,
          );
          desc = pickSimapText(proc.orderDescription || detail.orderDescription);
          const lots = Array.isArray(proj.lots) ? proj.lots : [];
          const lotText = lots
            .map((l) =>
              l && typeof l === 'object' ? pickSimapText((l as Record<string, unknown>).lotTitle) : '',
            )
            .filter(Boolean)
            .join(' | ');
          if (lotText) desc = `${desc}\nLots: ${lotText}`.trim();
        }
      } catch {
        // Keep search metadata if detail endpoint fails
      }

      if (windowMode === 'open' && (!deadline || deadline < today)) continue;
      const matched = detectKeywordsInText(title, desc, keywords);
      const finalMatched = matched.length > 0 ? matched : kws;
      const id = `SIMAP-${String(proj.publicationNumber || pid).replace(/[^a-zA-Z0-9_-]/g, '')}`;

      byId.set(id, {
        id,
        source: 'Switzerland SIMAP.ch API',
        url: `https://www.simap.ch/en/project-detail/${encodeURIComponent(pid)}`,
        documentUrls: [],
        portalVerified: true,
        publishedDate: pubDate,
        deadline,
        issuingOrganisation: `${buyer} (CHE)`,
        issuerType: 'Swiss Federal / Cantonal Authority',
        title: title || `Swiss Tender ${proj.projectNumber || pid}`,
        descProc: desc.slice(0, 9000),
        descLot: '',
        noticeType: String(proj.pubType || 'tender'),
        matchedKeywords: finalMatched,
      });
    }

    const items = [...byId.values()];
    return {
      status: {
        id: 'simap-ch',
        name: 'Switzerland SIMAP.ch API',
        region: 'Switzerland (DE/FR/IT/EN -> EN)',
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
        id: 'simap-ch',
        name: 'Switzerland SIMAP.ch API',
        region: 'Switzerland (DE/FR/IT/EN -> EN)',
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

// Colombia SECOP II Official Open Data API (Free, Zero Key, Spanish -> translated to English by Gemini)
const COLOMBIA_SECOP_URL = 'https://www.datos.gov.co/resource/p6dx-8zbt.json';

export async function collectColombiaSecop(
  keywords: SearchKeyword[],
  windowMode: FetchWindowMode,
): Promise<{ status: ApiSourceStatus; items: RawCandidate[] }> {
  const checkedAt = new Date().toISOString();
  const today = formatDateYmd(new Date());
  const byId = new Map<string, RawCandidate>();
  let httpStatus = 200;
  let scanned = 0;

  const terms: Array<{ word: string; kw: SearchKeyword }> = [];
  if (keywords.includes('Salesforce')) {
    terms.push({ word: 'SALESFORCE', kw: 'Salesforce' });
    terms.push({ word: 'MULESOFT', kw: 'Salesforce' });
  }
  if (keywords.includes('HubSpot')) {
    terms.push({ word: 'HUBSPOT', kw: 'HubSpot' });
  }
  if (keywords.includes('CRM implementation') || keywords.includes('CRM platform')) {
    terms.push({ word: 'CRM', kw: 'CRM platform' });
  }
  if (
    keywords.includes('website design') ||
    keywords.includes('website redesign') ||
    keywords.includes('website development') ||
    keywords.includes('web design services')
  ) {
    terms.push({ word: 'SITIO WEB', kw: 'website development' });
    terms.push({ word: 'PAGINA WEB', kw: 'website design' });
    terms.push({ word: 'DESARROLLO WEB', kw: 'website development' });
  }

  try {
    for (const t of terms) {
      const whereParts = [
        `(upper(descripci_n_del_procedimiento) like '%${t.word}%' OR upper(nombre_del_procedimiento) like '%${t.word}%')`,
      ];
      if (windowMode === 'open') {
        whereParts.push(`fecha_de_recepcion_de >= '${today}T00:00:00.000'`);
        whereParts.push(`adjudicado='No'`);
      }
      const qs = new URLSearchParams({
        $limit: '30',
        $order: 'fecha_de_recepcion_de ASC',
        $where: whereParts.join(' AND '),
      });
      const resp = await fetch(`${COLOMBIA_SECOP_URL}?${qs.toString()}`, {
        signal: AbortSignal.timeout(15000),
        headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
      });
      httpStatus = resp.status;
      if (!resp.ok) throw new Error(`SECOP II HTTP ${resp.status}`);
      const rows = (await resp.json()) as Array<Record<string, unknown>>;
      if (!Array.isArray(rows)) continue;
      scanned += rows.length;

      for (const r of rows) {
        const procId = String(r.id_del_portafolio || r.id_del_proceso || '').trim();
        if (!procId) continue;
        const deadline = parseFlexibleDateYmd(r.fecha_de_recepcion_de);
        if (windowMode === 'open' && (!deadline || deadline < today)) continue;
        if (String(r.adjudicado || '').toLowerCase() === 'si') continue;

        const title = stripHtml(String(r.nombre_del_procedimiento || r.descripci_n_del_procedimiento || ''));
        const desc = stripHtml(String(r.descripci_n_del_procedimiento || ''));
        const buyer = stripHtml(String(r.entidad || 'Colombia Public Entity'));
        const urlObj = r.urlproceso && typeof r.urlproceso === 'object' ? (r.urlproceso as Record<string, unknown>) : null;
        const url = String(urlObj?.url || '').trim();
        if (!title || (!url.startsWith('https://') && !url.startsWith('http://'))) continue;

        const matched = detectKeywordsInText(title, desc, keywords);
        if (matched.length === 0) continue;

        const id = `COSECOP-${procId.replace(/[^a-zA-Z0-9._-]/g, '')}`;
        byId.set(id, {
          id,
          source: 'Colombia SECOP II Open API',
          url,
          documentUrls: [],
          portalVerified: true,
          publishedDate: parseFlexibleDateYmd(r.fecha_de_publicacion_del),
          deadline,
          issuingOrganisation: `${buyer} (COL)`,
          issuerType: 'Colombian Government Contracting Entity',
          title,
          descProc: desc.slice(0, 6000),
          descLot: stripHtml(String(r.modalidad_de_contratacion || '')),
          eligibilityNotes: r.precio_base ? `Base budget COP ${String(r.precio_base)}` : '',
          noticeType: stripHtml(String(r.modalidad_de_contratacion || 'open-tender')),
          matchedKeywords: matched,
        });
      }
    }

    const items = [...byId.values()];
    return {
      status: {
        id: 'colombia-secop',
        name: 'Colombia SECOP II Open API',
        region: 'Colombia (Spanish -> EN)',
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
        id: 'colombia-secop',
        name: 'Colombia SECOP II Open API',
        region: 'Colombia (Spanish -> EN)',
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

// Brazil PNCP Official Procurement Search API (Free, Zero Key, Portuguese -> translated to English by Gemini)
const BRAZIL_PNCP_SEARCH_URL = 'https://pncp.gov.br/api/search/';

export async function collectBrazilPncp(
  keywords: SearchKeyword[],
  windowMode: FetchWindowMode,
): Promise<{ status: ApiSourceStatus; items: RawCandidate[] }> {
  const checkedAt = new Date().toISOString();
  const today = formatDateYmd(new Date());
  const byId = new Map<string, RawCandidate>();
  let httpStatus = 200;
  let scanned = 0;

  const terms: Array<{ q: string; kw: SearchKeyword }> = [];
  if (keywords.includes('Salesforce')) {
    terms.push({ q: 'Salesforce', kw: 'Salesforce' });
    terms.push({ q: 'MuleSoft', kw: 'Salesforce' });
  }
  if (keywords.includes('HubSpot')) {
    terms.push({ q: 'HubSpot', kw: 'HubSpot' });
  }

  try {
    for (const t of terms) {
      const qs = new URLSearchParams({
        q: t.q,
        tipos_documento: 'edital',
        pagina: '1',
        tam_pagina: '20',
        ...(windowMode === 'open' ? { status: 'recebendo_proposta' } : {}),
      });
      const url = `${BRAZIL_PNCP_SEARCH_URL}?${qs.toString()}`;
      let resp: Response | null = null;
      let lastFetchErr: unknown = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          resp = await fetch(url, {
            signal: AbortSignal.timeout(12000),
            headers: {
              Accept: 'application/json',
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            },
          });
          break;
        } catch (err) {
          lastFetchErr = err;
          if (attempt === 0) await new Promise((r) => setTimeout(r, 800));
        }
      }
      if (!resp) {
        throw lastFetchErr instanceof Error ? lastFetchErr : new Error('PNCP connection dropped');
      }
      httpStatus = resp.status;
      if (!resp.ok) throw new Error(`PNCP HTTP ${resp.status}`);
      const json = (await resp.json()) as {
        items?: Array<Record<string, unknown>>;
      };
      const rows = Array.isArray(json.items) ? json.items : [];
      scanned += rows.length;

      for (const it of rows) {
        const num = String(it.numero_controle_pncp || it.id || '').trim();
        if (!num) continue;
        const deadline = parseFlexibleDateYmd(it.data_fim_vigencia);
        if (windowMode === 'open' && (!deadline || deadline < today)) continue;

        const title = stripHtml(String(it.title || it.description || ''));
        const desc = stripHtml(String(it.description || ''));
        const buyer = stripHtml(String(it.orgao_nome || it.unidade_nome || 'Brazil Public Entity'));
        const itemUrlRaw = String(it.item_url || '').trim();
        const url = itemUrlRaw.startsWith('http')
          ? itemUrlRaw
          : itemUrlRaw.startsWith('/')
            ? `https://pncp.gov.br${itemUrlRaw}`
            : `https://pncp.gov.br/app/editais?q=${encodeURIComponent(num)}`;

        const matched = detectKeywordsInText(title, desc, keywords);
        if (matched.length === 0) continue;

        const id = `PNCP-${num.replace(/[^a-zA-Z0-9._-]/g, '')}`;
        byId.set(id, {
          id,
          source: 'Brazil PNCP Open API',
          url,
          documentUrls: [],
          portalVerified: true,
          publishedDate: parseFlexibleDateYmd(it.data_publicacao_pncp || it.createdAt),
          deadline,
          issuingOrganisation: `${buyer} (BRA)`,
          issuerType: 'Brazilian Federal/State Public Entity',
          title: title || desc.slice(0, 140),
          descProc: desc.slice(0, 6000),
          descLot: stripHtml(String(it.modalidade_licitacao_nome || '')),
          noticeType: stripHtml(String(it.modalidade_licitacao_nome || 'edital')),
          matchedKeywords: matched,
        });
      }
    }

    const items = [...byId.values()];
    return {
      status: {
        id: 'brazil-pncp',
        name: 'Brazil PNCP Open API',
        region: 'Brazil (Portuguese -> EN)',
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
        id: 'brazil-pncp',
        name: 'Brazil PNCP Open API',
        region: 'Brazil (Portuguese -> EN)',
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
