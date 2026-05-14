/**
 * script.js — Main controller
 *
 * Sinkronisasi dengan inkubator_v7.ino:
 *   Field publishSensor() setiap 15 detik:
 *     waktu, suhu, humi, lampu12, lampu3, kipas, motor,
 *     modeLampu, modeKipas, state, emergency, sensorErr,
 *     sensorFailsafe, rtcOK
 *
 * Motor: "AKTIF" / "IDLE"
 * Mode:  "AUTO" / "MANUAL"
 * State: SENSOR_FAILSAFE | EMERGENCY | SENSOR_ERR | STARTUP |
 *        MANUAL | COOLING | STABLE | HEATING_MILD | HEATING_STRONG
 *
 * Struktur identik dengan script-1.js:
 *   - Polling interval sama
 *   - Race-condition guard (_toggleBusy, fetchStatus skip saat toggle)
 *   - Chart push tiap 1 detik
 *   - Data fetch tiap 2 detik
 *   - Tabel render hanya jika dashboard running
 */

let dataSuhuTerakhir = { dht: null };   // v7: hanya satu sensor suhu (DHT11)
let waktuDataTerakhirGrafik = "";
let waktuTerimaDataBaru = 0;
let pertamaKaliLoad = true;

let waktuDataValidTerakhir = 0;
// INTERVAL_SENSOR_MS Arduino = 15000ms. Toleransi 20 detik (1 miss interval).
const TIMEOUT_ESP_MS = 20000;

let fifoTabel = [];
const MAKS_DATA_TABEL = 100;

let waktuDataTabelTerakhir = "";

const API_ENDPOINT = '/api/data';

// ─── CATATAN STATE ───────────────────────────────────────────────────────────
// window.dashboardRunning → diinisialisasi di index.html <head> (false)
// window.espSedangOnline  → diinisialisasi di index.html <head> (false)
// window._toggleBusy      → diinisialisasi di index.html <head> (false)
// ─────────────────────────────────────────────────────────────────────────────

async function fetchData() {
    try {
        const response = await fetch(window.getApiUrl(API_ENDPOINT) + '?t=' + Date.now());

        if (!response.ok) {
            console.warn(`[fetchData] HTTP ${response.status} dari server, skip update.`);
            return null;
        }

        const data = await response.json();

        window.lastSensorData     = data;
        window.lastSensorDataTime = Date.now();

        return data;
    } catch (error) {
        console.error("Gagal fetch data:", error);
        return null;
    }
}

// ─── FETCH STATUS BACKEND ────────────────────────────────────────────────────
// FIX RACE CONDITION: jika _toggleBusy=true, skip update window.dashboardRunning
// ─────────────────────────────────────────────────────────────────────────────
async function fetchStatus() {
    try {
        const response = await fetch(window.getApiUrl('/api/status') + '?t=' + Date.now());
        if (!response.ok) return;

        const status = await response.json();

        if (!window._toggleBusy) {
            window.dashboardRunning = status.running;
        }

        window.espSedangOnline = status.espOnline;

        if (!status.espOnline) {
            console.warn('⚠️  ESP terputus — status dari backend: espOnline=false');
        }

        if (typeof window.updateTampilanUI === 'function') {
            window.updateTampilanUI();
        }

    } catch (err) {
        if (!window._toggleBusy) {
            window.espSedangOnline  = false;
            window.dashboardRunning = false;
        }
        if (typeof window.updateTampilanUI === 'function') {
            window.updateTampilanUI();
        }
        console.warn('[fetchStatus] Backend tidak merespons:', err.message);
    }
}

