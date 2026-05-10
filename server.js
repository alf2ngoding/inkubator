/**
 * server.js — Backend Inkubator Telur v7
 *
 * Sinkronisasi dengan Arduino inkubator_v7.ino:
 *   - Payload: suhu (DHT22), humi, lampu12, lampu3, kipas, motor,
 *              modeLampu, modeKipas, state, emergency, sensorErr,
 *              sensorFailsafe, rtcOK
 *   - TIDAK ADA: dht11, tmp36, lm35, mq2 — dihapus sesuai Arduino
 *   - Tidak ada referensi ngrok
 *
 * Environment Variables:
 *   MQTT_HOST   → host HiveMQ Cloud
 *   MQTT_USER   → username HiveMQ
 *   MQTT_PASS   → password HiveMQ
 *   MQTT_TOPIC  → topic sensor (default: inkubator/sensor)
 *   PORT        → diset otomatis oleh Railway/Render
 *
 * Alur data:
 *   ESP32 → MQTT (inkubator/sensor) → server → /api/data → Website
 *   ESP32 → HTTP POST /api/push     → server → /api/data (alternatif)
 */

const mqtt    = require('mqtt');
const express = require('express');
const cors    = require('cors');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));
app.get('/', (_req, res) => res.sendFile(__dirname + '/index.html'));

// ════════════════════════════════════════════════════════════════════
// 1. PENYIMPANAN IN-MEMORY
// ════════════════════════════════════════════════════════════════════
let sensorDataList = [];
const MAKS_DATA    = 500;

function parseNum(v) {
    const n = Number(v);
    return isNaN(n) ? 0 : n;
}

let slotTerakhir = null;

// ════════════════════════════════════════════════════════════════════
// 2. STATE START/STOP + DETEKSI ESP DISCONNECT
// ════════════════════════════════════════════════════════════════════
let waktuDataTerakhir = null;
const TIMEOUT_ESP_MS  = 8000;   // >15 detik interval sensor Arduino
let statusRunning     = true;
let stopOlehUser      = false;

function espOnline() {
    return waktuDataTerakhir !== null &&
           (Date.now() - waktuDataTerakhir) < TIMEOUT_ESP_MS;
}

setInterval(() => {
    if (statusRunning && !espOnline() && waktuDataTerakhir !== null) {
        statusRunning = false;
        stopOlehUser  = false;
        console.warn('⚠️  [Auto-STOP] ESP terputus >8 detik');
    }
}, 3000);

// ════════════════════════════════════════════════════════════════════
// 3. PROSES DATA — hanya field yang dikirim Arduino publishSensor()
//    Ref: inkubator_v7.ino baris 1036-1058
// ════════════════════════════════════════════════════════════════════
function prosesData(raw) {
    waktuDataTerakhir = Date.now();

    if (!statusRunning && !stopOlehUser) {
        console.log('🔄 [Auto-START] ESP kembali online');
        statusRunning = true;
    }

    // Throttle: 1 slot per 15 detik (sesuai INTERVAL_SENSOR_MS Arduino)
    const now  = new Date();
    const slot = Math.floor(now.getUTCSeconds() / 15) * 15;
    now.setUTCSeconds(slot, 0);
    const kunci = now.toISOString();

    if (slotTerakhir === kunci) return null;
    slotTerakhir = kunci;

    if (!statusRunning) {
        console.log('⏸️  STOP — data dibuang');
        return null;
    }

    // Field sesuai publishSensor() di Arduino v7:
    //   waktu, suhu, humi, lampu12, lampu3, kipas, motor,
    //   modeLampu, modeKipas, state, emergency, sensorErr,
    //   sensorFailsafe, rtcOK
    const payload = {
        waktu:         raw.waktu      || kunci,
        suhu:          parseNum(raw.suhu),
        humi:          parseNum(raw.humi),
        lampu12:       raw.lampu12       || 'OFF',
        lampu3:        raw.lampu3        || 'OFF',
        kipas:         raw.kipas         || 'OFF',
        motor:         raw.motor         || 'IDLE',
        modeLampu:     raw.modeLampu     || 'AUTO',
        modeKipas:     raw.modeKipas     || 'AUTO',
        state:         raw.state         || 'STARTUP',
        emergency:     raw.emergency     ?? false,
        sensorErr:     raw.sensorErr     ?? false,
        sensorFailsafe: raw.sensorFailsafe ?? false,
        rtcOK:         raw.rtcOK         ?? false,
        // Waktu server untuk filter tabel (ISO string)
        _ts:           kunci,
    };

    sensorDataList.unshift(payload);
    if (sensorDataList.length > MAKS_DATA)
        sensorDataList = sensorDataList.slice(0, MAKS_DATA);

    console.log(
        `💾 Suhu:${payload.suhu}°C Humi:${payload.humi}% ` +
        `L12:${payload.lampu12} L3:${payload.lampu3} ` +
        `Kipas:${payload.kipas} Motor:${payload.motor} ` +
        `State:${payload.state}`
    );

    return payload;
}

