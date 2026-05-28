/**
 * server.js — Inkubator Backend v3.1 (FIXED)
 * =============================================
 * Perubahan dari v3.0:
 *
 *   [FIX-1] ESP_TIMEOUT_MS: 20000 → 45000
 *           Interval sensor ESP 15 detik, timeout 20 detik hanya beri margin 5 detik.
 *           Satu paket terlambat sudah bikin server anggap ESP offline dan drop semua data.
 *           Dinaikkan ke 45 detik (= 3× interval sensor) agar aman.
 *
 *   [FIX-2] Throttle slot: 15 detik → 10 detik
 *           Sebelumnya saat reconnect burst, dua pesan di slot 15 detik yang sama
 *           → pesan kedua dibuang. Slot 10 detik lebih longgar.
 *
 *   [FIX-3] statusRunning default TRUE saat startup
 *           Sebelumnya murni ikut state_cache.json. Railway ephemeral filesystem
 *           bisa reset state_cache ke running:false → semua data dibuang.
 *           Sekarang hanya ikut state_cache jika user BENAR-BENAR stop manual (stopOlehUser=true).
 *
 *   [FIX-4] /api/debug diperkaya: lastTopic, lastReceived, totalMqttReceived,
 *           espTimeoutMs, slotMs — untuk diagnosis langsung dari browser.
 *
 *   [FIX-5] Log MQTT message pertama kali masuk di level INFO (selalu terlihat di Railway logs).
 */

'use strict';

require('dotenv').config();

const mqtt    = require('mqtt');
const express = require('express');
const cors    = require('cors');
const fs      = require('fs');
const path    = require('path');
const http    = require('http');

// ── SHARED CONFIG ─────────────────────────────────────────────────────────────
const CFG    = require('./shared/config.js');
const MQTT   = CFG.mqtt;
const TIMING = CFG.timing;
const SUHU   = CFG.suhu;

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
const MAKS_DATA  = TIMING.maxDataCache || 500;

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

// [FIX-3] statusRunning SELALU mulai true kecuali user benar-benar pernah stop manual
const savedState  = loadJson(STATE_FILE, { running: true, stopOlehUser: false });
let stopOlehUser  = savedState.stopOlehUser || false;
let statusRunning = stopOlehUser ? (savedState.running ?? true) : true;

if (!stopOlehUser && !statusRunning) {
    statusRunning = true;
    logger.info('[FIX-3] statusRunning dipaksa TRUE (non-user stop dari cache diabaikan)');
}

logger.info(`📋 statusRunning=${statusRunning} stopOlehUser=${stopOlehUser}`);

function persistState() { saveJson(STATE_FILE, { running: statusRunning, stopOlehUser }); }

function persistData() { saveJson(DATA_FILE, sensorDataList.slice(0, MAKS_DATA)); }
let _persistDataTimer = null;
function debouncePersistData() {
    if (_persistDataTimer) clearTimeout(_persistDataTimer);
    _persistDataTimer = setTimeout(persistData, 5000);
}

// ── CONTROL STATE ─────────────────────────────────────────────────────────────
const DEFAULT_CTRL = {
    mode:          CFG.modes.AUTO,
    lampu:         CFG.modes.AUTO,
    kipas:         CFG.modes.AUTO,
    motor:         CFG.motorStates.IDLE,
    failsafe:      false,
    lastUpdateAt:  null,
    lastUpdatedBy: null,
};

let ctrlState = Object.assign({}, DEFAULT_CTRL, loadJson(CTRL_FILE, {}));
ctrlState.motor = CFG.motorStates.IDLE; // Motor tidak persist TRIGGER

function persistCtrl() { saveJson(CTRL_FILE, ctrlState); }

// ── COMMAND HISTORY ───────────────────────────────────────────────────────────
const CMD_HISTORY_MAX = 200;
const cmdHistory = [];

