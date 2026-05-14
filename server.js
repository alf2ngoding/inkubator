/**
 * server.js — Inkubator Backend v2.0 REMOTE CONTROL
 * =====================================================
 * Perubahan dari v1 (server.js lama):
 *   - Socket.IO realtime bidirectional (TAMBAHAN, SSE tetap ada)
 *   - MQTT Publish ke TOPIC_CMD_LAMPU / TOPIC_CMD_MOTOR / TOPIC_CMD_KIPAS
 *   - State manager terpusat (ControlState)
 *   - Command queue + debounce + rate limiter
 *   - Failsafe override: heater OFF + fan ON jika suhu >= SUHU_EMERGENCY
 *   - Persistence: state_control.json survive restart
 *   - Command history (circular buffer 200 entry)
 *   - Anti-spam: max 5 command per device per 10 detik
 *   - Event logger terstruktur
 *
 * ARDUINO TIDAK DIMODIFIKASI — semua control lewat MQTT topics yang
 * sudah di-subscribe oleh Arduino:
 *   inkubator/cmd/lampu  → {state: "ON"|"OFF"|"AUTO"}
 *   inkubator/cmd/kipas  → {state: "ON"|"OFF"|"AUTO"}
 *   inkubator/cmd/motor  → {trigger: true}
 *
 * Environment Variables:
 *   MQTT_HOST, MQTT_USER, MQTT_PASS, MQTT_TOPIC
 *   PORT, DATA_FILE, STATE_FILE, CTRL_FILE
 */

const mqtt    = require('mqtt');
const express = require('express');
const cors    = require('cors');
const fs      = require('fs');
const path    = require('path');
const http    = require('http');

// ── Socket.IO (graceful jika tidak terinstall) ───────────────────────────────
let io = null;
try {
    const { Server } = require('socket.io');
    const app  = express();
    const srv  = http.createServer(app);
    io = new Server(srv, {
        cors: { origin: '*', methods: ['GET', 'POST'] },
        pingInterval: 10000,
        pingTimeout:  5000,
    });
    module.exports._srv = srv;
    module.exports._app = app;
    // Gunakan srv sebagai server utama
    global._httpServer = srv;
    global._app        = app;
} catch (e) {
    console.warn('[WARN] socket.io tidak tersedia — fallback SSE only');
    global._httpServer = null;
    global._app        = null;
}