// ════════════════════════════════════════════════════════════════════
// 4. REST ENDPOINTS
// ════════════════════════════════════════════════════════════════════

// Status server + ESP
app.get('/api/status', (_req, res) => res.json({
    running:    statusRunning,
    espOnline:  espOnline(),
    lastDataAt: waktuDataTerakhir
}));

// START / STOP dashboard
app.post('/api/control', (req, res) => {
    const { action } = req.body;
    if (action === 'start') {
        statusRunning = true; stopOlehUser = false;
        console.log('▶️  START oleh user');
        return res.json({ ok: true, running: true });
    }
    if (action === 'stop') {
        statusRunning = false; stopOlehUser = true;
        console.log('⏹️  STOP oleh user');
        return res.json({ ok: true, running: false });
    }
    res.status(400).json({ ok: false, message: 'Action tidak dikenal.' });
});

// GET /api/data?date=YYYY-MM-DD&hour=HH  (filter opsional untuk download)
app.get('/api/data', (req, res) => {
    let data = sensorDataList;
    const { date, hour } = req.query;
    if (date) {
        data = data.filter(d => (d._ts || '').startsWith(date));
    }
    if (hour !== undefined && hour !== '') {
        const h = parseInt(hour, 10);
        data = data.filter(d => {
            const dh = new Date(d._ts || 0).getUTCHours();
            return dh === h;
        });
    }
    res.json(data);
});

// POST /api/push — ESP32 HTTP alternatif tanpa MQTT
app.post('/api/push', (req, res) => {
    try {
        const saved = prosesData(req.body);
        res.json({ ok: true, saved: saved ?? null });
    } catch (err) {
        console.error('❌ /api/push error:', err.message);
        res.status(500).json({ ok: false, reason: err.message });
    }
});

// ════════════════════════════════════════════════════════════════════
// 5. MQTT — HiveMQ Cloud (TLS) — subscribe inkubator/sensor
// ════════════════════════════════════════════════════════════════════
const MQTT_HOST  = process.env.MQTT_HOST;
const MQTT_USER  = process.env.MQTT_USER;
const MQTT_PASS  = process.env.MQTT_PASS;
const MQTT_TOPIC = process.env.MQTT_TOPIC || 'inkubator/sensor';

if (MQTT_HOST && MQTT_USER && MQTT_PASS) {
    const mqttClient = mqtt.connect(`mqtts://${MQTT_HOST}:8883`, {
        username:           MQTT_USER,
        password:           MQTT_PASS,
        rejectUnauthorized: true,
        reconnectPeriod:    5000,
    });

    mqttClient.on('connect', () => {
        console.log(`✅ MQTT terhubung ke ${MQTT_HOST}`);
        mqttClient.subscribe(MQTT_TOPIC, { qos: 0 }, err => {
            if (err) console.error('❌ Subscribe gagal:', err.message);
            else     console.log(`📡 Subscribe "${MQTT_TOPIC}" OK`);
        });
    });

    mqttClient.on('message', (_topic, message) => {
        try { prosesData(JSON.parse(message.toString())); }
        catch (err) { console.error('❌ Parse MQTT:', err.message); }
    });

    mqttClient.on('error',     err => console.error('❌ MQTT error:', err.message));
    mqttClient.on('offline',   ()  => console.warn('⚠️  MQTT offline'));
    mqttClient.on('reconnect', ()  => console.log('🔄 MQTT reconnecting...'));
} else {
    console.warn(
        '⚠️  MQTT tidak dikonfigurasi (env MQTT_HOST/USER/PASS kosong).\n' +
        '    Mode HTTP-only aktif — ESP32 POST ke /api/push.'
    );
}

// ════════════════════════════════════════════════════════════════════
// 6. START SERVER
// ════════════════════════════════════════════════════════════════════
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server berjalan di port ${PORT}`));