'use strict';

const https = require('https');

/**
 * Automated Daily WhatsApp Report Service (via CallMeBot Free WhatsApp API)
 *
 * Environment variables (.env):
 *   WHATSAPP_RECIPIENTS        - Comma-separated "phone:apikey" pairs, e.g.:
 *                                919663204842:123456,919019743715:654321
 *   WHATSAPP_PHONE_1 / WHATSAPP_APIKEY_1 (optional individual fallback pairs up to _10)
 *   WHATSAPP_REPORT_TIME_IST   - Daily send time in 24h IST format (default: "18:00" = 6:00 PM IST)
 */

const DEFAULT_REPORT_TIME_IST = '18:00';
const DEFAULT_PHONES = ['919663204842'];
const DEFAULT_OFFLINE_ALERT_MIN = 15;   // Alert client on WhatsApp after 15 min of PLC not communicating
const DEFAULT_OFFLINE_COOLDOWN_MIN = 180; // Re-remind every 3 hours if still offline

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

/** Parse configured CallMeBot recipients from environment variables. */
function getRecipients() {
  const recipients = [];
  const seen = new Set();

  const combinedLists = [
    (process.env.WHATSAPP_RECIPIENTS || '').trim(),
    (process.env.WHATSAPP_CLIENT_RECIPIENTS || '').trim(),
  ].filter(Boolean).join(',');

  if (combinedLists) {
    for (const entry of combinedLists.split(',')) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const sepIdx = trimmed.indexOf(':');
      if (sepIdx === -1) continue;
      const phone = normalizePhone(trimmed.slice(0, sepIdx));
      const apikey = trimmed.slice(sepIdx + 1).trim();
      if (phone && apikey && !seen.has(phone)) {
        seen.add(phone);
        recipients.push({ phone, apikey });
      }
    }
  }

  for (let i = 1; i <= 10; i++) {
    const phone = normalizePhone(process.env[`WHATSAPP_PHONE_${i}`]);
    const apikey = (process.env[`WHATSAPP_APIKEY_${i}`] || '').trim();
    if (phone && apikey && !seen.has(phone)) {
      seen.add(phone);
      recipients.push({ phone, apikey });
    }
  }

  return recipients;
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
 * Sends a single WhatsApp message via CallMeBot API using Node's built-in https module.
 */