// ─── UPDATE BUBBLE ────────────────────────────────────────────────────────────
// v7: field suhu & humi dari DHT11 (bukan dht11/tmp36/mq2)
// ─────────────────────────────────────────────────────────────────────────────
function updateBubble(data) {
    if (!data || data.length === 0) {
        setBubbleOffline();
        return;
    }

    const item = data[0];
    // v7 field: suhu, humi
    const suhu = Number(item.suhu || 0);
    const humi = Number(item.humi || 0);

    if (item.waktu !== waktuDataTerakhirGrafik) {
        waktuDataValidTerakhir  = Date.now();
        waktuDataTerakhirGrafik = item.waktu;

        pertamaKaliLoad      = false;
        dataSuhuTerakhir.dht = suhu.toFixed(2);
        waktuTerimaDataBaru  = Date.now();
        _grafikSudahPushNull = false;
    }

    const espAktif = (Date.now() - waktuDataValidTerakhir) < TIMEOUT_ESP_MS;

    if (espAktif && waktuDataValidTerakhir > 0) {
        const dhtElem = document.getElementById('bubble-dht');
        const humElem = document.getElementById('bubble-hum');
        if (dhtElem) dhtElem.textContent = suhu.toFixed(2);
        if (humElem) humElem.textContent = humi.toFixed(1);
    } else {
        setBubbleOffline();
    }

    // Update aktuator & state setiap kali ada data baru
    updateAktuatorUI(item);
}

function setBubbleOffline() {
    const dhtElem = document.getElementById('bubble-dht');
    const humElem = document.getElementById('bubble-hum');
    if (dhtElem) dhtElem.textContent = '--.-';
    if (humElem) humElem.textContent = '--.-';
}

// ─── UPDATE AKTUATOR, STATE, FLAGS ───────────────────────────────────────────
// Semua field sesuai publishSensor() Arduino v7
// ─────────────────────────────────────────────────────────────────────────────
function updateAktuatorUI(d) {
    if (!d) return;

    // lampu12: "ON" / "OFF"
    setAktBadge('akt-lampu12', d.lampu12);
    // lampu3: "ON" / "OFF"
    setAktBadge('akt-lampu3', d.lampu3);
    // kipas: "ON" / "OFF"
    setAktBadge('akt-kipas', d.kipas);

    // motor: "AKTIF" / "IDLE"
    const motorEl = document.getElementById('akt-motor');
    if (motorEl) {
        const isAktif = (d.motor === 'AKTIF');
        motorEl.textContent = d.motor || '--';
        motorEl.className = 'akt-badge ' + (isAktif ? 'aktif' : 'off');
    }

    // modeLampu: "AUTO" / "MANUAL"
    setModeBadge('akt-mode-lampu', d.modeLampu);
    // modeKipas: "AUTO" / "MANUAL"
    setModeBadge('akt-mode-kipas', d.modeKipas);

    // State — sesuai getStateStr() di kodinganoriginal.ino:
    // Priority: SENSOR_FAILSAFE > EMERGENCY > SENSOR_ERR > STARTUP > MANUAL >
    //           COOLING (suhu>=38.5) > STABLE (suhu>=38.1) >
    //           HEATING_MILD (suhu>=37.3) > HEATING_STRONG
    const stateEl = document.getElementById('akt-state');
    if (stateEl) {
        const stateVal = d.state || '--';
        stateEl.textContent = stateVal;
        const stateColors = {
            'SENSOR_FAILSAFE': '#ef4444',   // [v7-11] failsafe aktif
            'EMERGENCY':       '#ef4444',   // suhu >= 40°C
            'SENSOR_ERR':      '#eab308',   // DHT11 error 3x berturut
            'STARTUP':         '#8a9099',   // sensor belum stabil saat boot
            'MANUAL':          '#3b82f6',   // override MQTT aktif (timeout 30 menit)
            'COOLING':         '#14b8a6',   // suhu >= 38.5°C
            'STABLE':          '#22c55e',   // suhu >= 38.1°C
            'HEATING_MILD':    '#f97316',   // suhu >= 37.3°C
            'HEATING_STRONG':  '#f97316',   // suhu < 37.3°C (semua lampu nyala)
        };
        const c = stateColors[stateVal] || '#8a9099';
        stateEl.style.color      = c;
        stateEl.style.border     = `1px solid ${c}33`;
        stateEl.style.background = `${c}10`;
    }

    // emergency: bool — Arduino emergencyLock (suhu >= 40°C)
    setFlag('flag-emergency',  d.emergency);
    // sensorErr: bool — Arduino sensorError (DHT11 fail 3x berturut)
    setFlag('flag-sensor-err', d.sensorErr);
    // sensorFailsafe: bool — Arduino sensorFailsafeAktif [v7-11]
    setFlag('flag-failsafe',   d.sensorFailsafe);
    // rtcOK: bool — Arduino rtcSynced, TRUE = NTP berhasil (BAGUS → hijau)
    setFlagRtc('flag-rtc',     d.rtcOK);
}

