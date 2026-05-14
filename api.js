/**
 * script.js — Main controller v7 (FIXED)
 *
 * Perbaikan utama:
 *   1. Integrasi SSE dari api.js — tidak ada polling ganda
 *   2. Persistence via localStorage — mode & setting survive refresh
 *   3. _grafikSudahPushNull dideklarasikan di scope yang benar (fix ReferenceError)
 *   4. fetchData tidak duplikat — semua melalui API layer
 *   5. Polling fallback hanya aktif jika SSE tidak tersedia
 *   6. Debounce renderTabel — tidak render setiap detik tanpa data baru
 *   7. ESP offline detection lebih akurat via SSE status event
 *   8. Reconnect logger
 *   9. Graceful degradasi jika elemen UI tidak ada
 *
 * Sinkronisasi dengan inkubator_v7.ino:
 *   Field publishSensor():
 *     waktu, suhu, humi, lampu12, lampu3, kipas, motor,
 *     modeLampu, modeKipas, state, emergency, sensorErr,
 *     sensorFailsafe, rtcOK
 *
 * Motor: "AKTIF" / "IDLE"
 * Mode:  "AUTO" / "MANUAL"
 * State: SENSOR_FAILSAFE | EMERGENCY | SENSOR_ERR | STARTUP |
 *        MANUAL | COOLING | STABLE | HEATING_MILD | HEATING_STRONG
 */

// ─── LOGGER FRONTEND ──────────────────────────────────────────────────────────
const logger = {
    info:  (...a) => console.log ('[CTRL]',  ...a),
    warn:  (...a) => console.warn('[CTRL]',  ...a),
    error: (...a) => console.error('[CTRL]', ...a),
    debug: (...a) => {}, // aktifkan: console.log('[CTRL:debug]', ...a)
};

// ─── PERSISTENCE HELPERS ──────────────────────────────────────────────────────
const Store = {
    get: (key, fallback = null) => {
        try {
            const v = localStorage.getItem(key);
            return v !== null ? JSON.parse(v) : fallback;
        } catch { return fallback; }
    },
    set: (key, val) => {
        try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
    },
    remove: (key) => { try { localStorage.removeItem(key); } catch {} },
};

// ─── STATE ────────────────────────────────────────────────────────────────────
let dataSuhuTerakhir        = { dht: null };
let waktuDataTerakhirGrafik = '';
let waktuTerimaDataBaru     = 0;
let pertamaKaliLoad         = true;
let _grafikSudahPushNull    = false;  // FIX: dideklarasikan di scope modul

let waktuDataValidTerakhir  = Store.get('lastValidTs', 0); // persist antar refresh
const TIMEOUT_ESP_MS        = 20000;

let fifoTabel        = [];
const MAKS_DATA_TABEL = 100;
let waktuDataTabelTerakhir = '';

// Polling fallback (hanya aktif jika SSE tidak tersedia)
let _pollingInterval = null;
let _statusInterval  = null;
let _grafikInterval  = null;
let _dataInterval    = null;

// ─── ESP ONLINE STATE ─────────────────────────────────────────────────────────
// Sumber kebenaran: SSE event 'status' dari server.
// Fallback: timestamp data terakhir
function espSedangOnline() {
    return window.espSedangOnline === true ||
           (waktuDataValidTerakhir > 0 &&
            Date.now() - waktuDataValidTerakhir < TIMEOUT_ESP_MS);
}

// ─── INTEGRASI SSE ────────────────────────────────────────────────────────────
// api.js memanggil API.init() dan broadcast event ke subscriber.
// script.js subscribe di sini.

function initSSEHandlers() {
    if (!window.API) {
        logger.warn('API tidak tersedia — pastikan api.js dimuat sebelum script.js');
        startPollingFallback();
        return;
    }

    // Terima data sensor baru (push dari server via SSE)
    API.on('newData', (payload) => {
        logger.debug('SSE newData:', payload.suhu);
        _handleDataPayload(payload);
    });

    // Terima array data (dari fetch awal atau polling)
    API.on('data', (dataArr) => {
        if (!Array.isArray(dataArr) || dataArr.length === 0) return;
        _handleDataArray(dataArr);
    });

    // Terima status ESP/server dari SSE
    API.on('status', (status) => {
        logger.info('SSE status:', status);

        if (!window._toggleBusy) {
            window.dashboardRunning = status.running;
        }
        window.espSedangOnline = status.espOnline;

        if (!status.espOnline) {
            logger.warn('⚠️  ESP terputus — update UI');
            setBubbleOffline();
        }

        if (typeof window.updateTampilanUI === 'function') {
            window.updateTampilanUI();
        }
    });

    // SSE disconnect → aktifkan polling sementara
    API.on('disconnected', () => {
        logger.warn('SSE disconnect — aktifkan polling fallback');
        startPollingFallback();
    });

    // SSE connect kembali → matikan polling
    API.on('connected', () => {
        logger.info('SSE terhubung — matikan polling fallback');
        stopPollingFallback();
    });
}

