/**
 * server.js — Inkubator Backend v4.0 (FIREBASE)
 * ================================================
 * PERUBAHAN DARI v3.1:
 *
 *   [v4-01] HAPUS MQTT — semua require('mqtt'), client, publishMqttCmd dihapus
 *   [v4-02] FIREBASE POLLING — server poll GET /inkubator/sensor.json tiap 5 detik
 *           ESP32 tulis data ke Firebase, server baca lalu proses sama seperti MQTT dulu
 *   [v4-03] FIREBASE CMD — publishMqttCmd diganti firebaseWriteCmd (PATCH ke /inkubator/cmd.json)
 *   [v4-04] /api/status — field mqttOk diganti fbConnected
 *   [v4-05] /api/debug   — hapus mqtt block, ganti firebase block
 *   [v4-06] package.json — hapus dependency mqtt (lihat package.json)
 *
 * Firebase path (sesuai inkubator_v25_firebase.ino):
 *   GET  https://{FB_HOST}/inkubator/sensor.json?auth={FB_API_KEY}  → baca sensor
 *   PUT  https://{FB_HOST}/inkubator/cmd.json?auth={FB_API_KEY}     → tulis cmd
 */

'use strict';

require('dotenv').config();

const express = require('express');
const cors    = require('cors');
const fs      = require('fs');
const path    = require('path');
const http    = require('http');
const https   = require('https');

// ── LOGGER ────────────────────────────────────────────────────────────────────
const LOG_LEVEL = { ERROR: 0, WARN: 1, INFO: 2, DEBUG: 3 };
const currentLevel = process.env.LOG_LEVEL !== undefined
    ? parseInt(process.env.LOG_LEVEL)
    : LOG_LEVEL.INFO;

const logger = {
    error: (msg, ...a) => currentLevel >= 0 && console.error(`[ERROR] ${new Date().toISOString()} ${msg}`, ...a),
    warn:  (msg, ...a) => currentLevel >= 1 && console.warn (`[WARN]  ${new Date().toISOString()} ${msg}`, ...a),
    info:  (msg, ...a) => currentLevel >= 2 && console.log  (`[INFO]  ${new Date().toISOString()} ${msg}`, ...a),
    debug: (msg, ...a) => currentLevel >= 3 && console.log  (`[DEBUG] ${new Date().toISOString()} ${msg}`, ...a),
};

// ── EXPRESS + SOCKET.IO ───────────────────────────────────────────────────────
const app = express();
const srv = http.createServer(app);

let io = null;
try {
    const { Server } = require('socket.io');
    io = new Server(srv, {
        cors: { origin: '*', methods: ['GET', 'POST'] },
        pingInterval: 10000,
        pingTimeout:  5000,
    });
    logger.info('✅ Socket.IO initialized');
} catch (e) {
    logger.warn('[WARN] socket.io tidak tersedia — SSE only mode');
}

