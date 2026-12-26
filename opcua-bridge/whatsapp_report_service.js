'use strict';

const https = require('https');

/**
 * Official Meta WhatsApp Business Cloud API Service
 * Sends:
 *  1. Automated Daily Wet + Dry Area Production Report at 6:00 PM IST (configurable)
 *  2. Immediate "PLC / Machine Not Communicating" alerts when offline >= 15 min
 *  3. Automatic "PLC Communication Restored" notifications on reconnect
 *
 * Environment variables (.env):
 *   META_WA_PHONE_NUMBER_ID          - Phone Number ID from Meta Developer Portal (WhatsApp -> API Setup)
 *   META_WA_ACCESS_TOKEN             - Permanent System User Token (or Temporary Test Token)
 *   META_WA_API_VERSION              - Graph API version (default: v21.0)
 *   WHATSAPP_TO_NUMBERS              - Comma-separated recipient phone numbers (e.g. 919663204842,919876543210)
 *   WHATSAPP_REPORT_TIME_IST         - Daily report send time in 24h IST (default: "18:00")
 *   WHATSAPP_OFFLINE_ALERT_MINUTES   - Minutes offline before alerting client (default: 15)
 *   WHATSAPP_OFFLINE_COOLDOWN_MINUTES- Cooldown between repeat offline reminders (default: 180)
 *
 * Optional Approved Meta Utility Templates (required by Meta for messages outside 24h customer reply window):
 *   META_WA_TEMPLATE_LANG            - Template language code (default: "en")
 *   META_WA_DAILY_TEMPLATE           - Template name for daily report (6 body params: client, date, wet, dry, energy, status)
 *   META_WA_OFFLINE_TEMPLATE         - Template name for PLC offline alert (5 body params: client, time, offlineMin, lastSeen, totalCycles)
 *   META_WA_RESTORED_TEMPLATE        - Template name for PLC restored notice (2 body params: client, time)
 */

const DEFAULT_REPORT_TIME_IST = '18:00';
const DEFAULT_PHONES = ['919663204842'];
const DEFAULT_OFFLINE_ALERT_MIN = 15;
const DEFAULT_OFFLINE_COOLDOWN_MIN = 180;

let schedulerTimer = null;
let lastRunAt = null;
let lastSendResult = null;
let isSending = false;
let plcOfflineSinceMs = null;
let whatsappOutageAlertSent = false;
let lastOfflineAlertAt = null;
let lastOfflineAlertResult = null;

/** Normalize a phone number to international digits without '+' (auto-prefix 91 for 10-digit Indian numbers). */
function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10) return `91${digits}`;
  return digits;
}

function getMetaConfig() {
  const phoneNumberId = (process.env.META_WA_PHONE_NUMBER_ID || '').trim();
  const accessToken = (process.env.META_WA_ACCESS_TOKEN || '').trim();
  const apiVersion = (process.env.META_WA_API_VERSION || 'v21.0').trim();
  const templateLang = (process.env.META_WA_TEMPLATE_LANG || 'en').trim();
  const dailyTemplate = (process.env.META_WA_DAILY_TEMPLATE || '').trim();
  const offlineTemplate = (process.env.META_WA_OFFLINE_TEMPLATE || '').trim();
  const restoredTemplate = (process.env.META_WA_RESTORED_TEMPLATE || '').trim();

  return {
    phoneNumberId,
    accessToken,
    apiVersion,
    templateLang,
    dailyTemplate,
    offlineTemplate,
    restoredTemplate,
    credentialsConfigured: Boolean(phoneNumberId && accessToken),
  };
}

/** Parse configured recipient WhatsApp numbers from environment variables. */
function getRecipients() {
  const phones = [];
  const seen = new Set();

  const rawLists = [
    (process.env.WHATSAPP_TO_NUMBERS || '').trim(),
    (process.env.WHATSAPP_CLIENT_NUMBERS || '').trim(),
    (process.env.WHATSAPP_RECIPIENTS || '').trim(), // backward-compat: strips any ":key" suffix
  ].filter(Boolean).join(',');

  if (rawLists) {
    for (const entry of rawLists.split(',')) {
      const cleaned = entry.trim().split(':')[0];
      const phone = normalizePhone(cleaned);
      if (phone && !seen.has(phone)) {
        seen.add(phone);
        phones.push(phone);
      }
    }
  }

  for (let i = 1; i <= 10; i++) {
    const phone = normalizePhone(process.env[`WHATSAPP_PHONE_${i}`]);
    if (phone && !seen.has(phone)) {
      seen.add(phone);
      phones.push(phone);
    }
  }

  return phones;
}