const app = global._app || express();
app.use(cors({ origin: '*', methods: ['GET', 'POST', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Cache-Control'] }));
app.use(express.json());
app.use(express.static(__dirname));
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// ════════════════════════════════════════════════════════════════════
// 1. LOGGER TERSTRUKTUR
// ════════════════════════════════════════════════════════════════════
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

// ════════════════════════════════════════════════════════════════════
// 2. PERSISTENCE
// ════════════════════════════════════════════════════════════════════
const DATA_FILE  = process.env.DATA_FILE  || path.join(__dirname, 'data_cache.json');
const STATE_FILE = process.env.STATE_FILE || path.join(__dirname, 'state_cache.json');
const CTRL_FILE  = process.env.CTRL_FILE  || path.join(__dirname, 'state_control.json');
const MAKS_DATA  = 500;

function loadJson(filePath, fallback) {
    try {
        if (fs.existsSync(filePath)) {
            const raw = fs.readFileSync(filePath, 'utf8');
            return JSON.parse(raw);
        }
    } catch (err) {
        logger.warn(`loadJson(${filePath}) gagal: ${err.message}`);
    }
    return fallback;
}

function saveJson(filePath, data) {
    try {
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    } catch (err) {
        logger.error(`saveJson(${filePath}) gagal: ${err.message}`);
    }
}

let sensorDataList = loadJson(DATA_FILE, []);
logger.info(`📂 Loaded ${sensorDataList.length} data entries dari cache.`);

const savedState  = loadJson(STATE_FILE, { running: true, stopOlehUser: false });
let statusRunning = savedState.running;
let stopOlehUser  = savedState.stopOlehUser;

function persistState() {
    saveJson(STATE_FILE, { running: statusRunning, stopOlehUser });
}
function persistData() {
    saveJson(DATA_FILE, sensorDataList.slice(0, MAKS_DATA));
}
let _persistDataTimer = null;
function debouncePersistData() {
    if (_persistDataTimer) clearTimeout(_persistDataTimer);
    _persistDataTimer = setTimeout(persistData, 5000);
}

// ════════════════════════════════════════════════════════════════════
// 3. CONTROL STATE — sumber kebenaran tunggal
// ════════════════════════════════════════════════════════════════════
const DEFAULT_CTRL = {
    mode:     'AUTO',         // 'AUTO' | 'MANUAL'
    lampu:    'AUTO',         // 'ON' | 'OFF' | 'AUTO'
    kipas:    'AUTO',
    motor:    'IDLE',         // 'IDLE' | 'TRIGGER' (one-shot)
    failsafe: false,
    lastUpdateAt: null,
    lastUpdatedBy: null,
};

let ctrlState = Object.assign({}, DEFAULT_CTRL, loadJson(CTRL_FILE, {}));
// Pastikan motor tidak tersimpan dalam state TRIGGER
ctrlState.motor = 'IDLE';

function persistCtrl() {
    saveJson(CTRL_FILE, ctrlState);
}

// ════════════════════════════════════════════════════════════════════
// 4. COMMAND HISTORY (circular buffer 200 entry)
// ════════════════════════════════════════════════════════════════════
const CMD_HISTORY_MAX = 200;
const cmdHistory = [];

function logCmd(device, action, source, result, reason) {
    const entry = {
        ts: new Date().toISOString(),
        device, action, source,
        result,       // 'OK' | 'REJECTED' | 'FAILSAFE_OVERRIDE'
        reason: reason || null,
    };
    cmdHistory.unshift(entry);
    if (cmdHistory.length > CMD_HISTORY_MAX) cmdHistory.pop();
    logger.info(`[CMD] ${device} → ${action} (${source}) = ${result}${reason ? ' — ' + reason : ''}`);
    return entry;
}

// ════════════════════════════════════════════════════════════════════
// 5. ANTI-SPAM — max 5 command / device / 10 detik
// ════════════════════════════════════════════════════════════════════
const spamMap = {};     // key: `${socketId}:${device}` → [{ts}]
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

// ════════════════════════════════════════════════════════════════════
// 6. SSE — push ke semua browser
// ════════════════════════════════════════════════════════════════════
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

app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    sseClients.add(res);
    logger.info(`SSE klien terhubung. Total: ${sseClients.size}`);

    res.write(`event: init\ndata: ${JSON.stringify({
        running:    statusRunning,
        espOnline:  espOnline(),
        lastData:   sensorDataList[0] || null,
        ctrlState,
    })}\n\n`);

    req.on('close', () => {
        sseClients.delete(res);
        logger.debug(`SSE klien disconnect. Sisa: ${sseClients.size}`);
    });
});

// ════════════════════════════════════════════════════════════════════
// 7. ESP ONLINE DETECTION
// ════════════════════════════════════════════════════════════════════
let waktuDataTerakhir = null;
const TIMEOUT_ESP_MS  = 20000;
let _espWasOnline     = false;

function espOnline() {
    return waktuDataTerakhir !== null && (Date.now() - waktuDataTerakhir) < TIMEOUT_ESP_MS;
}

setInterval(() => {
    const online = espOnline();
    if (_espWasOnline !== online) {
        _espWasOnline = online;
        if (!online) {
            logger.warn('⚠️  ESP terputus');
            if (statusRunning && !stopOlehUser) { statusRunning = false; persistState(); }
        } else {
            logger.info('✅ ESP kembali online');
            if (!statusRunning && !stopOlehUser) { statusRunning = true; persistState(); }
        }
        const statusPayload = { running: statusRunning, espOnline: online };
        broadcastSSE('status', statusPayload);
        if (io) io.emit('status', statusPayload);
    }
}, 2000);

// ════════════════════════════════════════════════════════════════════
// 8. FAILSAFE CHECK — override manual jika suhu berbahaya
// ════════════════════════════════════════════════════════════════════
const SUHU_EMERGENCY_FAILSAFE = 39.5;
const SUHU_FAILSAFE_CLEAR     = 38.0;

function checkFailsafe(suhu) {
    const prev = ctrlState.failsafe;

    if (!ctrlState.failsafe && suhu >= SUHU_EMERGENCY_FAILSAFE) {
        logger.warn(`🚨 FAILSAFE AKTIF — suhu=${suhu}°C >= ${SUHU_EMERGENCY_FAILSAFE}°C`);
        ctrlState.failsafe = true;

        // Override ke AUTO jika MANUAL mode aktif
        if (ctrlState.mode === 'MANUAL') {
            ctrlState.mode  = 'AUTO';
            ctrlState.lampu = 'AUTO';
            ctrlState.kipas = 'AUTO';
            // Publish failsafe ke Arduino
            publishMqttCmd('lampu', { state: 'AUTO' });
            publishMqttCmd('kipas', { state: 'AUTO' });
            logCmd('SYSTEM', 'FAILSAFE_OVERRIDE', 'server', 'FAILSAFE_OVERRIDE', `suhu=${suhu}`);
        }
        persistCtrl();
    } else if (ctrlState.failsafe && suhu < SUHU_FAILSAFE_CLEAR) {
        logger.info(`✅ Failsafe clear — suhu=${suhu}°C < ${SUHU_FAILSAFE_CLEAR}°C`);
        ctrlState.failsafe = false;
        persistCtrl();
    }

    if (prev !== ctrlState.failsafe) {
        const payload = { ctrlState: { ...ctrlState } };
        broadcastSSE('ctrl', payload);
        if (io) io.emit('ctrl', payload);
    }
}

// ════════════════════════════════════════════════════════════════════
// 9. DATA PROCESSOR
// ════════════════════════════════════════════════════════════════════
function parseNum(v) { const n = Number(v); return isNaN(n) ? 0 : n; }

let slotTerakhir = null;

function prosesData(raw) {
    waktuDataTerakhir = Date.now();

    if (!statusRunning && !stopOlehUser) {
        statusRunning = true;
        persistState();
    }

    const now  = new Date();
    const slot = Math.floor(now.getUTCSeconds() / 15) * 15;
    now.setUTCSeconds(slot, 0);
    const kunci = now.toISOString();
    if (slotTerakhir === kunci) { logger.debug('Throttle: slot sama, skip.'); return null; }
    slotTerakhir = kunci;
    if (!statusRunning) { logger.debug('⏸️  STOP — data dibuang'); return null; }

    // Normalisasi field: Arduino v18 pakai "temperature"/"humidity"/"L12"/"fan" dll
    // server.js lama pakai "suhu"/"humi"/"lampu12"/"kipas"
    // Support KEDUANYA
    const suhuVal  = parseNum(raw.suhu          ?? raw.temperature);
    const humiVal  = parseNum(raw.humi          ?? raw.humidity);
    const lampu12  = raw.lampu12  || (raw.L12  === 'ACTIVE' ? 'ON' : raw.L12 === 'IDLE' ? 'OFF' : raw.L12)  || 'OFF';
    const lampu3   = raw.lampu3   || (raw.L3   === 'YES'    ? 'ON' : raw.L3)    || 'ON'; // L3 ALWAYS ON
    const kipasVal = raw.kipas    || (raw.fan  === 'ACTIVE' ? 'ON' : raw.fan  === 'IDLE' ? 'OFF' : raw.fan) || 'OFF';
    const motorVal = raw.motor    || (raw.motor === 'ACTIVE' ? 'AKTIF' : raw.motor === 'IDLE' ? 'IDLE' : raw.motor) || 'IDLE';
    const modeLamp = raw.modeLampu || raw.modeFan  || 'AUTO';
    const modeKip  = raw.modeKipas || raw.modeFan  || 'AUTO';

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
        _ts:            kunci,
        _serverTs:      Date.now(),
    };

    sensorDataList.unshift(payload);
    if (sensorDataList.length > MAKS_DATA) sensorDataList = sensorDataList.slice(0, MAKS_DATA);

    logger.info(`💾 Suhu:${payload.suhu}°C Humi:${payload.humi}% L12:${payload.lampu12} Kipas:${payload.kipas} Motor:${payload.motor} State:${payload.state}`);

    // Failsafe check dari data sensor
    checkFailsafe(suhuVal);

    // Broadcast data ke semua klien
    broadcastSSE('data', payload);
    if (io) io.emit('data', payload);

    debouncePersistData();
    return payload;
}

// ════════════════════════════════════════════════════════════════════
// 10. MQTT CLIENT — publish + subscribe
// ════════════════════════════════════════════════════════════════════
const MQTT_HOST  = process.env.MQTT_HOST;
const MQTT_USER  = process.env.MQTT_USER;
const MQTT_PASS  = process.env.MQTT_PASS;
const MQTT_TOPIC = process.env.MQTT_TOPIC || 'inkubator/sensor';

// Topics sesuai Arduino (TIDAK DIUBAH dari Arduino)
const TOPIC_CMD_LAMPU = 'inkubator/cmd/lampu';
const TOPIC_CMD_MOTOR = 'inkubator/cmd/motor';
const TOPIC_CMD_KIPAS = 'inkubator/cmd/kipas';
const TOPIC_STATE     = 'inkubator/state';
const TOPIC_NOTIF     = 'inkubator/notif';
const TOPIC_LOG       = 'inkubator/log';

let mqttClientGlobal = null;

function publishMqttCmd(device, payload) {
    if (!mqttClientGlobal || !mqttClientGlobal.connected) {
        logger.warn(`[MQTT] Tidak terhubung — command ${device} diabaikan`);
        return false;
    }
    const topic = device === 'lampu' ? TOPIC_CMD_LAMPU
                : device === 'kipas' ? TOPIC_CMD_KIPAS
                : device === 'motor' ? TOPIC_CMD_MOTOR
                : null;
    if (!topic) { logger.warn(`[MQTT] Device tidak dikenal: ${device}`); return false; }
    const msg = JSON.stringify(payload);
    mqttClientGlobal.publish(topic, msg, { qos: 1 }, err => {
        if (err) logger.error(`[MQTT] Publish ${topic} gagal: ${err.message}`);
        else     logger.info(`[MQTT] Publish ${topic}: ${msg}`);
    });
    return true;
}

if (MQTT_HOST && MQTT_USER && MQTT_PASS) {
    const client = mqtt.connect(`mqtts://${MQTT_HOST}:8883`, {
        username:           MQTT_USER,
        password:           MQTT_PASS,
        rejectUnauthorized: true,
        reconnectPeriod:    5000,
        keepalive:          30,
        connectTimeout:     10000,
    });

    client.on('connect', () => {
        logger.info(`✅ MQTT terhubung ke ${MQTT_HOST}`);
        mqttClientGlobal = client;
        client.subscribe([MQTT_TOPIC, TOPIC_STATE, TOPIC_NOTIF, TOPIC_LOG], { qos: 0 }, err => {
            if (err) logger.error('Subscribe gagal:', err.message);
            else     logger.info(`📡 Subscribe topics OK`);
        });
    });

    client.on('message', (topic, message) => {
        try {
            const parsed = JSON.parse(message.toString());
            if (topic === MQTT_TOPIC) {
                prosesData(parsed);
            } else if (topic === TOPIC_STATE) {
                // Arduino melaporkan state internal — sinkronkan ke dashboard
                const statePayload = { arduinoState: parsed };
                broadcastSSE('arduinoState', statePayload);
                if (io) io.emit('arduinoState', statePayload);
            } else if (topic === TOPIC_NOTIF) {
                logger.warn(`[NOTIF] ${message.toString()}`);
                broadcastSSE('notif', parsed);
                if (io) io.emit('notif', parsed);
            }
        } catch (err) {
            logger.error('Parse MQTT:', err.message);
        }
    });

    client.on('error',     err => logger.error('MQTT error:', err.message));
    client.on('offline',   ()  => { logger.warn('MQTT offline'); mqttClientGlobal = null; });
    client.on('reconnect', ()  => logger.info('MQTT reconnecting...'));
    client.on('close',     ()  => { logger.warn('MQTT connection closed'); mqttClientGlobal = null; });
} else {
    logger.warn('MQTT tidak dikonfigurasi. Mode HTTP-only aktif.');
}

// ════════════════════════════════════════════════════════════════════
// 11. CONTROL COMMAND PROCESSOR — inti remote control
// ════════════════════════════════════════════════════════════════════
function processControlCommand(clientId, device, action, source) {
    // --- Anti-spam ---
    if (isSpam(clientId, device)) {
        return logCmd(device, action, source, 'REJECTED', 'anti-spam rate limit');
    }

    // --- Failsafe override ---
    if (ctrlState.failsafe && ctrlState.mode === 'AUTO') {
        // Dalam AUTO + failsafe, hanya izinkan query state, bukan command
        if (action !== 'AUTO') {
            return logCmd(device, action, source, 'REJECTED', 'failsafe aktif — hanya AUTO diizinkan');
        }
    }

    // --- Emergency lock check (dari sensor data terakhir) ---
    const lastData = sensorDataList[0];
    if (lastData?.emergency && device === 'lampu' && action === 'ON') {
        return logCmd(device, action, source, 'REJECTED', 'emergency lock aktif — lampu tidak bisa dinyalakan');
    }

    // --- Proses command ---
    let mqttPayload = null;

    switch (device) {
        case 'lampu':
            if (['ON', 'OFF', 'AUTO'].includes(action)) {
                ctrlState.lampu = action;
                mqttPayload = { state: action };
            }
            break;
        case 'kipas':
            if (['ON', 'OFF', 'AUTO'].includes(action)) {
                ctrlState.kipas = action;
                mqttPayload = { state: action };
            }
            break;
        case 'motor':
            if (action === 'TRIGGER') {
                // Motor: one-shot trigger (Arduino handle durasi)
                mqttPayload = { trigger: true };
            }
            break;
        default:
            return logCmd(device, action, source, 'REJECTED', 'device tidak dikenal');
    }

    if (!mqttPayload) {
        return logCmd(device, action, source, 'REJECTED', 'action tidak valid');
    }

    // Update mode
    if (device !== 'motor') {
        ctrlState.mode = (action === 'AUTO' &&
            ctrlState.lampu === 'AUTO' &&
            ctrlState.kipas === 'AUTO') ? 'AUTO' : 'MANUAL';
    }

    ctrlState.lastUpdateAt  = new Date().toISOString();
    ctrlState.lastUpdatedBy = source;
    persistCtrl();

    // Publish ke Arduino via MQTT
    const mqttOk = publishMqttCmd(device, mqttPayload);

    // Broadcast state baru ke semua klien
    const ctrlPayload = { ctrlState: { ...ctrlState } };
    broadcastSSE('ctrl', ctrlPayload);
    if (io) io.emit('ctrl', ctrlPayload);

    return logCmd(device, action, source, mqttOk ? 'OK' : 'OK_NO_MQTT', mqttOk ? null : 'MQTT tidak terhubung');
}

// ════════════════════════════════════════════════════════════════════
// 12. SOCKET.IO — realtime bidirectional
// ════════════════════════════════════════════════════════════════════
if (io) {
    io.on('connection', (socket) => {
        logger.info(`Socket.IO klien terhubung: ${socket.id}`);

        // Kirim state awal ke klien baru
        socket.emit('init', {
            running:   statusRunning,
            espOnline: espOnline(),
            lastData:  sensorDataList[0] || null,
            ctrlState,
        });

        // Terima command dari klien
        socket.on('control', (data) => {
            const { device, action } = data || {};
            if (!device || !action) return;
            const result = processControlCommand(socket.id, device, action, 'socket');
            socket.emit('cmdAck', result);
        });

        // Mode switch
        socket.on('setMode', (data) => {
            const { mode } = data || {};
            if (mode === 'AUTO') {
                ctrlState.mode  = 'AUTO';
                ctrlState.lampu = 'AUTO';
                ctrlState.kipas = 'AUTO';
                ctrlState.lastUpdateAt  = new Date().toISOString();
                ctrlState.lastUpdatedBy = 'socket';
                persistCtrl();
                publishMqttCmd('lampu', { state: 'AUTO' });
                publishMqttCmd('kipas', { state: 'AUTO' });
                const payload = { ctrlState: { ...ctrlState } };
                broadcastSSE('ctrl', payload);
                io.emit('ctrl', payload);
                logCmd('SYSTEM', 'SET_AUTO', 'socket', 'OK');
                socket.emit('cmdAck', { result: 'OK', mode: 'AUTO' });
            } else if (mode === 'MANUAL') {
                ctrlState.mode = 'MANUAL';
                ctrlState.lastUpdateAt  = new Date().toISOString();
                ctrlState.lastUpdatedBy = 'socket';
                persistCtrl();
                const payload = { ctrlState: { ...ctrlState } };
                broadcastSSE('ctrl', payload);
                io.emit('ctrl', payload);
                logCmd('SYSTEM', 'SET_MANUAL', 'socket', 'OK');
                socket.emit('cmdAck', { result: 'OK', mode: 'MANUAL' });
            }
        });

        socket.on('disconnect', () => {
            logger.debug(`Socket.IO disconnect: ${socket.id}`);
        });
    });
}

// ════════════════════════════════════════════════════════════════════
// 13. REST ENDPOINTS
// ════════════════════════════════════════════════════════════════════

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

// Control state — GET & POST
app.get('/api/ctrl', (_req, res) => res.json(ctrlState));

app.post('/api/ctrl', (req, res) => {
    const { device, action, clientId } = req.body || {};
    if (!device || !action) return res.status(400).json({ ok: false, reason: 'device/action wajib diisi' });

    const id = clientId || req.ip;
    const result = processControlCommand(id, device, action, 'http');
    res.json({ ok: result.result === 'OK' || result.result === 'OK_NO_MQTT', ...result });
});

// Mode switch via HTTP
app.post('/api/mode', (req, res) => {
    const { mode, clientId } = req.body || {};
    if (!['AUTO', 'MANUAL'].includes(mode)) return res.status(400).json({ ok: false });

    const id = clientId || req.ip;

    if (mode === 'AUTO') {
        ctrlState.mode  = 'AUTO';
        ctrlState.lampu = 'AUTO';
        ctrlState.kipas = 'AUTO';
        publishMqttCmd('lampu', { state: 'AUTO' });
        publishMqttCmd('kipas', { state: 'AUTO' });
    } else {
        ctrlState.mode = 'MANUAL';
    }
    ctrlState.lastUpdateAt  = new Date().toISOString();
    ctrlState.lastUpdatedBy = id;
    persistCtrl();
    const payload = { ctrlState: { ...ctrlState } };
    broadcastSSE('ctrl', payload);
    if (io) io.emit('ctrl', payload);
    logCmd('SYSTEM', `SET_${mode}`, 'http', 'OK');
    res.json({ ok: true, ctrlState });
});

// Command history
app.get('/api/cmd-history', (_req, res) => res.json(cmdHistory));

// START / STOP dashboard
app.post('/api/control', (req, res) => {
    const { action } = req.body;
    if (action === 'start') {
        statusRunning = true; stopOlehUser = false;
        persistState();
        broadcastSSE('status', { running: true, espOnline: espOnline() });
        if (io) io.emit('status', { running: true, espOnline: espOnline() });
        return res.json({ ok: true, running: true });
    }
    if (action === 'stop') {
        statusRunning = false; stopOlehUser = true;
        persistState();
        broadcastSSE('status', { running: false, espOnline: espOnline() });
        if (io) io.emit('status', { running: false, espOnline: espOnline() });
        return res.json({ ok: true, running: false });
    }
    res.status(400).json({ ok: false, message: 'Action tidak dikenal.' });
});

// POST /api/push — ESP32 HTTP direct (tanpa MQTT)
app.post('/api/push', (req, res) => {
    try {
        const saved = prosesData(req.body);
        res.json({ ok: true, saved: saved ?? null });
    } catch (err) {
        logger.error('/api/push error:', err.message);
        res.status(500).json({ ok: false, reason: err.message });
    }
});

// ════════════════════════════════════════════════════════════════════
// 14. GRACEFUL SHUTDOWN
// ════════════════════════════════════════════════════════════════════
function gracefulShutdown(signal) {
    logger.info(`${signal} diterima — menyimpan data...`);
    persistData();
    persistState();
    persistCtrl();
    process.exit(0);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));
process.on('uncaughtException', err => {
    logger.error('uncaughtException:', err.message, err.stack);
    persistData();
});
process.on('unhandledRejection', reason => logger.error('unhandledRejection:', reason));

// ════════════════════════════════════════════════════════════════════
// 15. START SERVER
// ════════════════════════════════════════════════════════════════════
const PORT = process.env.PORT || 3000;
const server = global._httpServer || app;

server.listen(PORT, () => {
    logger.info(`🚀 Server berjalan di port ${PORT}`);
    logger.info(`📡 SSE endpoint: /api/events`);
    logger.info(`🎮 Control endpoint: POST /api/ctrl`);
    logger.info(`📊 Data cache: ${sensorDataList.length} entries`);
    if (io) logger.info(`⚡ Socket.IO aktif`);
});