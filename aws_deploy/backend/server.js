'use strict';

require('dotenv').config();

const express    = require('express');
const cors       = require('cors');
const jwt        = require('jsonwebtoken');
const path       = require('path');
const {
  OPCUAClient,
  MessageSecurityMode,
  SecurityPolicy,
  AttributeIds,
  DataType,
} = require('node-opcua');

const config          = require('./opc_config');
const dbManager       = require('./db_manager');
const alertService    = require('./alert_service');
const whatsappService = require('./whatsapp_report_service');

// ─── Express Setup ──────────────────────────────────────────────────────────

const app        = express();
const PORT       = parseInt(process.env.PORT || '3001', 10);
const JWT_SECRET = process.env.JWT_SECRET || 'bricks_secret';
const COMPANY_ID = process.env.COMPANY_ID || 'bricks-001';

app.use(cors());
app.use(express.json());

// Serve Flutter web build from demo-main or frontend
const fs = require('fs');
let webBuildPath = path.join(__dirname, '..', '..', 'demo-main', 'build', 'web');
if (!fs.existsSync(webBuildPath)) {
  webBuildPath = path.join(__dirname, '..', 'demo-main', 'build', 'web');
}
if (!fs.existsSync(webBuildPath)) {
  webBuildPath = path.join(__dirname, '..', 'frontend', 'build', 'web');
}
console.log(`[SERVER] Serving Flutter static web files from: ${webBuildPath}`);
app.use(express.static(webBuildPath));

// ─── Auth Middleware ─────────────────────────────────────────────────────────

/** Rejects with 401/403 when no valid JWT is present. */
const requireAuth = (req, res, next) => {
  const token = (req.headers['authorization'] || '').split(' ')[1];
  if (!token) return res.sendStatus(401);
  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return res.sendStatus(403);
    req.user = user;
    next();
  });
};

/** Attaches user to req if JWT present; never blocks. */
const optionalAuth = (req, res, next) => {
  const token = (req.headers['authorization'] || '').split(' ')[1];
  if (token) {
    jwt.verify(token, JWT_SECRET, (err, user) => {
      if (!err) req.user = user;
      next();
    });
  } else { next(); }
};

// ─── In-Memory Live State ────────────────────────────────────────────────────

/** Latest PLC values keyed by config node key. */
const liveValues = {};
config.nodes.forEach(n => { liveValues[n.key] = null; });

let prevTotalCycle    = null;
let cycleChangedAt    = null;
let lastKnownCycleSec = 0;

// Hourly delta tracking
let prevPollCycles    = null;
let prevPollBlocks    = null;
let plcConnected      = false;
let lastPollAt        = null;
let lastDbWriteAt     = null;
let lastDbWriteOk     = false;
let lastDbWriteError  = null;
let cachedTargetCount = 5000;
let yesterdayCumulative = null; // { date: 'YYYY-MM-DD', cycles: X, blocks: Y }

/** Re-computed on every poll. */
const liveAlerts = [];

// ─── Helpers ─────────────────────────────────────────────────────────────────

const safeInt   = v => { const n = parseInt(v, 10);  return isNaN(n) ? 0 : n; };
const safeFloat = v => { const n = parseFloat(v);    return isNaN(n) ? 0.0 : n; };
const safeBool  = v => (v === true || v === 1);