app.use(cors({ origin: '*', methods: ['GET', 'POST', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Cache-Control'] }));
app.use(express.json());
app.use(express.static(__dirname));
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// ── PERSISTENCE ───────────────────────────────────────────────────────────────
const DATA_FILE  = process.env.DATA_FILE  || path.join(__dirname, 'data_cache.json');
const STATE_FILE = process.env.STATE_FILE || path.join(__dirname, 'state_cache.json');
const CTRL_FILE  = process.env.CTRL_FILE  || path.join(__dirname, 'state_control.json');
const MAKS_DATA  = 500;

function loadJson(filePath, fallback) {
    try {
        if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
        logger.warn(`loadJson(${filePath}): ${err.message}`);
    }
    return fallback;
}

function saveJson(filePath, data) {
    try {
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    } catch (err) {
        logger.error(`saveJson(${filePath}): ${err.message}`);
    }
}

let sensorDataList = loadJson(DATA_FILE, []);
logger.info(`📂 Loaded ${sensorDataList.length} data entries dari cache`);

const savedState  = loadJson(STATE_FILE, { running: true, stopOlehUser: false });
let stopOlehUser  = savedState.stopOlehUser || false;
let statusRunning = stopOlehUser ? (savedState.running ?? true) : true;

if (!stopOlehUser && !statusRunning) {
    statusRunning = true;
    logger.info('[FIX-3] statusRunning dipaksa TRUE (non-user stop dari cache diabaikan)');
}
logger.info(`📋 statusRunning=${statusRunning} stopOlehUser=${stopOlehUser}`);

function persistState() { saveJson(STATE_FILE, { running: statusRunning, stopOlehUser }); }
function persistData()  { saveJson(DATA_FILE, sensorDataList.slice(0, MAKS_DATA)); }

let _persistDataTimer = null;
function debouncePersistData() {
    if (_persistDataTimer) clearTimeout(_persistDataTimer);
    _persistDataTimer = setTimeout(persistData, 5000);
}

// ── CONTROL STATE ─────────────────────────────────────────────────────────────
const MODES = { AUTO: 'AUTO', MANUAL: 'MANUAL' };

const DEFAULT_CTRL = {
    mode:          MODES.AUTO,
    lampu:         MODES.AUTO,
    kipas:         MODES.AUTO,
    motor:         'IDLE',
    failsafe:      false,
    lastUpdateAt:  null,
    lastUpdatedBy: null,
};

let ctrlState = Object.assign({}, DEFAULT_CTRL, loadJson(CTRL_FILE, {}));
ctrlState.motor = 'IDLE';

function persistCtrl() { saveJson(CTRL_FILE, ctrlState); }

// ── COMMAND HISTORY ───────────────────────────────────────────────────────────
const CMD_HISTORY_MAX = 200;
const cmdHistory = [];

function logCmd(device, action, source, result, reason) {
    const entry = { ts: new Date().toISOString(), device, action, source, result, reason: reason || null };
    cmdHistory.unshift(entry);
    if (cmdHistory.length > CMD_HISTORY_MAX) cmdHistory.pop();
    logger.info(`[CMD] ${device} → ${action} (${source}) = ${result}${reason ? ' — ' + reason : ''}`);
    return entry;
}

// ── ANTI-SPAM ─────────────────────────────────────────────────────────────────
const spamMap = {};
const SPAM_WINDOW_MS = 10000;
const SPAM_MAX_CMD   = 5;

function isSpam(clientId, device) {
    const key = `${clientId}:${device}`;
    const now  = Date.now();
    if (!spamMap[key]) spamMap[key] = [];
    spamMap[key] = spamMap[key].filter(t => now - t < SPAM_WINDOW_MS);
    if (spamMap[key].length >= SPAM_MAX_CMD) return true;
    spamMap[key].push(now);
    return false;
}

// ── SSE ───────────────────────────────────────────────────────────────────────
const sseClients = new Set();

setInterval(() => {
    if (sseClients.size === 0) return;
    const ping = ': heartbeat\n\n';
    sseClients.forEach(c => { try { c.write(ping); } catch { sseClients.delete(c); } });
}, 15000);

function broadcastSSE(event, data) {
    if (sseClients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    const dead = [];
    sseClients.forEach(c => { try { c.write(payload); } catch { dead.push(c); } });
    dead.forEach(c => sseClients.delete(c));
}

function broadcast(event, data) {
    broadcastSSE(event, data);
    if (io) io.emit(event, data);
}

app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    sseClients.add(res);
    logger.info(`SSE klien terhubung. Total: ${sseClients.size}`);

    res.write(`event: init\ndata: ${JSON.stringify({
        running:   statusRunning,
        espOnline: espOnline(),
        lastData:  sensorDataList[0] || null,
        ctrlState,
    })}\n\n`);

    req.on('close', () => {
        sseClients.delete(res);
        logger.debug(`SSE klien disconnect. Sisa: ${sseClients.size}`);
    });
});

// ── ESP ONLINE DETECTION ──────────────────────────────────────────────────────
let waktuDataTerakhir = null;
let _espWasOnline     = false;
const ESP_TIMEOUT_MS  = 45000;  // 3× interval sensor 15 detik

function espOnline() {
    return waktuDataTerakhir !== null &&
           (Date.now() - waktuDataTerakhir) < ESP_TIMEOUT_MS;
}

setInterval(() => {
    const online = espOnline();
    if (_espWasOnline === online) return;
    _espWasOnline = online;

    if (!online) {
        logger.warn(`⚠️  ESP terputus (tidak ada data ${ESP_TIMEOUT_MS / 1000} detik)`);
        if (statusRunning && !stopOlehUser) { statusRunning = false; persistState(); }
    } else {
        logger.info('✅ ESP kembali online');
        if (!statusRunning && !stopOlehUser) { statusRunning = true; persistState(); }
    }

    broadcast('status', { running: statusRunning, espOnline: online });
}, 2000);

// ── FAILSAFE CHECK ────────────────────────────────────────────────────────────
const SUHU_FAILSAFE_AKTIF  = 39.5;
const SUHU_FAILSAFE_CLEAR  = 38.5;

function checkFailsafe(suhu) {
    const prev = ctrlState.failsafe;

    if (!ctrlState.failsafe && suhu >= SUHU_FAILSAFE_AKTIF) {
        logger.warn(`🚨 FAILSAFE AKTIF — suhu=${suhu}°C`);
        ctrlState.failsafe = true;
        if (ctrlState.mode === MODES.MANUAL) {
            ctrlState.mode  = MODES.AUTO;
            ctrlState.lampu = MODES.AUTO;
            ctrlState.kipas = MODES.AUTO;
            firebaseWriteCmd({ lampu: 'AUTO', kipas: 'AUTO', motor: false });
            logCmd('SYSTEM', 'FAILSAFE_OVERRIDE', 'server', 'FAILSAFE_OVERRIDE', `suhu=${suhu}`);
        }
        persistCtrl();
    } else if (ctrlState.failsafe && suhu < SUHU_FAILSAFE_CLEAR) {
        logger.info(`✅ Failsafe clear — suhu=${suhu}°C`);
        ctrlState.failsafe = false;
        persistCtrl();
    }

    if (prev !== ctrlState.failsafe) {
        broadcast('ctrl', { ctrlState: { ...ctrlState } });
    }
}

// ── DATA PROCESSOR ────────────────────────────────────────────────────────────
function parseNum(v) { const n = Number(v); return isNaN(n) ? 0 : n; }
// Catat data terakhir dari Firebase untuk dedup (cegah proses data yang sama 2x)
let lastFbDataHash = null;

function prosesData(raw) {
    waktuDataTerakhir = Date.now();

    if (!statusRunning && !stopOlehUser) { statusRunning = true; persistState(); }

    // Gunakan timestamp ISO sebagai kunci (dedup sudah dilakukan di level Firebase hash)
    const now   = new Date();
    const kunci = now.toISOString();

    if (!statusRunning) { logger.debug('⏸️  STOP — data dibuang'); return null; }

    // Normalisasi field (ESP32 kirim field bahasa Inggris — sesuai kirimKeFirebase())
    const suhuVal  = parseNum(raw.suhu  ?? raw.temperature);
    const humiVal  = parseNum(raw.humi  ?? raw.humidity);

    const lampu12 = raw.lampu12
        || (raw.L12 === 'ACTIVE' ? 'ON' : raw.L12 === 'IDLE' ? 'OFF' : raw.L12)
        || 'OFF';

    const lampu3 = raw.lampu3
        || (raw.L3 === 'YES' ? 'ON' : raw.L3)
        || 'ON';

    const kipasVal = raw.kipas
        || (raw.fan === 'ACTIVE' ? 'ON' : raw.fan === 'IDLE' ? 'OFF' : raw.fan)
        || 'OFF';

    const motorVal = raw.motor === 'ACTIVE' ? 'AKTIF'
                   : raw.motor === 'IDLE'   ? 'IDLE'
                   : raw.motor              || 'IDLE';

    const modeLamp = raw.modeLampu || 'AUTO';
    const modeKip  = raw.modeKipas || raw.modeFan || 'AUTO';

    const payload = {
        waktu:          raw.waktu          || kunci,
        suhu:           suhuVal,
        humi:           humiVal,
        lampu12,
        lampu3,
        kipas:          kipasVal,
        motor:          motorVal,
        modeLampu:      modeLamp,
        modeKipas:      modeKip,
        state:          raw.state          || 'STARTUP',
        emergency:      raw.emergency      ?? false,
        sensorErr:      raw.sensorErr      ?? false,
        sensorFailsafe: raw.sensorFailsafe ?? false,
        rtcOK:          raw.rtcOK          ?? false,
        trendAlarm:     raw.trendAlarm     ?? false,
        relayStuck:     raw.relayStuck     ?? false,
        cooldown:       raw.cooldown       ?? false,
        sdStatus:       raw.sd_status      || '--',
        sdTotalMb:      parseNum(raw.sd_total_mb ?? raw.sdTotalMb),
        sdUsedMb:       parseNum(raw.sd_used_mb  ?? raw.sdUsedMb),
        sdFreeMb:       parseNum(raw.sd_free_mb  ?? raw.sdFreeMb),
        _ts:            kunci,
        _serverTs:      Date.now(),
    };

    sensorDataList.unshift(payload);
    if (sensorDataList.length > MAKS_DATA) sensorDataList = sensorDataList.slice(0, MAKS_DATA);

    logger.info(
        `💾 [SENSOR] Suhu:${payload.suhu}°C Humi:${payload.humi}% ` +
        `L12:${payload.lampu12} L3:${payload.lampu3} Kipas:${payload.kipas} ` +
        `Motor:${payload.motor} State:${payload.state} ` +
        `Emergency:${payload.emergency} SensorErr:${payload.sensorErr} SD:${payload.sdStatus}`
    );

    checkFailsafe(suhuVal);
    broadcast('data', payload);
    debouncePersistData();
    return payload;
}

// ── FIREBASE CONFIG ───────────────────────────────────────────────────────────
const FB_HOST    = process.env.FB_HOST;
const FB_API_KEY = process.env.FB_API_KEY;

// Statistik Firebase untuk /api/debug
let fbPollCount    = 0;
let fbPollOk       = 0;
let fbPollFail     = 0;
let fbLastPollAt   = null;
let fbConnected    = false;

// ── FIREBASE HTTP HELPER ──────────────────────────────────────────────────────
function fbRequest(method, fbPath, body) {
    return new Promise((resolve, reject) => {
        if (!FB_HOST || !FB_API_KEY) {
            return reject(new Error('FB_HOST / FB_API_KEY belum di-set di .env'));
        }

        const url = `https://${FB_HOST}${fbPath}?auth=${FB_API_KEY}`;
        const bodyStr = body ? JSON.stringify(body) : null;

        const options = {
            method,
            headers: { 'Content-Type': 'application/json' },
        };
        if (bodyStr) options.headers['Content-Length'] = Buffer.byteLength(bodyStr);

        const req = https.request(url, options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    resolve(data);
                } else {
                    reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 100)}`));
                }
            });
        });

        req.on('error', reject);
        req.setTimeout(8000, () => { req.destroy(); reject(new Error('Timeout 8s')); });

        if (bodyStr) req.write(bodyStr);
        req.end();
    });
}

// ── FIREBASE POLLING (baca sensor) ───────────────────────────────────────────
// Interval 5 detik — ESP32 tulis tiap 15 detik, polling 5 detik cukup responsif
const FB_POLL_INTERVAL_MS = 5000;

async function pollFirebaseSensor() {
    try {
        fbPollCount++;
        const raw = await fbRequest('GET', '/sensor.json');
        fbLastPollAt = new Date().toISOString();

        if (!raw || raw === 'null') {
            logger.debug('[FB] /inkubator/sensor kosong (null)');
            return;
        }

        const parsed = JSON.parse(raw);

        // Dedup: ESP hanya update tiap 15 detik, server poll tiap 5 detik.
        // Cegah proses data yang sama 3× dengan hash waktu+suhu
        const hash = `${parsed.waktu}|${parsed.temperature}|${parsed.humidity}`;
        if (hash === lastFbDataHash) {
            logger.debug('[FB] Data sama — skip (no change)');
            return;
        }
        lastFbDataHash = hash;

        fbPollOk++;
        fbConnected = true;
        logger.debug(`[FB] Data baru: ${raw.slice(0, 100)}`);
        prosesData(parsed);

    } catch (err) {
        fbPollFail++;
        fbConnected = false;
        logger.warn(`[FB POLL ERROR] ${err.message}`);
    }
}

// ── FIREBASE WRITE CMD ────────────────────────────────────────────────────────
// Menggantikan publishMqttCmd — tulis perintah ke /inkubator/cmd.json
// ESP32 baca node ini tiap 5 detik via bacaPrintahFirebase()
//
// Format cmd (sesuai prosesFirebaseCmd di .ino):
//   { lampu: "ON"|"OFF"|"AUTO", kipas: "ON"|"OFF"|"AUTO", motor: true|false }
//
// Strategi: selalu kirim state lengkap saat ada perubahan satu device,
//           supaya node Firebase selalu punya semua field.

async function firebaseWriteCmd(patch) {
    // Format nested sesuai fbPollCommand Arduino:
    // cmd/lampu  = {"state":"ON"|"OFF"|"AUTO"}
    // cmd/kipas  = {"state":"ON"|"OFF"|"AUTO"}
    // cmd/motor  = {"trigger":true|false}

    try {
        if (patch.lampu !== undefined) {
            await fbRequest('PUT', '/cmd/lampu.json', { state: patch.lampu });
            logger.info(`[FB CMD] PUT /cmd/lampu.json → ${patch.lampu}`);
        }
        if (patch.kipas !== undefined) {
            await fbRequest('PUT', '/cmd/kipas.json', { state: patch.kipas });
            logger.info(`[FB CMD] PUT /cmd/kipas.json → ${patch.kipas}`);
        }
        if (patch.motor !== undefined) {
            await fbRequest('PUT', '/cmd/motor.json', { trigger: patch.motor === true });
            logger.info(`[FB CMD] PUT /cmd/motor.json → trigger:${patch.motor}`);
        }
        return true;
    } catch (err) {
        logger.warn(`[FB CMD ERROR] ${err.message}`);
        return false;
    }
}

// ── CONTROL COMMAND PROCESSOR ─────────────────────────────────────────────────
function processControlCommand(clientId, device, action, source) {
    if (isSpam(clientId, device)) {
        return logCmd(device, action, source, 'REJECTED', 'anti-spam rate limit');
    }

    if (ctrlState.failsafe && ctrlState.mode === MODES.AUTO && action !== MODES.AUTO) {
        return logCmd(device, action, source, 'REJECTED', 'failsafe aktif — hanya AUTO diizinkan');
    }

    const lastData = sensorDataList[0];
    if (lastData?.emergency && device === 'lampu' && action === 'ON') {
        return logCmd(device, action, source, 'REJECTED', 'emergency lock aktif — lampu tidak bisa ON');
    }

    let fbPatch = null;

    switch (device) {
        case 'lampu':
        case 'kipas':
            if (['ON', 'OFF', 'AUTO'].includes(action)) {
                ctrlState[device] = action;
                fbPatch = { [device]: action };
            }
            break;
        case 'motor':
            if (action === 'TRIGGER') {
                fbPatch = { motor: true };
            }
            break;
        default:
            return logCmd(device, action, source, 'REJECTED', 'device tidak dikenal');
    }

    if (!fbPatch) {
        return logCmd(device, action, source, 'REJECTED', 'action tidak valid');
    }

    if (device !== 'motor') {
        ctrlState.mode = (action === 'AUTO' &&
            ctrlState.lampu === 'AUTO' &&
            ctrlState.kipas === 'AUTO') ? MODES.AUTO : MODES.MANUAL;
    }

    ctrlState.lastUpdateAt  = new Date().toISOString();
    ctrlState.lastUpdatedBy = source;
    persistCtrl();

    // Kirim ke Firebase (non-blocking)
    firebaseWriteCmd(fbPatch).then(ok => {
        if (!ok) logger.warn(`[CTRL] Firebase write gagal untuk ${device}:${action}`);
    });

    broadcast('ctrl', { ctrlState: { ...ctrlState } });

    return logCmd(device, action, source, 'OK', null);
}

// ── SOCKET.IO ─────────────────────────────────────────────────────────────────
if (io) {
    io.on('connection', (socket) => {
        logger.info(`[SOCKET.IO CONNECT] ${socket.id}`);

        socket.emit('init', {
            running:   statusRunning,
            espOnline: espOnline(),
            lastData:  sensorDataList[0] || null,
            ctrlState,
        });

        socket.on('control', (data) => {
            const { device, action } = data || {};
            if (!device || !action) return;
            const result = processControlCommand(socket.id, device, action, 'socket');
            socket.emit('cmdAck', result);
        });

        socket.on('setMode', (data) => {
            const { mode } = data || {};
            if (mode === MODES.AUTO) {
                ctrlState.mode  = MODES.AUTO;
                ctrlState.lampu = MODES.AUTO;
                ctrlState.kipas = MODES.AUTO;
                ctrlState.lastUpdateAt  = new Date().toISOString();
                ctrlState.lastUpdatedBy = 'socket';
                persistCtrl();
                firebaseWriteCmd({ lampu: 'AUTO', kipas: 'AUTO', motor: false });
                broadcast('ctrl', { ctrlState: { ...ctrlState } });
                logCmd('SYSTEM', 'SET_AUTO', 'socket', 'OK');
                socket.emit('cmdAck', { result: 'OK', mode: MODES.AUTO });
            } else if (mode === MODES.MANUAL) {
                ctrlState.mode          = MODES.MANUAL;
                ctrlState.lastUpdateAt  = new Date().toISOString();
                ctrlState.lastUpdatedBy = 'socket';
                persistCtrl();
                broadcast('ctrl', { ctrlState: { ...ctrlState } });
                logCmd('SYSTEM', 'SET_MANUAL', 'socket', 'OK');
                socket.emit('cmdAck', { result: 'OK', mode: MODES.MANUAL });
            }
        });

        socket.on('disconnect', (reason) => {
            logger.debug(`[SOCKET.IO DISCONNECT] ${socket.id} reason: ${reason}`);
        });
    });
}

// ── REST API ──────────────────────────────────────────────────────────────────
app.get('/api/status', (_req, res) => res.json({
    running:     statusRunning,
    espOnline:   espOnline(),
    lastDataAt:  waktuDataTerakhir,
    sseClients:  sseClients.size,
    fbConnected,              // [v4-04] Ganti mqttOk → fbConnected
    ctrlState,
}));

app.get('/api/latest', (_req, res) => {
    if (sensorDataList.length === 0) return res.json(null);
    res.json(sensorDataList[0]);
});

app.get('/api/data', (req, res) => {
    let data = sensorDataList;
    const { date, hour } = req.query;
    if (date) data = data.filter(d => (d._ts || '').startsWith(date));
    if (hour !== undefined && hour !== '') {
        const h = parseInt(hour, 10);
        data = data.filter(d => new Date(d._ts || 0).getUTCHours() === h);
    }
    res.json(data);
});

app.get('/api/ctrl', (_req, res) => res.json(ctrlState));

app.post('/api/ctrl', (req, res) => {
    const { device, action, clientId } = req.body || {};
    if (!device || !action) return res.status(400).json({ ok: false, reason: 'device/action wajib diisi' });
    const result = processControlCommand(clientId || req.ip, device, action, 'http');
    res.json({ ok: result.result === 'OK', ...result });
});

app.post('/api/mode', (req, res) => {
    const { mode, clientId } = req.body || {};
    if (!['AUTO', 'MANUAL'].includes(mode)) return res.status(400).json({ ok: false, reason: 'mode tidak valid' });

    if (mode === MODES.AUTO) {
        ctrlState.mode  = MODES.AUTO;
        ctrlState.lampu = MODES.AUTO;
        ctrlState.kipas = MODES.AUTO;
        firebaseWriteCmd({ lampu: 'AUTO', kipas: 'AUTO', motor: false });
    } else {
        ctrlState.mode = MODES.MANUAL;
    }

    ctrlState.lastUpdateAt  = new Date().toISOString();
    ctrlState.lastUpdatedBy = clientId || req.ip;
    persistCtrl();
    broadcast('ctrl', { ctrlState: { ...ctrlState } });
    logCmd('SYSTEM', `SET_${mode}`, 'http', 'OK');
    res.json({ ok: true, ctrlState });
});

app.get('/api/cmd-history', (_req, res) => res.json(cmdHistory));

// [v4-05] /api/debug — hapus mqtt block, ganti firebase block
app.get('/api/debug', (_req, res) => res.json({
    firebase: {
        host:         FB_HOST       || '(tidak di-set)',
        apiKeySet:    !!FB_API_KEY,
        connected:    fbConnected,
        pollCount:    fbPollCount,
        pollOk:       fbPollOk,
        pollFail:     fbPollFail,
        lastPollAt:   fbLastPollAt,
        pollIntervalMs: FB_POLL_INTERVAL_MS,
    },
    data: {
        count:        sensorDataList.length,
        lastEntry:    sensorDataList[0] || null,
        lastDataAt:   waktuDataTerakhir,
        espOnline:    espOnline(),
        espTimeoutMs: ESP_TIMEOUT_MS,
    },
    throttle: {
        dedupHash: lastFbDataHash,
        note:      'dedup by waktu+temperature+humidity hash',
    },
    server: {
        uptime:       process.uptime(),
        sseClients:   sseClients.size,
        statusRunning,
        stopOlehUser,
    },
}));

app.post('/api/control', (req, res) => {
    const { action } = req.body;
    if (action === 'start') {
        statusRunning = true; stopOlehUser = false; persistState();
        broadcast('status', { running: true, espOnline: espOnline() });
        return res.json({ ok: true, running: true });
    }
    if (action === 'stop') {
        statusRunning = false; stopOlehUser = true; persistState();
        broadcast('status', { running: false, espOnline: espOnline() });
        return res.json({ ok: true, running: false });
    }
    res.status(400).json({ ok: false, message: 'Action tidak dikenal' });
});

// ESP32 HTTP push fallback (jika diperlukan)
app.post('/api/push', (req, res) => {
    try {
        const saved = prosesData(req.body);
        res.json({ ok: true, saved: saved ?? null });
    } catch (err) {
        logger.error('/api/push error:', err.message);
        res.status(500).json({ ok: false, reason: err.message });
    }
});

// ── GRACEFUL SHUTDOWN ─────────────────────────────────────────────────────────
function gracefulShutdown(signal) {
    logger.info(`${signal} — menyimpan data...`);
    persistData(); persistState(); persistCtrl();
    process.exit(0);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));
process.on('uncaughtException',  err => { logger.error('uncaughtException:', err.stack); persistData(); });
process.on('unhandledRejection', err => logger.error('unhandledRejection:', err));

// ── START ─────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;

srv.listen(PORT, () => {
    logger.info(`🚀 Server v4.0 (FIREBASE) berjalan di port ${PORT}`);
    logger.info(`📡 SSE endpoint:       GET  /api/events`);
    logger.info(`🎮 Control endpoint:   POST /api/ctrl`);
    logger.info(`🔧 Debug endpoint:     GET  /api/debug`);
    logger.info(`📊 Data cache:         ${sensorDataList.length} entries`);
    if (io) logger.info(`⚡ Socket.IO aktif`);

    if (!FB_HOST || !FB_API_KEY) {
        logger.error('❌ FB_HOST / FB_API_KEY tidak di-set di .env — Firebase tidak akan connect!');
    } else {
        logger.info(`🔥 Firebase host:      ${FB_HOST}`);
        logger.info(`🔄 Firebase polling:   tiap ${FB_POLL_INTERVAL_MS / 1000} detik`);
        // Mulai polling Firebase segera
        setInterval(pollFirebaseSensor, FB_POLL_INTERVAL_MS);
        pollFirebaseSensor(); // Poll pertama langsung
    }
});