function logCmd(device, action, source, result, reason) {
    const entry = {
        ts: new Date().toISOString(),
        device, action, source,
        result,
        reason: reason || null,
    };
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

// [FIX-1] Dinaikkan dari 20000 → 45000 ms
// Alasan: ESP kirim tiap 15 detik. Timeout 20 detik hanya beri jeda 5 detik.
// Jika satu paket terlambat (jitter WiFi / MQTT reconnect), langsung dianggap offline
// → statusRunning = false → data berikutnya dibuang di prosesData().
// 45 detik = 3× interval sensor = margin aman.
const ESP_TIMEOUT_MS = 45000;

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
function checkFailsafe(suhu) {
    const prev = ctrlState.failsafe;

    if (!ctrlState.failsafe && suhu >= SUHU.failsafeAktif) {
        logger.warn(`🚨 FAILSAFE AKTIF — suhu=${suhu}°C >= ${SUHU.failsafeAktif}°C`);
        ctrlState.failsafe = true;

        if (ctrlState.mode === CFG.modes.MANUAL) {
            ctrlState.mode  = CFG.modes.AUTO;
            ctrlState.lampu = CFG.modes.AUTO;
            ctrlState.kipas = CFG.modes.AUTO;
            publishMqttCmd('lampu', { state: CFG.modes.AUTO });
            publishMqttCmd('kipas', { state: CFG.modes.AUTO });
            logCmd('SYSTEM', 'FAILSAFE_OVERRIDE', 'server', 'FAILSAFE_OVERRIDE', `suhu=${suhu}`);
        }
        persistCtrl();
    } else if (ctrlState.failsafe && suhu < SUHU.failsafeClear) {
        logger.info(`✅ Failsafe clear — suhu=${suhu}°C < ${SUHU.failsafeClear}°C`);
        ctrlState.failsafe = false;
        persistCtrl();
    }

    if (prev !== ctrlState.failsafe) {
        broadcast('ctrl', { ctrlState: { ...ctrlState } });
    }
}

// ── DATA PROCESSOR ────────────────────────────────────────────────────────────
function parseNum(v) { const n = Number(v); return isNaN(n) ? 0 : n; }
let slotTerakhir = null;

// [FIX-5] Diagnostik: catat setiap message MQTT yang masuk
let lastMqttTopic     = null;
let lastMqttReceived  = null;
let totalMqttReceived = 0;

function prosesData(raw) {
    waktuDataTerakhir = Date.now();

    if (!statusRunning && !stopOlehUser) { statusRunning = true; persistState(); }

    // [FIX-2] Throttle slot 10 detik — sebelumnya 15 detik (terlalu ketat)
    // Jika ESP burst reconnect, dua pesan di slot 15 detik yang sama → pesan kedua dibuang.
    // Dengan 10 detik, lebih banyak data yang lolos.
    const now  = new Date();
    const slot = Math.floor(now.getUTCSeconds() / 10) * 10;
    now.setUTCSeconds(slot, 0);
    const kunci = now.toISOString();
    if (slotTerakhir === kunci) { logger.debug('Throttle: slot sama, skip'); return null; }
    slotTerakhir = kunci;

    if (!statusRunning) { logger.debug('⏸️  STOP — data dibuang'); return null; }

    // ── NORMALISASI FIELD ─────────────────────────────────────────────────────
    // Arduino (inkubatur.ino publishSensor) kirim field BAHASA INGGRIS:
    //   temperature (string "37.50"), humidity (string "60.0"),
    //   L12 "ACTIVE"/"IDLE", L3 "YES", fan "ACTIVE"/"IDLE",
    //   motor "ACTIVE"/"IDLE", modeLampu "AUTO"/"MANUAL", modeFan "AUTO"/"MANUAL"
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
        `💾 [SENSOR READ] Suhu:${payload.suhu}°C Humi:${payload.humi}% ` +
        `L12:${payload.lampu12} L3:${payload.lampu3} Kipas:${payload.kipas} ` +
        `Motor:${payload.motor} State:${payload.state} ` +
        `EmergLock:${payload.emergency} SensorErr:${payload.sensorErr} SD:${payload.sdStatus}`
    );

    checkFailsafe(suhuVal);
    broadcast('data', payload);
    debouncePersistData();
    return payload;
}

// ── MQTT CLIENT ───────────────────────────────────────────────────────────────
const MQTT_HOST  = process.env.MQTT_HOST;
const MQTT_USER  = process.env.MQTT_USER;
const MQTT_PASS  = process.env.MQTT_PASS;

let mqttClientGlobal = null;

const KNOWN_SUBSCRIBE_TOPICS = [
    MQTT.topicSensor,
    MQTT.topicState,
    MQTT.topicNotif,
    MQTT.topicLog,
];