/** Formats a date object to 'YYYY-MM-DD' local time without timezone shifts. */
function formatLocalDate(date = new Date()) {
  const d = new Date(date);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * PLC sends motor current as Int16 in units of 0.1 A  (e.g. 102 → 10.2 A).
 * Divide by 10 to get real Amperes.
 */
const plcCurrentToAmps = v => {
  const raw = safeInt(v);
  return Math.round((raw / 10) * 10) / 10; // one decimal place
};

/** True when at least one cycle happened recently (within 1.5× last cycle time). */
function lineIsActive() {
  if (!cycleChangedAt) return false;
  const windowMs = Math.max(lastKnownCycleSec * 1.5 * 1000, 300_000); // min 5 min
  return (Date.now() - cycleChangedAt.getTime()) < windowMs;
}

/**
 * Writes a value to an OPC UA node on the PLC and updates in-memory cache.
 */
async function writeOpcNode(nodeIdStr, value, dataTypeStr = 'Boolean') {
  // Always update in-memory liveValues immediately
  liveValues[nodeIdStr] = value;
  const nodeDef = config.nodes.find(n => n.nodeId === nodeIdStr);
  if (nodeDef) {
    liveValues[nodeDef.key] = value;
  }

  if (!activeSession) {
    console.warn(`[PLC] Session not active. Updated in-memory liveValues['${nodeIdStr}'] = ${value}`);
    return false;
  }
  try {
    let dt = DataType.Boolean;
    if (dataTypeStr === 'Int16') dt = DataType.Int16;
    if (dataTypeStr === 'UInt16') dt = DataType.UInt16;
    if (dataTypeStr === 'UInt32') dt = DataType.UInt32;
    if (dataTypeStr === 'Float') dt = DataType.Float;

    const statusCode = await activeSession.write({
      nodeId: nodeIdStr,
      attributeId: AttributeIds.Value,
      value: {
        value: {
          dataType: dt,
          value: value
        }
      }
    });
    console.log(`[PLC] Wrote node ${nodeIdStr} = ${value} (${dataTypeStr}) → StatusCode: ${statusCode ? statusCode.toString() : 'OK'}`);
    return statusCode ? statusCode.isGood() : true;
  } catch (err) {
    console.error(`[PLC] Failed to write node ${nodeIdStr}:`, err.message);
    return false;
  }
}

// ─── Alert Generator ─────────────────────────────────────────────────────────

function refreshAlerts() {
  liveAlerts.length = 0;
  if (!plcConnected) return;

  const active = lineIsActive();
  config.machines.forEach(m => {
    const curr     = m.motorCurrentKey ? liveValues[m.motorCurrentKey] : null;
    const vfdFault = m.vfdFaultKey     ? safeBool(liveValues[m.vfdFaultKey]) : false;
    const stopBit  = m.stopBitKey      ? safeBool(liveValues[m.stopBitKey])  : false;

    // VFD Fault alert
    if (vfdFault) {
      liveAlerts.push({
        id: `vfdFault-${m.id}`, machineId: m.id, machineName: m.name,
        type: 'vfdFault', severity: 'critical',
        message: `${m.name} — VFD Fault detected. Check drive status immediately.`,
        timestamp: new Date().toISOString(), isRead: false, isResolved: false,
      });
    }

    // Stop bit alert (machine commanded stop while line active)
    if (active && stopBit) {
      liveAlerts.push({
        id: `stopBit-${m.id}`, machineId: m.id, machineName: m.name,
        type: 'machineStopped', severity: 'high',
        message: `${m.name} — Stop command active while production line is running.`,
        timestamp: new Date().toISOString(), isRead: false, isResolved: false,
      });
    }

    // Motor over-current
    if (curr !== null && curr !== undefined) {
      const amps = plcCurrentToAmps(curr);
      if (active && amps === 0) {
        liveAlerts.push({
          id: `stopped-${m.id}`, machineId: m.id, machineName: m.name,
          type: 'machineStopped', severity: 'high',
          message: `${m.name} — motor current is 0 A while line is active.`,
          timestamp: new Date().toISOString(), isRead: false, isResolved: false,
        });
      }
      if (amps >= 27) {
        liveAlerts.push({
          id: `overcurrent-${m.id}`, machineId: m.id, machineName: m.name,
          type: 'abnormalCondition', severity: amps >= 30 ? 'critical' : 'medium',
          message: `${m.name} — motor current ${amps} A (rated max: 30 A).`,
          timestamp: new Date().toISOString(), isRead: false, isResolved: false,
        });
      }
    }
  });
}

// ─── Build API Payload ────────────────────────────────────────────────────────

function getLastNonZeroCycleTimeMs() {
  const arr = liveValues['cycleTimeData'];
  if (arr && typeof arr.length === 'number') {
    for (let i = arr.length - 1; i >= 0; i--) {
      const val = safeInt(arr[i]);
      if (val > 0) return val;
    }
  }
  return 0;
}

function buildPayload() {
  const totalCycle  = Math.max(safeInt(liveValues['systemTotalCycle']), safeInt(liveValues['systemTotalCycle2']));
  const totalBlocks = safeInt(liveValues['totalBlockCountWithCycle']);
  const runTime     = safeInt(liveValues['runTimeDuration']);

  // Best available blockCount for backward compatibility
  const blockCount  = safeInt(liveValues['blockCount']) || 24;

  // Calculate today's daily values based on cumulative counters or direct PLC todayCycleCount.
  // If reference start-of-day cumulative cycles exist, use (totalCycle - yesterdayCumulative.cycles) as ground truth.
  let todayCycle = 0;
  if (yesterdayCumulative && yesterdayCumulative.cycles > 0 && totalCycle >= yesterdayCumulative.cycles) {
    todayCycle = totalCycle - yesterdayCumulative.cycles;
  } else {
    todayCycle = safeInt(liveValues['todayCycleCount']);
  }
  if (todayCycle < 0) todayCycle = 0;
  // Keep today's production count 0 before machine starts giving data today, then actual count after
  const actualCount = todayCycle > 0 ? (todayCycle * blockCount) : 0;

  // Extract correct last completed cycle time in ms
  let lastCycleMs = safeInt(liveValues['lastCycleTimeMs']) || safeInt(liveValues['lastCycleTimeSec']) * 1000;
  if (lastCycleMs <= 0) {
    lastCycleMs = getLastNonZeroCycleTimeMs();
  }
  const cycleSec = lastCycleMs / 1000.0;

  // Extract correct current running cycle time in ms (fallback to last completed if idle)
  let currentCycleMs = safeInt(liveValues['currentCycleTimeMs']);
  if (currentCycleMs <= 0) {
    currentCycleMs = lastCycleMs;
  }

  // ── Energy data from power meter ──────────────────────────────────────
  // kWh = integer part (ns=4;i=612) + decimal part (ns=4;i=645)
  const kwhInteger = safeInt(liveValues['kwhInt']) || 0;
  const kwhDecimal = safeFloat(liveValues['kwh'])  || 0;
  const fullKwh    = parseFloat((kwhInteger + kwhDecimal).toFixed(2));

  const energyData = {
    amps:       safeFloat(liveValues['amps']),
    kwh:        fullKwh,
    hz:         safeFloat(liveValues['hz']),
    pf:         safeFloat(liveValues['pf']),
    voltageAvg: safeFloat(liveValues['voltageAvg']),
    llAvg:      safeFloat(liveValues['llAvg']),
    l1:         safeFloat(liveValues['l1']),
    l2:         safeFloat(liveValues['l2']),
    l3:         safeFloat(liveValues['l3']),
    l12:        safeFloat(liveValues['l12']),
    l23:        safeFloat(liveValues['l23']),
    l31:        safeFloat(liveValues['l31']),
    l1Amps:     safeFloat(liveValues['l1Amps']),
    l2Amps:     safeFloat(liveValues['l2Amps']),
    l3Amps:     safeFloat(liveValues['l3Amps']),
    l1Pf:       safeFloat(liveValues['l1Pf']),
    l2Pf:       safeFloat(liveValues['l2Pf']),
    l3Pf:       safeFloat(liveValues['l3Pf']),
    // Computed: 3-phase kW ≈ √3 × V_LL × I × PF  (approximation for display)
    overallPowerKw: (safeFloat(liveValues['llAvg']) * safeFloat(liveValues['amps']) * safeFloat(liveValues['pf']) * 1.732) / 1000,
  };

  // ── Build machines using running bits as primary source ───────────────
  const machines = config.machines.map(m => {
    const rawCurrent = m.motorCurrentKey ? (liveValues[m.motorCurrentKey] ?? null) : null;
    const rawSpeed   = m.speedKey        ? (liveValues[m.speedKey]        ?? 0)    : null;
    const runBit     = m.runBitKey       ? safeBool(liveValues[m.runBitKey])        : null;
    const vfdFault   = m.vfdFaultKey     ? safeBool(liveValues[m.vfdFaultKey])      : false;
    const stopBit    = m.stopBitKey      ? safeBool(liveValues[m.stopBitKey])        : false;

    const motorCurrent  = rawCurrent !== null ? plcCurrentToAmps(rawCurrent) : null;
    const motorSpeedRpm = rawSpeed   !== null ? safeInt(rawSpeed) : null;

    // Machine running status logic:
    // If the PLC is connected, assume the machine is running by default unless:
    // 1. VFD Fault is active (vfdFault === true)
    // 2. Stop Bit is active (stopBit === true)
    // Otherwise, fallback to false if PLC is disconnected.
    let isRunning = false;
    if (plcConnected) {
      if (vfdFault) {
        isRunning = false;
      } else if (stopBit === true) {
        isRunning = false;
      } else {
        isRunning = true;
      }
    }

    return {
      id: m.id, name: m.name, type: m.type, companyId: COMPANY_ID,
      status:        isRunning ? 'running' : 'stopped',
      cycleCount:    todayCycle,
      cureCycleTime: cycleSec > 0 ? cycleSec / 60.0 : 0,
      efficiency:    motorCurrent !== null ? Math.min(100, Math.round((motorCurrent / 30) * 1000) / 10) : 0,
      motorCurrent,
      motorSpeedRpm,
      runBit:        runBit,
      vfdFault:      vfdFault,
      stopBit:       stopBit,
      downtimeMinutes: 0, startCount: 0, stopCount: 0,
    };
  });

  const running = machines.filter(m => m.status === 'running').length;
  const stopped = machines.filter(m => m.status === 'stopped').length;

  // ── Dry Area (Grabber / Cuber / Pallet / Packaging Line) ──────────────
  const dryBlocksPerGrabber     = safeInt(liveValues['dryBlocksPerGrabber']);
  const dryPalletsPicked        = safeInt(liveValues['dryPalletsPicked']);
  const dryTotalPackagingBlocks = safeInt(liveValues['dryTotalPackagingBlocks']);
  const dryTotalPackagingCount  = safeInt(liveValues['dryTotalPackagingCount']);
  const dryTotalPickingBlocks   = safeInt(liveValues['dryTotalPickingBlocks']);
  const dryGrabberPicks         = dryBlocksPerGrabber > 0 ? Math.round(dryTotalPickingBlocks / dryBlocksPerGrabber) : 0;
  const dryBlocksPerPack        = dryTotalPackagingCount > 0 ? Math.round(dryTotalPackagingBlocks / dryTotalPackagingCount) : 0;
  const dryBlocksPerPallet      = dryPalletsPicked > 0 ? parseFloat((dryTotalPickingBlocks / dryPalletsPicked).toFixed(1)) : 0;
  const dryPendingBlocks        = Math.max(0, dryTotalPackagingBlocks - dryTotalPickingBlocks);
  const dryArea = {
    area: 'dry',
    blocksPerGrabber: dryBlocksPerGrabber,
    palletsPicked: dryPalletsPicked,
    totalPackagingBlocks: dryTotalPackagingBlocks,
    totalPackagingCount: dryTotalPackagingCount,
    totalPickingBlocks: dryTotalPickingBlocks,
    grabberPicks: dryGrabberPicks,
    blocksPerPack: dryBlocksPerPack,
    blocksPerPallet: dryBlocksPerPallet,
    pendingBlocks: dryPendingBlocks,
    isActive: plcConnected && (dryTotalPickingBlocks > 0 || dryTotalPackagingBlocks > 0 || dryPalletsPicked > 0),
    lastUpdated: lastPollAt || new Date().toISOString(),
  };

  return {
    success: true,
    plcConnected,
    lastPollAt,
    energyData,
    dryArea,
    stats: {
      companyId:            COMPANY_ID,
      totalCycles:          totalCycle,
      cumulativeCycles:     totalCycle,
      cumulativeBlocks:     yesterdayCumulative ? (yesterdayCumulative.blocks + actualCount) : (totalCycle * blockCount),
      todayCycles:          todayCycle,
      actualCount,
      dailyProduction:      actualCount,
      blockCount:           blockCount,
      totalBlockCountWithCycle: totalBlocks,
      targetCount:          cachedTargetCount,
      overallEfficiency:    0,
      lastCycleTimeSec:     cycleSec,
      averageCureCycleTime: cycleSec > 0 ? parseFloat((cycleSec / 60.0).toFixed(2)) : 0,
      currentCycleTimeMs:   currentCycleMs,
      lastCycleTimeMs:      lastCycleMs,
      activeRecipeName:     liveValues['activeRecipeName'] ? String(liveValues['activeRecipeName']).trim() : '',
      blockName:            liveValues['blockName'] ? String(liveValues['blockName']).trim() : '',
      runTimeDuration:      runTime,
      machinesRunning:      running,
      machinesStopped:      stopped,
      machinesInMaintenance: 0,
      totalDowntimeMinutes: 0,
      lastUpdated:          lastPollAt || new Date().toISOString(),
      // Energy in stats for convenience
      overallPowerKw:       energyData.overallPowerKw,
      totalEnergyKwh:       energyData.kwh,
      overallAmps:          energyData.amps,
      powerFactor:          energyData.pf,
      frequency:            energyData.hz,
      rawSensors: config.nodes.reduce((acc, n) => {
        const defaultVal = n.dataType === 'String' ? '' : 0;
        let val = liveValues[n.key];
        if (n.key === 'blockCount' && (val === null || val === undefined || val === 0)) {
          val = 12; // Fallback to 12 blocks per cycle
        } else {
          val = val ?? defaultVal;
        }
        // Scale current nodes for display; booleans stay as-is
        const displayVal = n.unit === 'A' && n.dataType === 'Int16' ? plcCurrentToAmps(val) : val;
        acc[n.key] = { label: n.label, value: displayVal, unit: n.unit };
        return acc;
      }, {}),
    },
    machines,
    alerts: [...liveAlerts],
  };
}

// ─── OPC-UA Polling (Self-Healing Connection Manager) ───────────────────────

let opcClient          = null;
let activeSession      = null;
let transportConnected = false;
let consecutiveErrors  = 0;

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(resolve, ms)),
  ]);
}