function setAktBadge(id, val) {
    const el = document.getElementById(id);
    if (!el) return;
    const isOn = (val === 'ON');
    el.textContent = val || '--';
    el.className = 'akt-badge ' + (isOn ? 'on' : 'off');
}

function setModeBadge(id, val) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = val || '--';
    // Arduino: modeLampu/modeKipas dikirim "AUTO" atau "MANUAL"
    // (MODE_AUTO → "AUTO", MODE_MANUAL_ON/OFF → "MANUAL")
    el.className = 'akt-badge mode ' + (val === 'MANUAL' ? 'manual' : '');
}

function setFlag(id, active) {
    const el = document.getElementById(id);
    if (!el) return;
    // Flags: emergency/sensorErr/failsafe → merah kalau ON (kondisi bahaya)
    el.className = 'flag ' + (active ? 'on' : 'off');
}

function setFlagRtc(id, active) {
    const el = document.getElementById(id);
    if (!el) return;
    el.className = 'flag ' + (active ? 'rtc-on' : 'off');
}

// ─── GRAFIK REALTIME ──────────────────────────────────────────────────────────
// v7: satu dataset suhu DHT11
// ─────────────────────────────────────────────────────────────────────────────
let _grafikSudahPushNull = false;

function updateGrafikRealtime() {
    if (!window.myChart) return;

    const espOffline = Date.now() - waktuTerimaDataBaru > TIMEOUT_ESP_MS;

    if (espOffline && _grafikSudahPushNull) return;

    const sekarang   = new Date();
    const labelWaktu = sekarang.toLocaleTimeString('id-ID', {
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).replace(/:/g, '.');

    window.myChart.data.labels.push(labelWaktu);

    if (espOffline) {
        window.myChart.data.datasets[0].data.push(null);
        _grafikSudahPushNull = true;
    } else {
        window.myChart.data.datasets[0].data.push(dataSuhuTerakhir.dht);
        _grafikSudahPushNull = false;
    }

    if (window.myChart.data.labels.length > 300) {
        window.myChart.data.labels.shift();
        window.myChart.data.datasets[0].data.shift();
    }

    window.myChart.update('none');
}

// ─── TABEL ────────────────────────────────────────────────────────────────────
// v7: kolom Waktu | Suhu | Humi | L1+2 | L3 | Kipas | Motor | State
// ─────────────────────────────────────────────────────────────────────────────
function updateTabel(data) {
    if (!window.dashboardRunning) return;
    if (!data || data.length === 0) return;

    const waktuTerbaru = data[0].waktu;
    if (waktuTerbaru === waktuDataTabelTerakhir) return;
    waktuDataTabelTerakhir = waktuTerbaru;

    const waktuSudahAda = new Set();
    const hasil = [];

    for (const item of data) {
        if (waktuSudahAda.has(item.waktu)) continue;
        waktuSudahAda.add(item.waktu);

        const formatWaktu = item.waktu
            ? new Date(item.waktu).toLocaleTimeString('id-ID', {
                hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
              }).replace(/:/g, '.')
            : '--';

        hasil.push({
            formatWaktu,
            suhu:      Number(item.suhu || 0).toFixed(2),
            humi:      Number(item.humi || 0).toFixed(1),
            lampu12:   item.lampu12   || '--',
            lampu3:    item.lampu3    || '--',
            kipas:     item.kipas     || '--',
            motor:     item.motor     || '--',
            state:     item.state     || '--'
        });
    }

    fifoTabel = hasil.slice(0, MAKS_DATA_TABEL);
    renderTabel();
}

function renderTabel() {
    const container = document.getElementById('data-container');
    if (!container) return;

    // Warna state — sesuai getStateStr() kodinganoriginal.ino
    const stateColors = {
        'SENSOR_FAILSAFE': '#ef4444',   // [v7-11] sensor gagal lama
        'EMERGENCY':       '#ef4444',   // suhu >= 40°C lock
        'SENSOR_ERR':      '#eab308',   // DHT11 NaN 3x
        'STARTUP':         '#8a9099',   // belum stabil
        'MANUAL':          '#3b82f6',   // MQTT override
        'COOLING':         '#14b8a6',   // suhu >= 38.5°C
        'STABLE':          '#22c55e',   // suhu >= 38.1°C
        'HEATING_MILD':    '#f97316',   // suhu >= 37.3°C
        'HEATING_STRONG':  '#f97316',   // suhu < 37.3°C
    };

    let htmlContent = "";
    fifoTabel.forEach(item => {
        const c = stateColors[item.state] || '#8a9099';
        const l12Color  = item.lampu12  === 'ON'    ? '#ffcc00' : '#555';
        const l3Color   = item.lampu3   === 'ON'    ? '#ffcc00' : '#555';
        const kipColor  = item.kipas    === 'ON'    ? '#00e6e6' : '#555';
        const motColor  = item.motor    === 'AKTIF' ? '#ff6600' : '#555';

        htmlContent += `
            <tr>
                <td style="color: #aaaaaa; font-size: 12px;">${item.formatWaktu}</td>
                <td class="val-dht">${item.suhu} °C</td>
                <td style="color:#10b981; font-weight:bold;">${item.humi} %</td>
                <td style="color:${l12Color}; font-weight:bold;">${item.lampu12}</td>
                <td style="color:${l3Color}; font-weight:bold;">${item.lampu3}</td>
                <td style="color:${kipColor}; font-weight:bold;">${item.kipas}</td>
                <td style="color:${motColor}; font-weight:bold;">${item.motor}</td>
                <td><span style="color:${c};background:${c}18;border:1px solid ${c}44;
                    padding:2px 8px;border-radius:3px;font-size:11px;letter-spacing:0.5px;">
                    ${item.state}</span></td>
            </tr>
        `;
    });
    container.innerHTML = htmlContent;
}

function jalankanJamRealTime() {
    const sekarang = new Date();
    const jam   = String(sekarang.getHours()).padStart(2, '0');
    const menit = String(sekarang.getMinutes()).padStart(2, '0');
    const detik = String(sekarang.getSeconds()).padStart(2, '0');
    const elemenJam = document.getElementById('realtime-clock');
    if (elemenJam) elemenJam.textContent = `${jam}:${menit}:${detik}`;
}

// ─── POLL STATUS tiap 2 detik ─────────────────────────────────────────────────
setInterval(fetchStatus, 2000);
fetchStatus();

// ─── LOOP JAM: tiap 1 detik ──────────────────────────────────────────────────
setInterval(jalankanJamRealTime, 1000);
jalankanJamRealTime();

// ─── LOOP GRAFIK: tiap 1 detik ───────────────────────────────────────────────
setInterval(() => {
    if (!window.dashboardRunning) return;
    updateGrafikRealtime();
}, 1000);

// ─── LOOP DATA: tiap 2 detik ─────────────────────────────────────────────────
// v7: backend throttle 15 detik, tapi cek tiap 2 detik agar responsif
setInterval(async () => {
    if (!window.dashboardRunning) return;
    const data = await fetchData();
    if (data) {
        updateBubble(data);
        updateTabel(data);
    }
}, 2000);