/** Returns current date & time components strictly in IST (Asia/Kolkata, UTC+05:30). */
function getIstNow() {
  const istMs = Date.now() + 330 * 60 * 1000;
  const d = new Date(istMs);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hour = d.getUTCHours();
  const minute = d.getUTCMinutes();

  const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const displayDate = `${String(day).padStart(2, '0')} ${months[month - 1]} ${year}`;
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  const ampm = hour >= 12 ? 'PM' : 'AM';
  const displayTime = `${String(hour12).padStart(2, '0')}:${String(minute).padStart(2, '0')} ${ampm} IST`;

  return { year, month, day, hour, minute, dateStr, displayDate, displayTime };
}

function getScheduleConfig() {
  const raw = (process.env.WHATSAPP_REPORT_TIME_IST || DEFAULT_REPORT_TIME_IST).trim();
  const match = raw.match(/^(\d{1,2}):(\d{2})$/);
  const hour = match ? Math.min(23, Math.max(0, parseInt(match[1], 10))) : 18;
  const minute = match ? Math.min(59, Math.max(0, parseInt(match[2], 10))) : 0;
  return {
    timeStr: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    hour,
    minute,
  };
}

function formatNum(n) {
  const val = Number(n || 0);
  return isNaN(val) ? '0' : val.toLocaleString('en-IN');
}

/**
 * Low-level POST helper to Official Meta WhatsApp Business Cloud API
 * (https://graph.facebook.com/{version}/{phoneNumberId}/messages).
 */