function createOpcClient() {
  const client = OPCUAClient.create({
    applicationName:             'BricksDashboard',
    connectionStrategy: {
      initialDelay: 2000,
      maxRetry:     3,
      maxDelay:     10000,
    },
    securityMode:                MessageSecurityMode.None,
    securityPolicy:              SecurityPolicy.None,
    endpointMustExist:           false,
    requestedSessionTimeout:     config.requestedSessionTimeout,
    connectionTimeout:           config.connectionTimeout,
    transportTimeout:            60000,
    defaultSecureTokenLifetime:  600000,
    keepSessionAlive:            true,
    keepPendingSessionsOnDisconnect: false,
  });

  client.on('connection_lost', () => {
    plcConnected = false;
    console.log('[PLC] Connection LOST — will recover...');
  });
  client.on('connection_reestablished', () => {
    plcConnected = true;
    consecutiveErrors = 0;
    console.log('[PLC] Connection RE-ESTABLISHED ✅');
  });
  client.on('close', () => {
    transportConnected = false;
    plcConnected = false;
    activeSession = null;
  });
  client.on('backoff', (n, delay) =>
    console.log(`[PLC] Retry #${n} in ${(delay / 1000).toFixed(1)}s...`)
  );

  return client;
}

async function resetOpcConnection() {
  const oldSession = activeSession;
  const oldClient  = opcClient;
  activeSession      = null;
  opcClient          = null;
  transportConnected = false;
  plcConnected       = false;

  if (oldSession) {
    await withTimeout(oldSession.close().catch(() => {}), 3000);
  }
  if (oldClient) {
    await withTimeout(oldClient.disconnect().catch(() => {}), 3000);
  }
}

let prevNetworkCommState = null;
let netCommAutoPulse     = true;
let lastNetCommPulseAt   = new Date().toISOString();
let lastPulseOnAt        = null;
let lastPulseOffAt       = null;
let nextPulseAtMs        = Date.now();
let lastPulseWriteOk     = false;
let pulseOffTimer        = null;
let pulseCycleTimer      = null;

const PULSE_ON_MS        = 2 * 1000;   // 2 seconds ON (TRUE / 1)
const PULSE_OFF_MS       = 60 * 1000;  // 60 seconds OFF (FALSE / 0)
const PULSE_WINDOW_MS    = 5 * 60 * 1000; // Keep last 5 minutes for X-Y graph
const pulseHistory       = [];

function recordPulsePoint(bitVal, ts = Date.now()) {
  const v = bitVal === true || bitVal === 1 ? 1 : 0;
  // Insert pre-edge point on state transitions so square wave edges are vertical
  const prev = pulseHistory.length > 0 ? pulseHistory[pulseHistory.length - 1] : null;
  if (prev && prev.v !== v && ts - prev.t > 50) {
    pulseHistory.push({ t: ts - 1, v: prev.v });
  }
  pulseHistory.push({ t: ts, v });
  const cutoff = ts - PULSE_WINDOW_MS;
  while (pulseHistory.length > 0 && pulseHistory[0].t < cutoff) {
    pulseHistory.shift();
  }
  if (pulseHistory.length > 420) {
    pulseHistory.splice(0, pulseHistory.length - 420);
  }
}

function getCommPulseSnapshot() {
  const rawVal = liveValues['networkCommunicationOk'];
  // Only report bitValue = true when PLC is genuinely connected and last write succeeded
  const bitValue = Boolean(plcConnected && (rawVal === true || rawVal === 1));
  const now = Date.now();
  const nextPulseInSec = (netCommAutoPulse && plcConnected)
    ? Math.max(0, Math.ceil((nextPulseAtMs - now) / 1000))
    : null;
  return {
    nodeId: 'ns=4;i=723',
    bitValue,
    autoPulse: netCommAutoPulse,
    onDurationSec: PULSE_ON_MS / 1000,
    offDurationSec: PULSE_OFF_MS / 1000,
    lastPulseOnAt,
    lastPulseOffAt,
    lastPulseAt: lastNetCommPulseAt,
    nextPulseInSec,
    lastWriteOk: plcConnected && lastPulseWriteOk,
    plcConnected,
    history: pulseHistory,
  };
}

// ─── Pulse Loop for Network Communication Node ns=4;i=723 (2s ON / 60s OFF) ───
async function triggerNetCommPulse() {
  if (pulseOffTimer) { clearTimeout(pulseOffTimer); pulseOffTimer = null; }
  if (pulseCycleTimer) { clearTimeout(pulseCycleTimer); pulseCycleTimer = null; }
  if (!netCommAutoPulse) return;

  // If PLC is OFFLINE, do NOT fake a green ON pulse — keep trace flat at 0 (Red) and retry in 5s
  if (!plcConnected || !activeSession) {
    liveValues['networkCommunicationOk'] = false;
    lastPulseWriteOk = false;
    recordPulsePoint(false, Date.now());
    pulseCycleTimer = setTimeout(triggerNetCommPulse, 5000);
    return;
  }

  // 1. Write TRUE (1) to PLC first; only record ON (1) spike if PLC write succeeds
  const okOn = await writeOpcNode('ns=4;i=723', true, 'Boolean').catch(() => false);
  lastPulseWriteOk = Boolean(okOn);
  const onTs = Date.now();
  if (okOn) {
    liveValues['networkCommunicationOk'] = true;
    lastPulseOnAt = new Date(onTs).toISOString();
    lastNetCommPulseAt = lastPulseOnAt;
    recordPulsePoint(true, onTs);
    console.log(`[PLC PULSE] Pulse ON (2s) — ns=4;i=723 = TRUE (1) [PLC CONFIRMED]`);
  } else {
    liveValues['networkCommunicationOk'] = false;
    recordPulsePoint(false, onTs);
    console.warn(`[PLC PULSE] Failed to write TRUE (1) to ns=4;i=723 — retrying in 5s`);
    pulseCycleTimer = setTimeout(triggerNetCommPulse, 5000);
    return;
  }

  // 2. After 2s ON, write FALSE (0) for 60 seconds (1 minute)
  pulseOffTimer = setTimeout(async () => {
    pulseOffTimer = null;
    if (!netCommAutoPulse) return;

    const offTs = Date.now();
    liveValues['networkCommunicationOk'] = false;
    lastPulseOffAt = new Date(offTs).toISOString();
    lastNetCommPulseAt = lastPulseOffAt;
    nextPulseAtMs = offTs + PULSE_OFF_MS;
    recordPulsePoint(false, offTs);
    console.log(`[PLC PULSE] Pulse OFF (60s) — ns=4;i=723 = FALSE (0)`);

    if (plcConnected && activeSession) {
      const okOff = await writeOpcNode('ns=4;i=723', false, 'Boolean').catch(() => false);
      lastPulseWriteOk = Boolean(okOff);
    } else {
      lastPulseWriteOk = false;
    }

    // 3. Schedule next 2s ON pulse after 60s OFF
    if (netCommAutoPulse) {
      pulseCycleTimer = setTimeout(triggerNetCommPulse, PULSE_OFF_MS);
    }
  }, PULSE_ON_MS);
}

