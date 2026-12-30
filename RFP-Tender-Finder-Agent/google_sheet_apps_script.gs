/**
 * Salesforce & HubSpot Automated RFP Agent — Google Sheets Apps Script (Code.gs)
 *
 * Uses 5 FREE, NO-KEY official APIs:
 *   1. TED EU Official Search API v3   (Europe)
 *   2. World Bank Procurement API v2   (Global)
 *   3. UK Contracts Finder OCDS API    (United Kingdom)
 *   4. UK Find a Tender OCDS API       (UK High-Value)
 *   5. AusTender OCDS API              (Australia)
 *
 * Zero repeated sign-in! Two ways to run automatically every 1 hour:
 *   A) Pure Google Sheet Mode:
 *      Run `fetchRfpsFromFreeApis` once, then run `enableHourlyAutoRun` once.
 *      Google will automatically fetch all 5 APIs every 1 hour and append new rows
 *      below previous ones — even when your laptop and web app are closed!
 *   B) Web App Webhook Mode (optional):
 *      Click Deploy -> New deployment -> Web app -> Execute as: Me -> Who has access: Anyone,
 *      then paste the `/exec` URL into the web app so the server pushes rows here every hour.
 */

var SHEET_TAB_NAME = 'Salesforce & HubSpot RFPs';
var LOG_TAB_NAME = 'Run Log';
var LOOKBACK_DAYS = 180;

var HEADERS = [
  'RFP ID',
  'Fit Score',
  'Bid Verdict',
  'CRM Platform',
  'Open Deadline',
  'English Title & Buyer Demand',
  'Issuing Organisation',
  'Source',
  'Source URL',
  'Published Date',
  'Matched Services',
];

var BUYER_LEGAL_TYPE_MAP = {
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
};

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('RFP Agent')
    .addItem('Fetch All Open RFPs Now', 'fetchRfpsFromFreeApis')
    .addItem('Remove Closed RFPs', 'removeClosedRfps')
    .addItem('Enable Every 1 Hour Auto-Run', 'enableHourlyAutoRun')
    .addItem('Enable Daily 9 AM Auto-Run', 'enableDailyAutoRun')
    .addItem('Disable Auto-Run', 'disableAutoRun')
    .addToUi();
}

function enableHourlyAutoRun() {
  disableAutoRun();
  ScriptApp.newTrigger('fetchRfpsFromFreeApis')
    .timeBased()
    .everyHours(1)
    .create();
  try {
    SpreadsheetApp.getActiveSpreadsheet().toast(
      'Hourly auto-run enabled! New RFPs will append every 1 hour automatically.',
      'RFP Agent',
      6
    );
  } catch (e) {
    Logger.log('Hourly auto-run enabled.');
  }
}

function enableDailyAutoRun() {
  disableAutoRun();
  ScriptApp.newTrigger('fetchRfpsFromFreeApis')
    .timeBased()
    .everyDays(1)
    .atHour(9)
    .create();
  try {
    SpreadsheetApp.getActiveSpreadsheet().toast(
      'Daily auto-run enabled for 9:00 AM.',
      'RFP Agent',
      5
    );
  } catch (e) {
    Logger.log('Daily auto-run enabled.');
  }
}

function disableAutoRun() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'fetchRfpsFromFreeApis') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
}

function doGet() {
  var sheetUrl = '';
  try {
    sheetUrl = SpreadsheetApp.getActiveSpreadsheet().getUrl() || '';
  } catch (e) {}
  return ContentService.createTextOutput(
    JSON.stringify({ ok: true, agent: 'Salesforce & HubSpot RFP Agent', sheetUrl: sheetUrl })
  ).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  try {
    var payload = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var incomingRows = Array.isArray(payload.rows) ? payload.rows : [];
    var removeClosed = Boolean(payload.removeClosed);
    var clearAll = Boolean(payload.clearAll || payload.replaceAll);
    var result = upsertPreparedRows_(incomingRows, removeClosed, clearAll);
    var sheetUrl = '';
    try {
      sheetUrl = SpreadsheetApp.getActiveSpreadsheet().getUrl() || '';
    } catch (errUrl) {}
    writeRunLog_(
      'Web App Auto-Sync',
      incomingRows.length,
      result.appended,
      result.updated,
      result.totalRows,
      'OK — Synced ' + result.appended + ' new, ' + result.updated + ' refreshed, removed ' + result.removedClosed + ' closed'
    );
    return ContentService.createTextOutput(
      JSON.stringify({
        ok: true,
        appended: result.appended,
        updated: result.updated,
        removedClosed: result.removedClosed,
        totalRows: result.totalRows,
        sheetUrl: sheetUrl,
      })
    ).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    writeRunLog_('Web App Auto-Sync', 0, 0, 0, 0, 'Error: ' + String(err));
    return ContentService.createTextOutput(
      JSON.stringify({ ok: false, error: String(err) })
    ).setMimeType(ContentService.MimeType.JSON);
  }
}

