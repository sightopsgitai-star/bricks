'use strict';

const nodemailer = require('nodemailer');

/**
 * Email Alert & Daily Persistence Watchdog Service
 *
 * Environment variables (.env):
 *   ALERT_EMAIL_TO              - Recipient email(s), comma-separated (required to send emails)
 *   SMTP_HOST                   - SMTP server host (default: smtp.gmail.com)
 *   SMTP_PORT                   - SMTP port (default: 587)
 *   SMTP_SECURE                 - 'true' for port 465 SSL, 'false' for STARTTLS (default: auto from port)
 *   SMTP_USER                   - SMTP login username / sender email
 *   SMTP_PASS                   - SMTP password / Gmail App Password
 *   ALERT_FROM                  - Optional "From" header (default: SMTP_USER)
 *   ALERT_STALE_MINUTES         - Alert if no PLC data saved to DB for N minutes (default: 30)
 *   ALERT_CHECK_INTERVAL_MIN    - How often watchdog runs in minutes (default: 15)
 *   ALERT_DAILY_DEADLINE_HOUR   - Local hour (0-23) after which missing today's row alerts (default: 10)
 */

let transporter = null;
let outageAlertActive = false;
let lastWatchdogRunAt = null;
let lastWatchdogResult = null;
let watchdogTimer = null;

function getConfig() {
  const to = (process.env.ALERT_EMAIL_TO || '').trim();
  const host = (process.env.SMTP_HOST || 'smtp.gmail.com').trim();
  const port = parseInt(process.env.SMTP_PORT || '587', 10);
  const secure = process.env.SMTP_SECURE
    ? process.env.SMTP_SECURE === 'true'
    : port === 465;
  const user = (process.env.SMTP_USER || '').trim();
  const pass = (process.env.SMTP_PASS || '').trim();
  const from = (process.env.ALERT_FROM || user || 'noreply@skitecks.com').trim();
  const staleMinutes = parseInt(process.env.ALERT_STALE_MINUTES || '30', 10);
  const checkIntervalMin = parseInt(process.env.ALERT_CHECK_INTERVAL_MIN || '15', 10);
  const dailyDeadlineHour = parseInt(process.env.ALERT_DAILY_DEADLINE_HOUR || '10', 10);

  return {
    to,
    host,
    port,
    secure,
    user,
    pass,
    from,
    staleMinutes,
    checkIntervalMin,
    dailyDeadlineHour,
    configured: Boolean(to && user && pass),
  };
}

function getTransporter() {
  const cfg = getConfig();
  if (!cfg.configured) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: {
        user: cfg.user,
        pass: cfg.pass,
      },
    });
  }
  return transporter;
}

function formatIst(date = new Date()) {
  try {
    return new Date(date).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'medium',
    }) + ' IST';
  } catch (_) {
    return new Date(date).toISOString();
  }
}

/**
 * Sends an alert email with DB-backed deduplication/cooldown.
 */
async function sendAlertEmail(dbManager, {
  clientId = 'bricks-001',
  alertKey,
  alertType,
  subject,
  text,
  html,
  cooldownMinutes = 360, // default 6 hours per unique alertKey
  toOverride = null,
}) {
  const cfg = getConfig();
  const recipient = (toOverride || cfg.to || '').trim();

  if (!recipient || !cfg.user || !cfg.pass) {
    console.warn(`[ALERT] Email not sent (${alertType}: ${subject}) — SMTP/ALERT_EMAIL_TO not configured in .env`);
    return { sent: false, reason: 'SMTP or ALERT_EMAIL_TO not configured in .env' };
  }

  if (alertKey && dbManager && typeof dbManager.hasAlertBeenSent === 'function') {
    const alreadySent = await dbManager.hasAlertBeenSent(alertKey, cooldownMinutes).catch(() => false);
    if (alreadySent) {
      return { sent: false, reason: 'cooldown_active' };
    }
  }

  const tx = getTransporter();
  if (!tx) {
    return { sent: false, reason: 'Transporter unavailable' };
  }

  try {
    const info = await tx.sendMail({
      from: `"Armix Bricks Monitor" <${cfg.from}>`,
      to: recipient,
      subject,
      text,
      html: html || `<pre style="font-family:sans-serif;white-space:pre-wrap;">${text}</pre>`,
    });
    console.log(`[ALERT] Email sent to ${recipient} | Subject: "${subject}" | MessageId: ${info.messageId}`);

    if (alertKey && dbManager && typeof dbManager.recordAlertSent === 'function') {
      await dbManager.recordAlertSent(clientId, alertKey, alertType, recipient, subject, text).catch(() => {});
    }
    return { sent: true, messageId: info.messageId, recipient };
  } catch (err) {
    console.error(`[ALERT] Failed to send email (${subject}):`, err.message);
    return { sent: false, reason: err.message };
  }
}

/**
 * Immediate alert when a PostgreSQL write fails during live PLC polling.
 */