function publishMqttCmd(device, payload) {
    if (!mqttClientGlobal || !mqttClientGlobal.connected) {
        logger.warn(`[MQTT] Tidak terhubung — command ${device} diabaikan`);
        return false;
    }

    const topicMap = {
        lampu: MQTT.topicCmdLampu,
        kipas: MQTT.topicCmdKipas,
        motor: MQTT.topicCmdMotor,
    };
    const topic = topicMap[device];
    if (!topic) {
        logger.warn(`[MQTT] Device tidak dikenal: ${device}`);
        return false;
    }

    const msg = JSON.stringify(payload);
    mqttClientGlobal.publish(topic, msg, { qos: 1 }, err => {
        if (err) logger.error(`[MQTT PUBLISH ERROR] ${topic}: ${err.message}`);
        else     logger.info(`[MQTT PUBLISH OK] ${topic} → ${msg}`);
    });
    return true;
}

if (MQTT_HOST && MQTT_USER && MQTT_PASS) {
    logger.info(`[MQTT] Connecting ke ${MQTT_HOST}:8883 ...`);

    const client = mqtt.connect(`mqtts://${MQTT_HOST}:8883`, {
        username:            MQTT_USER,
        password:            MQTT_PASS,
        rejectUnauthorized:  true,
        reconnectPeriod:     5000,
        keepalive:           30,
        connectTimeout:      15000,
    });

    client.on('connect', () => {
        mqttClientGlobal = client;
        logger.info(`✅ [MQTT CONNECT OK] Broker: ${MQTT_HOST}`);

        client.subscribe(KNOWN_SUBSCRIBE_TOPICS, { qos: 0 }, (err, granted) => {
            if (err) {
                logger.error('[MQTT SUBSCRIBE ERROR]', err.message);
            } else {
                granted.forEach(g => logger.info(`✅ [MQTT SUBSCRIBE OK] ${g.topic} qos=${g.qos}`));
            }
        });
    });

    client.on('message', (topic, message) => {
        if (!KNOWN_SUBSCRIBE_TOPICS.includes(topic)) {
            logger.warn(`[MQTT UNKNOWN TOPIC] ${topic} — pesan diabaikan`);
            return;
        }

        // [FIX-5] Diagnostik: catat tiap message MQTT masuk
        lastMqttTopic     = topic;
        lastMqttReceived  = new Date().toISOString();
        totalMqttReceived++;

        const rawStr = message.toString();
        logger.debug(`[MQTT MSG] ${topic}: ${rawStr.slice(0, 120)}`);

        // [FIX-5] Log message pertama kali di level INFO agar selalu terlihat
        if (totalMqttReceived === 1) {
            logger.info(`[MQTT FIRST MESSAGE] topic=${topic} payload=${rawStr.slice(0, 200)}`);
        }

        try {
            const parsed = JSON.parse(rawStr);

            if (topic === MQTT.topicSensor) {
                prosesData(parsed);

            } else if (topic === MQTT.topicState) {
                logger.info(`[MQTT STATE] Arduino state: ${rawStr.slice(0, 80)}`);
                broadcast('arduinoState', { arduinoState: parsed });

            } else if (topic === MQTT.topicNotif) {
                logger.warn(`[MQTT NOTIF] ${rawStr}`);
                broadcast('notif', parsed);

            } else if (topic === MQTT.topicLog) {
                logger.debug(`[MQTT LOG] ${rawStr.slice(0, 80)}`);
            }

        } catch (err) {
            logger.error(`[MQTT PARSE ERROR] ${topic}: ${err.message} | raw: ${rawStr.slice(0, 100)}`);
        }
    });

    client.on('error',     err => logger.error(`[MQTT ERROR] ${err.message}`));
    client.on('offline',   ()  => { logger.warn('[MQTT OFFLINE] Koneksi broker terputus'); mqttClientGlobal = null; });
    client.on('reconnect', ()  => logger.info('[MQTT RECONNECT] Mencoba kembali ke broker...'));
    client.on('close',     ()  => { logger.warn('[MQTT CLOSE] Koneksi ditutup'); mqttClientGlobal = null; });
    client.on('end',       ()  => logger.warn('[MQTT END] Sesi berakhir'));

} else {
    logger.warn('[WARN] MQTT tidak dikonfigurasi (MQTT_HOST/USER/PASS kosong). Mode HTTP-only aktif.');
}