function writeRunLog_(triggerLabel, checkedCount, appendedCount, updatedCount, totalRows, statusText) {
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var tz = ss.getSpreadsheetTimeZone() || 'UTC';
    var now = new Date();
    var localStamp = Utilities.formatDate(now, tz, 'yyyy-MM-dd HH:mm:ss') + ' (' + tz + ')';
    var utcStamp = Utilities.formatDate(now, 'UTC', 'yyyy-MM-dd HH:mm') + ' UTC';

    var logSheet = ss.getSheetByName(LOG_TAB_NAME);
    if (!logSheet) {
      logSheet = ss.insertSheet(LOG_TAB_NAME);
    }

    var logHeaders = [
      'Run Time (Local)',
      'Run Time (UTC)',
      'Source / Trigger',
      'RFPs Checked',
      'New RFPs Appended',
      'Existing Refreshed',
      'Total RFPs in Sheet',
      'Status',
    ];

    if (logSheet.getLastRow() === 0) {
      logSheet.getRange(1, 1, 1, logHeaders.length).setValues([logHeaders]);
      var hdr = logSheet.getRange(1, 1, 1, logHeaders.length);
      hdr.setFontWeight('bold');
      hdr.setBackground('#0f172a');
      hdr.setFontColor('#ffffff');
      logSheet.setFrozenRows(1);
    }

    var rowValues = [
      localStamp,
      utcStamp,
      triggerLabel,
      checkedCount,
      appendedCount,
      updatedCount,
      totalRows,
      statusText,
    ];

    if (logSheet.getLastRow() < 2) {
      logSheet.getRange(2, 1, 1, logHeaders.length).setValues([rowValues]);
    } else {
      logSheet.insertRowBefore(2);
      logSheet.getRange(2, 1, 1, logHeaders.length).setValues([rowValues]);
    }
  } catch (e) {
    Logger.log('Run log write skipped: ' + e);
  }
}

function getOrCreateTargetSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_TAB_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_TAB_NAME);
  }
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
    var headerRange = sheet.getRange(1, 1, 1, HEADERS.length);
    headerRange.setFontWeight('bold');
    headerRange.setBackground('#0f172a');
    headerRange.setFontColor('#ffffff');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function isRowClosed_(row, todayIso) {
  var summary = String(row[5] || row[10] || '');
  if (/^\[\s*Closed\b/i.test(summary) || /\bClosed\s*[·\-]/i.test(summary.slice(0, 40))) {
    return true;
  }
  var dueMatch = /\bDue\s+(\d{4}-\d{2}-\d{2})\b/i.exec(summary);
  if (dueMatch && dueMatch[1] < todayIso) {
    return true;
  }
  var col4Deadline = String(row[4] || '');
  var m4 = /\b(\d{4}-\d{2}-\d{2})\b/.exec(col4Deadline);
  if (m4 && m4[1] < todayIso) {
    return true;
  }
  return false;
}

function removeClosedRfps() {
  var res = upsertPreparedRows_([], true, false);
  writeRunLog_(
    'Remove Closed RFPs',
    0,
    0,
    0,
    res.totalRows,
    'Removed ' + res.removedClosed + ' closed RFP(s); ' + res.totalRows + ' open remaining'
  );
  try {
    SpreadsheetApp.getActiveSpreadsheet().toast(
      'Removed ' + res.removedClosed + ' closed RFP(s). Remaining rows: ' + res.totalRows,
      'RFP Agent',
      6
    );
  } catch (e) {
    Logger.log('Removed ' + res.removedClosed + ' closed RFP(s).');
  }
}

function upsertPreparedRows_(preparedRows, removeClosed, clearAll) {
  var sheet = getOrCreateTargetSheet_();
  var lastRow = sheet.getLastRow();
  var todayIso = Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd');

  // Keep Row 1 aligned with latest 11 headers (Fit Score in Col B)
  sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
  var headerRange = sheet.getRange(1, 1, 1, HEADERS.length);
  headerRange.setFontWeight('bold');
  headerRange.setBackground('#0f172a');
  headerRange.setFontColor('#ffffff');
  sheet.setFrozenRows(1);

  if (clearAll && lastRow > 1) {
    sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn() || HEADERS.length).clearContent();
    lastRow = 1;
  }

  var existingGrid = [];
  var existingIndexById = {};
  var seenNewIds = {};
  var hasBlankGaps = false;
  var removedClosed = 0;

  if (lastRow > 1) {
    var rawGrid = sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues();
    for (var i = 0; i < rawGrid.length; i++) {
      var existingId = String(rawGrid[i][0] || '').trim();
      if (!existingId) {
        hasBlankGaps = true;
        continue;
      }
      if (removeClosed && isRowClosed_(rawGrid[i], todayIso)) {
        removedClosed++;
        hasBlankGaps = true;
        continue;
      }
      if (existingIndexById[existingId] === undefined) {
        existingIndexById[existingId] = existingGrid.length;
        existingGrid.push(rawGrid[i]);
      } else {
        hasBlankGaps = true;
      }
    }
  }

  var newRows = [];
  var updated = 0;

  for (var j = 0; j < preparedRows.length; j++) {
    var r = preparedRows[j];
    if (!r || !r.length) continue;
    var id = String(r[0] || '').trim();
    if (!id) continue;
    if (removeClosed && isRowClosed_(r, todayIso)) continue;

    if (existingIndexById[id] !== undefined) {
      var idx = existingIndexById[id];
      existingGrid[idx] = [
        id,
        r[1], // Dedicated Fit Score
        r[2], // Bid Verdict
        r[3], // CRM Platform
        r[4], // Open Deadline
        r[5], // English Title & Buyer Demand
        r[6], // Issuing Organisation
        r[7], // Source
        r[8], // Source URL
        r[9], // Published Date
        r[10], // Matched Services
      ];
      updated++;
    } else if (!seenNewIds[id]) {
      seenNewIds[id] = true;
      newRows.push(r);
    }
  }

  if (hasBlankGaps) {
    var finalGrid = existingGrid.concat(newRows);
    if (lastRow > 1) {
      sheet.getRange(2, 1, lastRow - 1, HEADERS.length).clearContent();
    }
    if (finalGrid.length > 0) {
      sheet.getRange(2, 1, finalGrid.length, HEADERS.length).setValues(finalGrid);
    }
  } else {
    if (updated > 0 && existingGrid.length > 0) {
      sheet.getRange(2, 1, existingGrid.length, HEADERS.length).setValues(existingGrid);
    }
    if (newRows.length > 0) {
      var appendStart = existingGrid.length + 2;
      sheet.getRange(appendStart, 1, newRows.length, HEADERS.length).setValues(newRows);
    }
  }

  SpreadsheetApp.flush();

  return {
    appended: newRows.length,
    updated: updated,
    removedClosed: removedClosed,
    totalRows: existingGrid.length + newRows.length,
  };
}