// ─── POLLING FALLBACK ─────────────────────────────────────────────────────────
function startPollingFallback() {
    if (_pollingInterval) return; // sudah aktif

    logger.info('🔄 Polling fallback aktif');

    _pollingInterval = setInterval(async () => {
        if (!window.dashboardRunning) return;
        const data = await API.fetchData();
        if (data) _handleDataArray(data);
    }, 2000);

    _statusInterval = setInterval(async () => {
        const status = await API.fetchStatus();
        if (!status) {
            if (!window._toggleBusy) {
                window.espSedangOnline  = false;
                window.dashboardRunning = false;
            }
            if (typeof window.updateTampilanUI === 'function') window.updateTampilanUI();
            return;
        }
        if (!window._toggleBusy) {
            window.dashboardRunning = status.running;
        }
        window.espSedangOnline = status.espOnline;
        if (typeof window.updateTampilanUI === 'function') window.updateTampilanUI();
    }, 3000);
}

function stopPollingFallback() {
    if (_pollingInterval) { clearInterval(_pollingInterval); _pollingInterval = null; }
    if (_statusInterval)  { clearInterval(_statusInterval);  _statusInterval  = null; }
    logger.info('⏹️  Polling fallback dimatikan');
}

// ─── HANDLE DATA ─────────────────────────────────────────────────────────────
function _handleDataPayload(item) {
    if (!item) return;

    // Update window globals untuk kompatibilitas
    window.lastSensorData     = window.lastSensorData || [];
    if (!Array.isArray(window.lastSensorData)) window.lastSensorData = [];
    // Insert di depan, deduplicate by waktu
    window.lastSensorData = [item, ...window.lastSensorData.filter(d => d.waktu !== item.waktu)].slice(0, 500);
    window.lastSensorDataTime = Date.now();

    updateBubble(window.lastSensorData);

    // Update tabel jika ada data baru
    const waktuBaru = item.waktu;
    if (waktuBaru !== waktuDataTabelTerakhir) {
        waktuDataTabelTerakhir = waktuBaru;
        _appendTabel(item);
    }
}

function _handleDataArray(dataArr) {
    if (!Array.isArray(dataArr) || dataArr.length === 0) return;

    window.lastSensorData     = dataArr;
    window.lastSensorDataTime = Date.now();

    updateBubble(dataArr);
    updateTabel(dataArr);
}

// ─── UPDATE BUBBLE ────────────────────────────────────────────────────────────
function updateBubble(data) {
    if (!data || data.length === 0) {
        setBubbleOffline();
        return;
    }

    const item = data[0];
    const suhu = Number(item.suhu || 0);
    const humi = Number(item.humi || 0);

    if (item.waktu !== waktuDataTerakhirGrafik) {
        waktuDataValidTerakhir  = Date.now();
        waktuDataTerakhirGrafik = item.waktu;
        Store.set('lastValidTs', waktuDataValidTerakhir);

        pertamaKaliLoad      = false;
        dataSuhuTerakhir.dht = suhu.toFixed(2);
        waktuTerimaDataBaru  = Date.now();
        _grafikSudahPushNull = false;

        logger.debug(`Data baru: suhu=${suhu} humi=${humi} state=${item.state}`);
    }

    const aktif = espSedangOnline() && waktuDataValidTerakhir > 0;

    if (aktif) {
        const dhtElem = document.getElementById('bubble-dht');
        const humElem = document.getElementById('bubble-hum');
        if (dhtElem) dhtElem.textContent = suhu.toFixed(2);
        if (humElem) humElem.textContent = humi.toFixed(1);
    } else {
        setBubbleOffline();
    }

    updateAktuatorUI(item);
}

function setBubbleOffline() {
    const dhtElem = document.getElementById('bubble-dht');
    const humElem = document.getElementById('bubble-hum');
    if (dhtElem) dhtElem.textContent = '--.-';
    if (humElem) humElem.textContent = '--.-';
}

