// server.ts
import "dotenv/config";
import ExcelJS from "exceljs";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import { createServer as createViteServer } from "vite";
var PORT = 3e3;
var ROOT_DIR = path.resolve(process.cwd());
var DATA_DIR = path.join(ROOT_DIR, "data");
var RFPS_JSON = path.join(DATA_DIR, "rfps.json");
var RFPS_CSV = path.join(DATA_DIR, "rfps.csv");
var RFPS_XLSX = path.join(DATA_DIR, "rfps.xlsx");
var META_JSON = path.join(DATA_DIR, "simple_status.json");
var TED_API_URL = "https://api.ted.europa.eu/v3/notices/search";
var WB_API_URL = "https://search.worldbank.org/api/v2/procnotices";
var UK_CF_API_URL = "https://www.contractsfinder.service.gov.uk/Published/Notices/OCDS/Search";
var UK_CF_SEARCH_API_URL = "https://www.contractsfinder.service.gov.uk/api/rest/2/search_notices/json";
var UK_FTS_API_URL = "https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages";
var AUSTENDER_API_BASE = "https://api.tenders.gov.au/ocds/findByDates/contractPublished";
var USER_AGENT = "TenderScout-Simple-Agent/1.0";
var EXCEL_HEADERS = [
  "RFP ID",
  "First Seen At",
  "Last Seen At",
  "Source",
  "Source URL",
  "Published Date",
  "Issuing Organisation",
  "Issuer Type",
  "CRM Platform",
  "Service Scope",
  "Requirement Summary"
];
var ALLOWED_URL_PREFIXES = [
  "https://ted.europa.eu/",
  "https://projects.worldbank.org/",
  "https://www.contractsfinder.service.gov.uk/",
  "https://www.find-tender.service.gov.uk/",
  "https://www.tenders.gov.au/"
];
var DEFAULT_API_SOURCES = [
  {
    id: "ted-eu",
    name: "TED EU Official API v3",
    region: "Europe (EU + EEA)",
    status: "idle",
    httpStatus: null,
    matchedCount: 0,
    scannedCount: 0,
    lastCheckedAt: null,
    error: null
  },
  {
    id: "world-bank",
    name: "World Bank Procurement API v2",
    region: "Global Projects",
    status: "idle",
    httpStatus: null,
    matchedCount: 0,
    scannedCount: 0,
    lastCheckedAt: null,
    error: null
  },
  {
    id: "uk-cf",
    name: "UK Contracts Finder OCDS",
    region: "United Kingdom",
    status: "idle",
    httpStatus: null,
    matchedCount: 0,
    scannedCount: 0,
    lastCheckedAt: null,
    error: null
  },
  {
    id: "uk-fts",
    name: "UK Find a Tender OCDS",
    region: "UK High-Value",
    status: "idle",
    httpStatus: null,
    matchedCount: 0,
    scannedCount: 0,
    lastCheckedAt: null,
    error: null
  },
  {
    id: "austender",
    name: "AusTender OCDS API",
    region: "Australia (Federal)",
    status: "idle",
    httpStatus: null,
    matchedCount: 0,
    scannedCount: 0,
    lastCheckedAt: null,
    error: null
  }
];
var BUYER_LEGAL_TYPE_MAP = {
  cga: "Central Government Authority",
  ra: "Regional Authority",
  la: "Local Authority",
  "body-pl": "Public Law Body",
  "body-pl-cga": "Public Law Body (Central Gov)",
  "body-pl-ra": "Public Law Body (Regional)",
  "body-pl-la": "Public Law Body (Local)",
  "pub-undert": "Public Undertaking",
  "pub-undert-cga": "Public Undertaking (Central Gov)",
  "pub-undert-ra": "Public Undertaking (Regional)",
  "pub-undert-la": "Public Undertaking (Local)",
  "spec-rights-entity": "Utility / Special Rights Entity",
  "eu-ins-bod-ag": "EU Institution / Agency",
  "int-org": "International Organisation",
  "org-sub": "Subsidised Organisation",
  "grp-p-aut": "Group of Public Authorities"
};
var MAIN_ACTIVITY_MAP = {
  "gen-pub": "General Public Services",
  econ: "Economic & Financial Affairs",
  "econ-aff": "Economic & Financial Affairs",
  "hc-am": "Transport / Infrastructure",
  health: "Healthcare Authority",
  educ: "Education Sector",
  env: "Environment Agency",
  electricity: "Energy / Utility",
  gas: "Energy / Utility",
  water: "Water Utility",
  rail: "Rail / Transport Operator",
  "urb-rl": "Urban Transit Operator",
  defence: "Defence Authority",
  "pub-os": "Public Order & Safety",
  soc: "Social Protection",
  rcr: "Culture & Recreation"
};
function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}
function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch {
    return fallback;
  }
}
function writeJsonAtomic(filePath, data) {
  ensureDataDir();
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf-8");
  fs.renameSync(tmp, filePath);
}
function defaultMeta() {
  return {
    apiName: "5 Free Open RFP APIs (Zero Keys)",
    apiUrl: TED_API_URL,
    apiStatus: "idle",
    lastHttpStatus: null,
    lastCheckedAt: null,
    lastError: null,
    lastKeywordMode: "all-crm",
    lastWindowMode: "open",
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
      keywordMode: "all-crm",
      windowMode: "open",
      nextRunAt: new Date(Date.now() + 3600 * 1e3).toISOString(),
      lastAutoRunAt: null
    },
    logs: []
  };
}
var ENV_FILE = path.join(ROOT_DIR, ".env");
function persistEnvVar(key, value) {
  try {
    if (value) {
      process.env[key] = value;
    } else {
      delete process.env[key];
    }
    const existing = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, "utf-8") : "# Pre-connected Google Sheet & Webhook URLs\n";
    const lines = existing.split(/\r?\n/);
    const nextLine = `${key}=${value || ""}`;
    let replaced = false;
    const updated = lines.map((line) => {
      if (new RegExp(`^\\s*${key}\\s*=`).test(line)) {
        replaced = true;
        return nextLine;
      }
      return line;
    });
    if (!replaced) {
      if (updated.length > 0 && updated[updated.length - 1] !== "") updated.push("");
      updated.push(nextLine);
    }
    fs.writeFileSync(ENV_FILE, `${updated.join("\n").replace(/\n+$/, "\n")}`, "utf-8");
  } catch {
  }
}
function getEnvGoogleSheetUrl() {
  const raw = (process.env.GOOGLE_SHEET_URL || process.env.GOOGLE_SHEET_ID || "").trim();
  if (!raw || !isValidGoogleSheetUrl(raw)) return null;
  return normalizeGoogleSheetUrl(raw);
}
function getEnvAppsScriptWebhookUrl() {
  const raw = (process.env.GOOGLE_APPS_SCRIPT_WEBHOOK_URL || process.env.GOOGLE_WEBHOOK_URL || "").trim();
  if (!raw || !isValidAppsScriptWebhookUrl(raw)) return null;
  return normalizeAppsScriptWebhookUrl(raw);
}
function loadMeta() {
  const m = readJson(META_JSON, {});
  const def = defaultMeta();
  const savedSources = Array.isArray(m.apiSources) ? m.apiSources : [];
  const mergedSources = DEFAULT_API_SOURCES.map((base) => {
    const found = savedSources.find((s) => s && s.id === base.id);
    return found ? { ...base, ...found } : { ...base };
  });
  const savedWebhookUrl = typeof m.googleWebhookUrl === "string" && isValidAppsScriptWebhookUrl(m.googleWebhookUrl) ? normalizeAppsScriptWebhookUrl(m.googleWebhookUrl) : null;
  const savedSheetUrl = typeof m.googleSheetUrl === "string" && isValidGoogleSheetUrl(m.googleSheetUrl) ? normalizeGoogleSheetUrl(m.googleSheetUrl) : null;
  return {
    ...def,
    ...m,
    apiName: def.apiName,
    googleWebhookUrl: savedWebhookUrl || getEnvAppsScriptWebhookUrl(),
    googleSheetUrl: savedSheetUrl || getEnvGoogleSheetUrl(),
    apiSources: mergedSources,
    automation: {
      ...def.automation,
      ...m.automation || {}
    },
    logs: Array.isArray(m.logs) ? m.logs : []
  };
}
function saveMeta(meta) {
  writeJsonAtomic(META_JSON, { ...meta, logs: meta.logs.slice(0, 50) });
}
function formatUtcTimestamp(date) {
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}
function formatDateYmd(date) {
  return date.toISOString().slice(0, 10);
}
function formatDateNoDash(date) {
  return formatDateYmd(date).replace(/-/g, "");
}
function parseFlexibleDateYmd(raw) {
  const str = String(raw || "").trim();
  if (!str) return "";
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    return formatDateYmd(parsed);
  }
  return "";
}
function stripHtml(text) {
  const entities = {
    "&nbsp;": " ",
    "&amp;": "&",
    "&quot;": '"',
    "&#39;": "'",
    "&apos;": "'",
    "&ndash;": "\u2013",
    "&mdash;": "\u2014",
    "&hellip;": "\u2026",
    "&rsquo;": "\u2019",
    "&lsquo;": "\u2018",
    "&rdquo;": "\u201D",
    "&ldquo;": "\u201C",
    "&eacute;": "\xE9",
    "&egrave;": "\xE8",
    "&aacute;": "\xE1",
    "&oacute;": "\xF3",
    "&uacute;": "\xFA",
    "&ntilde;": "\xF1"
  };
  return text.replace(/<[^>]+>/g, " ").replace(/&[a-z]+;|&#\d+;/gi, (m) => {
    const low = m.toLowerCase();
    if (entities[low]) return entities[low];
    if (low.startsWith("&#")) {
      const code = Number(low.slice(2, -1));
      return Number.isFinite(code) ? String.fromCharCode(code) : " ";
    }
    return " ";
  }).replace(/\s+/g, " ").trim();
}
function loadSavedRfps() {
  const raw = readJson(RFPS_JSON, []);
  if (!Array.isArray(raw)) return [];
  const today = formatDateYmd(/* @__PURE__ */ new Date());
  return raw.map((r) => {
    if (!r || typeof r !== "object") return null;
    const id = typeof r.id === "string" ? r.id : "";
    const url = typeof r.url === "string" ? r.url : "";
    const crmRaw = r.crmPlatform ?? r.platform;
    if (!id || !ALLOWED_URL_PREFIXES.some((prefix) => url.startsWith(prefix)) || crmRaw !== "Salesforce" && crmRaw !== "HubSpot" && crmRaw !== "Salesforce & HubSpot" && crmRaw !== "CRM Platform") {
      return null;
    }
    const deadline = typeof r.deadline === "string" ? r.deadline : "";
    return {
      id,
      firstSeenAt: typeof r.firstSeenAt === "string" && r.firstSeenAt ? r.firstSeenAt : formatUtcTimestamp(/* @__PURE__ */ new Date()),
      lastSeenAt: typeof r.lastSeenAt === "string" && r.lastSeenAt ? r.lastSeenAt : formatUtcTimestamp(/* @__PURE__ */ new Date()),
      source: typeof r.source === "string" && r.source ? r.source : "TED EU Official API v3",
      url,
      publishedDate: typeof r.publishedDate === "string" ? r.publishedDate : "",
      issuingOrganisation: typeof r.issuingOrganisation === "string" && r.issuingOrganisation ? r.issuingOrganisation : "Public Sector Buyer",
      issuerType: typeof r.issuerType === "string" && r.issuerType ? r.issuerType : "Public Sector Buyer",
      crmPlatform: crmRaw,
      serviceScope: typeof r.serviceScope === "string" && r.serviceScope ? r.serviceScope : "CRM Services",
      requirementSummary: typeof r.requirementSummary === "string" && r.requirementSummary ? r.requirementSummary : "",
      title: typeof r.title === "string" && r.title ? r.title : void 0,
      deadline,
      isOpen: Boolean(deadline && deadline >= today)
    };
  }).filter((r) => r !== null);
}
function flattenTed(val, preferEnglish = true) {
  if (val == null) return "";
  if (typeof val === "string") return val.replace(/\s+/g, " ").trim();
  if (Array.isArray(val)) {
    const parts = val.map((item) => flattenTed(item, preferEnglish)).filter(Boolean);
    return [...new Set(parts)].join(" | ");
  }
  if (typeof val === "object") {
    const obj = val;
    if (preferEnglish) {
      if ("eng" in obj) {
        const eng = flattenTed(obj.eng, true);
        if (eng) return eng;
      }
      if ("ENG" in obj) {
        const eng = flattenTed(obj.ENG, true);
        if (eng) return eng;
      }
    }
    for (const v of Object.values(obj)) {
      const out = flattenTed(v, preferEnglish);
      if (out) return out;
    }
  }
  return String(val).replace(/\s+/g, " ").trim();
}
function decodeIssuerType(legalRaw, activityRaw) {
  const legalCodes = flattenTed(legalRaw).toLowerCase().split(/[\s,|]+/).filter(Boolean);
  const actCodes = flattenTed(activityRaw).toLowerCase().split(/[\s,|]+/).filter(Boolean);
  for (const code of legalCodes) {
    if (BUYER_LEGAL_TYPE_MAP[code]) {
      const actLabel = actCodes.map((c) => MAIN_ACTIVITY_MAP[c]).find(Boolean);
      return actLabel ? `${BUYER_LEGAL_TYPE_MAP[code]} (${actLabel})` : BUYER_LEGAL_TYPE_MAP[code];
    }
  }
  for (const code of actCodes) {
    if (MAIN_ACTIVITY_MAP[code]) return `${MAIN_ACTIVITY_MAP[code]} Buyer`;
  }
  return "Public Sector Organisation";
}
function truncateText(text, maxLen) {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}\u2026`;
}
function isPlaceholderDescription(text) {
  const low = text.trim().toLowerCase();
  if (!low || low.length < 15) return true;
  return low === "zie bestek." || low === "zie bestek" || low.startsWith("see tender documents") || low.startsWith("voir documents") || low.startsWith("siehe vergabeunterlagen");
}
function detectKeywordsInText(title, desc, allowed) {
  const found = [];
  for (const kw of allowed) {
    if (isGenuineCrmMatch(title, desc, kw)) {
      found.push(kw);
    }
  }
  return found;
}
function isGenuineCrmMatch(title, desc, kw) {
  const combined = `${title} ${desc}`;
  if (kw === "CRM") {
    const hasCrmContext = /\b(crm|customer relationship|kundenmanagement|relation client|klantcontact|relaci[oó]n con clientes|gesti[oó]n.*client|marknadsföringskampanjer)\b/i.test(
      combined
    );
    if (!hasCrmContext) return false;
    if (/\b(certified reference material|crew resource management|cultural resource management|clinical research management|credit risk management|carbon risk)\b/i.test(
      combined
    )) {
      return false;
    }
    const hasSfOrHs = /\b(salesforce|hubspot)\b/i.test(combined);
    if (!hasSfOrHs && /\b(dynamics 365|microsoft dynamics|ms dynamics|adobe experience manager|sap crm|odoo|zoho|oracle siebel|pipedrive|sugarcrm|superoffice|lime crm|upsales)\b/i.test(
      combined
    )) {
      return false;
    }
    if (/\b(park facilities|waste management|grounds maintenance|meter data|credit officer|excavation|catering services|cleaning services)\b/i.test(
      combined
    )) {
      return false;
    }
    return /\b(software|platform|system|syst[èe]me|sistema|systemu|outil|solution|consult|konsult|implement|implantaci[oó]n|integrat|licen[cs]|mi[gɡ]rat|maint|serwis|support|cloud|saas|digital|portal|package|campaign|marketing|rozwojowych)\b/i.test(
      combined
    );
  }
  const kwRe = new RegExp(`\\b${kw}\\b`, "i");
  if (kwRe.test(title)) return true;
  if (!kwRe.test(desc)) return false;
  if (kw === "Salesforce" && /\bsalesforce\s+(training|effectiveness|enablement|team|staff|personnel)\b/.test(desc) && !/Salesforce/.test(desc)) {
    return false;
  }
  if (/\b(desktop computer|laptop computer|video camera|google maps api|colleague competency)\b/i.test(title) && !/\b(salesforce|hubspot)\s+(crm|licen[cs]|implementation|support|maintenance|cloud|migration|platform)\b/i.test(desc)) {
    return false;
  }
  if (/\bsalesforce certified developer\b/i.test(desc) && !/\b(crm|software|platform|portal|digital)\b/i.test(title)) {
    return false;
  }
  return true;
}
function translateCommonEuProcurementText(raw) {
  let text = raw.replace(/\s+/g, " ").trim();
  if (!text) return "";
  const replacements = [
    [/^GARA EUROPEA A PROCEDURA APERTA PER L[’']AFFIDAMENTO DELL[’']UPGRADE DI APPLICATIVI IN AMBITO FIELD SERVICES DA PIATTAFORMA SALESFORCE A PIATTAFORMA GEOCALL-NEXTGEN$/i, "EU Open Tender: Upgrade of Field Services Apps from Salesforce to Geocall-NextGen"],
    [/\bUsługi serwisu i prac rozwojowych dla systemu CRM wraz z dostawą licencji\b/gi, "Maintenance & development services for CRM system with license supply"],
    [/\bUsługi serwisu i prac rozwojowych\b/gi, "Maintenance & development services"],
    [/\bwraz z dostawą licencji\b/gi, "with license supply"],
    [/\bdla systemu CRM\b/gi, "for CRM system"],
    [/\bOUTIL DE GESTION RELATION CLIENT DE LA DSR\s*\(CRM\)/gi, "Customer Relationship Management Tool (CRM) for DSR"],
    [/\bOUTIL DE GESTION RELATION CLIENT\b/gi, "Customer Relationship Management Tool"],
    [/\bCRM-konsult f[öo]r administration av marknadsf[öo]ringskampanjer\b/gi, "CRM consultant for marketing campaigns administration"],
    [/\bServicio de Implantaci[oó]n, Migraci[oó]n, Integraci[oó]n, Licenciamiento\b/gi, "Implementation, Migration, Integration & Licensing Service"],
    [/\bBeschaffung eines Dashboards\b/gi, "Procurement of a dashboard"],
    [/\bBereitstellung und Wartung\b/gi, "Provision and maintenance"],
    [/\bGara europea a procedura aperta per l[’']affidamento\b/gi, "EU Open Tender for"],
    [/\bPrestations de Tierce Maintenance Applicative\s*\(TMA\)\s*de l['’]application\b/gi, "Third-Party Application Maintenance (TMA) for application"],
    [/\bPrestations de Tierce Maintenance Applicative\b/gi, "Third-Party Application Maintenance (TMA)"],
    [/\bSuministro de licencias CRM:\s*licencias\b/gi, "Supply of CRM licenses:"],
    [/\bSuministro de licencias\b/gi, "Supply of licenses"],
    [/\bAankoop van\b/gi, "Purchase of"],
    [/\bContrataci[oó]n de un servicio integral de\b/gi, "Contracting full-service"],
    [/\bContrataci[oó]n de Servicios de\b/gi, "Contracting services for"],
    [/\bConsultor[ií]a para el desarrollo e implementaci[oó]n\b/gi, "Consulting for development & implementation"],
    [/\bRecrutement d['’]un Cabinet pour la mise en place d['’]un syst[èe]me\b/gi, "Hiring consultancy to implement a system"],
    [/\bcreaci[oó]n de contenidos,?\s*gesti[oó]n multiling[üu]e,?\s*administraci[oó]n de CMS y email marketing\b/gi, "content creation, multilingual management, CMS administration & email marketing"],
    [/\bdel sistema CRM\b/gi, "of CRM system"],
    [/\blicenciamiento\b/gi, "licensing"],
    [/\blicencias\b/gi, "licenses"],
    [/\blicenties van\b/gi, "licenses for"],
    [/\bmigraci[oó]n\b/gi, "migration"],
    [/\bintegraci[oó]n\b/gi, "integration"],
    [/\bmantenimiento\b/gi, "maintenance"],
    [/\bsoporte\b/gi, "support"],
    [/\bdesarrollo\b/gi, "development"],
    [/\bimplantaci[oó]n\b/gi, "implementation"],
    [/\bonderhoud\b/gi, "maintenance"],
    [/\bimplementatie\b/gi, "implementation"],
    [/\bdienstleistungen\b/gi, "services"],
    [/\bwartung\b/gi, "maintenance"],
    [/\bbeschaffung\b/gi, "procurement"],
    [/\bda piattaforma\b/gi, "from platform"],
    [/\ba piattaforma\b/gi, "to platform"],
    [/\bmarknadsf[öo]ringskampanjer\b/gi, "marketing campaigns"]
  ];
  for (const [pattern, replacement] of replacements) {
    text = text.replace(pattern, replacement);
  }
  return text.replace(/\s+/g, " ").trim();
}
function toEnglishRfpTitle(rawTitle, englishCategory) {
  const translated = translateCommonEuProcurementText(rawTitle);
  const catParts = (englishCategory || "").split(/\s+[–-]\s+/).map((p) => p.trim()).filter(Boolean);
  const engPrefix = catParts.length >= 2 ? `${catParts[0]} (${catParts[1]})` : "";
  const hasNonAscii = /[^\x00-\x7F]/.test(translated);
  if (engPrefix && hasNonAscii && !translated.toLowerCase().startsWith(catParts[0].toLowerCase())) {
    return `${engPrefix}: ${translated}`;
  }
  return translated || englishCategory || rawTitle;
}
function analyzePitchScopeAndSummary(params) {
  const bestDesc = !isPlaceholderDescription(params.descProc) ? params.descProc : !isPlaceholderDescription(params.descLot) ? params.descLot : "";
  const combinedText = `${params.title} ${bestDesc} ${params.descLot}`.toLowerCase();
  const cleanTitle = toEnglishRfpTitle(params.title, params.englishCategory);
  const scopes = [];
  if (/(da piattaforma salesforce a|\bfrom salesforce to\b|migrating off salesforce|replace salesforce)/i.test(combinedText)) {
    scopes.push("Migration Off Salesforce");
  }
  if (/\b(artificial intelligence|generative ai|ai agent|ai assistant|chatbot|copilot|llm|inteligencia artificial|intelligence artificielle|intelligenza artificiale)\b/i.test(combinedText)) {
    scopes.push("AI & Automation");
  }
  if (/(licen[cs]|appexchange|sales cloud|marketing cloud|service cloud|saas|subscription|aankoop|adquisici[oó]n|suministro|gebruiksrechten)/i.test(combinedText)) {
    scopes.push("Licenses & Subscription");
  }
  if (!scopes.includes("Migration Off Salesforce") && /(upgrade|migrat|migraci[oó]n)/i.test(combinedText)) {
    scopes.push("Migration & Upgrade");
  }
  if (/(integrat|mulesoft|\bapi\b|conector|connector|middleware|interfaz|interface|integra[çc][aã]o|interoperab)/i.test(combinedText)) {
    scopes.push("Integration & API");
  }
  if (/(implement|build|develop|desarrollo|d[eé]veloppement|sviluppo|kehitys|ontwikkeling|r[eé]alisation|deployment|mise en place|b2b[- ]platform|portail|portal)/i.test(combinedText)) {
    scopes.push("CRM Implementation");
  }
  if (/(support|maint|manutenzione|mentenanta|suport|onderhoud|yll[aä]pito|tierce maintenance|tma|assistenza|administra)/i.test(combinedText)) {
    scopes.push("Support & Maintenance");
  }
  if (/(tableau|dashboard|tableaux de bord|analytics|bereiksdashboard)/i.test(combinedText)) {
    scopes.push("Analytics & Dashboards");
  }
  if (/(marketing cloud|email marketing|cms|contenidos|content creation|communications and marketing)/i.test(combinedText)) {
    scopes.push("Marketing & CMS");
  }
  if (/(consult|training|formaci[oó]n|formation|advisory|ondersteuning)/i.test(combinedText)) {
    scopes.push("Consulting & Training");
  }
  if (scopes.length === 0) {
    scopes.push("CRM Services");
  }
  const uniqueScopes = [...new Set(scopes)].slice(0, 4);
  const statusTag = params.isOpen ? `OPEN \xB7 Due ${params.deadline}` : params.deadline ? `Closed \xB7 ${params.deadline}` : "Tender Notice";
  let crmContextExcerpt = "";
  if (!/\b(salesforce|hubspot|crm)\b/i.test(params.title) && bestDesc) {
    const m = /\b(salesforce|hubspot|crm)\b/i.exec(bestDesc);
    if (m && m.index !== void 0) {
      const start = Math.max(0, m.index - 60);
      const end = Math.min(bestDesc.length, m.index + 100);
      crmContextExcerpt = ` | CRM mention: "\u2026${bestDesc.slice(start, end).trim()}\u2026"`;
    }
  } else if (bestDesc && bestDesc.toLowerCase() !== params.title.toLowerCase() && !/[^\x00-\x7F]/.test(bestDesc.slice(0, 80))) {
    crmContextExcerpt = ` \u2014 ${truncateText(bestDesc, 160)}`;
  }
  const offPlatformNote = scopes.includes("Migration Off Salesforce") ? " (Note: Buyer is migrating away from Salesforce)" : "";
  const requirementSummary = `[${statusTag}] ${truncateText(cleanTitle, 170)}${offPlatformNote}${crmContextExcerpt}`;
  return {
    cleanTitle: truncateText(cleanTitle, 180),
    serviceScope: uniqueScopes.join(", "),
    requirementSummary
  };
}
function csvCell(val) {
  const s = String(val ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function buildCsv(rows) {
  const lines = [EXCEL_HEADERS.map(csvCell).join(",")];
  for (const r of rows) {
    lines.push(
      [
        r.id,
        r.firstSeenAt,
        r.lastSeenAt,
        r.source,
        r.url,
        r.publishedDate,
        r.issuingOrganisation,
        r.issuerType,
        r.crmPlatform,
        r.serviceScope,
        r.requirementSummary
      ].map(csvCell).join(",")
    );
  }
  return `\uFEFF${lines.join("\r\n")}\r