// ── CONTROL COMMAND PROCESSOR ─────────────────────────────────────────────────
function processControlCommand(clientId, device, action, source) {
    if (isSpam(clientId, device)) {
        return logCmd(device, action, source, 'REJECTED', 'anti-spam rate limit');
    }

    if (ctrlState.failsafe && ctrlState.mode === CFG.modes.AUTO && action !== CFG.modes.AUTO) {
        return logCmd(device, action, source, 'REJECTED', 'failsafe aktif — hanya AUTO diizinkan');
    }

    const lastData = sensorDataList[0];
    if (lastData?.emergency && device === 'lampu' && action === 'ON') {
        return logCmd(device, action, source, 'REJECTED', 'emergency lock aktif — lampu tidak bisa ON');
    }

    let mqttPayload = null;

    switch (device) {
        case 'lampu':
        case 'kipas':
            if (['ON', 'OFF', 'AUTO'].includes(action)) {
                ctrlState[device] = action;
                mqttPayload = { state: action };
            }
            break;
        case 'motor':
            if (action === 'TRIGGER') {
                mqttPayload = { trigger: true };
            }
            break;
        default:
            return logCmd(device, action, source, 'REJECTED', 'device tidak dikenal');
    }

    if (!mqttPayload) {
        return logCmd(device, action, source, 'REJECTED', 'action tidak valid');
    }

    if (device !== 'motor') {
        ctrlState.mode = (action === 'AUTO' &&
            ctrlState.lampu === 'AUTO' &&
            ctrlState.kipas === 'AUTO') ? CFG.modes.AUTO : CFG.modes.MANUAL;
    }

    ctrlState.lastUpdateAt  = new Date().toISOString();
    ctrlState.lastUpdatedBy = source;
    persistCtrl();

    const mqttOk = publishMqttCmd(device, mqttPayload);
    broadcast('ctrl', { ctrlState: { ...ctrlState } });

    return logCmd(device, action, source,
        mqttOk ? 'OK' : 'OK_NO_MQTT',
        mqttOk ? null : 'MQTT tidak terhubung'
    );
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
            logger.info(`[SOCKET.IO CMD] ${socket.id} → ${device}:${action}`);
            const result = processControlCommand(socket.id, device, action, 'socket');
            socket.emit('cmdAck', result);
        });

        socket.on('setMode', (data) => {
            const { mode } = data || {};
            if (mode === CFG.modes.AUTO) {
                ctrlState.mode  = CFG.modes.AUTO;
                ctrlState.lampu = CFG.modes.AUTO;
                ctrlState.kipas = CFG.modes.AUTO;
                ctrlState.lastUpdateAt  = new Date().toISOString();
                ctrlState.lastUpdatedBy = 'socket';
                persistCtrl();
                publishMqttCmd('lampu', { state: CFG.modes.AUTO });
                publishMqttCmd('kipas', { state: CFG.modes.AUTO });
                broadcast('ctrl', { ctrlState: { ...ctrlState } });
                logCmd('SYSTEM', 'SET_AUTO', 'socket', 'OK');
                socket.emit('cmdAck', { result: 'OK', mode: CFG.modes.AUTO });

            } else if (mode === CFG.modes.MANUAL) {
                ctrlState.mode          = CFG.modes.MANUAL;
                ctrlState.lastUpdateAt  = new Date().toISOString();
                ctrlState.lastUpdatedBy = 'socket';
                persistCtrl();
                broadcast('ctrl', { ctrlState: { ...ctrlState } });
                logCmd('SYSTEM', 'SET_MANUAL', 'socket', 'OK');
                socket.emit('cmdAck', { result: 'OK', mode: CFG.modes.MANUAL });
            }
        });

        socket.on('disconnect', (reason) => {
            logger.debug(`[SOCKET.IO DISCONNECT] ${socket.id} reason: ${reason}`);
        });
    });
}

