const mqtt    = require('mqtt');
const express = require('express');
const cors    = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

app.use(express.static(__dirname));
app.get('/', (req, res) => {
    res.sendFile(__dirname + '/index.html');
});

// ════════════════════════════════════════════════════════════════════
// 1. PENYIMPANAN IN-MEMORY
// ════════════════════════════════════════════════════════════════════
let sensorDataList = [];
const MAKS_DATA    = 100; // dinaikkan ke 100 sesuai kebutuhan tabel

function parseToNumber(value) {
    const num = Number(value);
    return isNaN(num) ? 0 : num;
}

let slotTerakhirDiproses = null;

// ════════════════════════════════════════════════════════════════════
// 2. STATE START/STOP + DETEKSI ESP DISCONNECT
// ════════════════════════════════════════════════════════════════════

let waktuDataTerakhirDiterima = null;
const TIMEOUT_ESP_MS = 8000;
let statusRunning    = true;

// stopOlehUser: STOP manual → tidak auto-START saat ESP kirim data
let stopOlehUser = false;
let waktuStartTerakhir = Date.now();

function espOnline() {
    if (!waktuDataTerakhirDiterima) return false;
    return (Date.now() - waktuDataTerakhirDiterima) < TIMEOUT_ESP_MS;
}

// Auto-STOP saat ESP disconnect
setInterval(() => {
    if (statusRunning && !espOnline() && waktuDataTerakhirDiterima !== null) {
        statusRunning = false;
        stopOlehUser  = false;
        console.warn('⚠️  [Auto-STOP] ESP terputus >8 detik → sistem di-STOP otomatis');
    }
}, 3000);

// ════════════════════════════════════════════════════════════════════
// 3. ENDPOINTS
// ════════════════════════════════════════════════════════════════════

app.get('/api/status', (req, res) => {
    res.json({
        running:    statusRunning,
        espOnline:  espOnline(),
        lastDataAt: waktuDataTerakhirDiterima
    });
});

app.post('/api/control', (req, res) => {
    const { action } = req.body;

    if (action === 'start') {
        statusRunning      = true;
        stopOlehUser       = false;
        waktuStartTerakhir = Date.now();
        console.log('▶️  Dashboard di-START oleh user');
        res.json({ ok: true, running: true });

    } else if (action === 'stop') {
        statusRunning = false;
        stopOlehUser  = true;
        console.log('⏹️  Dashboard di-STOP oleh user');
        res.json({ ok: true, running: false });

    } else {
        res.status(400).json({ ok: false, message: 'Action tidak dikenal. Gunakan "start" atau "stop".' });
    }
});

app.get('/api/data', (req, res) => {
    try {
        res.json(sensorDataList);
    } catch (error) {
        res.status(500).json({ message: 'Server Error' });
    }
});

// ════════════════════════════════════════════════════════════════════
// 4. MQTT
// ════════════════════════════════════════════════════════════════════
const client = mqtt.connect('mqtt://localhost:1883');

client.on('connect', () => {
    console.log('✅ Terhubung ke MQTT Broker');
    client.subscribe('sensor/data', { qos: 0 }, (err) => {
        if (err) console.error('❌ Gagal subscribe:', err.message);
        else     console.log('📡 Subscribe sensor/data OK');
    });
});

client.on('message', (topic, message) => {
    try {
        waktuDataTerakhirDiterima = Date.now();

        // Auto-START jika berhenti karena ESP disconnect (bukan oleh user)
        if (!statusRunning && !stopOlehUser) {
            console.log('🔄 [Auto-START] ESP kembali online');
            statusRunning      = true;
            waktuStartTerakhir = Date.now();
        }

        const dataJson = JSON.parse(message.toString());

        // Throttle: 1 data per 5 detik (slot 5 detik)
        const sekarang  = new Date();
        const detikSlot = Math.floor(sekarang.getUTCSeconds() / 5) * 5;
        sekarang.setUTCSeconds(detikSlot);
        sekarang.setUTCMilliseconds(0);
        const kunciSlot = sekarang.toISOString();

        if (slotTerakhirDiproses === kunciSlot) return;
        slotTerakhirDiproses = kunciSlot;

        // Ambil semua field yang dikirim Arduino inkubator
        const payload = {
            dht11:    parseToNumber(dataJson.dht11),
            tmp36:    parseToNumber(dataJson.lm35 ?? dataJson.tmp36),
            mq2:      parseToNumber(dataJson.mq2),
            humidity: parseToNumber(dataJson.humidity ?? dataJson.hum ?? dataJson.kelembapan),
            waktu:    sekarang.toISOString(),

            // Field tambahan dari Arduino inkubator v6
            lampu12:   dataJson.lampu12   ?? 'OFF',
            lampu3:    dataJson.lampu3    ?? 'OFF',
            kipas:     dataJson.kipas     ?? 'OFF',
            motor:     dataJson.motor     ?? 'IDLE',
            modeLampu: dataJson.modeLampu ?? 'AUTO',
            modeKipas: dataJson.modeKipas ?? 'AUTO',
            state:     dataJson.state     ?? '',
            emergency: dataJson.emergency ?? false,
            sensorErr: dataJson.sensorErr ?? false,
        };

        if (!statusRunning) {
            console.log('⏸️  STOP aktif — data dibuang');
            return;
        }

        sensorDataList.unshift(payload);
        if (sensorDataList.length > MAKS_DATA) {
            sensorDataList = sensorDataList.slice(0, MAKS_DATA);
        }

        console.log(`💾 DATA → DHT:${payload.dht11} | HUM:${payload.humidity}% | TMP36:${payload.tmp36} | MQ2:${payload.mq2} | State:${payload.state}`);

    } catch (error) {
        console.error('❌ Gagal proses data:', error.message);
    }
});

app.listen(3000, () => console.log('🚀 API berjalan di http://localhost:3000'));
