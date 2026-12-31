export type PlatformTag =
  | 'Salesforce'
  | 'HubSpot'
  | 'Salesforce & HubSpot'
  | 'CRM Platform';

export type FetchKeywordMode = 'both' | 'salesforce' | 'hubspot' | 'all';
export type FetchWindowMode = 'open' | '90d' | '180d';
export type SearchKeyword =
  | 'Salesforce'
  | 'HubSpot'
  | 'CRM implementation'
  | 'CRM platform'
  | 'website design'
  | 'website redesign'
  | 'website development'
  | 'web design services';
export type WorkType =
  | 'salesforce'
  | 'hubspot'
  | 'crm_implementation'
  | 'not_relevant';
export type EligibilityRisk = 'low' | 'medium' | 'high';
export type BidVerdict = 'Recommended Bid' | 'Check Eligibility' | 'Low Demand / Skip';

export const RFP_KEYWORDS: readonly SearchKeyword[] = [
  'Salesforce',
  'HubSpot',
  'CRM implementation',
  'CRM platform',
  'website design',
  'website redesign',
  'website development',
  'web design services',
] as const;

export const ALLOWED_SALESFORCE_SERVICES = [
  'Salesforce implementation and customization',
  'Salesforce development and administration',
  'Salesforce CRM configuration',
  'Salesforce integrations and APIs',
  'Salesforce migration and modernization',
  'Salesforce maintenance and support',
  'Salesforce automation and AI solutions',
] as const;

export const ALLOWED_HUBSPOT_SERVICES = [
  'HubSpot implementation and onboarding',
  'HubSpot CRM development and customization',
  'HubSpot integrations and APIs',
  'HubSpot migration and modernization',
  'HubSpot workflows and automation',
  'HubSpot maintenance and support',
  'HubSpot AI solutions',
] as const;

export const ALLOWED_CRM_SERVICES = [
  'CRM implementation and customization',
  'CRM platform configuration and deployment',
  'CRM integrations and APIs',
  'CRM migration and modernization',
  'CRM maintenance and support',
] as const;

export interface TenderLotInfo {
  lotId: string;
  title: string;
  description: string;
  criteria: string;
  deadline: string;
  isClosed: boolean;
  docUrls: string[];
}

export interface SimpleRfp {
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
  // Deep document, specification & lot-level verification provenance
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
  // AI English translation, buyer demand & eligibility qualification
  englishTitle?: string;
  buyerDemand?: string;
  workType?: WorkType;
  fitScore?: number;
  eligibilityRisk?: EligibilityRisk;
  remoteOk?: boolean | null;
  estimatedValue?: string;
  bidVerdict?: BidVerdict;
  qualificationReason?: string;
}

