import { GoogleGenAI } from '@google/genai';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { BidVerdict, EligibilityRisk, RawCandidate, WorkType } from './types.js';
import {
  ALLOWED_CRM_SERVICES,
  ALLOWED_HUBSPOT_SERVICES,
  ALLOWED_SALESFORCE_SERVICES,
  ALLOWED_WEB_SERVICES,
  formatDateYmd,
  parseFlexibleDateYmd,
  stripHtml,
} from './types.js';

export interface RfpAiQualification {
  workType: WorkType;
  fitScore: number;
  englishTitle: string;
  buyerDemand: string;
  matchedServices: string[];
  requirementBullets: string[];
  deadline: string;
  eligibilityRisk: EligibilityRisk;
  remoteOk: boolean | null;
  estimatedValue: string;
  bidVerdict: BidVerdict;
  reason: string;
}

interface CachedQualification {
  hash: string;
  version: string;
  scoredAt: string;
  result: RfpAiQualification;
}

const AI_MODEL = 'gemini-3.5-flash-lite';
const PROMPT_VERSION = 'rfp-8kw-open-v6';
const BATCH_SIZE = 8;
const BATCH_CONCURRENCY = 3;

const ALL_ALLOWED_SERVICES = [
  ...ALLOWED_SALESFORCE_SERVICES,
  ...ALLOWED_HUBSPOT_SERVICES,
  ...ALLOWED_CRM_SERVICES,
  ...ALLOWED_WEB_SERVICES,
];