function fetchRfpsFromFreeApis() {
  try {
    var now = new Date();
    var todayIso = Utilities.formatDate(now, 'UTC', 'yyyy-MM-dd');
    var seenStamp = Utilities.formatDate(now, 'UTC', 'yyyy-MM-dd HH:mm') + ' UTC';

    var candidates = [];
    candidates = candidates.concat(collectTedEu_(now));
    candidates = candidates.concat(collectBoampFrance_(now));
    candidates = candidates.concat(collectWorldBank_());
    candidates = candidates.concat(collectUkContractsFinder_(now));
    candidates = candidates.concat(collectUkFindTender_(now));
    candidates = candidates.concat(collectNycCityRecord_(now));
    candidates = candidates.concat(collectAusTender_(now));

    var seenInBatch = {};
    var prepared = [];

    for (var j = 0; j < candidates.length; j++) {
      var c = candidates[j];
      if (!c.id || seenInBatch[c.id]) continue;
      seenInBatch[c.id] = true;

      var isOpen = Boolean(c.deadline && c.deadline >= todayIso);
      if (!isOpen) continue;
      var insights = analyzePitch_(c.platform, c.title, c.descProc, c.descLot, c.noticeType, c.deadline, isOpen);

      prepared.push([
        c.id,
        seenStamp,
        seenStamp,
        c.source,
        c.url,
        c.publishedDate,
        c.issuingOrganisation,
        c.issuerType,
        c.platform,
        insights.serviceScope,
        insights.requirementSummary,
      ]);
    }

    var res = upsertPreparedRows_(prepared, true);
    writeRunLog_(
      '5 Free APIs Auto-Run',
      prepared.length,
      res.appended,
      res.updated,
      res.totalRows,
      'OK — Appended ' + res.appended + ' new, refreshed ' + res.updated + ', removed ' + res.removedClosed + ' closed'
    );
    try {
      SpreadsheetApp.getActiveSpreadsheet().toast(
        'Appended ' + res.appended + ' new RFP(s) below existing rows. Total rows: ' + res.totalRows,
        'RFP Agent',
        6
      );
    } catch (e) {
      Logger.log('Appended ' + res.appended + ' new RFP(s). Total rows: ' + res.totalRows);
    }
  } catch (err) {
    writeRunLog_('5 Free APIs Auto-Run', 0, 0, 0, 0, 'Error: ' + String(err));
    throw err;
  }
}