`;
}
async function writeExports(rows) {
  ensureDataDir();
  writeJsonAtomic(RFPS_JSON, rows);
  const csvContent = buildCsv(rows);
  fs.writeFileSync(RFPS_CSV, csvContent, "utf-8");
  const wb = new ExcelJS.Workbook();
  wb.creator = "TenderScout (Salesforce & HubSpot)";
  wb.created = /* @__PURE__ */ new Date();
  const ws = wb.addWorksheet("Salesforce & HubSpot RFPs", {
    views: [{ state: "frozen", ySplit: 1 }]
  });
  ws.addRow(EXCEL_HEADERS);
  const header = ws.getRow(1);
  header.height = 24;
  header.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
    cell.alignment = { vertical: "middle", horizontal: "left" };
  });
  for (const r of rows) {
    const row = ws.addRow([
      r.id,
      r.firstSeenAt,
      r.lastSeenAt,
      r.source,
      r.url,
      r.publishedDate,
      r.issuingOrganisation,
      r.issuerType,
      r.crmPlatform,
      r.serviceScope,
      r.requirementSummary
    ]);
    row.alignment = { vertical: "top", wrapText: true };
    const urlCell = row.getCell(5);
    if (r.url.startsWith("https://")) {
      urlCell.value = { text: r.url, hyperlink: r.url };
      urlCell.font = { color: { argb: "FF1D4ED8" }, underline: true };
    }
    const platformCell = row.getCell(9);
    if (r.crmPlatform === "Salesforce") {
      platformCell.font = { bold: true, color: { argb: "FF0369A1" } };
    } else if (r.crmPlatform === "HubSpot") {
      platformCell.font = { bold: true, color: { argb: "FFC2410C" } };
    } else if (r.crmPlatform === "CRM Platform") {
      platformCell.font = { bold: true, color: { argb: "FF0F766E" } };
    } else {
      platformCell.font = { bold: true, color: { argb: "FF4338CA" } };
    }
    if (r.isOpen) {
      const summaryCell = row.getCell(11);
      summaryCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFECFDF5" } };
    }
  }
  ws.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: Math.max(1, rows.length + 1), column: EXCEL_HEADERS.length }
  };
  const widths = [14, 19, 19, 26, 44, 14, 34, 28, 18, 30, 68];
  widths.forEach((w, i) => {
    ws.getColumn(i + 1).width = w;
  });
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  fs.writeFileSync(RFPS_XLSX, buffer);
  return {
    excelBytes: buffer.length,
    csvBytes: Buffer.byteLength(csvContent, "utf-8"),
    updatedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
}
function getFileInfo(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { exists: false, sizeBytes: 0, updatedAt: null };
    const stat = fs.statSync(filePath);
    return { exists: true, sizeBytes: stat.size, updatedAt: stat.mtime.toISOString() };
  } catch {
    return { exists: false, sizeBytes: 0, updatedAt: null };
  }
}
async function fetchWithTimeout(url, init, timeoutMs = 2e4) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "User-Agent": USER_AGENT,
        ...init?.headers || {}
      }
    });
  } finally {
    clearTimeout(timer);
  }
}
function isValidAppsScriptWebhookUrl(raw) {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:") return false;
    if (parsed.hostname !== "script.google.com") return false;
    if (parsed.port !== "") return false;
    if (parsed.username || parsed.password) return false;
    return /^\/macros\/s\/[A-Za-z0-9_-]{10,}\/exec$/.test(parsed.pathname);
  } catch {
    return false;
  }
}
function normalizeAppsScriptWebhookUrl(raw) {
  const parsed = new URL(raw.trim());
  return `https://script.google.com${parsed.pathname}`;
}
function extractGoogleSheetId(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes("script.google.com")) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || parsed.hostname !== "docs.google.com") return null;
    const match = /^\/spreadsheets\/d\/([A-Za-z0-9_-]{15,})/.exec(parsed.pathname);
    return match ? match[1] : null;
  } catch {
    return /^[A-Za-z0-9_-]{20,}$/.test(trimmed) ? trimmed : null;
  }
}
function isValidGoogleSheetUrl(raw) {
  return extractGoogleSheetId(raw) !== null;
}
function normalizeGoogleSheetUrl(raw) {
  const id = extractGoogleSheetId(raw);
  return id ? `https://docs.google.com/spreadsheets/d/${id}/edit` : "";
}
function isAllowedAppsScriptRedirectTarget(raw) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return false;
    if (parsed.port !== "") return false;
    if (parsed.username || parsed.password) return false;
    return parsed.hostname === "script.google.com" || parsed.hostname === "script.googleusercontent.com";
  } catch {
    return false;
  }
}
function toSheetRowArray(r) {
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
    r.serviceScope,
    r.requirementSummary
  ];
}
async function pushRowsToAppsScriptWebhook(webhookUrl, rows) {
  if (!isValidAppsScriptWebhookUrl(webhookUrl)) {
    return { ok: false, error: "Invalid Google Apps Script Web App (/exec) URL." };
  }
  const safeUrl = normalizeAppsScriptWebhookUrl(webhookUrl);
  const payload = JSON.stringify({ rows: rows.map(toSheetRowArray) });
  try {
    let resp = await fetchWithTimeout(
      safeUrl,
      {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/json" },
        body: payload
      },
      3e4
    );
    let hops = 0;
    while ([301, 302, 303, 307, 308].includes(resp.status) && hops < 3) {
      const location = resp.headers.get("location");
      if (!location || !isAllowedAppsScriptRedirectTarget(location)) {
        return { ok: false, error: "Unexpected redirect from Google Apps Script." };
      }
      resp = await fetchWithTimeout(location, { method: "GET", redirect: "manual" }, 3e4);
      hops += 1;
    }
    const rawText = await resp.text();
    if (!resp.ok) {
      return { ok: false, error: `Google Apps Script returned HTTP ${resp.status}.` };
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return {
        ok: false,
        error: 'Apps Script returned HTML instead of JSON. Make sure you deployed as Web App with access set to "Anyone" and pasted the /exec URL.'
      };
    }
    if (!parsed.ok) {
      return { ok: false, error: parsed.error || "Apps Script reported an error." };
    }
    const appended = Number(parsed.appended || 0);
    const updated = Number(parsed.updated || 0);
    const totalRows = Number(parsed.totalRows || rows.length);
    const detectedSheetUrl = typeof parsed.sheetUrl === "string" && isValidGoogleSheetUrl(parsed.sheetUrl) ? normalizeGoogleSheetUrl(parsed.sheetUrl) : void 0;
    return {
      ok: true,
      sheetUrl: detectedSheetUrl,
      summary: `Appended ${appended} new row(s) below previous rows and refreshed ${updated} row(s) (${totalRows} total in Google Sheet).`
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
async function collectTedEu(keywords, windowMode) {
  const now = /* @__PURE__ */ new Date();
  const checkedAt = now.toISOString();
  const today = formatDateYmd(now);
  const byId = /* @__PURE__ */ new Map();
  let httpStatus = 200;
  let scanned = 0;
  try {
    for (const kw of keywords) {
      const query = windowMode === "open" ? `FT ~ "${kw}" AND deadline-receipt-tender-date-lot>=${formatDateNoDash(now)}` : `FT ~ "${kw}" AND publication-date>=${formatDateNoDash(
        new Date(now.getTime() - (windowMode === "90d" ? 90 : 180) * 86400 * 1e3)
      )}`;
      for (let page = 1; page <= 5; page++) {
        const resp = await fetchWithTimeout(TED_API_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            query,
            fields: [
              "publication-number",
              "notice-title",
              "title-proc",
              "description-proc",
              "description-lot",
              "buyer-name",
              "buyer-country",
              "buyer-legal-type",
              "main-activity",
              "notice-type",
              "publication-date",
              "deadline-receipt-tender-date-lot"
            ],
            page,
            limit: 100
          })
        });
        httpStatus = resp.status;
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const json = await resp.json();
        const notices = Array.isArray(json.notices) ? json.notices : [];
        scanned += notices.length;
        for (const n of notices) {
          const id = flattenTed(n["publication-number"], false);
          const noticeTypeRaw = flattenTed(n["notice-type"], false).toLowerCase();
          if (noticeTypeRaw.startsWith("can") || noticeTypeRaw === "veat") continue;
          const noticeTitleEng = flattenTed(n["notice-title"], true);
          const procTitle = flattenTed(n["title-proc"], true);
          const title = procTitle || noticeTitleEng;
          if (!id || !title) continue;
          const descProc = flattenTed(n["description-proc"], true);
          const descLot = flattenTed(n["description-lot"], true);
          if (!isGenuineCrmMatch(title, `${descProc} ${descLot}`, kw)) continue;
          const existing = byId.get(id);
          if (existing) {
            if (!existing.matchedKeywords.includes(kw)) existing.matchedKeywords.push(kw);
            continue;
          }
          const rawDeadlines = Array.isArray(n["deadline-receipt-tender-date-lot"]) ? n["deadline-receipt-tender-date-lot"].map((d) => flattenTed(d, false).slice(0, 10)).filter(Boolean) : [flattenTed(n["deadline-receipt-tender-date-lot"], false).slice(0, 10)].filter(Boolean);
          const futureDeadlines = rawDeadlines.filter((d) => d >= today).sort();
          const deadline = futureDeadlines[0] || rawDeadlines[0] || "";
          if (windowMode === "open" && (!deadline || deadline < today)) continue;
          const buyerName = flattenTed(n["buyer-name"], true);
          const buyerCountry = flattenTed(n["buyer-country"], false) || "EU";
          byId.set(id, {
            id,
            source: "TED EU Official API v3",
            url: `https://ted.europa.eu/en/notice/-/detail/${encodeURIComponent(id)}`,
            publishedDate: flattenTed(n["publication-date"], false).slice(0, 10),
            deadline,
            issuingOrganisation: buyerName ? `${buyerName} (${buyerCountry})` : `Public Authority (${buyerCountry})`,
            issuerType: decodeIssuerType(n["buyer-legal-type"], n["main-activity"]),
            title,
            englishCategory: noticeTitleEng,
            descProc,
            descLot,
            noticeType: noticeTypeRaw || "notice",
            matchedKeywords: [kw]
          });
        }
        if (notices.length < 100) break;
      }
    }
    const items = [...byId.values()];
    return {
      status: {
        id: "ted-eu",
        name: "TED EU Official API v3",
        region: "Europe (EU + EEA)",
        status: "working",
        httpStatus,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: null
      },
      items
    };
  } catch (err) {
    return {
      status: {
        id: "ted-eu",
        name: "TED EU Official API v3",
        region: "Europe (EU + EEA)",
        status: "error",
        httpStatus: null,
        matchedCount: 0,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: err instanceof Error ? err.message : String(err)
      },
      items: []
    };
  }
}
async function collectWorldBank(keywords, windowMode) {
  const now = /* @__PURE__ */ new Date();
  const checkedAt = now.toISOString();
  const today = formatDateYmd(now);
  const days = windowMode === "90d" ? 90 : 180;
  const fromDateYmd = formatDateYmd(new Date(now.getTime() - days * 86400 * 1e3));
  const byId = /* @__PURE__ */ new Map();
  let httpStatus = 200;
  let scanned = 0;
  try {
    for (const kw of keywords) {
      const resp = await fetchWithTimeout(`${WB_API_URL}?format=json&rows=100&qterm=${encodeURIComponent(kw)}`);
      httpStatus = resp.status;
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = await resp.json();
      const rows = Object.values(json.procnotices || {});
      scanned += rows.length;
      for (const n of rows) {
        const rawId = String(n.id || "").trim();
        if (!rawId) continue;
        const id = `WB-${rawId}`;
        const title = stripHtml(String(n.bid_description || n.project_name || ""));
        const desc = stripHtml(String(n.notice_text || ""));
        if (!isGenuineCrmMatch(title, `${n.project_name || ""} ${desc}`, kw)) continue;
        const publishedDate = parseFlexibleDateYmd(n.noticedate);
        const deadline = parseFlexibleDateYmd(n.submission_deadline_date || n.submission_date);
        if (windowMode === "open") {
          if (!deadline || deadline < today) continue;
        } else if (publishedDate && publishedDate < fromDateYmd) {
          continue;
        }
        const existing = byId.get(id);
        if (existing) {
          if (!existing.matchedKeywords.includes(kw)) existing.matchedKeywords.push(kw);
          continue;
        }
        const org = stripHtml(String(n.contact_organization || n.project_name || "World Bank Project"));
        const ctry = stripHtml(String(n.project_ctry_name || n.contact_ctry_name || "Global"));
        byId.set(id, {
          id,
          source: "World Bank Procurement API v2",
          url: `https://projects.worldbank.org/en/projects-operations/procurement-detail/${encodeURIComponent(rawId)}`,
          publishedDate,
          deadline,
          issuingOrganisation: `${org} (${ctry})`,
          issuerType: "Multilateral Development Bank / Public Project",
          title: title || String(n.project_name || rawId),
          descProc: desc,
          descLot: stripHtml(String(n.project_name || "")),
          noticeType: stripHtml(String(n.notice_type || "procurement")),
          matchedKeywords: [kw]
        });
      }
    }
    const items = [...byId.values()];
    return {
      status: {
        id: "world-bank",
        name: "World Bank Procurement API v2",
        region: "Global Projects",
        status: "working",
        httpStatus,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: null
      },
      items
    };
  } catch (err) {
    return {
      status: {
        id: "world-bank",
        name: "World Bank Procurement API v2",
        region: "Global Projects",
        status: "error",
        httpStatus: null,
        matchedCount: 0,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: err instanceof Error ? err.message : String(err)
      },
      items: []
    };
  }
}
function extractOcdsCandidates(releases, params) {
  const out = [];
  for (const rel of releases) {
    const ocid = String(rel.ocid || rel.id || "").trim();
    const tender = rel.tender || {};
    const title = stripHtml(String(tender.title || ""));
    const desc = stripHtml(String(tender.description || ""));
    const itemTexts = Array.isArray(tender.items) ? tender.items.map((it) => {
      const o = it;
      return stripHtml(`${o.description || ""} ${o.classification?.description || ""}`);
    }).join(" ") : "";
    const matched = detectKeywordsInText(title, `${desc} ${itemTexts}`, params.keywords);
    if (matched.length === 0 || !ocid) continue;
    const tenderPeriod = tender.tenderPeriod || {};
    const deadline = parseFlexibleDateYmd(tenderPeriod.endDate);
    if (params.windowMode === "open" && (!deadline || deadline < params.today)) continue;
    const buyer = rel.buyer || {};
    const buyerName = stripHtml(String(buyer.name || "Public Authority"));
    out.push({
      id: `${params.idPrefix}-${ocid}`,
      source: params.sourceLabel,
      url: params.urlBuilder(ocid, rel),
      publishedDate: parseFlexibleDateYmd(rel.date),
      deadline,
      issuingOrganisation: `${buyerName} (${params.countryLabel})`,
      issuerType: params.issuerTypeDefault,
      title: title || ocid,
      descProc: desc || itemTexts,
      descLot: itemTexts,
      noticeType: Array.isArray(rel.tag) ? rel.tag.join(", ") : "tender",
      matchedKeywords: matched
    });
  }
  return out;
}
async function collectUkContractsFinder(keywords, windowMode) {
  const now = /* @__PURE__ */ new Date();
  const checkedAt = now.toISOString();
  const today = formatDateYmd(now);
  const days = windowMode === "90d" ? 90 : 180;
  const fromDateYmd = formatDateYmd(new Date(now.getTime() - days * 86400 * 1e3));
  const fromIso = `${fromDateYmd}T00:00:00Z`;
  let httpStatus = 200;
  let scanned = 0;
  const byId = /* @__PURE__ */ new Map();
  try {
    try {
      for (const kw of keywords) {
        const resp = await fetchWithTimeout(
          UK_CF_SEARCH_API_URL,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              searchCriteria: {
                keyword: kw,
                publishedFrom: fromIso,
                statuses: windowMode === "open" ? ["Open"] : ["Open", "Closed"]
              },
              size: 100
            })
          },
          3e4
        );
        httpStatus = resp.status;
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const json = await resp.json();
        const notices = Array.isArray(json.noticeList) ? json.noticeList : [];
        scanned += notices.length;
        for (const entry of notices) {
          const item = entry?.item;
          if (!item || typeof item !== "object") continue;
          const noticeUuid = String(item.id || item.noticeIdentifier || "").trim();
          if (!noticeUuid) continue;
          const title = stripHtml(String(item.title || ""));
          const desc = stripHtml(String(item.description || ""));
          const cpv = stripHtml(
            `${item.cpvDescription || ""} ${item.cpvDescriptionExpanded || ""}`
          );
          if (!isGenuineCrmMatch(title, `${desc} ${cpv}`, kw)) continue;
          const publishedDate = parseFlexibleDateYmd(item.publishedDate);
          const deadline = parseFlexibleDateYmd(item.deadlineDate);
          const noticeStatus = String(item.noticeStatus || "").trim();
          if (windowMode === "open") {
            if (noticeStatus.toLowerCase() !== "open") continue;
            if (deadline && deadline < today) continue;
          } else if (publishedDate && publishedDate < fromDateYmd) {
            continue;
          }
          const id = `UKCF-${noticeUuid}`;
          const existing = byId.get(id);
          if (existing) {
            if (!existing.matchedKeywords.includes(kw)) existing.matchedKeywords.push(kw);
            continue;
          }
          const buyerName = stripHtml(String(item.organisationName || "UK Public Authority"));
          const regionText = stripHtml(String(item.regionText || ""));
          byId.set(id, {
            id,
            source: "UK Contracts Finder OCDS",
            url: `https://www.contractsfinder.service.gov.uk/Notice/${encodeURIComponent(noticeUuid)}`,
            publishedDate,
            deadline,
            issuingOrganisation: `${buyerName} (GBR)`,
            issuerType: "UK Public Contracting Authority",
            title: title || noticeUuid,
            descProc: desc || cpv,
            descLot: [cpv, regionText].filter(Boolean).join(" \xB7 "),
            noticeType: stripHtml(String(item.noticeType || noticeStatus || "tender")),
            matchedKeywords: [kw]
          });
        }
      }
    } catch {
      let nextUrl = `${UK_CF_API_URL}?publishedFrom=${fromIso}&stages=tender&size=50`;
      for (let page = 0; page < 2 && nextUrl; page++) {
        const resp = await fetchWithTimeout(nextUrl, void 0, 3e4);
        httpStatus = resp.status;
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const json = await resp.json();
        const releases = Array.isArray(json.releases) ? json.releases : [];
        scanned += releases.length;
        for (const cand of extractOcdsCandidates(releases, {
          sourceLabel: "UK Contracts Finder OCDS",
          idPrefix: "UKCF",
          urlBuilder: (ocid) => `https://www.contractsfinder.service.gov.uk/Notice/${encodeURIComponent(ocid)}`,
          issuerTypeDefault: "UK Public Contracting Authority",
          countryLabel: "GBR",
          keywords,
          windowMode,
          today
        })) {
          byId.set(cand.id, cand);
        }
        nextUrl = json.links?.next || null;
      }
    }
    const items = [...byId.values()];
    return {
      status: {
        id: "uk-cf",
        name: "UK Contracts Finder OCDS",
        region: "United Kingdom",
        status: "working",
        httpStatus,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: null
      },
      items
    };
  } catch (err) {
    const items = [...byId.values()];
    return {
      status: {
        id: "uk-cf",
        name: "UK Contracts Finder OCDS",
        region: "United Kingdom",
        status: "error",
        httpStatus: null,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: err instanceof Error ? err.message : String(err)
      },
      items
    };
  }
}
async function collectUkFindTender(keywords, windowMode) {
  const now = /* @__PURE__ */ new Date();
  const checkedAt = now.toISOString();
  const today = formatDateYmd(now);
  const days = windowMode === "90d" ? 90 : 180;
  const fromIso = `${formatDateYmd(new Date(now.getTime() - days * 86400 * 1e3))}T00:00:00Z`;
  let nextUrl = `${UK_FTS_API_URL}?updatedFrom=${fromIso}&stages=tender&limit=100`;
  let httpStatus = 200;
  let scanned = 0;
  const items = [];
  try {
    for (let page = 0; page < 4 && nextUrl; page++) {
      const resp = await fetchWithTimeout(nextUrl);
      httpStatus = resp.status;
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = await resp.json();
      const releases = Array.isArray(json.releases) ? json.releases : [];
      scanned += releases.length;
      items.push(
        ...extractOcdsCandidates(releases, {
          sourceLabel: "UK Find a Tender OCDS",
          idPrefix: "UKFTS",
          urlBuilder: (ocid, rel) => `https://www.find-tender.service.gov.uk/Notice/${encodeURIComponent(String(rel.id || ocid))}`,
          issuerTypeDefault: "UK High-Value Public Authority",
          countryLabel: "GBR",
          keywords,
          windowMode,
          today
        })
      );
      nextUrl = json.links?.next || null;
    }
    return {
      status: {
        id: "uk-fts",
        name: "UK Find a Tender OCDS",
        region: "UK High-Value",
        status: "working",
        httpStatus,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: null
      },
      items
    };
  } catch (err) {
    return {
      status: {
        id: "uk-fts",
        name: "UK Find a Tender OCDS",
        region: "UK High-Value",
        status: "error",
        httpStatus: null,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: err instanceof Error ? err.message : String(err)
      },
      items
    };
  }
}
async function collectAusTender(keywords, windowMode) {
  const now = /* @__PURE__ */ new Date();
  const checkedAt = now.toISOString();
  const today = formatDateYmd(now);
  const days = windowMode === "90d" ? 60 : 90;
  const sIso = `${new Date(now.getTime() - days * 86400 * 1e3).toISOString().slice(0, 19)}Z`;
  const eIso = `${now.toISOString().slice(0, 19)}Z`;
  let nextUrl = `${AUSTENDER_API_BASE}/${sIso}/${eIso}`;
  let httpStatus = 200;
  let scanned = 0;
  const items = [];
  try {
    for (let page = 0; page < 4 && nextUrl; page++) {
      const resp = await fetchWithTimeout(nextUrl);
      httpStatus = resp.status;
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = await resp.json();
      const releases = Array.isArray(json.releases) ? json.releases : [];
      scanned += releases.length;
      items.push(
        ...extractOcdsCandidates(releases, {
          sourceLabel: "AusTender OCDS API",
          idPrefix: "AUS",
          urlBuilder: (ocid) => `https://www.tenders.gov.au/Cn/Show/${encodeURIComponent(ocid)}`,
          issuerTypeDefault: "Australian Federal Government Agency",
          countryLabel: "AUS",
          keywords,
          windowMode,
          today
        })
      );
      nextUrl = json.links?.next || null;
    }
    return {
      status: {
        id: "austender",
        name: "AusTender OCDS API",
        region: "Australia (Federal)",
        status: "working",
        httpStatus,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: null
      },
      items
    };
  } catch (err) {
    return {
      status: {
        id: "austender",
        name: "AusTender OCDS API",
        region: "Australia (Federal)",
        status: "error",
        httpStatus: null,
        matchedCount: items.length,
        scannedCount: scanned,
        lastCheckedAt: checkedAt,
        error: err instanceof Error ? err.message : String(err)
      },
      items
    };
  }
}
var activeFetchPromise = null;
async function runDiscoveryFetch(opts) {
  if (activeFetchPromise) {
    return activeFetchPromise;
  }
  activeFetchPromise = (async () => {
    const keywords = opts.keywordMode === "all-crm" ? ["Salesforce", "HubSpot", "CRM"] : opts.keywordMode === "both" ? ["Salesforce", "HubSpot"] : opts.keywordMode === "salesforce" ? ["Salesforce"] : ["HubSpot"];
    const meta = loadMeta();
    const nowDate = /* @__PURE__ */ new Date();
    const nowIso = nowDate.toISOString();
    const nowSeenStamp = formatUtcTimestamp(nowDate);
    const today = formatDateYmd(nowDate);
    try {
      const existingRows = opts.replaceExisting ? [] : loadSavedRfps();
      const existingIndexById = /* @__PURE__ */ new Map();
      existingRows.forEach((row, idx) => existingIndexById.set(row.id, idx));
      const newRows = [];
      const newIndexById = /* @__PURE__ */ new Map();
      const beforeCount = existingRows.length;
      const collectorResults = await Promise.all([
        collectTedEu(keywords, opts.windowMode),
        collectWorldBank(keywords, opts.windowMode),
        collectUkContractsFinder(keywords, opts.windowMode),
        collectUkFindTender(keywords, opts.windowMode),
        collectAusTender(keywords, opts.windowMode)
      ]);
      const apiSources = collectorResults.map((r) => r.status);
      const allCandidates = collectorResults.flatMap((r) => r.items);
      for (const c of allCandidates) {
        const isOpen = Boolean(c.deadline && c.deadline >= today);
        const platform = c.matchedKeywords.includes("Salesforce") && c.matchedKeywords.includes("HubSpot") ? "Salesforce & HubSpot" : c.matchedKeywords.includes("HubSpot") ? "HubSpot" : c.matchedKeywords.includes("Salesforce") ? "Salesforce" : "CRM Platform";
        const existingIdx = existingIndexById.get(c.id);
        const newIdx = newIndexById.get(c.id);
        const prev = existingIdx !== void 0 ? existingRows[existingIdx] : newIdx !== void 0 ? newRows[newIdx] : void 0;
        const combinedPlatform = !prev ? platform : prev.crmPlatform.includes("Salesforce") && platform === "HubSpot" || prev.crmPlatform.includes("HubSpot") && platform === "Salesforce" ? "Salesforce & HubSpot" : platform !== "CRM Platform" ? platform : prev.crmPlatform;
        const { cleanTitle, serviceScope, requirementSummary } = analyzePitchScopeAndSummary({
          platform: combinedPlatform,
          title: c.title,
          englishCategory: c.englishCategory,
          descProc: c.descProc,
          descLot: c.descLot,
          noticeType: c.noticeType,
          deadline: c.deadline,
          isOpen
        });
        const rowRecord = {
          id: c.id,
          firstSeenAt: prev?.firstSeenAt || nowSeenStamp,
          lastSeenAt: nowSeenStamp,
          source: c.source,
          url: c.url,
          publishedDate: c.publishedDate,
          issuingOrganisation: c.issuingOrganisation,
          issuerType: c.issuerType,
          crmPlatform: combinedPlatform,
          serviceScope,
          requirementSummary,
          title: cleanTitle,
          deadline: c.deadline,
          isOpen
        };
        if (existingIdx !== void 0) {
          existingRows[existingIdx] = rowRecord;
        } else if (newIdx !== void 0) {
          newRows[newIdx] = rowRecord;
        } else {
          newIndexById.set(c.id, newRows.length);
          newRows.push(rowRecord);
        }
      }
      const finalRows = [...existingRows, ...newRows];
      const addedCount = newRows.length;
      const exportInfo = await writeExports(finalRows);
      const workingApis = apiSources.filter((s) => s.status === "working").length;
      meta.apiStatus = workingApis > 0 ? "working" : "error";
      meta.lastHttpStatus = workingApis > 0 ? 200 : 502;
      meta.lastCheckedAt = nowIso;
      meta.lastError = workingApis === 0 ? "All 5 free APIs failed to respond." : null;
      meta.lastKeywordMode = opts.keywordMode;
      meta.lastWindowMode = opts.windowMode;
      meta.lastFetchedCount = allCandidates.length;
      meta.lastAddedCount = addedCount;
      meta.apiSources = apiSources;
      if (opts.trigger === "auto") {
        meta.automation.lastAutoRunAt = nowIso;
        if (meta.automation.enabled) {
          meta.automation.nextRunAt = new Date(
            Date.now() + meta.automation.intervalHours * 3600 * 1e3
          ).toISOString();
        }
      }
      meta.logs.unshift({
        time: nowIso,
        level: workingApis > 0 ? "ok" : "error",
        message: `[${opts.trigger === "auto" ? "Auto-Run" : "Manual"}] ${workingApis}/5 free APIs live \u2014 found ${allCandidates.length} RFP(s). Appended ${addedCount} new row(s) below previous ${beforeCount} row(s) in data/rfps.xlsx (${finalRows.length} total, ${(exportInfo.excelBytes / 1024).toFixed(1)} KB).`
      });
      if (meta.googleWebhookUrl && isValidAppsScriptWebhookUrl(meta.googleWebhookUrl)) {
        const pushRes = await pushRowsToAppsScriptWebhook(meta.googleWebhookUrl, finalRows);
        const pushTime = (/* @__PURE__ */ new Date()).toISOString();
        if (pushRes.ok) {
          meta.lastWebhookSyncAt = pushTime;
          meta.lastWebhookError = null;
          meta.lastWebhookSummary = pushRes.summary || "Synced to Google Sheet.";
          if (pushRes.sheetUrl && !meta.googleSheetUrl) {
            meta.googleSheetUrl = pushRes.sheetUrl;
            persistEnvVar("GOOGLE_SHEET_URL", pushRes.sheetUrl);
          }
          meta.logs.unshift({
            time: pushTime,
            level: "ok",
            message: `[Google Sheet Auto-Sync] ${meta.lastWebhookSummary}`
          });
        } else {
          meta.lastWebhookError = pushRes.error || "Webhook push failed.";
          meta.logs.unshift({
            time: pushTime,
            level: "error",
            message: `[Google Sheet Auto-Sync] ${meta.lastWebhookError}`
          });
        }
      }
      saveMeta(meta);
      return {
        ok: workingApis > 0,
        status: buildStatusPayload(),
        rfps: finalRows
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      meta.apiStatus = "error";
      meta.lastCheckedAt = nowIso;
      meta.lastError = message;
      meta.logs.unshift({
        time: nowIso,
        level: "error",
        message: `Fetch failed: ${message}`
      });
      saveMeta(meta);
      return {
        ok: false,
        error: message,
        status: buildStatusPayload(),
        rfps: loadSavedRfps()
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
      lastSummary: meta.lastWebhookSummary
    },
    googleSheetUrl: meta.googleSheetUrl,
    envConfigured: {
      sheetUrl: Boolean(getEnvGoogleSheetUrl()),
      webhookUrl: Boolean(getEnvAppsScriptWebhookUrl())
    },
    apiSources: meta.apiSources,
    automation: meta.automation,
    counts: {
      total: rfps.length,
      open: rfps.filter((r) => r.isOpen).length,
      salesforce: rfps.filter((r) => r.crmPlatform.includes("Salesforce")).length,
      hubspot: rfps.filter((r) => r.crmPlatform.includes("HubSpot")).length,
      openCrm: rfps.filter((r) => r.crmPlatform === "CRM Platform").length
    },
    files: {
      excel: { path: "data/rfps.xlsx", rowCount: rfps.length, ...excel },
      csv: { path: "data/rfps.csv", rowCount: rfps.length, ...csv }
    },
    logs: meta.logs
  };
}
async function createApp() {
  const app = express();
  app.use(express.json());
  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, apis: 5, focus: "salesforce-hubspot" });
  });
  app.get("/api/status", (_req, res) => {
    void triggerAutoFetchIfDue();
    res.json(buildStatusPayload());
  });
  app.get("/api/rfps", (_req, res) => {
    res.json({ rfps: loadSavedRfps() });
  });
  app.post("/api/fetch", async (req, res) => {
    const rawKw = String(req.body?.keyword || "all-crm").toLowerCase();
    const keywordMode = rawKw === "both" || rawKw === "salesforce" || rawKw === "hubspot" ? rawKw : "all-crm";
    const rawWin = String(req.body?.window || "open").toLowerCase();
    const windowMode = rawWin === "90d" || rawWin === "180d" ? rawWin : "open";
    const replaceExisting = Boolean(req.body?.replace);
    const out = await runDiscoveryFetch({
      keywordMode,
      windowMode,
      replaceExisting,
      trigger: "manual"
    });
    res.status(out.ok ? 200 : 502).json(out);
  });
  app.post("/api/automation", (req, res) => {
    const meta = loadMeta();
    const enabled = Boolean(req.body?.enabled);
    const rawHours = Number(req.body?.intervalHours);
    const intervalHours = [1, 6, 12, 24].includes(rawHours) ? rawHours : 1;
    const rawKw = String(req.body?.keywordMode || meta.automation.keywordMode).toLowerCase();
    const keywordMode = rawKw === "both" || rawKw === "salesforce" || rawKw === "hubspot" ? rawKw : "all-crm";
    const rawWin = String(req.body?.windowMode || meta.automation.windowMode).toLowerCase();
    const windowMode = rawWin === "90d" || rawWin === "180d" ? rawWin : "open";
    const now = /* @__PURE__ */ new Date();
    meta.automation = {
      enabled,
      intervalHours,
      keywordMode,
      windowMode,
      nextRunAt: enabled ? new Date(now.getTime() + intervalHours * 3600 * 1e3).toISOString() : null,
      lastAutoRunAt: meta.automation.lastAutoRunAt
    };
    meta.logs.unshift({
      time: now.toISOString(),
      level: "info",
      message: enabled ? `Automation enabled: fetches all 5 free APIs every ${intervalHours} hour(s) and appends new RFPs below previous rows automatically.` : "Automatic schedule paused."
    });
    saveMeta(meta);
    res.json({ ok: true, status: buildStatusPayload() });
  });
  app.post("/api/google-webhook", async (req, res) => {
    const rawUrl = String(req.body?.url || "").trim();
    const meta = loadMeta();
    if (!rawUrl) {
      meta.googleWebhookUrl = null;
      meta.lastWebhookError = null;
      meta.lastWebhookSummary = null;
      persistEnvVar("GOOGLE_APPS_SCRIPT_WEBHOOK_URL", null);
      meta.logs.unshift({
        time: (/* @__PURE__ */ new Date()).toISOString(),
        level: "info",
        message: "Google Sheet webhook disconnected."
      });
      saveMeta(meta);
      res.json({ ok: true, status: buildStatusPayload() });
      return;
    }
    if (!isValidAppsScriptWebhookUrl(rawUrl)) {
      res.status(400).json({
        ok: false,
        error: "Invalid link. Paste the Google Apps Script Web App URL ending in /exec (https://script.google.com/macros/s/.../exec)."
      });
      return;
    }
    const cleanUrl = normalizeAppsScriptWebhookUrl(rawUrl);
    meta.googleWebhookUrl = cleanUrl;
    meta.lastWebhookError = null;
    persistEnvVar("GOOGLE_APPS_SCRIPT_WEBHOOK_URL", cleanUrl);
    const rfps = loadSavedRfps();
    if (req.body?.syncNow !== false && rfps.length > 0) {
      const pushRes = await pushRowsToAppsScriptWebhook(cleanUrl, rfps);
      const nowIso = (/* @__PURE__ */ new Date()).toISOString();
      if (!pushRes.ok) {
        meta.lastWebhookError = pushRes.error || "Could not reach webhook.";
        meta.logs.unshift({
          time: nowIso,
          level: "error",
          message: `[Google Sheet Auto-Sync] ${meta.lastWebhookError}`
        });
        saveMeta(meta);
        res.status(400).json({ ok: false, error: meta.lastWebhookError, status: buildStatusPayload() });
        return;
      }
      meta.lastWebhookSyncAt = nowIso;
      meta.lastWebhookSummary = pushRes.summary || "Synced to Google Sheet.";
      if (pushRes.sheetUrl && !meta.googleSheetUrl) {
        meta.googleSheetUrl = pushRes.sheetUrl;
        persistEnvVar("GOOGLE_SHEET_URL", pushRes.sheetUrl);
      }
      meta.logs.unshift({
        time: nowIso,
        level: "ok",
        message: `[Google Sheet Auto-Sync] Connected webhook \u2014 ${meta.lastWebhookSummary}`
      });
    } else {
      meta.logs.unshift({
        time: (/* @__PURE__ */ new Date()).toISOString(),
        level: "ok",
        message: "Connected Google Sheet webhook (/exec) and saved to .env. New RFPs will append automatically every 1 hour without signing in."
      });
    }
    saveMeta(meta);
    res.json({ ok: true, status: buildStatusPayload() });
  });
  app.post("/api/google-sheet-link", (req, res) => {
    const rawUrl = String(req.body?.url || "").trim();
    const meta = loadMeta();
    if (!rawUrl) {
      meta.googleSheetUrl = null;
      persistEnvVar("GOOGLE_SHEET_URL", null);
      meta.logs.unshift({
        time: (/* @__PURE__ */ new Date()).toISOString(),
        level: "info",
        message: "Removed shared Google Sheet link from hub."
      });
      saveMeta(meta);
      res.json({ ok: true, status: buildStatusPayload() });
      return;
    }
    if (!isValidGoogleSheetUrl(rawUrl)) {
      res.status(400).json({
        ok: false,
        error: "Please paste a valid Google Sheet link (https://docs.google.com/spreadsheets/d/...), not a script.google.com link."
      });
      return;
    }
    const cleanSheetUrl = normalizeGoogleSheetUrl(rawUrl);
    meta.googleSheetUrl = cleanSheetUrl;
    persistEnvVar("GOOGLE_SHEET_URL", cleanSheetUrl);
    meta.logs.unshift({
      time: (/* @__PURE__ */ new Date()).toISOString(),
      level: "ok",
      message: "Saved Google Sheet link to the hub and .env \u2014 anyone opening this app link can now open Google Sheets, Excel, and CSV in 1 click."
    });
    saveMeta(meta);
    res.json({ ok: true, status: buildStatusPayload() });
  });
  app.post("/api/google-webhook/sync", async (_req, res) => {
    const meta = loadMeta();
    if (!meta.googleWebhookUrl || !isValidAppsScriptWebhookUrl(meta.googleWebhookUrl)) {
      res.status(400).json({ ok: false, error: "Save your Google Apps Script /exec webhook URL first." });
      return;
    }
    const rfps = loadSavedRfps();
    if (rfps.length === 0) {
      res.status(400).json({ ok: false, error: "No RFPs saved yet. Fetch RFPs first." });
      return;
    }
    const pushRes = await pushRowsToAppsScriptWebhook(meta.googleWebhookUrl, rfps);
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    if (pushRes.ok) {
      meta.lastWebhookSyncAt = nowIso;
      meta.lastWebhookError = null;
      meta.lastWebhookSummary = pushRes.summary || "Synced to Google Sheet.";
      if (pushRes.sheetUrl && !meta.googleSheetUrl) {
        meta.googleSheetUrl = pushRes.sheetUrl;
        persistEnvVar("GOOGLE_SHEET_URL", pushRes.sheetUrl);
      }
      meta.logs.unshift({
        time: nowIso,
        level: "ok",
        message: `[Google Sheet Sync] ${meta.lastWebhookSummary}`
      });
      saveMeta(meta);
      res.json({ ok: true, summary: meta.lastWebhookSummary, status: buildStatusPayload() });
    } else {
      meta.lastWebhookError = pushRes.error || "Webhook push failed.";
      meta.logs.unshift({
        time: nowIso,
        level: "error",
        message: `[Google Sheet Sync] ${meta.lastWebhookError}`
      });
      saveMeta(meta);
      res.status(400).json({ ok: false, error: meta.lastWebhookError, status: buildStatusPayload() });
    }
  });
  app.post("/api/clear", async (_req, res) => {
    await writeExports([]);
    const meta = loadMeta();
    meta.lastAddedCount = 0;
    meta.lastFetchedCount = 0;
    meta.logs.unshift({
      time: (/* @__PURE__ */ new Date()).toISOString(),
      level: "info",
      message: "Cleared saved list and reset data/rfps.xlsx and data/rfps.csv."
    });
    saveMeta(meta);
    res.json({ ok: true, status: buildStatusPayload(), rfps: [] });
  });
  app.get("/api/export/xlsx", async (_req, res) => {
    try {
      await writeExports(loadSavedRfps());
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", 'attachment; filename="salesforce_hubspot_rfps.xlsx"');
      res.send(fs.readFileSync(RFPS_XLSX));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
  app.get("/api/export/csv", (_req, res) => {
    const csv = buildCsv(loadSavedRfps());
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="salesforce_hubspot_rfps.csv"');
    res.send(csv);
  });
  app.get("/api/export/python-script", (_req, res) => {
    const scriptPath = path.join(ROOT_DIR, "RFP-Tender-Finder-Agent", "simple_sf_hs_agent.py");
    if (!fs.existsSync(scriptPath)) {
      res.status(404).json({ error: "Python script not found." });
      return;
    }
    res.setHeader("Content-Type", "text/x-python; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="simple_sf_hs_agent.py"');
    res.send(fs.readFileSync(scriptPath));
  });
  app.get("/api/export/apps-script", (req, res) => {
    const gsPath = path.join(ROOT_DIR, "RFP-Tender-Finder-Agent", "google_sheet_apps_script.gs");
    if (!fs.existsSync(gsPath)) {
      res.status(404).json({ error: "Apps Script file not found." });
      return;
    }
    const content = fs.readFileSync(gsPath, "utf-8");
    if (req.query.raw === "1") {
      res.json({ code: content });
      return;
    }
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="Code.gs"');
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
        trigger: "auto"
      });
    }
  }
  const bootMeta = loadMeta();
  if (bootMeta.googleSheetUrl && !getEnvGoogleSheetUrl()) {
    persistEnvVar("GOOGLE_SHEET_URL", bootMeta.googleSheetUrl);
  }
  if (bootMeta.googleWebhookUrl && !getEnvAppsScriptWebhookUrl()) {
    persistEnvVar("GOOGLE_APPS_SCRIPT_WEBHOOK_URL", bootMeta.googleWebhookUrl);
  }
  const bootRfps = loadSavedRfps();
  if (bootRfps.length === 0 && !bootMeta.lastCheckedAt) {
    void runDiscoveryFetch({
      keywordMode: bootMeta.automation.keywordMode,
      windowMode: bootMeta.automation.windowMode,
      replaceExisting: false,
      trigger: "auto"
    });
  } else {
    triggerAutoFetchIfDue();
    if (bootMeta.googleWebhookUrl && isValidAppsScriptWebhookUrl(bootMeta.googleWebhookUrl) && !bootMeta.lastWebhookSyncAt && bootRfps.length > 0) {
      void pushRowsToAppsScriptWebhook(bootMeta.googleWebhookUrl, bootRfps).then((pushRes) => {
        const latestMeta = loadMeta();
        const pushTime = (/* @__PURE__ */ new Date()).toISOString();
        if (pushRes.ok) {
          latestMeta.lastWebhookSyncAt = pushTime;
          latestMeta.lastWebhookError = null;
          latestMeta.lastWebhookSummary = pushRes.summary || "Synced to Google Sheet.";
          latestMeta.logs.unshift({
            time: pushTime,
            level: "ok",
            message: `[Google Sheet Auto-Sync (.env)] ${latestMeta.lastWebhookSummary}`
          });
        } else {
          latestMeta.lastWebhookError = pushRes.error || "Initial .env webhook sync failed.";
          latestMeta.logs.unshift({
            time: pushTime,
            level: "error",
            message: `[Google Sheet Auto-Sync (.env)] ${latestMeta.lastWebhookError}`
          });
        }
        saveMeta(latestMeta);
      });
    }
  }
  setInterval(triggerAutoFetchIfDue, 6e4);
  const isProd = process.env.NODE_ENV === "production";
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(ROOT_DIR, "dist");
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Salesforce & HubSpot RFP Agent (5 Free APIs + Scheduler) listening on http://localhost:${PORT}`);
  });
}
createApp().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