const SYSTEM_PROMPT = `You strictly qualify RFPs and public tenders for H&H Cloud, a Salesforce, HubSpot, CRM & Web Design consulting agency based in India working remotely worldwide.

CRITICAL RULE: Accept ONLY genuine, LIVE, OPEN RFPs/tenders matching our 8 target focus areas (Salesforce, HubSpot, CRM implementation, CRM platform, website design, website redesign, website development, web design services) within these allowed service categories:

SALESFORCE (work_type: "salesforce"):
- Salesforce implementation and customization
- Salesforce development and administration
- Salesforce CRM configuration
- Salesforce integrations and APIs
- Salesforce migration and modernization
- Salesforce maintenance and support
- Salesforce automation and AI solutions

HUBSPOT (work_type: "hubspot"):
- HubSpot implementation and onboarding
- HubSpot CRM development and customization
- HubSpot integrations and APIs
- HubSpot migration and modernization
- HubSpot workflows and automation
- HubSpot maintenance and support
- HubSpot AI solutions

CRM IMPLEMENTATION & PLATFORM (work_type: "crm_implementation"):
- CRM implementation and customization
- CRM platform configuration and deployment
- CRM integrations and APIs
- CRM migration and modernization
- CRM maintenance and support

WEBSITE DESIGN & DEVELOPMENT (work_type: "web_design"):
- Website design and UX/UI
- Website redesign and modernization
- Website development and CMS build
- Web design services and accessibility
- Website maintenance and support

STRICT REJECTION RULES (ALWAYS return work_type: "not_relevant", fit_score: 0, bid_verdict: "Low Demand / Skip"):
1. STRICT CONTRACT AWARD & EXPIRED REJECTION: Reject ANY contract award notice, awarded contract, notice of award, attribution, concluded framework result, cancelled notice, or tender whose submission deadline is strictly before Today's date. Only accept LIVE, OPEN solicitations where vendors can currently submit proposals.
2. Ignore generic "digital transformation" / IT strategy tenders unless they explicitly ask for Salesforce, HubSpot, CRM implementation/platform, or website design/redesign/development/web design services.
3. Reject pure license/subscription/SaaS-supply tenders (buying software licenses ONLY with NO consultancy, implementation, customization, development, admin, integration, migration, maintenance, support, automation, or AI services).
4. Reject tenders migrating OFF / AWAY FROM Salesforce or HubSpot to a competing platform (unless it explicitly seeks a website redesign or open CRM build).
5. Reject generic ICT temporary staffing / recruitment frameworks, hardware supply, construction, or non-digital printing tenders.
6. Reject blog posts, vendor articles, "RFP templates", sample RFPs, checklists, scorecards, or agency marketing pages — accept ONLY genuine solicitations from an actual buyer seeking to hire a vendor.

CRITICAL EVIDENCE & OPEN-LOT RULE:
- Recommend a tender ONLY when explicit Salesforce, HubSpot, CRM implementation/platform, or website design/redesign/development/web design services requirements are found inside the provided notice, specifications, documents, OR the relevant individual OPEN lot.
- If the matched lot is closed, awarded, or expired, return work_type: "not_relevant", fit_score: 0, bid_verdict: "Low Demand / Skip".
- Ground every matched service and requirement bullet ONLY in the actual text and quoted evidence snippets provided. State clearly which lot/spec/document mentions the scope in your reason.

MULTILINGUAL ENGLISH TRANSLATION & OUTPUT RULES for EVERY candidate in the input array (preserve exact "id"):
1. english_title: Clear, natural, plain-English title (max 140 chars). Always translate ANY non-English language (French, Dutch, Spanish, Italian, German, Swiss German, Romanian, Polish, Portuguese, Swedish, Norwegian, Danish, Finnish, etc.) completely into English.
2. buyer_demand: 2 concrete plain-English sentences describing WHAT the buyer explicitly wants built, designed, redesigned, migrated, integrated, maintained, or automated — grounded ONLY in the provided notice text, open lot, specs, and quoted evidence.
3. matched_services: Array of 1–3 exact labels copied verbatim from the allowed services above (empty array [] if not_relevant).
4. requirement_bullets: Array of 2–4 concise plain-English bullet strings listing ONLY real buyer requirements, lot scope, technical constraints, or restrictions actually mentioned in the input text.
5. fit_score (0–10 integer):
   - 8–10: Explicit Salesforce, HubSpot, CRM implementation/platform, or website design/redesign/development RFP with clear scope, active open deadline, and viable remote consulting/build fit.
   - 6–7: Genuine in-scope RFP where non-English proposal or local partner may be needed.
   - 0–4: License-only, migrating off platform, generic digital transformation without our 8 scopes, closed lot, or contract award.
6. eligibility_risk: "low", "medium", or "high". ("high" if domestic-only, clearance required, or restricted supply arrangement; "medium" if non-English proposal or likely needs local partner; "low" if open English/international tender.)
7. remote_status: "yes", "no", or "unclear".
8. estimated_value: Short text like "EUR 250k", "GBP 120k", "USD 50k", or "" if not stated.
9. deadline: YYYY-MM-DD if stated in notice or page text, else "".
10. bid_verdict: "Recommended Bid" (fit_score >= 7 and valid services), "Check Eligibility" (fit_score 5–6 and valid services), or "Low Demand / Skip" (fit_score <= 4 or not_relevant).
11. reason: One plain-English sentence naming the exact lot/spec/document evidence and explaining why this matches (or fails) our 8 focus keywords.`;

const BATCH_RESPONSE_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Exact RFP id from the input.' },
      work_type: {
        type: 'string',
        enum: ['salesforce', 'hubspot', 'crm_implementation', 'web_design', 'not_relevant'],
      },
      fit_score: { type: 'integer' },
      english_title: { type: 'string' },
      buyer_demand: { type: 'string' },
      matched_services: {
        type: 'array',
        items: { type: 'string' },
      },
      requirement_bullets: {
        type: 'array',
        items: { type: 'string' },
      },
      deadline: { type: 'string' },
      eligibility_risk: { type: 'string', enum: ['low', 'medium', 'high'] },
      remote_status: { type: 'string', enum: ['yes', 'no', 'unclear'] },
      estimated_value: { type: 'string' },
      bid_verdict: {
        type: 'string',
        enum: ['Recommended Bid', 'Check Eligibility', 'Low Demand / Skip'],
      },
      reason: { type: 'string' },
    },
    required: [
      'id',
      'work_type',
      'fit_score',
      'english_title',
      'buyer_demand',
      'matched_services',
      'requirement_bullets',
      'deadline',
      'eligibility_risk',
      'remote_status',
      'estimated_value',
      'bid_verdict',
      'reason',
    ],
  },
};