// 1. TED EU Official Search API v3
function collectTedEu_(now) {
  var todayIso = Utilities.formatDate(now, 'UTC', 'yyyy-MM-dd');
  var todayNoDash = Utilities.formatDate(now, 'UTC', 'yyyyMMdd');
  var keywords = ['Salesforce', 'HubSpot'];
  var byId = {};

  for (var k = 0; k < keywords.length; k++) {
    var kw = keywords[k];
    try {
      for (var page = 1; page <= 5; page++) {
        var resp = UrlFetchApp.fetch('https://api.ted.europa.eu/v3/notices/search', {
          method: 'post',
          contentType: 'application/json',
          muteHttpExceptions: true,
          payload: JSON.stringify({
            query: 'FT ~ "' + kw + '" AND (deadline-receipt-tender-date-lot>=' + todayNoDash + ' OR deadline-receipt-request-date-lot>=' + todayNoDash + ')',
            fields: [
              'publication-number',
              'notice-title',
              'title-proc',
              'description-proc',
              'description-lot',
              'buyer-name',
              'buyer-country',
              'buyer-legal-type',
              'notice-type',
              'publication-date',
              'deadline-receipt-tender-date-lot',
              'deadline-receipt-request-date-lot',
            ],
            page: page,
            limit: 100,
          }),
        });
        if (resp.getResponseCode() !== 200) break;
        var data = JSON.parse(resp.getContentText());
        var notices = data.notices || [];
        for (var i = 0; i < notices.length; i++) {
          var n = notices[i];
          var nType = flattenTed_(n['notice-type'], false).toLowerCase();
          if (nType.indexOf('can') === 0 || nType === 'veat') continue;
          var id = flattenTed_(n['publication-number'], false);
          var title = flattenTed_(n['title-proc'], true) || flattenTed_(n['notice-title'], true);
          if (!id || !title) continue;
          var descProc = flattenTed_(n['description-proc'], true);
          var descLot = flattenTed_(n['description-lot'], true);
          if (!isGenuineCrmMatch_(title, descProc + ' ' + descLot, kw)) continue;
          var rawDl = n['deadline-receipt-tender-date-lot'] || n['deadline-receipt-request-date-lot'];
          if (Array.isArray(rawDl)) rawDl = rawDl[0] || '';
          var deadline = flattenTed_(rawDl, false).slice(0, 10);
          if (!deadline || deadline < todayIso) continue;
          if (byId[id]) {
            if (byId[id].platform.indexOf(kw) === -1) byId[id].platform = 'Salesforce & HubSpot';
            continue;
          }
          var buyer = flattenTed_(n['buyer-name'], true);
          var country = flattenTed_(n['buyer-country'], false) || 'EU';
          var legalRaw = flattenTed_(n['buyer-legal-type'], false).toLowerCase();
          byId[id] = {
            id: id,
            source: 'TED EU Official API v3',
            url: 'https://ted.europa.eu/en/notice/-/detail/' + encodeURIComponent(id),
            publishedDate: flattenTed_(n['publication-date'], false).slice(0, 10),
            deadline: deadline,
            issuingOrganisation: buyer ? buyer + ' (' + country + ')' : 'Public Authority (' + country + ')',
            issuerType: BUYER_LEGAL_TYPE_MAP[legalRaw] || 'Public Sector Organisation',
            platform: kw,
            title: title,
            descProc: descProc,
            descLot: descLot,
            noticeType: nType || 'notice',
          };
        }
        if (notices.length < 100) break;
      }
    } catch (e) {
      Logger.log('TED EU error: ' + e);
    }
  }
  return Object.keys(byId).map(function (key) { return byId[key]; });
}

// 1b. BOAMP France Official Open Data API
function collectBoampFrance_(now) {
  var todayIso = Utilities.formatDate(now, 'UTC', 'yyyy-MM-dd');
  var keywords = ['Salesforce', 'HubSpot'];
  var byId = {};
  for (var k = 0; k < keywords.length; k++) {
    var kw = keywords[k];
    try {
      var whereClause = 'search(donnees, "' + kw + '") OR search(objet, "' + kw + '")';
      var url = 'https://boamp-datadila.opendatasoft.com/api/explore/v2.1/catalog/datasets/boamp/records?where=' +
        encodeURIComponent(whereClause) + '&order_by=dateparution%20desc&limit=50';
      var resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
      if (resp.getResponseCode() !== 200) continue;
      var data = JSON.parse(resp.getContentText());
      var rows = data.results || [];
      for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        var idweb = String(r.idweb || '').trim();
        if (!idweb) continue;
        var deadline = parseDateYmd_(r.datelimitereponse);
        if (!deadline || deadline < todayIso) continue;
        var title = stripHtml_(String(r.objet || ''));
        var desc = typeof r.donnees === 'string' ? stripHtml_(r.donnees).slice(0, 1200) : '';
        if (!title || !isGenuineCrmMatch_(title, desc, kw)) continue;
        var id = 'BOAMP-' + idweb;
        if (byId[id]) {
          if (byId[id].platform.indexOf(kw) === -1) byId[id].platform = 'Salesforce & HubSpot';
          continue;
        }
        var buyer = stripHtml_(String(r.nomacheteur || 'French Public Authority'));
        byId[id] = {
          id: id,
          source: 'BOAMP France Open API',
          url: 'https://www.boamp.fr/pages/avis/?q=idweb:' + encodeURIComponent(idweb),
          publishedDate: parseDateYmd_(r.dateparution),
          deadline: deadline,
          issuingOrganisation: buyer + ' (FRA)',
          issuerType: 'French Public Contracting Authority',
          platform: kw,
          title: title,
          descProc: desc,
          descLot: '',
          noticeType: 'boamp-tender',
        };
      }
    } catch (e) {
      Logger.log('BOAMP error: ' + e);
    }
  }
  return Object.keys(byId).map(function (key) { return byId[key]; });
}