// ─── UPDATE AKTUATOR, STATE, FLAGS ───────────────────────────────────────────
function updateAktuatorUI(d) {
    if (!d) return;

    setAktBadge('akt-lampu12', d.lampu12);
    setAktBadge('akt-lampu3',  d.lampu3);
    setAktBadge('akt-kipas',   d.kipas);

    const motorEl = document.getElementById('akt-motor');
    if (motorEl) {
        const isAktif = (d.motor === 'AKTIF');
        motorEl.textContent = d.motor || '--';
        motorEl.className   = 'akt-badge ' + (isAktif ? 'aktif' : 'off');
    }

    setModeBadge('akt-mode-lampu', d.modeLampu);
    setModeBadge('akt-mode-kipas', d.modeKipas);

    const stateEl = document.getElementById('akt-state');
    if (stateEl) {
        const stateVal = d.state || '--';
        stateEl.textContent = stateVal;
        const stateColors = {
            'SENSOR_FAILSAFE': '#ef4444',
            'EMERGENCY':       '#ef4444',
            'SENSOR_ERR':      '#eab308',
            'STARTUP':         '#8a9099',
            'MANUAL':          '#3b82f6',
            'COOLING':         '#14b8a6',
            'STABLE':          '#22c55e',
            'HEATING_MILD':    '#f97316',
            'HEATING_STRONG':  '#f97316',
        };
        const c = stateColors[stateVal] || '#8a9099';
        stateEl.style.color      = c;
        stateEl.style.border     = `1px solid ${c}33`;
        stateEl.style.background = `${c}10`;
    }

    setFlag('flag-emergency',  d.emergency);
    setFlag('flag-sensor-err', d.sensorErr);
    setFlag('flag-failsafe',   d.sensorFailsafe);
    setFlagRtc('flag-rtc',     d.rtcOK);
}

function setAktBadge(id, val) {
    const el = document.getElementById(id);
    if (!el) return;
    const isOn = (val === 'ON');
    el.textContent = val || '--';
    el.className   = 'akt-badge ' + (isOn ? 'on' : 'off');
}

function setModeBadge(id, val) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = val || '--';
    el.className   = 'akt-badge mode ' + (val === 'MANUAL' ? 'manual' : '');
}

function setFlag(id, active) {
    const el = document.getElementById(id);
    if (!el) return;
    el.className = 'flag ' + (active ? 'on' : 'off');
}

function setFlagRtc(id, active) {
    const el = document.getElementById(id);
    if (!el) return;
    el.className = 'flag ' + (active ? 'rtc-on' : 'off');
}

// ─── GRAFIK REALTIME ──────────────────────────────────────────────────────────
function updateGrafikRealtime() {
    if (!window.myChart) return;
    if (!window.dashboardRunning) return;

    const espOffline = !espSedangOnline() &&
                       (waktuTerimaDataBaru === 0 ||
                        Date.now() - waktuTerimaDataBaru > TIMEOUT_ESP_MS);

    // Jika ESP sudah offline dan sudah push null sekali, stop push
    if (espOffline && _grafikSudahPushNull) return;

    const sekarang   = new Date();
    const labelWaktu = sekarang.toLocaleTimeString('id-ID', {
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).replace(/:/g, '.');

    window.myChart.data.labels.push(labelWaktu);

    if (espOffline) {
        window.myChart.data.datasets[0].data.push(null);
        _grafikSudahPushNull = true;
        logger.warn('Grafik: push null (ESP offline)');
    } else {
        window.myChart.data.datasets[0].data.push(
            dataSuhuTerakhir.dht !== null ? dataSuhuTerakhir.dht : null
        );
        _grafikSudahPushNull = false;
    }

    // Jaga max 300 titik (5 menit pada 1 detik/titik)
    if (window.myChart.data.labels.length > 300) {
        window.myChart.data.labels.shift();
        window.myChart.data.datasets[0].data.shift();
    }

    window.myChart.update('none');
}

// ─── TABEL ────────────────────────────────────────────────────────────────────
// Append satu baris baru (lebih efisien dari rebuild seluruh tabel)
function _appendTabel(item) {
    if (!window.dashboardRunning) return;

    const formatWaktu = item.waktu
        ? new Date(item.waktu).toLocaleTimeString('id-ID', {
            hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
          }).replace(/:/g, '.')
        : '--';

    const row = {
        formatWaktu,
        suhu:    Number(item.suhu   || 0).toFixed(2),
        humi:    Number(item.humi   || 0).toFixed(1),
        lampu12: item.lampu12  || '--',
        lampu3:  item.lampu3   || '--',
        kipas:   item.kipas    || '--',
        motor:   item.motor    || '--',
        state:   item.state    || '--',
    };

    // Deduplicate
    if (fifoTabel.length > 0 && fifoTabel[0].formatWaktu === row.formatWaktu) return;

    fifoTabel.unshift(row);
    if (fifoTabel.length > MAKS_DATA_TABEL) fifoTabel.pop();

    renderTabel();
}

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
            suhu:    Number(item.suhu   || 0).toFixed(2),
            humi:    Number(item.humi   || 0).toFixed(1),
            lampu12: item.lampu12  || '--',
            lampu3:  item.lampu3   || '--',
            kipas:   item.kipas    || '--',
            motor:   item.motor    || '--',
            state:   item.state    || '--',
        });
    }

    fifoTabel = hasil.slice(0, MAKS_DATA_TABEL);
    renderTabel();
}