async function notifyDbWriteFailure(dbManager, clientId, errorMessage) {
  const todayStr = new Date().toISOString().slice(0, 10);
  const subject = `[URGENT] Bricks DB Write Failed (${clientId}) — ${todayStr}`;
  const text = [
    `ALERT: Live PLC data could NOT be stored in the PostgreSQL database!`,
    ``,
    `Client: ${clientId}`,
    `Time: ${formatIst()}`,
    `Error: ${errorMessage}`,
    ``,
    `Because DB-first persistence is enabled, production values will not update on the dashboard until database writes succeed.`,
    `Please check PostgreSQL and PM2 logs on AWS EC2 immediately.`,
  ].join('\n');

  return sendAlertEmail(dbManager, {
    clientId,
    alertKey: `db_write_fail:${clientId}:${todayStr}`,
    alertType: 'DB_WRITE_FAILURE',
    subject,
    text,
    cooldownMinutes: 60,
  });
}

/**
 * Immediate recovery notification once DB persistence resumes after an outage.
 */
async function notifyDataRestored(dbManager, clientId, statsSummary = '') {
  if (!outageAlertActive) return { sent: false, reason: 'no_active_outage' };
  outageAlertActive = false;

  const subject = `[RESOLVED] Bricks Data Storage Restored (${clientId})`;
  const text = [
    `GOOD NEWS: Live PLC data is once again being stored persistently in PostgreSQL.`,
    ``,
    `Client: ${clientId}`,
    `Restored At: ${formatIst()}`,
    statsSummary ? `Latest Persisted Stats: ${statsSummary}` : '',
    ``,
    `Dashboard: https://skitecks.com`,
  ].filter(Boolean).join('\n');

  return sendAlertEmail(dbManager, {
    clientId,
    alertKey: `restored:${clientId}:${Date.now()}`,
    alertType: 'DATA_RESTORED',
    subject,
    text,
    cooldownMinutes: 1,
  });
}

/**
 * Checks PostgreSQL for:
 *  1. Missing day(s) in production_history (yesterday / last 7 days)
 *  2. Today's row missing after deadline hour or stale timeout
 *  3. No DB write received from PLC for ALERT_STALE_MINUTES
 */
async function runPersistenceWatchdog(dbManager, getStateFn) {
  const cfg = getConfig();
  const state = typeof getStateFn === 'function' ? getStateFn() : {};
  const clientId = state.companyId || process.env.COMPANY_ID || 'bricks-001';
  lastWatchdogRunAt = new Date().toISOString();

  try {
    const check = await dbManager.getMissingDates(clientId, 7);
    const now = new Date();
    const todayStr = check.todayDate;

    // 1. Check if yesterday (or recent past day) was NOT stored in DB
    const missingYesterday = check.missingDates.includes(check.yesterdayDate);
    if (missingYesterday) {
      const subject = `[ALERT] Missing Daily Data Not Stored in DB — ${check.yesterdayDate} (${clientId})`;
      const text = [
        `DAILY DATA PERSISTENCE ALERT`,
        ``,
        `Data for ${check.yesterdayDate} was NOT stored in the PostgreSQL database (production_history).`,
        ``,
        `Client: ${clientId}`,
        `Checked At: ${formatIst(now)}`,
        `Last Stored Date in DB: ${check.lastStoredDate || 'None'}`,
        `Last Machine Telemetry in DB: ${check.lastMachineUpdateAt ? formatIst(check.lastMachineUpdateAt) : 'None'}`,
        `Missing Dates (last 7 days): ${check.missingDates.join(', ')}`,
        `PLC Currently Connected: ${state.plcConnected ? 'YES' : 'NO'}`,
        ``,
        `Please check the AWS EC2 VPN tunnel (tun0), RUT200 router, and PLC (192.168.0.1:4840).`,
        `Dashboard: https://skitecks.com`,
      ].join('\n');

      await sendAlertEmail(dbManager, {
        clientId,
        alertKey: `missing_day:${clientId}:${check.yesterdayDate}`,
        alertType: 'MISSING_DAY',
        subject,
        text,
        cooldownMinutes: 24 * 60, // once per missing date
      });
    }

    // 2. Check if TODAY has no row stored in DB yet (past daily deadline hour OR after staleMinutes of uptime)
    const nowHour = now.getHours();
    const uptimeMin = process.uptime() / 60;
    const shouldAlertTodayMissing =
      !check.hasTodayRow &&
      (nowHour >= cfg.dailyDeadlineHour || uptimeMin >= cfg.staleMinutes);

    if (shouldAlertTodayMissing) {
      outageAlertActive = true;
      const subject = `[URGENT] Today's Data (${todayStr}) Not Stored in DB (${clientId})`;
      const text = [
        `IMMEDIATE ALERT: No data has been stored in PostgreSQL for today (${todayStr})!`,
        ``,
        `Client: ${clientId}`,
        `Checked At: ${formatIst(now)}`,
        `Last Stored Date in DB: ${check.lastStoredDate || 'None'}`,
        `Last Successful DB Write: ${state.lastDbWriteAt ? formatIst(state.lastDbWriteAt) : 'None since server start'}`,
        `Last PLC Poll: ${state.lastPollAt ? formatIst(state.lastPollAt) : 'None since server start'}`,
        `PLC Connected: ${state.plcConnected ? 'YES' : 'NO'}`,
        state.lastDbWriteError ? `Last DB Error: ${state.lastDbWriteError}` : '',
        ``,
        `Please inspect EC2 OpenVPN, PLC connection (192.168.0.1:4840), and PM2 logs immediately.`,
        `Dashboard: https://skitecks.com`,
      ].filter(Boolean).join('\n');

      await sendAlertEmail(dbManager, {
        clientId,
        alertKey: `today_not_stored:${clientId}:${todayStr}`,
        alertType: 'TODAY_NOT_STORED',
        subject,
        text,
        cooldownMinutes: 240, // re-alert every 4 hours if still not stored today
      });
    }

    // 3. Check if DB writes have gone stale for more than ALERT_STALE_MINUTES
    const lastWriteRef = state.lastDbWriteAt || check.lastMachineUpdateAt;
    let staleMinutesElapsed = null;
    if (lastWriteRef) {
      staleMinutesElapsed = Math.floor((Date.now() - new Date(lastWriteRef).getTime()) / 60000);
    }

    if (staleMinutesElapsed !== null && staleMinutesElapsed >= cfg.staleMinutes && !state.plcConnected) {
      outageAlertActive = true;
      const subject = `[ALERT] Bricks PLC → DB Storage Stopped (${staleMinutesElapsed} min ago) — ${clientId}`;
      const text = [
        `DATA STREAMING & DB STORAGE STOPPED`,
        ``,
        `No new PLC telemetry has been stored in PostgreSQL for ${staleMinutesElapsed} minutes.`,
        ``,
        `Client: ${clientId}`,
        `Checked At: ${formatIst(now)}`,
        `Last Stored Write: ${formatIst(lastWriteRef)}`,
        `PLC Connected: NO`,
        ``,
        `The server is actively retrying OPC-UA connection automatically, but please verify the factory VPN / PLC power.`,
      ].join('\n');

      await sendAlertEmail(dbManager, {
        clientId,
        alertKey: `stale_db:${clientId}:${todayStr}`,
        alertType: 'STALE_DB_WRITES',
        subject,
        text,
        cooldownMinutes: 180, // re-alert every 3 hours while disconnected
      });
    }

    lastWatchdogResult = {
      checkedAt: lastWatchdogRunAt,
      todayDate: todayStr,
      hasTodayRow: check.hasTodayRow,
      lastStoredDate: check.lastStoredDate,
      missingDatesLast7Days: check.missingDates,
      staleMinutesElapsed,
      outageAlertActive,
    };
    return lastWatchdogResult;
  } catch (err) {
    console.error('[ALERT] Watchdog check failed:', err.message);
    return { error: err.message };
  }
}

