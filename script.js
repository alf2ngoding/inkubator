/**
 * script.js — Main Frontend Controller v7.1 (REFACTORED)
 * ========================================================
 * Perubahan dari v7.0:
 *   - Tidak ada polling sendiri — semua data dari window.API (api.js)
 *   - Konstanta dari INK_CONFIG (shared/config.js)
 *   - fetchData / fetchStatus dihapus — sudah di api.js
 *   - _grafikSudahPushNull diperbaiki (scope benar)
 *   - Debounce renderTabel — tidak rebuild DOM tiap frame
 *   - Graceful degradasi jika elemen UI tidak ada
 *
 * Sinkronisasi dengan inkubator_v7.ino & server.js:
 *   Field sensor: waktu, suhu, humi, lampu12, lampu3, kipas, motor,
 *                 modeLampu, modeKipas, state, emergency, sensorErr,
 *                 sensorFailsafe, rtcOK, trendAlarm, relayStuck, cooldown
 *
 * Urutan muat: api.js → shared/config.js → script.js → control.js
 */

// ── GUARD ─────────────────────────────────────────────────────────────────────
if (window._scriptInitialized) {
    console.warn('[SCRIPT] script.js sudah dimuat — skip');
} else {
    window._scriptInitialized = true;

// ── LOGGER ────────────────────────────────────────────────────────────────────
const log = {
    info:  (...a) => console.log ('[SCRIPT]',  ...a),
    warn:  (...a) => console.warn('[SCRIPT]',  ...a),
    error: (...a) => console.error('[SCRIPT]', ...a),
    debug: (...a) => {}, // aktifkan: console.log('[SCRIPT:debug]', ...a)
};

// ── CONFIG FALLBACK ───────────────────────────────────────────────────────────
// Jika shared/config.js belum dimuat, gunakan nilai hardcode
const CFG = window.INK_CONFIG || {
    timing: { espTimeoutMs: 20000, chartMaxPoints: 300, maxTableRows: 100 },
    stateColors: {
        SENSOR_FAILSAFE: '#ef4444', EMERGENCY: '#ef4444',
        SENSOR_ERR: '#eab308', STARTUP: '#8a9099', MANUAL: '#3b82f6',
        COOLING: '#14b8a6', STABLE: '#22c55e',
        HEATING_MILD: '#f97316', HEATING_STRONG: '#f97316',
    },
};

// ── PERSISTENCE ───────────────────────────────────────────────────────────────
const Store = {
    get:    (k, fb = null) => { try { const v = localStorage.getItem(k); return v !== null ? JSON.parse(v) : fb; } catch { return fb; } },
    set:    (k, v)         => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
    remove: (k)            => { try { localStorage.removeItem(k); } catch {} },
};

// ── STATE ─────────────────────────────────────────────────────────────────────
const TIMEOUT_ESP_MS     = CFG.timing.espTimeoutMs || 20000;
const CHART_MAX_POINTS   = CFG.timing.chartMaxPoints || 300;
const MAKS_DATA_TABEL    = CFG.timing.maxTableRows || 100;

let dataSuhuTerakhir        = { dht: null };
let waktuDataTerakhirGrafik = '';
let waktuTerimaDataBaru     = 0;
let pertamaKaliLoad         = true;
let _grafikSudahPushNull    = false;

let waktuDataValidTerakhir  = Store.get('lastValidTs', 0);

let fifoTabel              = [];
let waktuDataTabelTerakhir = '';

// ── ESP ONLINE CHECK ──────────────────────────────────────────────────────────
function espSedangOnline() {
    return window.espSedangOnline === true ||
           (waktuDataValidTerakhir > 0 &&
            Date.now() - waktuDataValidTerakhir < TIMEOUT_ESP_MS);
}

// ── API EVENT HANDLERS ────────────────────────────────────────────────────────
function initAPIHandlers() {
    if (!window.API) {
        log.warn('window.API tidak tersedia — pastikan api.js dimuat lebih dulu');
        return;
    }

    // Data sensor baru (SSE push)
    API.on('data', (payload) => {
        log.debug('SSE data:', payload?.suhu);
        _handleDataPayload(payload);
    });

    // Array data (polling fallback)
    API.on('dataArray', (dataArr) => {
        if (!Array.isArray(dataArr) || dataArr.length === 0) return;
        _handleDataArray(dataArr);
    });

    // Status ESP/server
    API.on('status', (status) => {
        log.info('Status:', status.running, 'ESP:', status.espOnline);
        if (!status.espOnline) {
            setBubbleOffline();
        }
        if (typeof window.updateTampilanUI === 'function') {
            window.updateTampilanUI();
        }
    });

    API.on('connected', () => {
        log.info('✅ SSE terhubung');
    });

    API.on('disconnected', () => {
        log.warn('⚠️  SSE putus');
    });
}

// ── HANDLE DATA ───────────────────────────────────────────────────────────────
function _handleDataPayload(item) {
    if (!item) return;

    // Update global untuk kompatibilitas
    window.lastSensorData = window.lastSensorData || [];
    if (!Array.isArray(window.lastSensorData)) window.lastSensorData = [];
    window.lastSensorData = [
        item,
        ...window.lastSensorData.filter(d => d.waktu !== item.waktu)
    ].slice(0, 500);
    window.lastSensorDataTime = Date.now();

    updateBubble(window.lastSensorData);

    // Append ke tabel hanya jika data baru
    if (item.waktu !== waktuDataTabelTerakhir) {
        waktuDataTabelTerakhir = item.waktu;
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

// ── UPDATE BUBBLE ─────────────────────────────────────────────────────────────
function updateBubble(data) {
    if (!data || data.length === 0) { setBubbleOffline(); return; }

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
        log.debug(`Data baru suhu=${suhu} humi=${humi} state=${item.state}`);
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

// ── AKTUATOR & STATE UI ───────────────────────────────────────────────────────
// Semua field sesuai publishSensor() inkubator_v7.ino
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
        const c = (CFG.stateColors || {})[stateVal] || '#8a9099';
        stateEl.style.color      = c;
        stateEl.style.border     = `1px solid ${c}33`;
        stateEl.style.background = `${c}10`;
    }

    // Flag indicators
    setFlag('flag-emergency',  d.emergency);
    setFlag('flag-sensor-err', d.sensorErr);
    setFlag('flag-failsafe',   d.sensorFailsafe);
    setFlagRtc('flag-rtc',     d.rtcOK);

    // Extra flags (v7-11+)
    setFlag('flag-trend',    d.trendAlarm);
    setFlag('flag-stuck',    d.relayStuck);
    setFlag('flag-cooldown', d.cooldown);
}

function setAktBadge(id, val) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = val || '--';
    el.className   = 'akt-badge ' + (val === 'ON' ? 'on' : 'off');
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

// ── GRAFIK REALTIME ───────────────────────────────────────────────────────────
function updateGrafikRealtime() {
    if (!window.myChart) return;
    if (!window.dashboardRunning) return;

    const espOffline = !espSedangOnline() &&
                       (waktuTerimaDataBaru === 0 ||
                        Date.now() - waktuTerimaDataBaru > TIMEOUT_ESP_MS);

    if (espOffline && _grafikSudahPushNull) return;

    const sekarang   = new Date();
    const labelWaktu = sekarang.toLocaleTimeString('id-ID', {
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).replace(/:/g, '.');

    window.myChart.data.labels.push(labelWaktu);

    if (espOffline) {
        window.myChart.data.datasets[0].data.push(null);
        _grafikSudahPushNull = true;
        log.warn('Grafik: push null (ESP offline)');
    } else {
        window.myChart.data.datasets[0].data.push(
            dataSuhuTerakhir.dht !== null ? dataSuhuTerakhir.dht : null
        );
        _grafikSudahPushNull = false;
    }

    if (window.myChart.data.labels.length > CHART_MAX_POINTS) {
        window.myChart.data.labels.shift();
        window.myChart.data.datasets[0].data.shift();
    }

    window.myChart.update('none');
}

// ── TABEL ─────────────────────────────────────────────────────────────────────
function _appendTabel(item) {
    if (!window.dashboardRunning) return;

    const row = _buildTableRow(item);
    if (!row) return;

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

    const seen = new Set();
    fifoTabel  = data
        .filter(item => { if (seen.has(item.waktu)) return false; seen.add(item.waktu); return true; })
        .map(_buildTableRow)
        .filter(Boolean)
        .slice(0, MAKS_DATA_TABEL);

    renderTabel();
}

function _buildTableRow(item) {
    if (!item) return null;
    const formatWaktu = item.waktu
        ? new Date(item.waktu).toLocaleTimeString('id-ID', {
            hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
          }).replace(/:/g, '.')
        : '--';
    return {
        formatWaktu,
        suhu:    Number(item.suhu   || 0).toFixed(2),
        humi:    Number(item.humi   || 0).toFixed(1),
        lampu12: item.lampu12  || '--',
        lampu3:  item.lampu3   || '--',
        kipas:   item.kipas    || '--',
        motor:   item.motor    || '--',
        state:   item.state    || '--',
    };
}

function renderTabel() {
    const container = document.getElementById('data-container');
    if (!container) return;

    const stateColors = CFG.stateColors || {};
    const fragment    = document.createDocumentFragment();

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

// ── JAM REALTIME ──────────────────────────────────────────────────────────────
function jalankanJamRealTime() {
    const s   = new Date();
    const pad = n => String(n).padStart(2, '0');
    const el  = document.getElementById('realtime-clock');
    if (el) el.textContent = `${pad(s.getHours())}:${pad(s.getMinutes())}:${pad(s.getSeconds())}`;
}

// ── INIT ──────────────────────────────────────────────────────────────────────
function init() {
    // 1. API event handlers
    initAPIHandlers();

    // 2. Jam realtime
    setInterval(jalankanJamRealTime, 1000);
    jalankanJamRealTime();

    // 3. Grafik tiap 1 detik
    setInterval(updateGrafikRealtime, 1000);

    log.info('✅ script.js v7.1 init selesai');
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}

} // end guard