// ── REST API ──────────────────────────────────────────────────────────────────
app.get('/api/status', (_req, res) => res.json({
    running:    statusRunning,
    espOnline:  espOnline(),
    lastDataAt: waktuDataTerakhir,
    sseClients: sseClients.size,
    mqttOk:     mqttClientGlobal?.connected ?? false,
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

app.get('/api/ctrl',  (_req, res)  => res.json(ctrlState));

app.post('/api/ctrl', (req, res) => {
    const { device, action, clientId } = req.body || {};
    if (!device || !action) return res.status(400).json({ ok: false, reason: 'device/action wajib diisi' });
    const result = processControlCommand(clientId || req.ip, device, action, 'http');
    res.json({ ok: result.result === 'OK' || result.result === 'OK_NO_MQTT', ...result });
});

app.post('/api/mode', (req, res) => {
    const { mode, clientId } = req.body || {};
    if (!['AUTO', 'MANUAL'].includes(mode)) return res.status(400).json({ ok: false, reason: 'mode tidak valid' });

    if (mode === CFG.modes.AUTO) {
        ctrlState.mode  = CFG.modes.AUTO;
        ctrlState.lampu = CFG.modes.AUTO;
        ctrlState.kipas = CFG.modes.AUTO;
        publishMqttCmd('lampu', { state: CFG.modes.AUTO });
        publishMqttCmd('kipas', { state: CFG.modes.AUTO });
    } else {
        ctrlState.mode = CFG.modes.MANUAL;
    }

    ctrlState.lastUpdateAt  = new Date().toISOString();
    ctrlState.lastUpdatedBy = clientId || req.ip;
    persistCtrl();
    broadcast('ctrl', { ctrlState: { ...ctrlState } });
    logCmd('SYSTEM', `SET_${mode}`, 'http', 'OK');
    res.json({ ok: true, ctrlState });
});

app.get('/api/cmd-history', (_req, res) => res.json(cmdHistory));

// [FIX-4] /api/debug diperkaya untuk diagnosis langsung dari browser
app.get('/api/debug', (_req, res) => res.json({
    mqtt: {
        connected:        mqttClientGlobal?.connected ?? false,
        host:             process.env.MQTT_HOST || '(tidak di-set)',
        userSet:          !!process.env.MQTT_USER,
        passSet:          !!process.env.MQTT_PASS,
        topics:           KNOWN_SUBSCRIBE_TOPICS,
        lastTopic:        lastMqttTopic,
        lastReceived:     lastMqttReceived,
        totalReceived:    totalMqttReceived,
    },
    data: {
        count:            sensorDataList.length,
        lastEntry:        sensorDataList[0] || null,
        lastDataAt:       waktuDataTerakhir,
        espOnline:        espOnline(),
        espTimeoutMs:     ESP_TIMEOUT_MS,
    },
    throttle: {
        slotTerakhir,
        slotMs:           10000,
    },
    server: {
        uptime:           process.uptime(),
        sseClients:       sseClients.size,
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

// ESP32 HTTP push (fallback tanpa MQTT)
app.post('/api/push', (req, res) => {
    try {
        const saved = prosesData(req.body);
        res.json({ ok: true, saved: saved ?? null });
    } catch (err) {
        logger.error('/api/push error:', err.message);
        res.status(500).json({ ok: false, reason: err.message });
    }
});

// Expose shared/config.js ke frontend
app.get('/shared/config.js', (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript');
    res.sendFile(path.join(__dirname, 'shared', 'config.js'));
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
    logger.info(`🚀 Server v3.1 (FIXED) berjalan di port ${PORT}`);
    logger.info(`📡 SSE endpoint:       GET  /api/events`);
    logger.info(`🎮 Control endpoint:   POST /api/ctrl`);
    logger.info(`🔧 Debug endpoint:     GET  /api/debug`);
    logger.info(`📊 Data cache:         ${sensorDataList.length} entries`);
    logger.info(`⚙️  Config endpoint:   GET  /shared/config.js`);
    if (io) logger.info(`⚡ Socket.IO aktif`);
    logger.info(`📋 MQTT Topics Subscribe:`);
    KNOWN_SUBSCRIBE_TOPICS.forEach(t => logger.info(`   → ${t}`));
    logger.info(`📋 MQTT Topics Publish:`);
    logger.info(`   ← ${MQTT.topicCmdLampu}`);
    logger.info(`   ← ${MQTT.topicCmdKipas}`);
    logger.info(`   ← ${MQTT.topicCmdMotor}`);
    if (!MQTT_HOST) logger.error('❌ MQTT_HOST tidak di-set di .env — MQTT tidak akan connect!');
});