function sendViaCallMeBot(phone, apikey, text) {
  return new Promise((resolve) => {
    const cleanPhone = normalizePhone(phone);
    const cleanKey = String(apikey || '').trim();
    if (!cleanPhone || !cleanKey) {
      return resolve({ phone: cleanPhone, sent: false, error: 'Missing phone or CallMeBot apikey' });
    }

    const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(cleanPhone)}&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(cleanKey)}`;

    const req = https.get(url, { timeout: 15000 }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        const cleanBody = body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
        const lower = cleanBody.toLowerCase();
        const isError =
          res.statusCode < 200 ||
          res.statusCode >= 300 ||
          lower.includes('apikey is invalid') ||
          lower.includes('not authorized') ||
          lower.includes('error:') ||
          lower.includes('failed');

        if (isError) {
          resolve({
            phone: cleanPhone,
            sent: false,
            statusCode: res.statusCode,
            response: cleanBody.slice(0, 200),
          });
        } else {
          resolve({
            phone: cleanPhone,
            sent: true,
            statusCode: res.statusCode,
            response: cleanBody.slice(0, 200) || 'Message queued',
          });
        }
      });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({ phone: cleanPhone, sent: false, error: 'Request timed out (15s)' });
    });

    req.on('error', (err) => {
      resolve({ phone: cleanPhone, sent: false, error: err.message });
    });
  });
}

/**
 * Builds the formatted daily production report strictly from persisted PostgreSQL data.
 */
async function buildDailyReportMessage(dbManager, getStateFn) {
  const state = typeof getStateFn === 'function' ? getStateFn() : {};
  const companyId = state.companyId || process.env.COMPANY_ID || 'bricks-001';
  const ist = getIstNow();

  const [clientInfo, todayStats, globalTotal, lastRecipe, lastEnergy, energyHist, hourly, dryToday] = await Promise.all([
    dbManager.getClient(companyId).catch(() => null),
    dbManager.getTodayStats(companyId).catch(() => null),
    dbManager.getGlobalTotalCycles(companyId).catch(() => 0),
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
  const totalCycles = (todayStats && todayStats.cumulativeCycles > 0)
    ? todayStats.cumulativeCycles
    : (globalTotal || 0);
  const downtimeMin = todayStats ? (todayStats.downtime || 0) : 0;
  const targetPct = targetCount > 0 ? ((todayBlocks / targetCount) * 100).toFixed(1) : '0.0';

  // Calculate today's energy delta from persisted energy history
  let todayKwhUsed = null;
  const todayPoints = (energyHist?.today || []).filter(p => Number(p.kwh) > 0);
  if (todayPoints.length >= 2) {
    const kwhVals = todayPoints.map(p => Number(p.kwh));
    const delta = Math.max(...kwhVals) - Math.min(...kwhVals);
    if (delta >= 0) todayKwhUsed = delta.toFixed(2);
  }
  const totalKwh = lastEnergy && lastEnergy.kwh > 0 ? Number(lastEnergy.kwh).toFixed(2) : null;

  // Find peak production hour today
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
    `*Wet Area Summary (13 Machines):*`,
    `- Today's Blocks: ${formatNum(todayBlocks)} / ${formatNum(targetCount)} (${targetPct}%)`,
    `- Today's Cycles: ${formatNum(todayCycles)}`,
    `- System Total Cycles: ${formatNum(totalCycles)}`,
    `- Active Recipe: ${lastRecipe || 'N/A'}`,
    `- Total Downtime: ${downtimeMin} min`,
  ];

  if (peakHourStr) {
    lines.push(`- Peak Hour: ${peakHourStr}`);
  }

  lines.push(``);
  lines.push(`*Dry Area Summary (Grabber & Packaging):*`);
  lines.push(`- Pallets Picked Up: ${formatNum(dryToday?.palletsPicked || 0)}`);
  lines.push(`- Grabber Picking Blocks: ${formatNum(dryToday?.totalPickingBlocks || 0)}`);
  lines.push(`- Packaging Block Count: ${formatNum(dryToday?.totalPackagingBlocks || 0)}`);
  lines.push(`- Packaging Count: ${formatNum(dryToday?.totalPackagingCount || 0)} packs`);
  lines.push(`- Blocks / Grabber Pick: ${formatNum(dryToday?.blocksPerGrabber || 0)}`);

  lines.push(``);
  lines.push(`*Energy Summary:*`);
  lines.push(`- Total Meter kWh: ${totalKwh ? `${totalKwh} kWh` : 'N/A'}`);
  if (todayKwhUsed !== null) {
    lines.push(`- Today's Energy Used: ${todayKwhUsed} kWh`);
  }

  lines.push(``);
  lines.push(`*System Status:*`);
  lines.push(`- PLC Link: ${state.plcConnected ? 'ONLINE' : 'OFFLINE'}`);
  lines.push(`- Stored in DB Today: ${hasTodayData ? 'YES' : 'NO (WARNING)'}`);
  if (!hasTodayData) {
    lines.push(`WARNING: No production data was stored in DB today! Please check PLC/VPN.`);
  }
  lines.push(`- Portal: https://skitecks.com`);

  return {
    companyId,
    dateStr: ist.dateStr,
    hasTodayData,
    text: lines.join('\n'),
  };
}

/**
 * Sends today's daily report to all configured recipients (or an explicit override list).
 */