// 2. World Bank Procurement Notices API v2
function collectWorldBank_() {
  var todayIso = Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd');
  var keywords = ['Salesforce', 'HubSpot'];
  var byId = {};

  for (var k = 0; k < keywords.length; k++) {
    var kw = keywords[k];
    try {
      var resp = UrlFetchApp.fetch(
        'https://search.worldbank.org/api/v2/procnotices?format=json&rows=100&qterm=' + encodeURIComponent(kw),
        { muteHttpExceptions: true }
      );
      if (resp.getResponseCode() !== 200) continue;
      var data = JSON.parse(resp.getContentText());
      var procMap = data.procnotices || {};
      var keys = Object.keys(procMap);
      for (var i = 0; i < keys.length; i++) {
        var n = procMap[keys[i]];
        var rawId = String(n.id || '').trim();
        if (!rawId) continue;
        var id = 'WB-' + rawId;
        var title = stripHtml_(String(n.bid_description || n.project_name || ''));
        var desc = stripHtml_(String(n.notice_text || ''));
        if (!isGenuineCrmMatch_(title, String(n.project_name || '') + ' ' + desc, kw)) continue;
        var deadline = parseDateYmd_(n.submission_deadline_date || n.submission_date);
        if (!deadline || deadline < todayIso) continue;
        if (byId[id]) {
          if (byId[id].platform.indexOf(kw) === -1) byId[id].platform = 'Salesforce & HubSpot';
          continue;
        }
        var org = stripHtml_(String(n.contact_organization || n.project_name || 'World Bank Project'));
        var ctry = stripHtml_(String(n.project_ctry_name || n.contact_ctry_name || 'Global'));
        byId[id] = {
          id: id,
          source: 'World Bank Procurement API v2',
          url: 'https://projects.worldbank.org/en/projects-operations/procurement-detail/' + encodeURIComponent(rawId),
          publishedDate: parseDateYmd_(n.noticedate),
          deadline: deadline,
          issuingOrganisation: org + ' (' + ctry + ')',
          issuerType: 'Multilateral Development Bank / Public Project',
          platform: kw,
          title: title || rawId,
          descProc: desc,
          descLot: stripHtml_(String(n.project_name || '')),
          noticeType: stripHtml_(String(n.notice_type || 'procurement')),
        };
      }
    } catch (e) {
      Logger.log('World Bank error: ' + e);
    }
  }
  return Object.keys(byId).map(function (key) { return byId[key]; });
}