function getCachePath(dataDir: string): string {
  return path.join(dataDir, 'rfp_seen_ai.json');
}

function loadAiCache(dataDir: string): Record<string, CachedQualification> {
  try {
    const file = getCachePath(dataDir);
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, CachedQualification>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveAiCache(dataDir: string, cache: Record<string, CachedQualification>) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${getCachePath(dataDir)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf-8');
    fs.renameSync(tmp, getCachePath(dataDir));
  } catch {
    // ignore cache write failures
  }
}

function hashCandidate(c: RawCandidate): string {
  const input = `${PROMPT_VERSION}||${c.title}||${c.matchedLotId || ''}||${c.matchedLotDeadline || c.deadline}||${(c.matchedEvidence || []).join('|').slice(0, 1200)}||${(c.deepSpecsText || '').slice(0, 1500)}||${c.descProc.slice(0, 2000)}||${c.descLot.slice(0, 800)}||${c.eligibilityNotes || ''}||${c.estimatedValue || ''}`;
  return crypto.createHash('sha1').update(input).digest('hex').slice(0, 16);
}

function isPublicHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    ) {
      return false;
    }
    if (net.isIP(host)) {
      if (
        host.startsWith('10.') ||
        host.startsWith('127.') ||
        host.startsWith('192.168.') ||
        host.startsWith('169.254.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(host)
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function fetchPublicPageText(url: string, maxChars = 4000): Promise<string> {
  if (!isPublicHttpUrl(url)) return '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; TenderScout/2.0)',
        Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9',
      },
    });
    if (!resp.ok) return '';
    const ct = resp.headers.get('content-type') || '';
    if (!ct.includes('text/') && !ct.includes('html') && !ct.includes('json')) return '';
    const html = await resp.text();
    const cleaned = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
      .replace(/<footer[\s\S]*?<\/footer>/gi, ' ');
    return stripHtml(cleaned).slice(0, maxChars);
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is missing in Settings > Secrets. Add a Gemini API key to translate and qualify RFPs.',
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function isTransientRetryable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (/per day|daily|PERMISSION_DENIED|API_KEY_INVALID|400|401|403/i.test(msg)) return false;
  return /\b(500|502|503|504|UNAVAILABLE|ETIMEDOUT|ECONNRESET)\b/i.test(msg);
}

function formatGeminiError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/PERMISSION_DENIED|API_KEY_INVALID|401|403/i.test(msg)) {
    return `Gemini API key error (${msg}). Please check your key in Settings > Secrets.`;
  }
  if (/RESOURCE_EXHAUSTED|429/i.test(msg)) {
    return `Gemini API rate limit reached (429): ${msg}. Wait briefly or select a paid API key in Settings > Secrets.`;
  }
  return `Gemini qualification failed: ${msg}`;
}