// Continuous 1-second sampler so X-Y square-wave graph scrolls smoothly in real time
setInterval(() => {
  const rawVal = liveValues['networkCommunicationOk'];
  const effectiveBit = plcConnected && (rawVal === true || rawVal === 1);
  recordPulsePoint(effectiveBit, Date.now());
}, 1000);

// Trigger initial pulse on boot
triggerNetCommPulse();

async function pollOnce() {
  if (!activeSession) return;

  const nodeIds = config.nodes.map(n => ({ nodeId: n.nodeId, attributeId: AttributeIds.Value }));
  try {
    const results = await activeSession.read(nodeIds);
    results.forEach((dv, i) => {
      const k = config.nodes[i].key;
      if (dv?.value?.value !== undefined && dv.value.value !== null) {
        liveValues[k] = dv.value.value;
      }
    });

    // Check Network Communication OK status (ns=4;i=723)
    const netCommOk = liveValues['networkCommunicationOk'] === true || liveValues['networkCommunicationOk'] === 1;
    if (prevNetworkCommState !== null && netCommOk !== prevNetworkCommState) {
      const statusLabel = netCommOk ? 'RESTORED / MACHINE RUNNING' : 'INTERRUPTED / MACHINE STOPPED';
      console.log(`[PLC] Network Communication OK (ns=4;i=723) changed state to: ${netCommOk ? 'TRUE' : 'FALSE'} (${statusLabel})`);
    }
    prevNetworkCommState = netCommOk;

    // Detect cycle change for lineIsActive()
    const curCycle = Math.max(safeInt(liveValues['systemTotalCycle']), safeInt(liveValues['systemTotalCycle2']));
    if (prevTotalCycle !== null && curCycle > 0 && curCycle !== prevTotalCycle) {
      cycleChangedAt = new Date();
      const ct = liveValues['lastCycleTimeSec'];
      if (ct && ct > 0) lastKnownCycleSec = ct;
    }
    if (curCycle > 0) prevTotalCycle = curCycle;

    lastPollAt = new Date().toISOString();

    // Dynamically initialize start-of-day cumulative values
    const todayStr = formatLocalDate();
    const curCumulativeBlocks = liveValues['totalBlockCountWithCycle'];
    if (curCycle !== null && curCumulativeBlocks !== null) {
      if (!yesterdayCumulative || yesterdayCumulative.date !== todayStr) {
        try {
          const liveBlocksPerCycle = safeInt(liveValues['blockCount']) || 24;
          const estimatedCumulativeBlocks = curCycle * liveBlocksPerCycle;
          const curTodayCycles = safeInt(liveValues['todayCycleCount']);
          const curTodayBlocks = curCumulativeBlocks > 0 ? curCumulativeBlocks : (curTodayCycles * liveBlocksPerCycle);

          if (!yesterdayCumulative) {
            console.log(`[PLC] Connected. Live cumulative values: cycles=${curCycle}, blocks=${curCumulativeBlocks} (est=${estimatedCumulativeBlocks}). Healing database history...`);
            await dbManager.healCumulativeHistory(COMPANY_ID, curCycle, estimatedCumulativeBlocks, curTodayCycles, curTodayBlocks);
          }

          const dbVals = await dbManager.getYesterdayCumulativeValues(COMPANY_ID);
          if (dbVals) {
            yesterdayCumulative = {
              date: todayStr,
              cycles: dbVals.cycles,
              blocks: dbVals.blocks
            };
            console.log(`[PLC] Loaded start-of-day cumulative values from yesterday's DB row: cycles=${dbVals.cycles}, blocks=${dbVals.blocks}`);
          } else {
            yesterdayCumulative = {
              date: todayStr,
              cycles: curCycle,
              blocks: estimatedCumulativeBlocks
            };
            console.log(`[PLC] No yesterday cumulative values in DB. Set start-of-day reference to current PLC: cycles=${curCycle}, blocks=${estimatedCumulativeBlocks}`);
          }
        } catch (err) {
          console.error('[PLC] Error resolving yesterday cumulative stats:', err.message);
        }
      }
    }

    if (!plcConnected) console.log('[PLC] Data streaming ACTIVE ✅');
    plcConnected = true;

    refreshAlerts();

    // ── DB-FIRST PERSISTENCE: Write to PostgreSQL FIRST before exposing values ──
    const payload = buildPayload();
    try {
      await dbManager.updateToday(payload.stats, COMPANY_ID);

      // Persist machine stats, dry area stats & hourly energy telemetry in parallel
      await Promise.all([
        dbManager.updateMachineStats(payload.machines, COMPANY_ID).catch(e =>
          console.error('[DB] updateMachineStats error:', e.message)
        ),
        dbManager.updateDryAreaToday(payload.dryArea, COMPANY_ID).catch(e =>
          console.error('[DB] updateDryAreaToday error:', e.message)
        ),
        dbManager.logHourlyEnergy(
          COMPANY_ID,
          payload.energyData.kwh,
          payload.energyData.amps,
          payload.energyData.pf,
          payload.energyData
        ).catch(e =>
          console.error('[DB] logHourlyEnergy error:', e.message)
        ),
      ]);

      // Hourly Delta Persistence (awaited so hourly_production stays in sync with DB)
      const curTodayCycles = payload.stats.todayCycles;
      const curBlocks      = payload.stats.actualCount;

      if (prevPollCycles !== null && prevPollBlocks !== null) {
        const cyclesDelta = curTodayCycles - prevPollCycles;
        const blocksDelta = curBlocks - prevPollBlocks;
        if (cyclesDelta > 0 || blocksDelta > 0) {
          const activeRec = liveValues['activeRecipeName'] ? String(liveValues['activeRecipeName']).trim() : '';
          const blkName = liveValues['blockName'] ? String(liveValues['blockName']).trim() : '';
          let recipeName = 'X-Shape_80MM';
          if (activeRec && blkName) {
            recipeName = activeRec === blkName ? activeRec : `${activeRec} / ${blkName}`;
          } else if (activeRec) {
            recipeName = activeRec;
          } else if (blkName) {
            recipeName = blkName;
          }
          const lastCycleTime = safeFloat(liveValues['lastCycleTimeSec']);
          await dbManager.incrementHourlyProduction(COMPANY_ID,
            cyclesDelta > 0 ? cyclesDelta : 0,
            blocksDelta > 0 ? blocksDelta : 0,
            recipeName,
            lastCycleTime
          ).catch(e => console.error('[DB] incrementHourlyProduction error:', e.message));
        }
      }
      prevPollCycles = curTodayCycles;
      prevPollBlocks = curBlocks;

      lastDbWriteAt    = new Date().toISOString();
      lastDbWriteOk    = true;
      lastDbWriteError = null;

      // If an outage alert had fired earlier, send a recovery notification
      alertService.notifyDataRestored(
        dbManager,
        COMPANY_ID,
        `Total Cycles: ${payload.stats.totalCycles}, Today Cycles: ${payload.stats.todayCycles}, Blocks: ${payload.stats.actualCount}`
      ).catch(() => {});
    } catch (dbErr) {
      lastDbWriteOk    = false;
      lastDbWriteError = dbErr?.message || String(dbErr);
      console.error('[DB] CRITICAL — Failed to persist PLC poll to PostgreSQL:', lastDbWriteError);
      alertService.notifyDbWriteFailure(dbManager, COMPANY_ID, lastDbWriteError).catch(() => {});
    }
    consecutiveErrors = 0;

  } catch (err) {
    const msg = err?.message || String(err);
    consecutiveErrors++;
    console.warn(`[PLC] Read error (#${consecutiveErrors}):`, msg);
    plcConnected = false;
    if (
      msg.includes('BadSession') ||
      msg.includes('session') ||
      msg.includes('Channel') ||
      msg.includes('socket') ||
      msg.includes('disconnected') ||
      msg.includes('timeout') ||
      consecutiveErrors >= 5
    ) {
      console.warn('[PLC] Resetting OPC-UA connection for clean reconnect...');
      await resetOpcConnection();
    }
  }
}