// 3. UK Contracts Finder API (REST v2 Keyword Search + OCDS Fallback)
function collectUkContractsFinder_(now) {
  var todayIso = Utilities.formatDate(now, 'UTC', 'yyyy-MM-dd');
  var fromDate = Utilities.formatDate(new Date(now.getTime() - LOOKBACK_DAYS * 86400 * 1000), 'UTC', 'yyyy-MM-dd');
  var fromIso = fromDate + 'T00:00:00Z';
  var keywords = ['Salesforce', 'HubSpot'];
  var byId = {};

  try {
    for (var k = 0; k < keywords.length; k++) {
      var kw = keywords[k];
      var resp = UrlFetchApp.fetch('https://www.contractsfinder.service.gov.uk/api/rest/2/search_notices/json', {
        method: 'post',
        contentType: 'application/json',
        muteHttpExceptions: true,
        payload: JSON.stringify({
          searchCriteria: {
            keyword: kw,
            publishedFrom: fromIso,
            statuses: ['Open'],
          },
          size: 100,
        }),
      });
      if (resp.getResponseCode() !== 200) throw new Error('HTTP ' + resp.getResponseCode());
      var data = JSON.parse(resp.getContentText());
      var list = data.noticeList || [];
      for (var i = 0; i < list.length; i++) {
        var item = (list[i] && list[i].item) || null;
        if (!item) continue;
        var uuid = String(item.id || item.noticeIdentifier || '').trim();
        if (!uuid) continue;
        var title = stripHtml_(String(item.title || ''));
        var desc = stripHtml_(String(item.description || ''));
        var cpv = stripHtml_(String(item.cpvDescription || '') + ' ' + String(item.cpvDescriptionExpanded || ''));
        if (!isGenuineCrmMatch_(title, desc + ' ' + cpv, kw)) continue;
        var deadline = parseDateYmd_(item.deadlineDate);
        if (deadline && deadline < todayIso) continue;
        var pub = parseDateYmd_(item.publishedDate);
        var id = 'UKCF-' + uuid;
        var tag = kw === 'CRM' ? 'CRM Platform' : kw;
        if (byId[id]) {
          if (byId[id].platform === 'CRM Platform' && tag !== 'CRM Platform') {
            byId[id].platform = tag;
          } else if (tag !== 'CRM Platform' && byId[id].platform.indexOf(tag) === -1) {
            byId[id].platform = 'Salesforce & HubSpot';
          }
          continue;
        }
        var org = stripHtml_(String(item.organisationName || 'UK Public Authority'));
        byId[id] = {
          id: id,
          source: 'UK Contracts Finder OCDS',
          url: 'https://www.contractsfinder.service.gov.uk/Notice/' + encodeURIComponent(uuid),
          publishedDate: pub,
          deadline: deadline,
          issuingOrganisation: org + ' (GBR)',
          issuerType: 'UK Public Contracting Authority',
          platform: tag,
          title: title || uuid,
          descProc: desc || cpv,
          descLot: cpv,
          noticeType: stripHtml_(String(item.noticeType || item.noticeStatus || 'tender')),
        };
      }
    }
    return Object.keys(byId).map(function (key) { return byId[key]; });
  } catch (e) {
    Logger.log('UK CF REST fallback to OCDS: ' + e);
    return collectOcdsPages_(
      'https://www.contractsfinder.service.gov.uk/Published/Notices/OCDS/Search?publishedFrom=' + fromIso + '&stages=tender&size=50',
      'UK Contracts Finder OCDS',
      'UKCF',
      'UK Public Contracting Authority',
      'GBR',
      function (ocid) { return 'https://www.contractsfinder.service.gov.uk/Notice/' + encodeURIComponent(ocid); }
    );
  }
}

// 4. UK Find a Tender OCDS API
function collectUkFindTender_(now) {
  var from = Utilities.formatDate(new Date(now.getTime() - LOOKBACK_DAYS * 86400 * 1000), 'UTC', 'yyyy-MM-dd') + 'T00:00:00Z';
  return collectOcdsPages_(
    'https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages?updatedFrom=' + from + '&stages=tender&limit=100',
    'UK Find a Tender OCDS',
    'UKFTS',
    'UK High-Value Public Authority',
    'GBR',
    function (ocid, rel) { return 'https://www.find-tender.service.gov.uk/Notice/' + encodeURIComponent(String(rel.id || ocid)); }
  );
}

// 6. NYC City Record Open Data API
function collectNycCityRecord_(now) {
  var todayIso = Utilities.formatDate(now, 'UTC', 'yyyy-MM-dd');
  var byId = {};
  try {
    var whereClause = "due_date >= '" + todayIso + "'";
    var url = 'https://data.cityofnewyork.us/resource/dg92-zbpx.json?$where=' +
      encodeURIComponent(whereClause) + '&$order=' + encodeURIComponent('due_date ASC') + '&$limit=500';
    var resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (resp.getResponseCode() !== 200) return [];
    var rows = JSON.parse(resp.getContentText()) || [];
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var reqId = String(r.request_id || '').trim();
      if (!reqId) continue;
      var deadline = parseDateYmd_(r.due_date || r.end_date);
      if (!deadline || deadline < todayIso) continue;
      var title = stripHtml_(String(r.short_title || ''));
      var desc = stripHtml_(String(r.additional_description_1 || '') + ' ' + String(r.additional_description_2 || ''));
      var hasSf = isGenuineCrmMatch_(title, desc, 'Salesforce');
      var hasHs = isGenuineCrmMatch_(title, desc, 'HubSpot');
      if (!title || (!hasSf && !hasHs)) continue;
      var id = 'NYCCR-' + reqId;
      var buyer = stripHtml_(String(r.agency_name || 'NYC Government Agency'));
      byId[id] = {
        id: id,
        source: 'NYC City Record Open Data',
        url: 'https://a856-cityrecord.nyc.gov/RequestDetail/' + encodeURIComponent(reqId),
        publishedDate: parseDateYmd_(r.start_date),
        deadline: deadline,
        issuingOrganisation: buyer + ' (USA)',
        issuerType: 'US Municipal Government Agency (NYC)',
        platform: hasSf && hasHs ? 'Salesforce & HubSpot' : (hasSf ? 'Salesforce' : 'HubSpot'),
        title: title,
        descProc: desc,
        descLot: '',
        noticeType: 'solicitation',
      };
    }
  } catch (e) {
    Logger.log('NYC error: ' + e);
  }
  return Object.keys(byId).map(function (key) { return byId[key]; });
}