async function sendDailyReport(dbManager, getStateFn, { force = false, overrideRecipients = null } = {}) {
  if (isSending) {
    return { success: false, reason: 'Already sending' };
  }
  isSending = true;
  try {
    const report = await buildDailyReportMessage(dbManager, getStateFn);
    const recipients = overrideRecipients && overrideRecipients.length > 0
      ? overrideRecipients
      : getRecipients();

    if (recipients.length === 0) {
      const res = {
        success: false,
        reason: 'No CallMeBot WhatsApp API keys configured in .env (set WHATSAPP_RECIPIENTS=919663204842:KEY1,919019743715:KEY2)',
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
    for (let i = 0; i < recipients.length; i++) {
      const r = recipients[i];
      const delivery = await sendViaCallMeBot(r.phone, r.apikey, report.text);
      results.push(delivery);
      console.log(`[WHATSAPP] Daily report → ${delivery.phone}: ${delivery.sent ? 'SENT ✅' : 'FAILED ❌'} (${delivery.response || delivery.error || ''})`);
      // Brief pause between recipients to respect CallMeBot rate limits
      if (i < recipients.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }

    const sentCount = results.filter((r) => r.sent).length;
    if (sentCount > 0 && dbManager && typeof dbManager.recordAlertSent === 'function') {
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

  return {
    companyId,
    dateStr: ist.dateStr,
    text: lines.join('\n'),
  };
}

/**
 * Sends "PLC / Machine Not Communicating" WhatsApp alert to all configured numbers.
 */
async function sendPlcOfflineAlert(dbManager, getStateFn, { force = false, offlineMinutes = 0, overrideRecipients = null } = {}) {
  const msg = await buildPlcOfflineMessage(dbManager, getStateFn, offlineMinutes);
  const recipients = overrideRecipients && overrideRecipients.length > 0
    ? overrideRecipients
    : getRecipients();

  if (recipients.length === 0) {
    return {
      success: false,
      reason: 'No CallMeBot WhatsApp API keys configured in .env (set WHATSAPP_RECIPIENTS=91XXXXXXXXXX:APIKEY)',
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
  for (let i = 0; i < recipients.length; i++) {
    const r = recipients[i];
    const delivery = await sendViaCallMeBot(r.phone, r.apikey, msg.text);
    results.push(delivery);
    console.log(`[WHATSAPP] PLC OFFLINE alert → ${delivery.phone}: ${delivery.sent ? 'SENT ✅' : 'FAILED ❌'} (${delivery.response || delivery.error || ''})`);
    if (i < recipients.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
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
  const state = typeof getStateFn === 'function' ? getStateFn() : {};
  const companyId = state.companyId || process.env.COMPANY_ID || 'bricks-001';
  const ist = getIstNow();
  const recipients = getRecipients();
  if (recipients.length === 0) return;

  const clientInfo = await dbManager.getClient(companyId).catch(() => null);
  const clientName = clientInfo?.name || 'SLV';
  const text = [
    `*RESOLVED: ${clientName} — PLC Communication Restored*`,
    `Time: ${ist.displayDate} (${ist.displayTime})`,
    ``,
    `The Siemens S7-1500 PLC is back *ONLINE* and live production data is syncing to the database.`,
    `Portal: https://skitecks.com`,
  ].join('\n');

  for (let i = 0; i < recipients.length; i++) {
    const r = recipients[i];
    const delivery = await sendViaCallMeBot(r.phone, r.apikey, text);
    console.log(`[WHATSAPP] PLC RESTORED notice → ${delivery.phone}: ${delivery.sent ? 'SENT ✅' : 'FAILED ❌'}`);
    if (i < recipients.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}

/**
 * Monitors PLC communication every minute:
 *  - If PLC is not communicating for >= WHATSAPP_OFFLINE_ALERT_MINUTES (default 15m),
 *    immediately alerts client on WhatsApp.
 *  - When PLC reconnects after an outage alert, sends a Restored message.
 */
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

  // PLC is NOT connected — track how long it has been offline
  if (!plcOfflineSinceMs) {
    const lastRef = state.lastPollAt || state.lastDbWriteAt;
    plcOfflineSinceMs = lastRef ? new Date(lastRef).getTime() : Date.now();
  }

  const offlineMinutes = Math.floor((Date.now() - plcOfflineSinceMs) / 60000);
  if (offlineMinutes >= thresholdMin) {
    await sendPlcOfflineAlert(dbManager, getStateFn, { force: false, offlineMinutes });
  }
}

/**
 * Checks every minute if it is >= configured IST time (default 18:00 / 6:00 PM IST)
 * and sends today's report once per calendar day (IST), AND runs PLC offline check.
 */
async function checkAndTriggerDailyReport(dbManager, getStateFn) {
  // 1. Check PLC connectivity every minute for immediate offline WhatsApp alerts
  await checkPlcConnectivityAlert(dbManager, getStateFn).catch((e) =>
    console.error('[WHATSAPP] PLC connectivity alert check error:', e.message)
  );

  // 2. Check 6:00 PM IST daily report window
  const sched = getScheduleConfig();
  const ist = getIstNow();

  const currentMins = ist.hour * 60 + ist.minute;
  const targetMins = sched.hour * 60 + sched.minute;
  if (currentMins < targetMins) return;

  const recipients = getRecipients();
  if (recipients.length === 0) return;

  const state = typeof getStateFn === 'function' ? getStateFn() : {};
  const companyId = state.companyId || process.env.COMPANY_ID || 'bricks-001';
  const alertKey = `whatsapp_daily_report:${companyId}:${ist.dateStr}`;

  const alreadySent = await dbManager.hasAlertBeenSent(alertKey, 20 * 60).catch(() => false);
  if (alreadySent) return;

  console.log(`[WHATSAPP] Scheduled daily report triggered (${ist.displayDate} ${ist.displayTime})...`);
  await sendDailyReport(dbManager, getStateFn, { force: false });
}

function startScheduler(dbManager, getStateFn) {
  const sched = getScheduleConfig();
  const recipients = getRecipients();
  console.log(
    `[WHATSAPP] Daily report scheduler active (time: ${sched.timeStr} IST | configured recipients: ${
      recipients.length > 0 ? recipients.map(r => r.phone).join(', ') : `NONE — awaiting CallMeBot API keys for ${DEFAULT_PHONES.join(', ')}`
    })`
  );

  // Check once 45s after startup (handles missed 6:00 PM window if server restarted)
  setTimeout(() => {
    checkAndTriggerDailyReport(dbManager, getStateFn).catch((e) =>
      console.error('[WHATSAPP] Scheduler check error:', e.message)
    );
  }, 45 * 1000);

  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = setInterval(() => {
    checkAndTriggerDailyReport(dbManager, getStateFn).catch((e) =>
      console.error('[WHATSAPP] Scheduler check error:', e.message)
    );
  }, 60 * 1000);
}

async function getStatus(dbManager, getStateFn) {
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
    provider: 'CallMeBot',
    configured: recipients.length > 0,
    scheduleIst: `${sched.timeStr} IST`,
    currentIst: `${ist.displayDate} ${ist.displayTime}`,
    sentToday,
    offlineAlertThresholdMinutes: parseInt(process.env.WHATSAPP_OFFLINE_ALERT_MINUTES || String(DEFAULT_OFFLINE_ALERT_MIN), 10),
    offlineAlertCooldownMinutes: parseInt(process.env.WHATSAPP_OFFLINE_COOLDOWN_MINUTES || String(DEFAULT_OFFLINE_COOLDOWN_MIN), 10),
    plcOfflineSince: plcOfflineSinceMs ? new Date(plcOfflineSinceMs).toISOString() : null,
    lastOfflineAlertAt,
    lastOfflineAlertResult,
    recipients: recipients.map((r) => ({
      phone: r.phone,
      apikeyMasked: r.apikey.length > 2 ? `${r.apikey.slice(0, 2)}***` : '***',
    })),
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
  sendViaCallMeBot,
  getStatus,
};