export interface ApiSourceStatus {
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

export interface RawCandidate {
  id: string;
  source: string;
  url: string;
  documentUrls?: string[];
  portalVerified?: boolean;
  publishedDate: string;
  deadline: string;
  issuingOrganisation: string;
  issuerType: string;
  title: string;
  englishCategory?: string;
  descProc: string;
  descLot: string;
  deepSpecsText?: string;
  lots?: TenderLotInfo[];
  matchedLotId?: string;
  matchedLotTitle?: string;
  matchedLotDeadline?: string;
  lotStatus?: 'open' | 'closed' | 'unknown';
  matchedEvidence?: string[];
  evidenceSources?: string[];
  documentsScanned?: number;
  documentScanNote?: string;
  eligibilityNotes?: string;
  estimatedValue?: string;
  noticeType: string;
  matchedKeywords: SearchKeyword[];
}

export function formatUtcTimestamp(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export function formatDateYmd(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function formatDateNoDash(date: Date): string {
  return formatDateYmd(date).replace(/-/g, '');
}

export function parseFlexibleDateYmd(raw: unknown): string {
  const str = String(raw || '').trim();
  if (!str) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  const usMatch = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(str);
  if (usMatch) {
    return `${usMatch[3]}-${usMatch[1]}-${usMatch[2]}`;
  }
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    return formatDateYmd(parsed);
  }
  return '';
}

export function stripHtml(text: string): string {
  const entities: Record<string, string> = {
    '&nbsp;': ' ',
    '&amp;': '&',
    '&quot;': '"',
    '&#39;': "'",
    '&apos;': "'",
    '&ndash;': '–',
    '&mdash;': '—',
    '&hellip;': '…',
    '&rsquo;': '’',
    '&lsquo;': '‘',
    '&rdquo;': '”',
    '&ldquo;': '“',
    '&eacute;': 'é',
    '&egrave;': 'è',
    '&aacute;': 'á',
    '&oacute;': 'ó',
    '&uacute;': 'ú',
    '&ntilde;': 'ñ',
  };
  return text
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z]+;|&#\d+;/gi, (m) => {
      const low = m.toLowerCase();
      if (entities[low]) return entities[low];
      if (low.startsWith('&#')) {
        const code = Number(low.slice(2, -1));
        return Number.isFinite(code) ? String.fromCharCode(code) : ' ';
      }
      return ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

const EXPLICIT_SALESFORCE_RE =
  /\b(salesforce|mulesoft|agentforce|pardot|sfdc|force\.com|sales\s+cloud|service\s+cloud|marketing\s+cloud|experience\s+cloud|commerce\s+cloud|data\s+cloud|health\s+cloud|nonprofit\s+cloud|omnistudio)\b/i;

const EXPLICIT_HUBSPOT_RE =
  /\b(hubspot|hub\s*spot|hubspot\s+crm|hubspot\s+cms|sales\s+hub|marketing\s+hub|service\s+hub|operations\s+hub|content\s+hub)\b/i;

const SERVICE_INTENT_RE =
  /\b(implement|customiz|customis|develop|d[eé]velopp|desarroll|svilupp|ontwikkel|administ|configur|integrat|int[eé]grat|mulesoft|\bapi\b|apis|migrat|moderniz|modernis|maint|tierce maintenance|\btma\b|manutenzion|onderhoud|mantenimient|support|managed\s+service|assist|automat|workflow|onboarding|on-boarding|ai\b|artificial intelligence|agentforce|copilot|chatbot|evolution|adaptat|correctiv|consulting|conseil|consultor|advisory|upgrade|enhance|optimiz|optimis|deploy|deploi|rollout|solution|service|project|projet|proyect|progett)\b/i;

const LICENSE_ONLY_TITLE_RE =
  /\b(licen[cs]e?s?\s+only|suministro de licencias|adquisici[oó]n de licencias|aankoop van.*licenties|procurement of.*licen[cs]es?|purchase of.*licen[cs]es?|direct purchase.*licen[cs]es?|renewal of.*licen[cs]es?|software licen[cs]e renewal|subscription renewal)\b/i;

const STRONG_SERVICES_OVERRIDE_RE =
  /\b(implement|customiz|customis|development|d[eé]veloppements?|tierce maintenance|\btma\b|integrat|migration|moderniz|configuration|administration|onboarding|workflows?|automation|managed services?|technical assistance|consulting services?|application maintenance)\b/i;

const MIGRATING_OFF_SF_HS_RE =
  /\b(from salesforce to|migrating off salesforce|migrate off salesforce|move off salesforce|away from salesforce|replace salesforce with|replacing salesforce with|da piattaforma salesforce a|dalla piattaforma salesforce|migrazione da salesforce|sortir de salesforce|quitter salesforce|remplacer salesforce par|from hubspot to|migrating off hubspot|migrate off hubspot|away from hubspot|replace hubspot with|replacing hubspot with|remplacer hubspot par)\b/i;

const STAFFING_FRAMEWORK_TITLE_RE =
  /\b(inhuren ict-personeel|temporary staff|staffing agency|recruitment services|personnel hiring|temp staffing|interim staffing|resource augmentation framework)\b/i;

const EXPLICIT_CRM_RE =
  /\b(crm implementation|crm platform|crm solution|crm software|customer relationship management|crm system|crm deployment|crm migration|crm integration|crm maintenance|gestion de la relation client|relation client|relation usager|logiciel crm|crm-system)\b/i;

const AWARD_NOTICE_RE =
  /\b(contract award|award notice|awarded|attribution de march[eé]|avis d'attribution|adjudicaci[oó]n|adjudicado|gegunde opdracht|vergabe|vergebener auftrag|contrat attribu[eé]|concluded contract|contract result|award decision|notice of award|result of competition|call-off award|contract awarded)\b/i;

export function isAwardOrClosedTender(
  title: string,
  desc: string,
  noticeType: string,
  deadline: string,
  todayIso?: string,
): boolean {
  if (AWARD_NOTICE_RE.test(title)) return true;
  if (
    /\b(can|award|contract[-_]award|attribution|adjudication|result|direct[-_]award|abandonment|cancelled|canceled)\b/i.test(
      noticeType,
    )
  ) {
    return true;
  }
  if (todayIso && deadline && deadline < todayIso) {
    return true;
  }
  return false;
}

export function detectExplicitPlatform(
  title: string,
  desc: string,
): { salesforce: boolean; hubspot: boolean; crmPlatform: boolean } {
  const combined = `${title} ${desc}`;
  const sfDirect = /\bsalesforce\b|\bmulesoft\b|\bagentforce\b|\bpardot\b|\bsfdc\b|\bforce\.com\b/i.test(
    combined,
  );
  const sfCloudWithContext =
    EXPLICIT_SALESFORCE_RE.test(combined) && /\bsalesforce\b|\bcrm\b/i.test(combined);
  const hsDirect = /\bhubspot\b|\bhub\s*spot\b/i.test(combined);
  const hsHubWithContext =
    EXPLICIT_HUBSPOT_RE.test(combined) && /\bhubspot\b|\bcrm\b|\bmarketing automation\b/i.test(combined);
  const crmDirect = EXPLICIT_CRM_RE.test(combined);

  return {
    salesforce: sfDirect || sfCloudWithContext,
    hubspot: hsDirect || hsHubWithContext,
    crmPlatform: crmDirect,
  };
}

export function isMigratingOffPlatform(title: string, desc: string): boolean {
  return MIGRATING_OFF_SF_HS_RE.test(`${title} ${desc}`);
}

const NO_CONSULTANCY_SERVICES_RE =
  /\b(does not include (any )?(consultancy|consulting|implementation|development|operation|maintenance|support) services|excludes? (consultancy|consulting|implementation|development|further development) services|no (consultancy|consulting|implementation|development) services (are |will be )?included|only (covers?|includes?) (the )?(saas|software|licen[cs]es?|subscription)|software supply only|saas only|met through call-offs under .*existing framework)\b/i;

export function isPureLicenseOnly(title: string, desc: string): boolean {
  const combined = `${title} ${desc}`;
  if (NO_CONSULTANCY_SERVICES_RE.test(combined)) {
    return true;
  }
  const hasLicenseTitle = LICENSE_ONLY_TITLE_RE.test(title);
  if (hasLicenseTitle && !STRONG_SERVICES_OVERRIDE_RE.test(combined)) {
    return true;
  }
  const hasLicenseMentions = /\b(licen[cs]es?|licenties|licencias|subscriptions?)\b/i.test(combined);
  if (hasLicenseMentions && !SERVICE_INTENT_RE.test(title) && !STRONG_SERVICES_OVERRIDE_RE.test(desc)) {
    return true;
  }
  return false;
}

export function isStaffingFrameworkOnly(title: string, desc: string): boolean {
  if (!STAFFING_FRAMEWORK_TITLE_RE.test(title)) return false;
  // Reject broad Dutch/EU temp ICT staffing frameworks that merely mention Salesforce in a long list
  const titleExplicit = /\bsalesforce\b|\bhubspot\b/i.test(title);
  return !titleExplicit && !/\bsalesforce\s+(tma|implementation|migration|integration)\b/i.test(desc);
}

export function isGenuineKeywordMatch(
  title: string,
  desc: string,
  kw: SearchKeyword,
): boolean {
  const combined = `${title} ${desc}`;

  // Strict rejection of contract awards & past notices
  if (AWARD_NOTICE_RE.test(title)) {
    return false;
  }

  const detected = detectExplicitPlatform(title, desc);
  if (kw === 'Salesforce' && !detected.salesforce) return false;
  if (kw === 'HubSpot' && !detected.hubspot) return false;
  if ((kw === 'CRM implementation' || kw === 'CRM platform') && !detected.crmPlatform && !detected.salesforce && !detected.hubspot) {
    return false;
  }

  // Reject unrelated physical/hardware/training noise
  if (
    /\b(desktop computer|laptop computer|video camera|google maps api|colleague competency|grounds maintenance|grass cutting|catering services|cleaning services|hvac|plumbing|roadworks|vehicle fleet|solar panel)\b/i.test(
      title,
    ) &&
    !/\b(salesforce|hubspot)\b/i.test(title)
  ) {
    return false;
  }

  // Reject literal generic English "sales force" (field reps / salesforce training) unless capitalized Salesforce
  if (
    kw === 'Salesforce' &&
    !/Salesforce/.test(combined) &&
    /\bsalesforce\s+(training|effectiveness|enablement|team|staff|personnel)\b/i.test(combined) &&
    !/\bcrm\b/i.test(combined)
  ) {
    return false;
  }

  // Reject migrating away from Salesforce/HubSpot
  if (isMigratingOffPlatform(title, desc)) {
    return false;
  }

  // Reject pure license resale with zero services
  if (isPureLicenseOnly(title, desc)) {
    return false;
  }

  // Reject broad temp ICT staffing frameworks
  if (isStaffingFrameworkOnly(title, desc)) {
    return false;
  }

  if (kw === 'CRM implementation' || kw === 'CRM platform') {
    return (
      SERVICE_INTENT_RE.test(combined) ||
      /\b(crm implementation|crm platform|crm deployment|crm migration|crm integration)\b/i.test(
        title,
      )
    );
  }

  // Require at least one explicit keyword directly in title OR genuine service intent in description
  const kwRe = kw === 'Salesforce' ? /\b(salesforce|mulesoft|agentforce|pardot|sfdc)\b/i : /\b(hubspot|hub\s*spot)\b/i;
  if (kwRe.test(title)) return true;

  return kwRe.test(desc) && SERVICE_INTENT_RE.test(combined);
}

export function detectKeywordsInText(
  title: string,
  desc: string,
  allowed: SearchKeyword[],
): SearchKeyword[] {
  const found: SearchKeyword[] = [];
  for (const kw of allowed) {
    if (isGenuineKeywordMatch(title, desc, kw)) {
      found.push(kw);
    }
  }
  return found;
}

export function normalizeForDedup(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(the|and|for|of|in|de|du|des|la|le|les|et|pour|und|der|die|das|van|het|een|notice|tender|rfp|standard|renewal)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