function parseQualifiedItem(
  parsed: Record<string, unknown>,
  candidate: RawCandidate,
): RfpAiQualification {
  const workTypeRaw = String(parsed.work_type || 'not_relevant').toLowerCase();
  const workType: WorkType =
    workTypeRaw === 'salesforce' ||
    workTypeRaw === 'hubspot' ||
    workTypeRaw === 'crm_implementation' ||
    workTypeRaw === 'web_design'
      ? (workTypeRaw as WorkType)
      : 'not_relevant';

  const fitScore =
    workType === 'not_relevant'
      ? 0
      : Math.max(0, Math.min(10, Math.round(Number(parsed.fit_score ?? 0))));
  const riskRaw = String(parsed.eligibility_risk || 'medium').toLowerCase();
  const eligibilityRisk: EligibilityRisk =
    riskRaw === 'low' || riskRaw === 'high' ? riskRaw : 'medium';

  const remoteStatus = String(parsed.remote_status || '').toLowerCase();
  const remoteOk: boolean | null =
    remoteStatus === 'yes' ? true : remoteStatus === 'no' ? false : null;

  const allowedSet = new Set<string>(ALL_ALLOWED_SERVICES);
  const rawServices = Array.isArray(parsed.matched_services) ? parsed.matched_services : [];
  const matchedServices = rawServices
    .map((s) => String(s || '').trim())
    .filter((s) => allowedSet.has(s))
    .slice(0, 4);

  const rawBullets = Array.isArray(parsed.requirement_bullets) ? parsed.requirement_bullets : [];
  const requirementBullets = rawBullets
    .map((b) => String(b || '').trim())
    .filter(Boolean)
    .slice(0, 5);

  const verdictRaw = String(parsed.bid_verdict || '');
  const bidVerdict: BidVerdict =
    workType === 'not_relevant' || fitScore < 5
      ? 'Low Demand / Skip'
      : verdictRaw === 'Recommended Bid' || verdictRaw === 'Check Eligibility'
        ? verdictRaw
        : fitScore >= 7
          ? 'Recommended Bid'
          : 'Check Eligibility';

  const parsedDeadline = parseFlexibleDateYmd(parsed.deadline);
  return {
    workType,
    fitScore,
    englishTitle: String(parsed.english_title || candidate.title).trim().slice(0, 180),
    buyerDemand: String(parsed.buyer_demand || '').trim(),
    matchedServices,
    requirementBullets,
    deadline: candidate.deadline || parsedDeadline,
    eligibilityRisk,
    remoteOk,
    estimatedValue: String(parsed.estimated_value || candidate.estimatedValue || '').trim(),
    bidVerdict,
    reason: String(parsed.reason || '').trim(),
  };
}

async function qualifyBatch(
  ai: GoogleGenAI,
  batch: RawCandidate[],
  today: string,
): Promise<Map<string, RfpAiQualification>> {
  const enriched = await Promise.all(
    batch.map(async (c) => {
      let text = [c.descProc, c.descLot].filter(Boolean).join(' ').trim();
      if (
        (c.source.startsWith('SerpAPI') || c.source.startsWith('Manual') || c.source.startsWith('Global')) &&
        text.length < 400
      ) {
        const extra = await fetchPublicPageText(c.url);
        if (extra) text = `${text} ${extra}`.trim();
      }
      return {
        id: c.id,
        source: c.source,
        title: c.title,
        englishCategory: c.englishCategory || '',
        buyer: c.issuingOrganisation,
        matchedLot: c.matchedLotId
          ? `${c.matchedLotId}${c.matchedLotTitle ? ` — ${c.matchedLotTitle}` : ''} (status: ${c.lotStatus || 'open'}, deadline: ${c.matchedLotDeadline || c.deadline || 'unknown'})`
          : 'Single/Notice-level',
        evidenceSources: (c.evidenceSources || []).join(', '),
        quotedPlatformEvidence: (c.matchedEvidence || []).slice(0, 5).join(' | '),
        documentScanNote: c.documentScanNote || '',
        eligibilityNotes: c.eligibilityNotes || '',
        noticeType: c.noticeType,
        published: c.publishedDate || '',
        deadline: c.matchedLotDeadline || c.deadline || '',
        estimatedValue: c.estimatedValue || '',
        description: [c.deepSpecsText ? `SPECS/DOCS: ${c.deepSpecsText.slice(0, 2500)}` : '', text]
          .filter(Boolean)
          .join('\n')
          .slice(0, 6000),
      };
    }),
  );

  const userInput = `Today's date: ${today}\nStrictly evaluate ALL ${enriched.length} tenders against our 8 focus areas (Salesforce, HubSpot, CRM implementation, CRM platform, website design, website redesign, website development, web design services) while rejecting awards, expired tenders, and generic digital transformation. Translate any non-English text into clear English. Return a JSON array with one object per input id.\n\n${JSON.stringify(enriched, null, 2)}`;

  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const interaction = await ai.interactions.create({
        model: AI_MODEL,
        system_instruction: SYSTEM_PROMPT,
        input: userInput,
        store: false,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: BATCH_RESPONSE_SCHEMA,
        },
      });

      const rawText = (interaction.output_text || '').trim();
      if (!rawText) {
        throw new Error('Gemini returned an empty response.');
      }
      const start = rawText.indexOf('[');
      const end = rawText.lastIndexOf(']');
      const jsonStr = start >= 0 && end > start ? rawText.slice(start, end + 1) : rawText;
      const arr = JSON.parse(jsonStr) as Array<Record<string, unknown>>;
      if (!Array.isArray(arr)) {
        throw new Error('Gemini response was not a JSON array.');
      }

      const byId = new Map(batch.map((c) => [c.id, c]));
      const out = new Map<string, RfpAiQualification>();
      for (const item of arr) {
        const id = String(item?.id || '').trim();
        const cand = byId.get(id);
        if (cand) {
          out.set(id, parseQualifiedItem(item, cand));
        }
      }
      return out;
    } catch (err) {
      lastErr = err;
      if (attempt < 1 && isTransientRetryable(err)) {
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      throw new Error(formatGeminiError(err));
    }
  }

  throw new Error(formatGeminiError(lastErr));
}