function renderTabel() {
    const container = document.getElementById('data-container');
    if (!container) return;

    const stateColors = {
        'SENSOR_FAILSAFE': '#ef4444',
        'EMERGENCY':       '#ef4444',
        'SENSOR_ERR':      '#eab308',
        'STARTUP':         '#8a9099',
        'MANUAL':          '#3b82f6',
        'COOLING':         '#14b8a6',
        'STABLE':          '#22c55e',
        'HEATING_MILD':    '#f97316',
        'HEATING_STRONG':  '#f97316',
    };

    // Gunakan DocumentFragment untuk rendering efisien
    const fragment = document.createDocumentFragment();
    fifoTabel.forEach(item => {
        const c        = stateColors[item.state] || '#8a9099';
        const l12Color = item.lampu12  === 'ON'    ? '#ffcc00' : '#555';
        const l3Color  = item.lampu3   === 'ON'    ? '#ffcc00' : '#555';
        const kipColor = item.kipas    === 'ON'    ? '#00e6e6' : '#555';
        const motColor = item.motor    === 'AKTIF' ? '#ff6600' : '#555';

        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td style="color:#aaaaaa;font-size:12px;">${item.formatWaktu}</td>
            <td class="val-dht">${item.suhu} °C</td>
            <td style="color:#10b981;font-weight:bold;">${item.humi} %</td>
            <td style="color:${l12Color};font-weight:bold;">${item.lampu12}</td>
            <td style="color:${l3Color};font-weight:bold;">${item.lampu3}</td>
            <td style="color:${kipColor};font-weight:bold;">${item.kipas}</td>
            <td style="color:${motColor};font-weight:bold;">${item.motor}</td>
            <td><span style="color:${c};background:${c}18;border:1px solid ${c}44;
                padding:2px 8px;border-radius:3px;font-size:11px;letter-spacing:0.5px;">
                ${item.state}</span></td>
        `;
        fragment.appendChild(tr);
    });

    container.innerHTML = '';
    container.appendChild(fragment);
}

// ─── JAM REALTIME ─────────────────────────────────────────────────────────────
function jalankanJamRealTime() {
    const sekarang = new Date();
    const jam   = String(sekarang.getHours()).padStart(2, '0');
    const menit = String(sekarang.getMinutes()).padStart(2, '0');
    const detik = String(sekarang.getSeconds()).padStart(2, '0');
    const elemenJam = document.getElementById('realtime-clock');
    if (elemenJam) elemenJam.textContent = `${jam}:${menit}:${detik}`;
}

// ─── INISIALISASI ─────────────────────────────────────────────────────────────
function init() {
    // 1. Sambungkan SSE handlers
    initSSEHandlers();

    // 2. Jam realtime
    setInterval(jalankanJamRealTime, 1000);
    jalankanJamRealTime();

    // 3. Grafik tiap 1 detik
    setInterval(updateGrafikRealtime, 1000);

    // 4. Status fallback — jika SSE belum connect, polling status
    // (akan dihentikan otomatis saat SSE connect di initSSEHandlers)
    _statusInterval = setInterval(async () => {
        // Skip jika SSE sudah aktif
        if (window.API && window.API.isSSEConnected()) {
            clearInterval(_statusInterval);
            _statusInterval = null;
            return;
        }
        const status = await API.fetchStatus();
        if (!status) {
            if (!window._toggleBusy) {
                window.espSedangOnline  = false;
                window.dashboardRunning = false;
            }
        } else {
            if (!window._toggleBusy) {
                window.dashboardRunning = status.running;
            }
            window.espSedangOnline = status.espOnline;
        }
        if (typeof window.updateTampilanUI === 'function') window.updateTampilanUI();
    }, 2000);

    logger.info('✅ script.js init selesai');
}

// ─── JALANKAN ─────────────────────────────────────────────────────────────────
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}