// 5. AusTender OCDS API
function collectAusTender_(now) {
  var startIso = Utilities.formatDate(new Date(now.getTime() - 90 * 86400 * 1000), 'UTC', "yyyy-MM-dd'T'HH:mm:ss'Z'");
  var endIso = Utilities.formatDate(now, 'UTC', "yyyy-MM-dd'T'HH:mm:ss'Z'");
  return collectOcdsPages_(
    'https://api.tenders.gov.au/ocds/findByDates/contractPublished/' + startIso + '/' + endIso,
    'AusTender OCDS API',
    'AUS',
    'Australian Federal Government Agency',
    'AUS',
    function (ocid) { return 'https://www.tenders.gov.au/Cn/Show/' + encodeURIComponent(ocid); }
  );
}

function collectOcdsPages_(startUrl, sourceLabel, prefix, issuerType, country, urlFn) {
  var out = [];
  var nextUrl = startUrl;
  for (var p = 0; p < 4 && nextUrl; p++) {
    try {
      var resp = UrlFetchApp.fetch(nextUrl, { muteHttpExceptions: true });
      if (resp.getResponseCode() !== 200) break;
      var data = JSON.parse(resp.getContentText());
      var releases = data.releases || [];
      for (var i = 0; i < releases.length; i++) {
        var rel = releases[i];
        var ocid = String(rel.ocid || rel.id || '').trim();
        var tender = rel.tender || {};
        var title = stripHtml_(String(tender.title || ''));
        var desc = stripHtml_(String(tender.description || ''));
        var itemTexts = '';
        if (Array.isArray(tender.items)) {
          var parts = [];
          for (var t = 0; t < tender.items.length; t++) {
            var it = tender.items[t] || {};
            var cls = it.classification || {};
            parts.push(stripHtml_(String(it.description || '') + ' ' + String(cls.description || '')));
          }
          itemTexts = parts.join(' ');
        }
        var combined = title + ' ' + desc + ' ' + itemTexts;
        var hasSf = isGenuineCrmMatch_(title, desc + ' ' + itemTexts, 'Salesforce');
        var hasHs = isGenuineCrmMatch_(title, desc + ' ' + itemTexts, 'HubSpot');
        if (!ocid || (!hasSf && !hasHs)) continue;
        var buyer = stripHtml_(String((rel.buyer || {}).name || 'Public Authority'));
        out.push({
          id: prefix + '-' + ocid,
          source: sourceLabel,
          url: urlFn(ocid, rel),
          publishedDate: parseDateYmd_(rel.date),
          deadline: parseDateYmd_((tender.tenderPeriod || {}).endDate),
          issuingOrganisation: buyer + ' (' + country + ')',
          issuerType: issuerType,
          platform: hasSf && hasHs ? 'Salesforce & HubSpot' : (hasSf ? 'Salesforce' : 'HubSpot'),
          title: title || ocid,
          descProc: desc || itemTexts,
          descLot: itemTexts,
          noticeType: 'tender',
        });
      }
      nextUrl = (data.links && data.links.next) ? data.links.next : null;
    } catch (e) {
      Logger.log(sourceLabel + ' error: ' + e);
      break;
    }
  }
  return out;
}

function isGenuineCrmMatch_(title, desc, kw) {
  var combined = String(title || '') + ' ' + String(desc || '');
  if (kw === 'CRM') {
    if (!/\b(crm|customer relationship|kundenmanagement|relation client|klantcontact|relaci[oó]n con clientes|gesti[oó]n.*client|marknadsföringskampanjer)\b/i.test(combined)) {
      return false;
    }
    if (/\b(certified reference material|crew resource management|cultural resource management|clinical research management|credit risk management|ticketing system)\b/i.test(combined)) {
      return false;
    }
    if (!/\b(salesforce|hubspot)\b/i.test(combined) && /\b(dynamics 365|microsoft dynamics|ms dynamics|adobe experience manager|sap crm|odoo|zoho|oracle siebel|pipedrive|sugarcrm)\b/i.test(combined)) {
      return false;
    }
    return /\b(software|platform|system|syst[èe]me|sistema|systemu|outil|solution|consult|konsult|implement|implantaci[oó]n|integrat|licen[cs]|mi[gɡ]rat|maint|serwis|support|cloud|saas|digital|portal|package|campaign|marketing)\b/i.test(combined);
  }
  var re = new RegExp('\\b' + kw + '\\b', 'i');
  if (re.test(title)) return true;
  if (!re.test(desc)) return false;
  if (kw === 'Salesforce' && /\bsalesforce\s+(training|effectiveness|enablement|team|staff|personnel)\b/.test(desc) && !/Salesforce/.test(desc)) {
    return false;
  }
  return true;
}