export async function qualifyCandidatesWithGemini(
  candidates: RawCandidate[],
  options: { dataDir: string; forceRescore?: boolean },
): Promise<{
  qualified: Map<string, RfpAiQualification>;
  newlyScoredCount: number;
  cachedCount: number;
}> {
  const results = new Map<string, RfpAiQualification>();
  if (candidates.length === 0) {
    return { qualified: results, newlyScoredCount: 0, cachedCount: 0 };
  }

  const cache = loadAiCache(options.dataDir);
  const today = formatDateYmd(new Date());
  const toScore: Array<{ candidate: RawCandidate; hash: string }> = [];
  let cachedCount = 0;

  for (const c of candidates) {
    const h = hashCandidate(c);
    const cached = cache[c.id];
    if (
      !options.forceRescore &&
      cached &&
      cached.version === PROMPT_VERSION &&
      cached.hash === h &&
      cached.result?.buyerDemand
    ) {
      results.set(c.id, cached.result);
      cachedCount += 1;
    } else {
      toScore.push({ candidate: c, hash: h });
    }
  }

  if (toScore.length === 0) {
    return { qualified: results, newlyScoredCount: 0, cachedCount };
  }

  const ai = getGeminiClient();
  let newlyScoredCount = 0;

  const batches: Array<typeof toScore> = [];
  for (let i = 0; i < toScore.length; i += BATCH_SIZE) {
    batches.push(toScore.slice(i, i + BATCH_SIZE));
  }

  for (let i = 0; i < batches.length; i += BATCH_CONCURRENCY) {
    const chunk = batches.slice(i, i + BATCH_CONCURRENCY);
    const settled = await Promise.allSettled(
      chunk.map(async (slice) => {
        const batchMap = await qualifyBatch(
          ai,
          slice.map((s) => s.candidate),
          today,
        );
        return { slice, batchMap };
      }),
    );

    let firstFatalErr: unknown = null;
    for (const outcome of settled) {
      if (outcome.status === 'rejected') {
        if (!firstFatalErr) firstFatalErr = outcome.reason;
        continue;
      }
      const { slice, batchMap } = outcome.value;
      for (const s of slice) {
        const qual = batchMap.get(s.candidate.id);
        if (qual) {
          results.set(s.candidate.id, qual);
          cache[s.candidate.id] = {
            hash: s.hash,
            version: PROMPT_VERSION,
            scoredAt: new Date().toISOString(),
            result: qual,
          };
          newlyScoredCount += 1;
        }
      }
    }
    if (firstFatalErr && newlyScoredCount === 0 && i === 0) {
      throw firstFatalErr;
    }
  }

  if (Object.keys(cache).length > 0) {
    saveAiCache(options.dataDir, cache);
  }

  return {
    qualified: results,
    newlyScoredCount,
    cachedCount,
  };
}