function startWatchdog(dbManager, getStateFn) {
  const cfg = getConfig();
  console.log(`[ALERT] Persistence watchdog active (interval: ${cfg.checkIntervalMin}m, stale threshold: ${cfg.staleMinutes}m, email configured: ${cfg.configured ? cfg.to : 'NO — set ALERT_EMAIL_TO, SMTP_USER, SMTP_PASS in .env'})`);

  // Run an initial check 60 seconds after startup (gives PLC time to connect on boot)
  setTimeout(() => {
    runPersistenceWatchdog(dbManager, getStateFn).catch(() => {});
  }, 60 * 1000);

  if (watchdogTimer) clearInterval(watchdogTimer);
  watchdogTimer = setInterval(() => {
    runPersistenceWatchdog(dbManager, getStateFn).catch(() => {});
  }, Math.max(1, cfg.checkIntervalMin) * 60 * 1000);
}

function getStatus() {
  const cfg = getConfig();
  return {
    configured: cfg.configured,
    recipient: cfg.to || null,
    smtpHost: cfg.host,
    smtpPort: cfg.port,
    smtpUser: cfg.user ? cfg.user.replace(/(.{2}).+(@.+)/, '$1***$2') : null,
    staleMinutesThreshold: cfg.staleMinutes,
    checkIntervalMinutes: cfg.checkIntervalMin,
    dailyDeadlineHour: cfg.dailyDeadlineHour,
    lastWatchdogRunAt,
    lastWatchdogResult,
  };
}

async function sendTestEmail(dbManager, toOverride = null) {
  const cfg = getConfig();
  const target = (toOverride || cfg.to || '').trim();
  const subject = `[TEST] Armix Bricks DB Persistence Alert — ${formatIst()}`;
  const text = [
    `This is a test email from your Armix Bricks AWS monitoring system.`,
    ``,
    `If you received this email, immediate missing-day and DB persistence alerts are working properly.`,
    `Time: ${formatIst()}`,
    `Dashboard: https://skitecks.com`,
  ].join('\n');

  return sendAlertEmail(dbManager, {
    clientId: process.env.COMPANY_ID || 'bricks-001',
    alertKey: null, // bypass cooldown for test
    alertType: 'TEST',
    subject,
    text,
    toOverride: target,
  });
}

module.exports = {
  startWatchdog,
  runPersistenceWatchdog,
  notifyDbWriteFailure,
  notifyDataRestored,
  sendAlertEmail,
  sendTestEmail,
  getStatus,
};