function flattenTed_(val, preferEnglish) {
  if (val == null) return '';
  if (typeof val === 'string') return val.replace(/\s+/g, ' ').trim();
  if (Array.isArray(val)) {
    var parts = [];
    for (var i = 0; i < val.length; i++) {
      var s = flattenTed_(val[i], preferEnglish);
      if (s) parts.push(s);
    }
    return parts.join(' | ');
  }
  if (typeof val === 'object') {
    if (preferEnglish && val.eng) return flattenTed_(val.eng, true);
    if (preferEnglish && val.ENG) return flattenTed_(val.ENG, true);
    var keys = Object.keys(val);
    for (var j = 0; j < keys.length; j++) {
      var out = flattenTed_(val[keys[j]], preferEnglish);
      if (out) return out;
    }
  }
  return String(val).replace(/\s+/g, ' ').trim();
}

function stripHtml_(text) {
  return String(text || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&ndash;/gi, '–')
    .replace(/&mdash;/gi, '—')
    .replace(/&hellip;/gi, '…')
    .replace(/&#39;|&rsquo;|&lsquo;/gi, "'")
    .replace(/&quot;|&ldquo;|&rdquo;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseDateYmd_(raw) {
  var s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  var d = new Date(s);
  if (!isNaN(d.getTime())) {
    return Utilities.formatDate(d, 'UTC', 'yyyy-MM-dd');
  }
  return '';
}

function analyzePitch_(platform, title, descProc, descLot, noticeType, deadline, isOpen) {
  var bestDesc = (descProc && descProc.length > 15 && descProc.toLowerCase().indexOf('zie bestek') === -1)
    ? descProc
    : (descLot && descLot.length > 15 ? descLot : '');
  var text = (title + ' ' + bestDesc + ' ' + descLot).toLowerCase();
  var scopes = [];
  var isOffSf = /(da piattaforma salesforce a|\bfrom salesforce to\b|migrating off salesforce|replace salesforce)/.test(text);
  if (isOffSf) scopes.push('Migration Off Salesforce');
  var rules = [
    [/\b(artificial intelligence|generative ai|ai agent|ai assistant|chatbot|copilot|llm)\b/, 'AI & Automation'],
    [/(licen[cs]|appexchange|sales cloud|marketing cloud|saas|subscription|aankoop|adquisici|loca|suministro)/, 'Licenses & Subscription'],
    [/(integrat|mulesoft|\bapi\b|conector|connector|middleware|interface|interoperab)/, 'Integration & API'],
    [/(implement|build|develop|desarrollo|développement|sviluppo|kehitys|ontwikkeling|b2b[- ]platform|portail|portal)/, 'CRM Implementation'],
    [/(support|maint|manutenzione|mentenanta|suport|onderhoud|ylläpito|tierce maintenance|tma|administra)/, 'Support & Maintenance'],
    [/(tableau|dashboard|tableaux de bord|analytics)/, 'Analytics & Dashboards'],
    [/(marketing cloud|email marketing|cms|contenidos|content creation)/, 'Marketing & CMS'],
    [/(consult|training|formaci|formation|advisory)/, 'Consulting & Training'],
  ];
  for (var i = 0; i < rules.length; i++) {
    if (rules[i][0].test(text)) {
      if (scopes.indexOf(rules[i][1]) === -1) scopes.push(rules[i][1]);
    }
  }
  if (!isOffSf && /(upgrade|migrat)/.test(text) && scopes.indexOf('Migration & Upgrade') === -1) {
    scopes.push('Migration & Upgrade');
  }
  if (scopes.length === 0) scopes.push('CRM Services');
  var statusTag = isOpen
    ? 'OPEN · Due ' + deadline
    : (deadline ? 'Closed · ' + deadline : 'Tender Notice');
  var excerpt = '';
  if (!/\b(salesforce|hubspot)\b/i.test(title) && bestDesc) {
    var m = /\b(salesforce|hubspot)\b/i.exec(bestDesc);
    if (m) {
      var st = Math.max(0, m.index - 60);
      var en = Math.min(bestDesc.length, m.index + 100);
      excerpt = ' | CRM mention: "…' + bestDesc.slice(st, en).trim() + '…"';
    }
  }
  return {
    serviceScope: scopes.slice(0, 4).join(', '),
    requirementSummary: '[' + statusTag + '] ' + String(title || '').slice(0, 180) + (isOffSf ? ' (Note: Buyer is migrating away from Salesforce)' : '') + excerpt,
  };
}
