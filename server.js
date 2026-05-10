/**
 * server.js — Backend Inkubator Telur v6 (Railway Edition)
 *
 * Perbedaan dari versi lokal:
 *   - MQTT broker: HiveMQ Cloud (TLS 8883) bukan localhost:1883
 *   - Port diambil dari env PORT (Railway set otomatis)
 *   - Endpoint tambahan: POST /api/push — ESP32 bisa kirim data via HTTP langsung
 *   - Semua credential via Environment Variables Railway (tidak hardcode)
 *
 * Environment Variables yang harus diset di Railway Dashboard → Variables:
 *   MQTT_HOST   → host HiveMQ Cloud, contoh: xxxx.s1.eu.hivemq.cloud
 *   MQTT_USER   → username HiveMQ
 *   MQTT_PASS   → password HiveMQ
 *   MQTT_TOPIC  → topic ESP32 (default: inkubator/sensor)
 *   PORT        → diset OTOMATIS oleh Railway, jangan diisi manual
 *
 * Alur data:
 *   ESP32 → MQTT HiveMQ Cloud → Railway (MQTT subscriber) → /api/data → Website
 *   ESP32 → HTTP POST /api/push → Railway → /api/data → Website (alternatif)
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
const MAKS_DATA    = 100;

function parseNum(v) {
    const n = Number(v);
    return isNaN(n) ? 0 : n;
}

let slotTerakhir = null;

// ════════════════════════════════════════════════════════════════════
// 2. STATE START/STOP + DETEKSI ESP DISCONNECT
// ════════════════════════════════════════════════════════════════════
let waktuDataTerakhir = null;
const TIMEOUT_ESP_MS  = 8000;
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
// 3. PROSES DATA (dipakai oleh MQTT dan HTTP POST)
// ════════════════════════════════════════════════════════════════════
function prosesData(raw) {
    waktuDataTerakhir = Date.now();

    if (!statusRunning && !stopOlehUser) {
        console.log('🔄 [Auto-START] ESP kembali online');
        statusRunning = true;
    }

    // Throttle: 1 slot per 5 detik
    const now       = new Date();
    const slot      = Math.floor(now.getUTCSeconds() / 5) * 5;
    now.setUTCSeconds(slot, 0);
    const kunci = now.toISOString();

    if (slotTerakhir === kunci) return null;
    slotTerakhir = kunci;

    if (!statusRunning) {
        console.log('⏸️  STOP — data dibuang');
        return null;
    }

    const payload = {
        dht11:    parseNum(raw.dht11    ?? raw.suhu        ?? raw.temperature),
        tmp36:    parseNum(raw.lm35     ?? raw.tmp36),
        mq2:      parseNum(raw.mq2),
        humidity: parseNum(raw.humidity ?? raw.humi        ?? raw.hum ?? raw.kelembapan),
        waktu:    kunci,
        lampu12:   raw.lampu12   ?? 'OFF',
        lampu3:    raw.lampu3    ?? 'OFF',
        kipas:     raw.kipas     ?? 'OFF',
        motor:     raw.motor     ?? 'IDLE',
        modeLampu: raw.modeLampu ?? 'AUTO',
        modeKipas: raw.modeKipas ?? 'AUTO',
        state:     raw.state     ?? '',
        emergency: raw.emergency ?? false,
        sensorErr: raw.sensorErr ?? false,
    };

    sensorDataList.unshift(payload);
    if (sensorDataList.length > MAKS_DATA)
        sensorDataList = sensorDataList.slice(0, MAKS_DATA);

    console.log(
        `💾 DHT:${payload.dht11} HUM:${payload.humidity}% ` +
        `TMP36:${payload.tmp36} MQ2:${payload.mq2} State:${payload.state}`
    );

    return payload;
}

// ════════════════════════════════════════════════════════════════════
// 4. REST ENDPOINTS (sama persis dengan versi lokal)
// ════════════════════════════════════════════════════════════════════

app.get('/api/status', (_req, res) => res.json({
    running:    statusRunning,
    espOnline:  espOnline(),
    lastDataAt: waktuDataTerakhir
}));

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

app.get('/api/data', (_req, res) => res.json(sensorDataList));

/**
 * POST /api/push
 * Endpoint alternatif: ESP32 kirim data langsung via HTTP POST
 * (tanpa MQTT). Gunakan ini jika ESP32 tidak bisa pakai HiveMQ.
 *
 * Body JSON:
 *   { dht11, tmp36, mq2, humidity, lampu12, lampu3, kipas, motor,
 *     modeLampu, modeKipas, state, emergency, sensorErr }
 */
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
// 5. MQTT — HiveMQ Cloud (TLS)
//    Aktif hanya jika env MQTT_HOST, MQTT_USER, MQTT_PASS tersedia.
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