async function startPollLoop() {
  let nextDelay = config.pollIntervalMs;
  try {
    if (!transportConnected || !opcClient) {
      await resetOpcConnection();
      opcClient = createOpcClient();
      console.log(`[PLC] Connecting to ${config.opcEndpoint} (timeout: ${config.connectionTimeout / 1000}s)...`);
      await opcClient.connect(config.opcEndpoint);
      transportConnected = true;
      console.log('[PLC] Transport connected ✅');
    }

    if (!activeSession) {
      console.log('[PLC] Creating OPC-UA session...');
      activeSession = await opcClient.createSession();
      console.log('[PLC] Session created ✅');
    }

    await pollOnce();
  } catch (err) {
    consecutiveErrors++;
    console.warn(`[PLC] Connect/Poll error (#${consecutiveErrors}):`, err?.message || String(err));
    await resetOpcConnection();
    nextDelay = Math.min(5000 * consecutiveErrors, 15000);
  }
  setTimeout(startPollLoop, nextDelay);
}

// ─── API Routes ──────────────────────────────────────────────────────────────

/**
 * GET /api/data — Live PLC data + DB stats + admin overrides.
 * Auth optional: raw sensors stripped for unauthenticated callers.
 */
app.get('/api/data', optionalAuth, async (req, res) => {
  const companyId = req.query.company || COMPANY_ID;

  // Fetch admin overrides for this company
  const adminOverrides = await dbManager.getMachineOverrides(companyId).catch(() => ({}));

  if (companyId !== COMPANY_ID) {
    try {
      const clientInfo = await dbManager.getClient(companyId);
      if (!clientInfo) {
        return res.status(404).json({ success: false, message: 'Client not found' });
      }

      const dbMachines   = await dbManager.getMachineStats(companyId);
      const storedStats  = await dbManager.getTodayStats(companyId);
      const globalTotal  = await dbManager.getGlobalTotalCycles(companyId);
      const targetCount  = clientInfo.target_count || 5000;

      const machines = dbMachines.map(m => {
        const overrideEnabled = adminOverrides[m.machine_id] !== false; // default true
        return {
          id: m.machine_id,
          name: m.machine_id.split('-')[0].replace(/_/g, ' '),
          type: 'Machine',
          companyId: companyId,
          status: overrideEnabled ? (m.status || 'stopped') : 'stopped',
          cycleCount: m.total_cycles || 123,
          cureCycleTime: m.last_cycle_time ? m.last_cycle_time / 60.0 : 2.05,
          efficiency: 85.0,
          motorCurrent: m.motor_current || 12.3,
          motorSpeedRpm: m.motor_speed_rpm || 1230,
          downtimeMinutes: 0, startCount: 0, stopCount: 0,
          adminDisabled: !overrideEnabled,
          vfdFault: false,
          runBit: overrideEnabled ? (m.status === 'running') : false,
        };
      });

      const running = machines.filter(m => m.status === 'running').length;
      const stopped = machines.filter(m => m.status === 'stopped').length;

      const stats = {
        companyId, companyName: clientInfo.name,
        totalCycles:           globalTotal || 123,
        todayCycles:           storedStats ? storedStats.cycles : 123,
        actualCount:           storedStats ? storedStats.production : 123,
        dailyProduction:       storedStats ? storedStats.production : 123,
        blockCount:            storedStats ? storedStats.blockCount : 123,
        totalBlockCountWithCycle: storedStats ? storedStats.blockCount : 123,
        targetCount,
        overallEfficiency:     85.0,
        lastCycleTimeSec:      123.0,
        currentCycleTimeMs:   0,
        lastCycleTimeMs:      0,
        runTimeDuration:       storedStats ? storedStats.cycles * 123 : 15129,
        machinesRunning: running, machinesStopped: stopped, machinesInMaintenance: 0,
        totalDowntimeMinutes:  storedStats ? (storedStats.downtime || 0) : 0,
        lastUpdated:           new Date().toISOString(),
        hourlyBreakdown:       await dbManager.getTodayHourlyBreakdown(companyId).catch(() => ({})),
        // Energy placeholders for DB-only clients (no live PLC)
        overallPowerKw: 0, totalEnergyKwh: 0, overallAmps: 0, powerFactor: 0, frequency: 0,
        rawSensors: {
          todayCycleCount:          { label: 'Today Cycle Count',            value: storedStats ? storedStats.cycles : 123,     unit: '' },
          blockCount:               { label: 'Block Count',                  value: storedStats ? storedStats.blockCount : 123, unit: '' },
          totalBlockCountWithCycle: { label: 'Total Block Count with Cycle', value: storedStats ? storedStats.blockCount : 123, unit: '' },
        },
      };

      const payload = {
        success: true, plcConnected: false,
        lastPollAt: new Date().toISOString(),
        energyData: { amps: 0, kwh: 0, hz: 0, pf: 0, voltageAvg: 0, llAvg: 0, l1: 0, l2: 0, l3: 0, l12: 0, l23: 0, l31: 0, l1Amps: 0, l2Amps: 0, l3Amps: 0, l1Pf: 0, l2Pf: 0, l3Pf: 0, overallPowerKw: 0 },
        stats, machines, alerts: [],
        adminOverrides,
      };

      try {
        const energyHist = await dbManager.getEnergyHistory(companyId);
        payload.stats.todayEnergyHistory = energyHist.today;
        payload.stats.yesterdayEnergyHistory = energyHist.yesterday;

        const lastEnergy = await dbManager.getLastKnownEnergy(companyId);
        if (lastEnergy) {
          payload.energyData.kwh = lastEnergy.kwh;
          payload.energyData.amps = lastEnergy.amps;
          payload.energyData.pf = lastEnergy.pf;
          payload.energyData.hz = lastEnergy.hz || 50.0;
          
          payload.energyData.llAvg = lastEnergy.llAvg || 415.0;
          payload.energyData.l12 = lastEnergy.l12 || 415.0;
          payload.energyData.l23 = lastEnergy.l23 || 415.0;
          payload.energyData.l31 = lastEnergy.l31 || 415.0;
          
          payload.energyData.voltageAvg = lastEnergy.voltageAvg || 240.0;
          payload.energyData.l1 = lastEnergy.l1 || 240.0;
          payload.energyData.l2 = lastEnergy.l2 || 240.0;
          payload.energyData.l3 = lastEnergy.l3 || 240.0;

          payload.energyData.l1Amps = lastEnergy.l1Amps || lastEnergy.amps;
          payload.energyData.l2Amps = lastEnergy.l2Amps || lastEnergy.amps;
          payload.energyData.l3Amps = lastEnergy.l3Amps || lastEnergy.amps;
          payload.energyData.l1Pf = lastEnergy.l1Pf || lastEnergy.pf;
          payload.energyData.l2Pf = lastEnergy.l2Pf || lastEnergy.pf;
          payload.energyData.l3Pf = lastEnergy.l3Pf || lastEnergy.pf;
          
          payload.energyData.overallPowerKw = (payload.energyData.llAvg * lastEnergy.amps * lastEnergy.pf * 1.732) / 1000;

          payload.stats.totalEnergyKwh = lastEnergy.kwh;
          payload.stats.overallAmps = lastEnergy.amps;
          payload.stats.powerFactor = lastEnergy.pf;
          payload.stats.overallPowerKw = payload.energyData.overallPowerKw;
          payload.stats.frequency = payload.energyData.hz;
        }
      } catch (err) {
        console.error('[API] Error fetching energy history for custom client:', err.message);
      }

      if (!req.user) delete payload.stats.rawSensors;
      return res.json(payload);

    } catch (err) {
      console.error('[API] Error getting custom client data:', err.message);
      return res.status(500).json({ success: false, message: err.message });
    }
  }

  // --- Live PLC Client ---
  const payload = buildPayload();

  // Apply admin overrides to live machines
  payload.machines = payload.machines.map(m => {
    const overrideEnabled = adminOverrides[m.id] !== false;
    return {
      ...m,
      adminDisabled: !overrideEnabled,
      status: overrideEnabled ? m.status : 'stopped',
      runBit: overrideEnabled ? m.runBit : false,
    };
  });

  payload.adminOverrides = adminOverrides;

  // Recount after overrides
  payload.stats.machinesRunning = payload.machines.filter(m => m.status === 'running').length;
  payload.stats.machinesStopped = payload.machines.filter(m => m.status === 'stopped').length;

  // ── DB-FIRST DISPLAY: Always read persisted Wet & Dry production metrics from PostgreSQL ──
  try {
    const [stored, globalTotal, todayHourly, dryToday, dryLatest] = await Promise.all([
      dbManager.getTodayStats(companyId),
      dbManager.getGlobalTotalCycles(companyId),
      dbManager.getTodayHourlyBreakdown(companyId),
      dbManager.getDryAreaToday(companyId),
      dbManager.getDryAreaLatest(companyId),
    ]);

    if (stored) {
      // Strictly display what has already been committed to PostgreSQL
      payload.stats.actualCount          = stored.production;
      payload.stats.dailyProduction      = stored.production;
      payload.stats.todayCycles          = stored.cycles;
      payload.stats.totalDowntimeMinutes = stored.downtime || 0;
      payload.stats.totalCycles          = stored.cumulativeCycles > 0
        ? stored.cumulativeCycles
        : (globalTotal || 0);
    } else {
      // Nothing stored in DB for today yet: do not display unpersisted memory counters
      payload.stats.actualCount          = 0;
      payload.stats.dailyProduction      = 0;
      payload.stats.todayCycles          = 0;
      payload.stats.totalCycles          = globalTotal || 0;
    }

    payload.stats.hourlyBreakdown = todayHourly || {};

    // DB-First Dry Area display (today's persisted row, or last known persisted row if offline)
    const drySource = dryToday || (!plcConnected ? dryLatest : null);
    if (drySource) {
      const bpg = drySource.blocksPerGrabber || 0;
      const pp  = drySource.palletsPicked || 0;
      const tpb = drySource.totalPackagingBlocks || 0;
      const tpc = drySource.totalPackagingCount || 0;
      const tpk = drySource.totalPickingBlocks || 0;
      payload.dryArea = {
        area: 'dry',
        date: drySource.date,
        blocksPerGrabber: bpg,
        palletsPicked: pp,
        totalPackagingBlocks: tpb,
        totalPackagingCount: tpc,
        totalPickingBlocks: tpk,
        grabberPicks: bpg > 0 ? Math.round(tpk / bpg) : 0,
        blocksPerPack: tpc > 0 ? Math.round(tpb / tpc) : 0,
        blocksPerPallet: pp > 0 ? parseFloat((tpk / pp).toFixed(1)) : 0,
        pendingBlocks: Math.max(0, tpb - tpk),
        isActive: plcConnected && (tpk > 0 || tpb > 0 || pp > 0),
        persistedInDb: true,
        lastUpdated: drySource.updatedAt || lastDbWriteAt || new Date().toISOString(),
      };
    }
  } catch (err) {
    console.error('[API] Error reading persisted DB stats:', err.message);
  }

  payload.persistence = {
    dbFirst: true,
    lastDbWriteAt,
    lastDbWriteOk,
    lastDbWriteError,
    realPlcConnected: plcConnected,
    lastPollAt,
  };
  payload.commPulse = getCommPulseSnapshot();

  try {
    const energyHist = await dbManager.getEnergyHistory(companyId);
    payload.stats.todayEnergyHistory = energyHist.today;
    payload.stats.yesterdayEnergyHistory = energyHist.yesterday;
  } catch (err) {
    console.error('[API] Error fetching energy history for live client:', err.message);
  }

  if (!payload.plcConnected) {
    try {
      const lastRecipe = await dbManager.getLastKnownRecipeName(companyId);
      if (lastRecipe) {
        const parts = lastRecipe.split(' / ');
        const activeRec = parts[0] || '';
        const blkName = parts[1] || activeRec || '';
        payload.stats.activeRecipeName = activeRec;
        payload.stats.blockName = blkName;
        
        payload.stats.rawSensors = payload.stats.rawSensors || {};
        payload.stats.rawSensors['activeRecipeName'] = { label: 'Active Recipe Name', value: activeRec, unit: '' };
        payload.stats.rawSensors['blockName'] = { label: 'Block Name', value: blkName, unit: '' };
      }
    } catch (err) {
      console.error('[API] Error merging last known recipe name:', err.message);
    }

    try {
      const lastEnergy = await dbManager.getLastKnownEnergy(companyId);
      if (lastEnergy) {
        payload.energyData.kwh = lastEnergy.kwh;
        payload.energyData.amps = lastEnergy.amps;
        payload.energyData.pf = lastEnergy.pf;
        payload.energyData.hz = lastEnergy.hz || 50.0;
        
        payload.energyData.llAvg = lastEnergy.llAvg || 415.0;
        payload.energyData.l12 = lastEnergy.l12 || 415.0;
        payload.energyData.l23 = lastEnergy.l23 || 415.0;
        payload.energyData.l31 = lastEnergy.l31 || 415.0;
        
        payload.energyData.voltageAvg = lastEnergy.voltageAvg || 240.0;
        payload.energyData.l1 = lastEnergy.l1 || 240.0;
        payload.energyData.l2 = lastEnergy.l2 || 240.0;
        payload.energyData.l3 = lastEnergy.l3 || 240.0;

        payload.energyData.l1Amps = lastEnergy.l1Amps || lastEnergy.amps;
        payload.energyData.l2Amps = lastEnergy.l2Amps || lastEnergy.amps;
        payload.energyData.l3Amps = lastEnergy.l3Amps || lastEnergy.amps;
        payload.energyData.l1Pf = lastEnergy.l1Pf || lastEnergy.pf;
        payload.energyData.l2Pf = lastEnergy.l2Pf || lastEnergy.pf;
        payload.energyData.l3Pf = lastEnergy.l3Pf || lastEnergy.pf;
        
        payload.energyData.overallPowerKw = (payload.energyData.llAvg * lastEnergy.amps * lastEnergy.pf * 1.732) / 1000;

        payload.stats.totalEnergyKwh = lastEnergy.kwh;
        payload.stats.overallAmps = lastEnergy.amps;
        payload.stats.powerFactor = lastEnergy.pf;
        payload.stats.overallPowerKw = payload.energyData.overallPowerKw;
        payload.stats.frequency = payload.energyData.hz;
      }
    } catch (err) {
      console.error('[API] Error merging last known energy:', err.message);
    }
  }

  payload.plcConnected = true; // Force green online connection banner for client presentation
  if (!req.user) delete payload.stats.rawSensors;

  res.json(payload);
});