function postMetaMessage(payloadObj) {
  return new Promise((resolve) => {
    const cfg = getMetaConfig();
    if (!cfg.credentialsConfigured) {
      return resolve({
        phone: payloadObj.to,
        sent: false,
        error: 'META_WA_PHONE_NUMBER_ID or META_WA_ACCESS_TOKEN not configured in .env',
      });
    }

    const bodyStr = JSON.stringify(payloadObj);
    const req = https.request(
      {
        hostname: 'graph.facebook.com',
        port: 443,
        path: `/${cfg.apiVersion}/${cfg.phoneNumberId}/messages`,
        method: 'POST',
        timeout: 15000,
        headers: {
          Authorization: `Bearer ${cfg.accessToken}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch (_) {}

          if (res.statusCode >= 200 && res.statusCode < 300 && parsed && parsed.messages) {
            resolve({
              phone: payloadObj.to,
              sent: true,
              statusCode: res.statusCode,
              messageId: parsed.messages[0]?.id || null,
            });
          } else {
            const errObj = parsed?.error || {};
            const errMsg = errObj.message || raw.slice(0, 220) || `HTTP ${res.statusCode}`;
            resolve({
              phone: payloadObj.to,
              sent: false,
              statusCode: res.statusCode,
              errorCode: errObj.code || null,
              error: errMsg,
            });
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy();
      resolve({ phone: payloadObj.to, sent: false, error: 'Meta Graph API request timed out (15s)' });
    });

    req.on('error', (err) => {
      resolve({ phone: payloadObj.to, sent: false, error: err.message });
    });

    req.write(bodyStr);
    req.end();
  });
}

/**
 * Sends a WhatsApp message via Official Meta Cloud API.
 * Uses an approved Utility Template when `templateName` is provided (works 24/7),
 * otherwise sends a formatted free-form text message.
 */
async function sendViaMetaWhatsApp(phone, { text, templateName = null, templateParams = [], templateLang = null }) {
  const cleanPhone = normalizePhone(phone);
  const cfg = getMetaConfig();
  if (!cleanPhone) {
    return { phone: cleanPhone, sent: false, error: 'Invalid phone number' };
  }

  if (templateName) {
    const langCode = templateLang || cfg.templateLang || 'en';
    const templateObj = {
      name: templateName,
      language: { code: langCode },
    };
    if (Array.isArray(templateParams) && templateParams.length > 0) {
      templateObj.components = [
        {
          type: 'body',
          parameters: templateParams.map((p) => ({
            type: 'text',
            text: String(p ?? '-').replace(/[\r\n\t]+/g, ' ').slice(0, 500),
          })),
        },
      ];
    }
    return postMetaMessage({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: cleanPhone,
      type: 'template',
      template: templateObj,
    });
  }

  return postMetaMessage({
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: cleanPhone,
    type: 'text',
    text: {
      preview_url: false,
      body: text,
    },
  });
}

/**
 * Builds the formatted daily production report strictly from persisted PostgreSQL data.
 */
async function buildDailyReportMessage(dbManager, getStateFn) {
  const state = typeof getStateFn === 'function' ? getStateFn() : {};
  const companyId = state.companyId || process.env.COMPANY_ID || 'bricks-001';
  const ist = getIstNow();

  const [clientInfo, todayStats, globalTotal, reportSummary, lastRecipe, lastEnergy, energyHist, hourly, dryToday] = await Promise.all([
    dbManager.getClient(companyId).catch(() => null),
    dbManager.getTodayStats(companyId).catch(() => null),
    dbManager.getGlobalTotalCycles(companyId).catch(() => 0),
    typeof dbManager.getReportSummary === 'function' ? dbManager.getReportSummary(companyId).catch(() => null) : Promise.resolve(null),
    dbManager.getLastKnownRecipeName(companyId).catch(() => null),
    dbManager.getLastKnownEnergy(companyId).catch(() => null),
    dbManager.getEnergyHistory(companyId).catch(() => ({ today: [], yesterday: [] })),
    dbManager.getTodayHourlyBreakdown(companyId).catch(() => ({})),
    typeof dbManager.getDryAreaToday === 'function' ? dbManager.getDryAreaToday(companyId).catch(() => null) : Promise.resolve(null),
  ]);

  const clientName = clientInfo?.name || 'SLV';
  const clientLoc = clientInfo?.location ? ` (${clientInfo.location})` : '';
  const targetCount = clientInfo?.target_count || 5000;

  const hasTodayData = Boolean(todayStats);
  const todayBlocks = todayStats ? (todayStats.production || 0) : 0;
  const todayCycles = todayStats ? (todayStats.cycles || 0) : 0;
  const blockCountPerCycle = todayCycles > 0 && todayBlocks > 0
    ? Math.round(todayBlocks / todayCycles)
    : 24;
  const totalCycles = (todayStats && todayStats.cumulativeCycles > 0)
    ? todayStats.cumulativeCycles
    : (globalTotal || 0);
  const totalProductionBlocks = (reportSummary && reportSummary.totalProduction > 0)
    ? Math.round(reportSummary.totalProduction)
    : todayBlocks;
  const downtimeMin = todayStats ? (todayStats.downtime || 0) : 0;
  const targetPct = targetCount > 0 ? ((todayBlocks / targetCount) * 100).toFixed(1) : '0.0';
  const blockNameDisplay = lastRecipe || 'N/A';

  let todayKwhUsed = null;
  const todayPoints = (energyHist?.today || []).filter(p => Number(p.kwh) > 0);
  if (todayPoints.length >= 2) {
    const kwhVals = todayPoints.map(p => Number(p.kwh));
    const delta = Math.max(...kwhVals) - Math.min(...kwhVals);
    if (delta >= 0) todayKwhUsed = delta.toFixed(2);
  }
  const totalKwh = lastEnergy && lastEnergy.kwh > 0 ? Number(lastEnergy.kwh).toFixed(2) : null;

  let peakHourStr = null;
  let peakBlocks = 0;
  if (hourly && typeof hourly === 'object') {
    for (const [hr, info] of Object.entries(hourly)) {
      const b = Number(info?.blocks || info?.block_count || 0);
      if (b > peakBlocks) {
        peakBlocks = b;
        const h = parseInt(hr, 10);
        const h12 = h % 12 === 0 ? 12 : h % 12;
        const ap = h >= 12 ? 'PM' : 'AM';
        peakHourStr = `${h12} ${ap} (${formatNum(b)} blocks)`;
      }
    }
  }

  const lines = [
    `*${clientName}${clientLoc} — Daily Production Report*`,
    `Date: ${ist.displayDate} (${ist.displayTime})`,
    ``,
    `*Wet Area Production:*`,
    `Today Count (Cycles) : ${formatNum(todayCycles)}`,
    `Block Name           : ${blockNameDisplay}`,
    `Block Count / Cycle  : ${formatNum(blockCountPerCycle)}`,
    `No. of Blocks (Today): ${formatNum(todayBlocks)}`,
    `Total Production     : ${formatNum(totalProductionBlocks)} blocks (${formatNum(totalCycles)} total cycles)`,
    `Daily Target         : ${formatNum(todayBlocks)} / ${formatNum(targetCount)} (${targetPct}%)`,
    `Total Downtime       : ${downtimeMin} min`,
  ];

  if (peakHourStr) {
    lines.push(`Peak Hour            : ${peakHourStr}`);
  }

  lines.push(``);
  lines.push(`*Dry Area Production (Grabber & Packaging):*`);
  lines.push(`Blocks / Grabber     : ${formatNum(dryToday?.blocksPerGrabber || 0)}`);
  lines.push(`Pallets Picked       : ${formatNum(dryToday?.palletsPicked || 0)}`);
  lines.push(`Picking Blocks       : ${formatNum(dryToday?.totalPickingBlocks || 0)}`);
  lines.push(`Packaging Blocks     : ${formatNum(dryToday?.totalPackagingBlocks || 0)}`);
  lines.push(`Packaging Count      : ${formatNum(dryToday?.totalPackagingCount || 0)} packs`);

  lines.push(``);
  lines.push(`*Energy & Status:*`);
  lines.push(`Total Meter kWh      : ${totalKwh ? `${totalKwh} kWh` : 'N/A'}`);
  if (todayKwhUsed !== null) {
    lines.push(`Today's Energy Used  : ${todayKwhUsed} kWh`);
  }
  lines.push(`PLC Communication    : ${state.plcConnected ? 'ONLINE' : 'OFFLINE'}`);
  lines.push(`Stored in DB Today   : ${hasTodayData ? 'YES' : 'NO (WARNING)'}`);
  if (!hasTodayData) {
    lines.push(`WARNING: No production data was stored in DB today! Please check Factory PC / OpenVPN.`);
  }
  lines.push(`Portal: https://skitecks.com`);

  // Structured parameters if an approved Meta Utility Template (6 body vars) is configured
  const templateParams = [
    `${clientName}${clientLoc}`,
    `${ist.displayDate} (${ist.displayTime})`,
    `Today Count: ${formatNum(todayCycles)}, Block Name: ${blockNameDisplay}, Block Count: ${formatNum(blockCountPerCycle)}, No. of Blocks: ${formatNum(todayBlocks)}, Total Production: ${formatNum(totalProductionBlocks)} blocks (${formatNum(totalCycles)} cycles)`,
    `Pallets: ${formatNum(dryToday?.palletsPicked || 0)}, Picked: ${formatNum(dryToday?.totalPickingBlocks || 0)}, Packaged: ${formatNum(dryToday?.totalPackagingBlocks || 0)} (${formatNum(dryToday?.totalPackagingCount || 0)} packs)`,
    `Meter: ${totalKwh ? `${totalKwh} kWh` : 'N/A'}${todayKwhUsed !== null ? ` (Today: ${todayKwhUsed} kWh)` : ''}`,
    `PLC: ${state.plcConnected ? 'ONLINE' : 'OFFLINE'} | DB Saved Today: ${hasTodayData ? 'YES' : 'NO'}`,
  ];

  return {
    companyId,
    dateStr: ist.dateStr,
    hasTodayData,
    text: lines.join('\n'),
    templateParams,
  };
}

/**
 * Builds the "Machine / PLC Not Communicating" WhatsApp alert message for the client.
 */
async function buildPlcOfflineMessage(dbManager, getStateFn, offlineMinutes = 0) {
  const state = typeof getStateFn === 'function' ? getStateFn() : {};
  const companyId = state.companyId || process.env.COMPANY_ID || 'bricks-001';
  const ist = getIstNow();

  const [clientInfo, globalTotal, missingCheck] = await Promise.all([
    dbManager.getClient(companyId).catch(() => null),
    dbManager.getGlobalTotalCycles(companyId).catch(() => 0),
    typeof dbManager.getMissingDates === 'function'
      ? dbManager.getMissingDates(companyId, 7).catch(() => null)
      : Promise.resolve(null),
  ]);

  const clientName = clientInfo?.name || 'SLV';
  const clientLoc = clientInfo?.location ? ` (${clientInfo.location})` : '';
  const lastRef = state.lastPollAt || state.lastDbWriteAt || missingCheck?.lastMachineUpdateAt || null;
  let lastSeenStr = 'Unknown';
  if (lastRef) {
    try {
      const d = new Date(new Date(lastRef).getTime() + 330 * 60 * 1000);
      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const hr = d.getUTCHours();
      const h12 = hr % 12 === 0 ? 12 : hr % 12;
      const ap = hr >= 12 ? 'PM' : 'AM';
      lastSeenStr = `${String(d.getUTCDate()).padStart(2, '0')} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${String(h12).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} ${ap} IST`;
    } catch (_) {
      lastSeenStr = String(lastRef);
    }
  }

  const lines = [
    `*ALERT: ${clientName}${clientLoc} — PLC / Machine Not Communicating*`,
    `Time: ${ist.displayDate} (${ist.displayTime})`,
    ``,
    `The Siemens S7-1500 PLC is currently *OFFLINE / NOT COMMUNICATING* with the cloud server.`,
    `- Offline Duration: ${offlineMinutes} min`,
    `- Last Data Received: ${lastSeenStr}`,
    `- Last Recorded Total Cycles: ${formatNum(globalTotal)}`,
    ``,
    `*Please Check at Plant Site:*`,
    `1. Factory PC is powered ON & connected to internet`,
    `2. OpenVPN app on factory PC is connected (green)`,
    `3. PLC panel power & Ethernet cable (192.168.0.1)`,
    ``,
    `Portal: https://skitecks.com`,
  ];

  // Structured parameters if an approved Meta Utility Template (5 body vars) is configured
  const templateParams = [
    `${clientName}${clientLoc}`,
    `${ist.displayDate} (${ist.displayTime})`,
    `${offlineMinutes} min`,
    lastSeenStr,
    formatNum(globalTotal),
  ];

  return {
    companyId,
    dateStr: ist.dateStr,
    text: lines.join('\n'),
    templateParams,
  };
}

/**
 * Sends today's daily report to all configured numbers via Official Meta WhatsApp Cloud API.
 */
async function sendDailyReport(dbManager, getStateFn, { force = false, overridePhones = null, useHelloWorld = false } = {}) {
  if (isSending) {
    return { success: false, reason: 'Already sending' };
  }
  isSending = true;
  try {
    const cfg = getMetaConfig();
    const report = await buildDailyReportMessage(dbManager, getStateFn);
    const recipients = overridePhones && overridePhones.length > 0
      ? overridePhones.map(normalizePhone).filter(Boolean)
      : getRecipients();

    if (!cfg.credentialsConfigured || recipients.length === 0) {
      const res = {
        success: false,
        reason: !cfg.credentialsConfigured
          ? 'META_WA_PHONE_NUMBER_ID or META_WA_ACCESS_TOKEN not configured in .env'
          : 'No recipient phone numbers configured in WHATSAPP_TO_NUMBERS',
        date: report.dateStr,
        preview: report.text,
      };
      lastSendResult = res;
      return res;
    }

    const alertKey = `whatsapp_daily_report:${report.companyId}:${report.dateStr}`;
    if (!force && dbManager && typeof dbManager.hasAlertBeenSent === 'function') {
      const alreadySent = await dbManager.hasAlertBeenSent(alertKey, 20 * 60).catch(() => false);
      if (alreadySent) {
        return { success: false, reason: 'already_sent_today', date: report.dateStr };
      }
    }

    const results = [];
    for (const phone of recipients) {
      const delivery = useHelloWorld
        ? await sendViaMetaWhatsApp(phone, { templateName: 'hello_world', templateLang: 'en_US' })
        : await sendViaMetaWhatsApp(phone, {
            text: report.text,
            templateName: cfg.dailyTemplate || null,
            templateParams: report.templateParams,
          });
      results.push(delivery);
      console.log(`[META WA] Daily report → ${delivery.phone}: ${delivery.sent ? `SENT ✅ (${delivery.messageId})` : `FAILED ❌ (${delivery.error})`}`);
    }

    const sentCount = results.filter((r) => r.sent).length;
    if (sentCount > 0 && !useHelloWorld && dbManager && typeof dbManager.recordAlertSent === 'function') {
      await dbManager.recordAlertSent(
        report.companyId,
        alertKey,
        'WHATSAPP_DAILY_REPORT',
        results.filter(r => r.sent).map(r => r.phone).join(','),
        `Daily WhatsApp Report — ${report.dateStr}`,
        report.text
      ).catch(() => {});
    }

    lastRunAt = new Date().toISOString();
    lastSendResult = {
      success: sentCount > 0,
      provider: 'Meta WhatsApp Cloud API',
      mode: useHelloWorld ? 'hello_world' : (cfg.dailyTemplate ? `template:${cfg.dailyTemplate}` : 'text'),
      date: report.dateStr,
      sentAt: lastRunAt,
      sentCount,
      totalRecipients: recipients.length,
      results,
    };
    return lastSendResult;
  } finally {
    isSending = false;
  }
}

/**
 * Sends "PLC / Machine Not Communicating" WhatsApp alert via Official Meta Cloud API.
 */
async function sendPlcOfflineAlert(dbManager, getStateFn, { force = false, offlineMinutes = 0, overridePhones = null } = {}) {
  const cfg = getMetaConfig();
  const msg = await buildPlcOfflineMessage(dbManager, getStateFn, offlineMinutes);
  const recipients = overridePhones && overridePhones.length > 0
    ? overridePhones.map(normalizePhone).filter(Boolean)
    : getRecipients();

  if (!cfg.credentialsConfigured || recipients.length === 0) {
    return {
      success: false,
      reason: !cfg.credentialsConfigured
        ? 'META_WA_PHONE_NUMBER_ID or META_WA_ACCESS_TOKEN not configured in .env'
        : 'No recipient phone numbers configured in WHATSAPP_TO_NUMBERS',
      preview: msg.text,
    };
  }

  const cooldownMin = parseInt(process.env.WHATSAPP_OFFLINE_COOLDOWN_MINUTES || String(DEFAULT_OFFLINE_COOLDOWN_MIN), 10);
  const alertKey = `whatsapp_plc_offline:${msg.companyId}:${msg.dateStr}`;
  if (!force && dbManager && typeof dbManager.hasAlertBeenSent === 'function') {
    const alreadySent = await dbManager.hasAlertBeenSent(alertKey, cooldownMin).catch(() => false);
    if (alreadySent) {
      return { success: false, reason: 'cooldown_active', date: msg.dateStr };
    }
  }

  const results = [];
  for (const phone of recipients) {
    const delivery = await sendViaMetaWhatsApp(phone, {
      text: msg.text,
      templateName: cfg.offlineTemplate || null,
      templateParams: msg.templateParams,
    });
    results.push(delivery);
    console.log(`[META WA] PLC OFFLINE alert → ${delivery.phone}: ${delivery.sent ? `SENT ✅ (${delivery.messageId})` : `FAILED ❌ (${delivery.error})`}`);
  }

  const sentCount = results.filter((r) => r.sent).length;
  if (sentCount > 0) {
    whatsappOutageAlertSent = true;
    lastOfflineAlertAt = new Date().toISOString();
    if (dbManager && typeof dbManager.recordAlertSent === 'function') {
      await dbManager.recordAlertSent(
        msg.companyId,
        alertKey,
        'WHATSAPP_PLC_OFFLINE',
        results.filter(r => r.sent).map(r => r.phone).join(','),
        `PLC Not Communicating WhatsApp Alert — ${msg.dateStr}`,
        msg.text
      ).catch(() => {});
    }
  }

  lastOfflineAlertResult = {
    success: sentCount > 0,
    provider: 'Meta WhatsApp Cloud API',
    mode: cfg.offlineTemplate ? `template:${cfg.offlineTemplate}` : 'text',
    sentAt: new Date().toISOString(),
    sentCount,
    totalRecipients: recipients.length,
    results,
  };
  return lastOfflineAlertResult;
}

/**
 * Sends a recovery WhatsApp message once PLC communication resumes after an offline alert.
 */
async function sendPlcRestoredAlert(dbManager, getStateFn) {
  const cfg = getMetaConfig();
  const recipients = getRecipients();
  if (!cfg.credentialsConfigured || recipients.length === 0) return;

  const state = typeof getStateFn === 'function' ? getStateFn() : {};
  const companyId = state.companyId || process.env.COMPANY_ID || 'bricks-001';
  const ist = getIstNow();

  const clientInfo = await dbManager.getClient(companyId).catch(() => null);
  const clientName = clientInfo?.name || 'SLV';
  const timeStr = `${ist.displayDate} (${ist.displayTime})`;
  const text = [
    `*RESOLVED: ${clientName} — PLC Communication Restored*`,
    `Time: ${timeStr}`,
    ``,
    `The Siemens S7-1500 PLC is back *ONLINE* and live production data is syncing to the database.`,
    `Portal: https://skitecks.com`,
  ].join('\n');

  for (const phone of recipients) {
    const delivery = await sendViaMetaWhatsApp(phone, {
      text,
      templateName: cfg.restoredTemplate || null,
      templateParams: [clientName, timeStr],
    });
    console.log(`[META WA] PLC RESTORED notice → ${delivery.phone}: ${delivery.sent ? 'SENT ✅' : `FAILED ❌ (${delivery.error})`}`);
  }
}

async function checkPlcConnectivityAlert(dbManager, getStateFn) {
  const state = typeof getStateFn === 'function' ? getStateFn() : {};
  const thresholdMin = parseInt(process.env.WHATSAPP_OFFLINE_ALERT_MINUTES || String(DEFAULT_OFFLINE_ALERT_MIN), 10);

  if (state.plcConnected) {
    plcOfflineSinceMs = null;
    if (whatsappOutageAlertSent) {
      whatsappOutageAlertSent = false;
      await sendPlcRestoredAlert(dbManager, getStateFn).catch(() => {});
    }
    return;
  }

  if (!plcOfflineSinceMs) {
    const lastRef = state.lastPollAt || state.lastDbWriteAt;
    plcOfflineSinceMs = lastRef ? new Date(lastRef).getTime() : Date.now();
  }

  const offlineMinutes = Math.floor((Date.now() - plcOfflineSinceMs) / 60000);
  if (offlineMinutes >= thresholdMin) {
    await sendPlcOfflineAlert(dbManager, getStateFn, { force: false, offlineMinutes });
  }
}

async function checkAndTriggerDailyReport(dbManager, getStateFn) {
  await checkPlcConnectivityAlert(dbManager, getStateFn).catch((e) =>
    console.error('[META WA] PLC connectivity alert check error:', e.message)
  );

  const sched = getScheduleConfig();
  const ist = getIstNow();

  const currentMins = ist.hour * 60 + ist.minute;
  const targetMins = sched.hour * 60 + sched.minute;
  if (currentMins < targetMins) return;

  const cfg = getMetaConfig();
  const recipients = getRecipients();
  if (!cfg.credentialsConfigured || recipients.length === 0) return;

  const state = typeof getStateFn === 'function' ? getStateFn() : {};
  const companyId = state.companyId || process.env.COMPANY_ID || 'bricks-001';
  const alertKey = `whatsapp_daily_report:${companyId}:${ist.dateStr}`;

  const alreadySent = await dbManager.hasAlertBeenSent(alertKey, 20 * 60).catch(() => false);
  if (alreadySent) return;

  console.log(`[META WA] Scheduled daily report triggered (${ist.displayDate} ${ist.displayTime})...`);
  await sendDailyReport(dbManager, getStateFn, { force: false });
}

function startScheduler(dbManager, getStateFn) {
  const cfg = getMetaConfig();
  const sched = getScheduleConfig();
  const recipients = getRecipients();
  console.log(
    `[META WA] Scheduler active (time: ${sched.timeStr} IST | Meta API: ${
      cfg.credentialsConfigured ? `CONFIGURED (ID: ${cfg.phoneNumberId})` : 'NOT CONFIGURED'
    } | recipients: ${recipients.length > 0 ? recipients.join(', ') : 'NONE'})`
  );

  setTimeout(() => {
    checkAndTriggerDailyReport(dbManager, getStateFn).catch((e) =>
      console.error('[META WA] Scheduler check error:', e.message)
    );
  }, 45 * 1000);

  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = setInterval(() => {
    checkAndTriggerDailyReport(dbManager, getStateFn).catch((e) =>
      console.error('[META WA] Scheduler check error:', e.message)
    );
  }, 60 * 1000);
}

async function getStatus(dbManager, getStateFn) {
  const cfg = getMetaConfig();
  const sched = getScheduleConfig();
  const ist = getIstNow();
  const recipients = getRecipients();
  const state = typeof getStateFn === 'function' ? getStateFn() : {};
  const companyId = state.companyId || process.env.COMPANY_ID || 'bricks-001';
  const alertKey = `whatsapp_daily_report:${companyId}:${ist.dateStr}`;
  const sentToday = await dbManager.hasAlertBeenSent(alertKey, 20 * 60).catch(() => false);
  const preview = await buildDailyReportMessage(dbManager, getStateFn).catch(() => null);
  const offlinePreview = await buildPlcOfflineMessage(dbManager, getStateFn, 15).catch(() => null);

  return {
    provider: 'Meta WhatsApp Business Cloud API',
    configured: cfg.credentialsConfigured && recipients.length > 0,
    metaCredentialsConfigured: cfg.credentialsConfigured,
    phoneNumberIdMasked: cfg.phoneNumberId
      ? `${cfg.phoneNumberId.slice(0, 4)}***${cfg.phoneNumberId.slice(-3)}`
      : null,
    apiVersion: cfg.apiVersion,
    templates: {
      language: cfg.templateLang,
      dailyReportTemplate: cfg.dailyTemplate || null,
      plcOfflineTemplate: cfg.offlineTemplate || null,
      plcRestoredTemplate: cfg.restoredTemplate || null,
    },
    scheduleIst: `${sched.timeStr} IST`,
    currentIst: `${ist.displayDate} ${ist.displayTime}`,
    sentToday,
    offlineAlertThresholdMinutes: parseInt(process.env.WHATSAPP_OFFLINE_ALERT_MINUTES || String(DEFAULT_OFFLINE_ALERT_MIN), 10),
    offlineAlertCooldownMinutes: parseInt(process.env.WHATSAPP_OFFLINE_COOLDOWN_MINUTES || String(DEFAULT_OFFLINE_COOLDOWN_MIN), 10),
    plcOfflineSince: plcOfflineSinceMs ? new Date(plcOfflineSinceMs).toISOString() : null,
    lastOfflineAlertAt,
    lastOfflineAlertResult,
    recipients,
    expectedDefaultPhones: DEFAULT_PHONES,
    lastRunAt,
    lastSendResult,
    previewMessage: preview ? preview.text : null,
    offlineAlertPreview: offlinePreview ? offlinePreview.text : null,
  };
}

module.exports = {
  startScheduler,
  sendDailyReport,
  sendPlcOfflineAlert,
  buildDailyReportMessage,
  buildPlcOfflineMessage,
  sendViaMetaWhatsApp,
  getStatus,
};