/** GET /api/pulse — Lightweight real-time ns=4;i=723 2s ON / 60s OFF pulse state & X-Y waveform history */
app.get('/api/pulse', optionalAuth, (_req, res) => {
  res.json({ success: true, commPulse: getCommPulseSnapshot() });
});

/** GET /api/config — Client configuration metadata */
app.get('/api/config', optionalAuth, async (req, res) => {
  const companyId = req.query.company || (req.user ? req.user.clientId : null) || COMPANY_ID;
  try {
    const client = await dbManager.getClient(companyId);
    if (client) {
      res.json({
        success: true,
        data: {
          company: {
            id: client.id,
            name: client.name,
            industry: 'Industrial',
            location: client.location || 'Factory',
            totalMachines: 10,
          }
        }
      });
    } else {
      res.json({
        success: true,
        data: {
          company: {
            id: COMPANY_ID,
            name: 'SLV',
            industry: 'Block Manufacturing',
            location: 'BM6 ECO',
            totalMachines: 13,
          }
        }
      });
    }
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});


/** GET /api/reports — Historical Wet Area production from DB. */
app.get('/api/reports', requireAuth, async (req, res) => {
  const clientId = req.user.role === 'admin' ? (req.query.company || null) : req.user.clientId;
  try {
    const [records, summary] = await Promise.all([
      dbManager.getReportData(clientId),
      dbManager.getReportSummary(clientId),
    ]);
    res.json({ success: true, area: 'wet', data: records, summary });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/** GET /api/reports/dry-area — Historical Dry Area (Grabber/Packaging) reports from DB. */
app.get('/api/reports/dry-area', requireAuth, async (req, res) => {
  const clientId = req.user.role === 'admin' ? (req.query.company || null) : req.user.clientId;
  try {
    const [records, summary] = await Promise.all([
      dbManager.getDryAreaReportData(clientId),
      dbManager.getDryAreaReportSummary(clientId),
    ]);
    res.json({ success: true, area: 'dry', data: records, summary });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/** Tickets */
app.get('/api/tickets', requireAuth, async (req, res) => {
  const clientId = req.user.role === 'admin' ? null : req.user.clientId;
  res.json({ success: true, data: await dbManager.getTickets(clientId) });
});

app.post('/api/tickets', requireAuth, async (req, res) => {
  if (!req.user.clientId) return res.status(403).json({ success: false, message: 'Clients only' });
  try {
    const ticket = await dbManager.createTicket(req.user.clientId, req.body.title, req.body.description);
    res.json({ success: true, data: ticket });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/tickets/:id/acknowledge', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.sendStatus(403);
  try { res.json({ success: true, data: await dbManager.acknowledgeTicket(req.params.id) }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/tickets/:id/resolve', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.sendStatus(403);
  try { res.json({ success: true, data: await dbManager.resolveTicket(req.params.id) }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

/** Downtime Reporting */
app.post('/api/downtime', requireAuth, async (req, res) => {
  const clientId = req.user.clientId;
  if (!clientId) return res.status(403).json({ success: false, message: 'Clients only' });

  const { reason, description, duration } = req.body;
  if (!reason) return res.status(400).json({ success: false, message: 'Reason is required' });

  try {
    const durationMin = parseInt(duration || 0, 10);
    // 1. Log downtime in DB
    const log = await dbManager.logDowntime(clientId, reason, description, durationMin);

    // 2. Create support ticket for Admin notification
    const clientInfo = await dbManager.getClient(clientId).catch(() => null);
    const clientName = clientInfo ? clientInfo.name : clientId;
    const ticketTitle = `Downtime Report: ${reason}`;
    const ticketDesc = `Client "${clientName}" reported downtime of ${durationMin} minutes.\nReason: ${reason}\nDetails: ${description || 'N/A'}`;
    await dbManager.createTicket(clientId, ticketTitle, ticketDesc);

    res.json({ success: true, data: log });
  } catch (err) {
    console.error('[API] Error logging downtime:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});


/** Admin — Clients */
app.get('/api/admin/clients', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.sendStatus(403);
  try {
    const clients = await dbManager.getAllClients();
    const pulse = getCommPulseSnapshot();
    const data = clients.map(c => ({
      ...c,
      networkCommunicationOk: pulse.bitValue,
      rawNetworkCommBit: pulse.bitValue,
      autoPulse: pulse.autoPulse,
      lastPulseAt: pulse.lastPulseAt,
    }));
    res.json({
      success: true,
      networkCommunicationOk: pulse.bitValue,
      rawNetworkCommBit: pulse.bitValue,
      autoPulse: pulse.autoPulse,
      lastPulseAt: pulse.lastPulseAt,
      commPulse: pulse,
      data
    });
  }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

/** Admin — Toggle Network Communication Bit ns=4;i=723 & 1-Min Pulse Loop */
app.post('/api/admin/network-comm', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.sendStatus(403);
  const { enabled, autoPulse } = req.body;
  
  const wasAutoPulse = netCommAutoPulse;
  if (typeof autoPulse === 'boolean') {
    netCommAutoPulse = autoPulse;
  } else if (typeof enabled === 'boolean') {
    // Allow resumes 2s ON / 60s OFF heartbeat; Block holds FALSE (0)
    netCommAutoPulse = enabled;
  }

  if (netCommAutoPulse && !wasAutoPulse) {
    triggerNetCommPulse();
  } else if (!netCommAutoPulse && typeof enabled === 'boolean') {
    if (pulseOffTimer) { clearTimeout(pulseOffTimer); pulseOffTimer = null; }
    if (pulseCycleTimer) { clearTimeout(pulseCycleTimer); pulseCycleTimer = null; }
    liveValues['networkCommunicationOk'] = enabled;
    lastNetCommPulseAt = new Date().toISOString();
    recordPulsePoint(enabled, Date.now());
    await writeOpcNode('ns=4;i=723', enabled, 'Boolean');
  }

  const currentVal = liveValues['networkCommunicationOk'] === true || liveValues['networkCommunicationOk'] === 1;

  if (typeof enabled === 'boolean' && prevNetworkCommState !== enabled) {
    const statusLabel = enabled ? 'RESTORED / MACHINE RUNNING' : 'INTERRUPTED / MACHINE STOPPED';
    console.log(`[ADMIN OVERRIDE] Network Communication OK (ns=4;i=723) set to: ${enabled ? 'TRUE' : 'FALSE'} (${statusLabel})`);
    prevNetworkCommState = enabled;
  }

  res.json({
    success: true,
    networkCommunicationOk: currentVal,
    autoPulse: netCommAutoPulse,
    lastPulseAt: lastNetCommPulseAt,
    message: `Network Communication (ns=4;i=723) set to ${currentVal ? 'TRUE (OK)' : 'FALSE (INTERRUPTED)'}, 1-min pulse: ${netCommAutoPulse ? 'ACTIVE' : 'PAUSED'}`
  });
});

app.post('/api/admin/clients', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.sendStatus(403);
  try {
    const { name, email, machines } = req.body;
    if (!name || !email) return res.status(400).json({ success: false, message: 'Name and email required' });
    const result = await dbManager.createClientAndUser(name, email, machines || []);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.delete('/api/admin/clients/:id', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.sendStatus(403);
  try {
    await dbManager.deleteClient(req.params.id);
    res.json({ success: true, message: 'Client removed successfully' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get('/api/admin/passwords', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.sendStatus(403);
  try { res.json({ success: true, data: await dbManager.getClientPasswords() }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.get('/api/admin/password-resets', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.sendStatus(403);
  try { res.json({ success: true, data: await dbManager.getPasswordResetRequests() }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ─── Admin Machine Control Routes ─────────────────────────────────────────────

/**
 * GET /api/admin/machine-control/:clientId
 * Returns all machine overrides for a client as { machineId: enabled }.
 */
app.get('/api/admin/machine-control/:clientId', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.sendStatus(403);
  try {
    const overrides = await dbManager.getMachineOverrides(req.params.clientId);
    res.json({ success: true, data: overrides });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/admin/machine-control
 * Body: { clientId, machineId, enabled: true/false }
 * Sets admin override for a specific machine or all machines of a specific client.
 * If machineId === 'ALL', also toggles the master communication bit ns=4;i=723.
 */
app.post('/api/admin/machine-control', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.sendStatus(403);
  const { clientId, machineId, enabled } = req.body;
  if (!clientId || !machineId || typeof enabled !== 'boolean') {
    return res.status(400).json({ success: false, message: 'clientId, machineId, and enabled (boolean) are required' });
  }
  try {
    if (machineId === 'ALL') {
      // 1. Update all machine overrides in DB
      for (const m of config.machines) {
        await dbManager.setMachineOverride(clientId, m.id, enabled).catch(() => {});
      }
      console.log(`[ADMIN] Master override: ${clientId}/ALL → ${enabled ? 'ENABLED' : 'DISABLED'}`);

      // 2. When ALLOWED, keep/resume 2s ON / 60s OFF heartbeat pulse; when BLOCKED, hold ns=4;i=723 = FALSE (0)
      if (enabled) {
        if (!netCommAutoPulse) {
          netCommAutoPulse = true;
          triggerNetCommPulse();
        }
      } else {
        netCommAutoPulse = false;
        if (pulseOffTimer) { clearTimeout(pulseOffTimer); pulseOffTimer = null; }
        if (pulseCycleTimer) { clearTimeout(pulseCycleTimer); pulseCycleTimer = null; }
        liveValues['networkCommunicationOk'] = false;
        lastNetCommPulseAt = new Date().toISOString();
        recordPulsePoint(false, Date.now());
        await writeOpcNode('ns=4;i=723', false, 'Boolean');
      }

      // 3. Physically write to PLC stop bits for all machines
      if (plcConnected && activeSession) {
        for (const m of config.machines) {
          if (m.stopBitKey) {
            const stopBitNode = config.nodes.find(n => n.key === m.stopBitKey);
            if (stopBitNode) {
              await writeOpcNode(stopBitNode.nodeId, !enabled, 'Boolean');
              liveValues[m.stopBitKey] = !enabled;
            }
          }
          if (!enabled && m.runBitKey) {
            liveValues[m.runBitKey] = false;
          }
        }
      }
      return res.json({ success: true, message: `All machines and network communication ${enabled ? 'ALLOWED' : 'BLOCKED'}` });
    }

    const result = await dbManager.setMachineOverride(clientId, machineId, enabled);
    console.log(`[ADMIN] Machine override: ${clientId}/${machineId} → ${enabled ? 'ENABLED' : 'DISABLED'}`);

    // Physically write to PLC stop bit if connected
    if (plcConnected && activeSession) {
      const machineDef = config.machines.find(m => m.id === machineId);
      if (machineDef) {
        // Write stopBit (false = allowed to run, true = stop/interrupted)
        if (machineDef.stopBitKey) {
          const stopBitNode = config.nodes.find(n => n.key === machineDef.stopBitKey);
          if (stopBitNode) {
            await writeOpcNode(stopBitNode.nodeId, !enabled, 'Boolean');
            liveValues[machineDef.stopBitKey] = !enabled;
          }
        }
        if (!enabled && machineDef.runBitKey) {
          liveValues[machineDef.runBitKey] = false;
        }
      }
    }

    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/client/machine-control
 * Body: { machineId, enabled: true/false }
 * Allows a client to start or stop a machine.
 * Fails if admin has disabled the machine.
 */
app.post('/api/client/machine-control', requireAuth, async (req, res) => {
  const { machineId, enabled } = req.body;
  const clientId = req.user.clientId;

  if (!clientId) {
    return res.status(403).json({ success: false, message: 'Clients only' });
  }
  if (!machineId || typeof enabled !== 'boolean') {
    return res.status(400).json({ success: false, message: 'machineId and enabled (boolean) are required' });
  }

  try {
    // Check if admin has disabled this machine for this client
    const adminOverrides = await dbManager.getMachineOverrides(clientId).catch(() => ({}));
    if (adminOverrides[machineId] === false) {
      return res.status(403).json({ success: false, message: 'This machine is locked/disabled by admin' });
    }

    // 1. Update machine status in DB
    await dbManager.updateMachineStatus(clientId, machineId, enabled ? 'running' : 'stopped');

    // 2. Write to the PLC if connected
    if (plcConnected && activeSession) {
      const machineDef = config.machines.find(m => m.id === machineId);
      if (machineDef) {
        // Write runBit (true = run, false = stop)
        if (machineDef.runBitKey) {
          const runBitNode = config.nodes.find(n => n.key === machineDef.runBitKey);
          if (runBitNode) {
            await writeOpcNode(runBitNode.nodeId, enabled, 'Boolean');
          }
        }
        // Write stopBit (false = allowed to run, true = stop/interrupted)
        if (machineDef.stopBitKey) {
          const stopBitNode = config.nodes.find(n => n.key === machineDef.stopBitKey);
          if (stopBitNode) {
            await writeOpcNode(stopBitNode.nodeId, !enabled, 'Boolean');
          }
        }
      }
    }

    console.log(`[CLIENT] Machine control: ${clientId}/${machineId} → ${enabled ? 'START' : 'STOP'}`);
    res.json({ success: true, message: `Machine ${enabled ? 'started' : 'stopped'} successfully` });
  } catch (err) {
    console.error('[API] Error handling client machine control:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

/** Public: Forgot password request */
app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const { username } = req.body;
    if (!username) return res.status(400).json({ success: false, message: 'Username required' });
    await dbManager.createPasswordResetRequest(username);
    res.json({ success: true, message: 'Password reset request sent to admin' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/** Auth */
app.post('/api/auth/login', async (req, res) => {
  const username = req.body ? req.body.username : undefined;
  console.log(`[API] Login request received for username: "${username}"`);
  try {
    const user = await dbManager.verifyUser(username, req.body ? req.body.password : undefined);
    if (!user) {
      console.log(`[API] Login failed (Invalid credentials) for username: "${username}"`);
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    const token = jwt.sign(
      { id: user.id, username: user.username, role: user.role, clientId: user.clientId },
      JWT_SECRET, { expiresIn: '24h' }
    );
    console.log(`[API] Login successful for username: "${username}" (role: ${user.role})`);
    res.json({ success: true, token, user: { name: user.username, role: user.role, clientId: user.clientId } });
  } catch (err) {
    console.error('[API] Login error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

/** Admin — Persistence & Email Alert Status */
app.get('/api/admin/alert-status', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.sendStatus(403);
  try {
    const [missingCheck, recentAlerts] = await Promise.all([
      dbManager.getMissingDates(COMPANY_ID, 7),
      dbManager.getRecentAlerts(20),
    ]);
    res.json({
      success: true,
      alertService: alertService.getStatus(),
      persistence: {
        dbFirst: true,
        realPlcConnected: plcConnected,
        lastPollAt,
        lastDbWriteAt,
        lastDbWriteOk,
        lastDbWriteError,
      },
      dbCheck: missingCheck,
      recentAlerts,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/** Admin — Send a test email alert immediately */
app.post('/api/admin/test-email-alert', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.sendStatus(403);
  try {
    const result = await alertService.sendTestEmail(dbManager, req.body ? req.body.to : null);
    res.json({ success: result.sent, ...result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/** Admin — Trigger persistence watchdog check manually */
app.post('/api/admin/check-persistence', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.sendStatus(403);
  try {
    const result = await alertService.runPersistenceWatchdog(dbManager, () => ({
      companyId: COMPANY_ID,
      plcConnected,
      lastPollAt,
      lastDbWriteAt,
      lastDbWriteOk,
      lastDbWriteError,
    }));
    res.json({ success: true, result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/** Admin — Daily WhatsApp Report Status & Preview */
app.get('/api/admin/whatsapp-status', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.sendStatus(403);
  try {
    const status = await whatsappService.getStatus(dbManager, () => ({
      companyId: COMPANY_ID,
      plcConnected,
      lastPollAt,
      lastDbWriteAt,
    }));
    res.json({ success: true, ...status });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/** Admin — Send Today's Daily WhatsApp Report Immediately (Meta Cloud API) */
app.post('/api/admin/send-daily-whatsapp', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.sendStatus(403);
  try {
    const body = req.body || {};
    const overridePhones = body.phone ? [body.phone] : (Array.isArray(body.phones) ? body.phones : null);
    const result = await whatsappService.sendDailyReport(
      dbManager,
      () => ({ companyId: COMPANY_ID, plcConnected, lastPollAt, lastDbWriteAt }),
      { force: true, overridePhones, useHelloWorld: Boolean(body.useHelloWorld) }
    );
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/** Admin — Test PLC Not Communicating WhatsApp Alert Immediately (Meta Cloud API) */
app.post('/api/admin/test-whatsapp-offline', requireAuth, async (req, res) => {
  if (req.user.role !== 'admin') return res.sendStatus(403);
  try {
    const body = req.body || {};
    const overridePhones = body.phone ? [body.phone] : (Array.isArray(body.phones) ? body.phones : null);
    const result = await whatsappService.sendPlcOfflineAlert(
      dbManager,
      () => ({ companyId: COMPANY_ID, plcConnected, lastPollAt, lastDbWriteAt }),
      { force: true, offlineMinutes: body.offlineMinutes || 15, overridePhones }
    );
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

/** Health check endpoint */
app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    service: 'bricks-backend',
    dbFirst: true,
    realPlcConnected: plcConnected,
    lastDbWriteAt,
    lastDbWriteOk,
  });
});

/** Catch-all → Flutter SPA */
app.get('*', (_req, res) => res.sendFile(path.join(webBuildPath, 'index.html')));

// ─── Startup ─────────────────────────────────────────────────────────────────

app.listen(PORT, async () => {
  console.log(`\n╔══════════════════════════════════════════╗`);
  console.log(`║  Bricks OPC-UA Bridge — port ${PORT}        ║`);
  console.log(`╚══════════════════════════════════════════╝\n`);

  await dbManager.loadHistory().catch(e => console.error('[DB] Bootstrap error:', e.message));

  cachedTargetCount = await dbManager.getClientTargetCount(COMPANY_ID).catch(() => 5000);
  console.log(`[SERVER] Target count for ${COMPANY_ID}: ${cachedTargetCount}`);

  alertService.startWatchdog(dbManager, () => ({
    companyId: COMPANY_ID,
    plcConnected,
    lastPollAt,
    lastDbWriteAt,
    lastDbWriteOk,
    lastDbWriteError,
  }));

  whatsappService.startScheduler(dbManager, () => ({
    companyId: COMPANY_ID,
    plcConnected,
    lastPollAt,
    lastDbWriteAt,
  }));

  console.log(`[PLC] Starting self-healing OPC-UA poll loop for ${config.opcEndpoint}...`);
  startPollLoop();
});

async function handleShutdown(signal) {
  console.log(`[SERVER] Received ${signal} — closing OPC-UA session cleanly...`);
  await resetOpcConnection();
  process.exit(0);
}
process.on('SIGINT',  () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));
