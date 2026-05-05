/**
 * app.js — Logic utama dashboard
 *
 * Bertanggung jawab untuk:
 *   - State management (dashboardRunning, espOnline)
 *   - Update UI: bubble, tabel, actuator status, gauge
 *   - Polling interval: status (2s), data+chart (5s), tabel (15s)
 *   - Jam realtime (1s)
 *   - Toggle START/STOP
 *
 * Bergantung pada: window.API (api.js), window.myChart, window.pushChartPoint,
 *                  window.setGaugeValue, window.resetGauge (chart-init.js)
 */

// ── State global ─────────────────────────────────────────────────────────────
window.dashboardRunning = false; // disinkronkan oleh fetchStatus()
window.espSedangOnline  = false;
window._toggleBusy      = false;

// ── Konstanta ─────────────────────────────────────────────────────────────────
const ESP_TIMEOUT_MS   = 8000;
const CHART_INTERVAL   = 5000;   // push titik chart tiap 5 detik
const TABLE_INTERVAL   = 15000;  // refresh tabel tiap 15 detik
const STATUS_INTERVAL  = 2000;   // poll status tiap 2 detik
const TABLE_MAX_ROWS   = 100;

// ── State internal ────────────────────────────────────────────────────────────
let lastSensorWaktu    = '';     // dedup tabel
let lastChartWaktu     = '';     // dedup chart data
let lastDataTs         = 0;      // timestamp terima data valid
let chartDataCache     = { dht: null, tmp: null }; // nilai terakhir untuk chart
let tableRows          = [];     // FIFO tabel

// ── Jam realtime ──────────────────────────────────────────────────────────────
function tickClock() {
    const d  = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const el = document.getElementById('realtime-clock');
    if (el) el.textContent = `${hh}:${mm}:${ss}`;
}
setInterval(tickClock, 1000);
tickClock();

// ── Update tampilan tombol + indikator LED ─────────────────────────────────────
function updateUI() {
    const btn   = document.getElementById('btn-start-stop');
    const label = document.getElementById('label-start-stop');
    const icon  = document.getElementById('icon-start-stop');
    const pulse = document.getElementById('pulse-icon');
    if (!btn || !label || !icon || !pulse) return;

    const aktif = window.dashboardRunning && window.espSedangOnline;
    pulse.style.backgroundColor = aktif ? '#22c55e' : '#ef4444';
    pulse.style.boxShadow       = aktif ? '0 0 10px #22c55e' : '0 0 10px #ef4444';

    if (window.dashboardRunning) {
        btn.classList.remove('stopped');
        label.textContent = 'STOP';
        icon.innerHTML = '<rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect>';
    } else {
        btn.classList.add('stopped');
        label.textContent = 'START';
        icon.innerHTML = '<polygon points="5,3 19,12 5,21"></polygon>';
    }
}
window.updateTampilanUI = updateUI; // compat alias

// ── Bubble cards ─────────────────────────────────────────────────────────────
function setBubble(dht, tmp, hum) {
    const e = id => document.getElementById(id);
    if (dht !== null) { const el = e('bubble-dht'); if (el) el.textContent = Number(dht).toFixed(1); }
    else               { const el = e('bubble-dht'); if (el) el.textContent = '--.-'; }
    if (tmp !== null) { const el = e('bubble-tmp'); if (el) el.textContent = Number(tmp).toFixed(2); }
    else               { const el = e('bubble-tmp'); if (el) el.textContent = '--.-'; }
    if (hum !== null) { const el = e('bubble-hum'); if (el) el.textContent = Number(hum).toFixed(1); }
    else               { const el = e('bubble-hum'); if (el) el.textContent = '--.-'; }
}

// ── Actuator status cards ─────────────────────────────────────────────────────
function updateActuators(item) {
    const map = {
        'act-lampu12': item.lampu12,
        'act-lampu3':  item.lampu3,
        'act-kipas':   item.kipas,
        'act-motor':   item.motor === 'AKTIF' ? 'ON' : 'OFF',
        'act-state':   item.state || '—',
        'act-mode':    item.modeLampu || '—',
    };

    Object.entries(map).forEach(([id, val]) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.textContent = val;
        // Warna
        el.className = 'actuator-value';
        if (val === 'ON' || val === 'AKTIF') el.classList.add('on');
        else el.classList.add('off');
    });

    // State badge warna khusus
    const stateEl = document.getElementById('act-state');
    if (stateEl) {
        stateEl.className = 'actuator-value val-state';
        const s = (item.state || '').toLowerCase();
        if (s.includes('emergency')) stateEl.classList.add('emergency');
        else if (s.includes('cooling') || s.includes('sensor')) stateEl.classList.add('cooling');
        else if (s.includes('stable')) stateEl.classList.add('stable');
        else stateEl.classList.add('other');
        stateEl.textContent = item.state || '—';
    }
}

// ── PPM Gauge + status badge ──────────────────────────────────────────────────
const PPM_NORMAL  = 400;
const PPM_WASPADA = 600;

function updateGauge(ppm) {
    const statusEl    = document.getElementById('ppm-status');
    const containerEl = document.getElementById('ppm-indicator-box');

    let text = 'NORMAL', color = '#22c55e', cls = 'status-normal';
    if (ppm >= PPM_WASPADA)      { text = 'BAHAYA';  color = '#ef4444'; cls = 'status-bahaya'; }
    else if (ppm >= PPM_NORMAL)  { text = 'WASPADA'; color = '#f59e0b'; cls = 'status-waspada'; }

    if (statusEl) {
        statusEl.textContent = text;
        statusEl.className   = 'ppm-status-text ' + cls;
    }
    if (containerEl) {
        containerEl.style.borderColor = color + '33';
        containerEl.style.boxShadow   = `0 0 30px ${color}15`;
    }

    if (typeof window.setGaugeValue === 'function') window.setGaugeValue(ppm);
}

function setGaugeStop() {
    const statusEl = document.getElementById('ppm-status');
    if (statusEl) { statusEl.textContent = 'STOP'; statusEl.className = 'ppm-status-text status-bahaya'; }
    if (typeof window.resetGauge === 'function') window.resetGauge();
}

// ── Tabel data logging ────────────────────────────────────────────────────────
function renderTable() {
    const container = document.getElementById('data-container');
    if (!container) return;
    container.innerHTML = tableRows.map(r => `
        <tr>
            <td style="color:#aaaaaa;font-size:12px">${r.waktu}</td>
            <td class="val-dht">${r.dht} °C</td>
            <td class="val-tmp">${r.tmp} °C</td>
            <td class="val-hum">${r.hum} %</td>
            <td class="val-mq">${r.mq}</td>
        </tr>
    `).join('');
}

function updateTable(data) {
    if (!window.dashboardRunning) return;
    if (!data || data.length === 0) return;

    const waktuTerbaru = data[0].waktu;
    if (waktuTerbaru === lastSensorWaktu) return;
    lastSensorWaktu = waktuTerbaru;

    const seen = new Set();
    const rows = [];

    for (const item of data) {
        if (seen.has(item.waktu)) continue;
        seen.add(item.waktu);

        const waktu = new Date(item.waktu).toLocaleTimeString('id-ID', {
            hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
        }).replace(/:/g, '.');

        rows.push({
            waktu,
            dht: Number(item.dht11  || 0).toFixed(1),
            tmp: Number(item.tmp36  || 0).toFixed(2),
            hum: Number(item.humidity ?? item.hum ?? 0).toFixed(1),
            mq:  Math.floor(Number(item.mq2 || 0))
        });
    }

    // Prepend, batasi max 100
    tableRows = [...rows, ...tableRows].slice(0, TABLE_MAX_ROWS);
    renderTable();
}

// ── Process data dari API → semua komponen ────────────────────────────────────
function processData(data) {
    if (!data || data.length === 0) {
        setBubble(null, null, null);
        return;
    }

    const item = data[0];
    const dht  = Number(item.dht11  || 0);
    const tmp  = Number(item.tmp36  || 0);
    const hum  = Number(item.humidity ?? item.hum ?? 0);
    const mq   = Math.floor(Number(item.mq2 || 0));

    // Update timestamp untuk ESP timeout check
    if (item.waktu !== lastChartWaktu) {
        lastDataTs         = Date.now();
        lastChartWaktu     = item.waktu;
        chartDataCache.dht = dht.toFixed(1);
        chartDataCache.tmp = tmp.toFixed(2);
    }

    const espAlive = (Date.now() - lastDataTs) < ESP_TIMEOUT_MS && lastDataTs > 0;

    if (espAlive) {
        setBubble(dht, tmp, hum);
    } else {
        setBubble(null, null, null);
    }

    updateActuators(item);
    updateGauge(mq);
}

// ── Chart update (push satu titik per interval) ──────────────────────────────
let chartNullPushed = false;

function pushChart() {
    if (!window.dashboardRunning) return;

    const espAlive = (Date.now() - lastDataTs) < ESP_TIMEOUT_MS && lastDataTs > 0;

    if (!espAlive) {
        if (!chartNullPushed) {
            window.pushChartPoint(null, null);
            chartNullPushed = true;
        }
        return;
    }

    chartNullPushed = false;
    window.pushChartPoint(chartDataCache.dht, chartDataCache.tmp);
}

// ── Poll status ───────────────────────────────────────────────────────────────
async function pollStatus() {
    const status = await window.API.fetchStatus();

    if (status === null) {
        // Backend tidak bisa dihubungi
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

    updateUI();

    // Jika dashboard berhenti → reset gauge
    if (!window.dashboardRunning) {
        setBubble(null, null, null);
        setGaugeStop();
    }
}

// ── Main data fetch cycle (chart + bubble + gauge) ────────────────────────────
async function fetchAndUpdate() {
    if (!window.dashboardRunning) return;

    const data = await window.API.getData();
    processData(data);
    pushChart();
}

// ── Tabel refresh (lebih jarang) ──────────────────────────────────────────────
async function fetchAndUpdateTable() {
    if (!window.dashboardRunning) return;
    const data = await window.API.getData();
    updateTable(data);
}

// ── Toggle START/STOP ─────────────────────────────────────────────────────────
async function toggleStartStop() {
    if (window._toggleBusy) return;
    window._toggleBusy = true;

    const btn    = document.getElementById('btn-start-stop');
    const action = window.dashboardRunning ? 'stop' : 'start';
    if (btn) btn.disabled = true;

    try {
        const result = await window.API.postControl(action);
        if (result.ok) {
            window.dashboardRunning = result.running;
            updateUI();
            if (!result.running) {
                setBubble(null, null, null);
                setGaugeStop();
            }
        }
    } catch (err) {
        console.error('[toggleStartStop]', err.message);
    } finally {
        window._toggleBusy = false;
        if (btn) btn.disabled = false;
    }
}
window.toggleStartStop = toggleStartStop;

// ── Backend URL (ngrok) ───────────────────────────────────────────────────────
function simpanBackendUrl() {
    const url    = document.getElementById('input-backend-url').value.trim();
    const status = document.getElementById('ngrok-status');
    if (url === '') {
        localStorage.removeItem('backendUrl');
        if (status) status.textContent = '✓ Dihapus — pakai localhost';
    } else {
        localStorage.setItem('backendUrl', url);
        if (status) status.textContent = '✓ Tersimpan: ' + url;
    }
    if (status) status.style.color = '#22c55e';
    setTimeout(() => {
        const panel = document.getElementById('ngrok-panel');
        if (panel) panel.classList.remove('open');
        if (status) status.style.color = '#555';
    }, 1500);
}
window.simpanBackendUrl = simpanBackendUrl;

function toggleNgrokPanel() {
    const panel = document.getElementById('ngrok-panel');
    if (panel) panel.classList.toggle('open');
}
window.toggleNgrokPanel = toggleNgrokPanel;

function cekFullData() {
    window.open(
        'https://docs.google.com/spreadsheets/d/1KZvujEP07_rRav0wnBQSpgVL6D_3RHW-PgRhf80h_kI/edit?usp=sharing',
        '_blank'
    );
}
window.cekFullData = cekFullData;

// ── Init ──────────────────────────────────────────────────────────────────────
window.addEventListener('load', function() {
    // Muat URL yang tersimpan
    const saved = localStorage.getItem('backendUrl');
    if (saved) {
        const input = document.getElementById('input-backend-url');
        const ngrokStatus = document.getElementById('ngrok-status');
        if (input) input.value = saved;
        if (ngrokStatus) ngrokStatus.textContent = 'URL aktif: ' + saved;
    }

    updateUI();

    // Kick off polling
    pollStatus();
    setInterval(pollStatus, STATUS_INTERVAL);

    // Chart + data: tiap 5 detik
    fetchAndUpdate();
    setInterval(fetchAndUpdate, CHART_INTERVAL);

    // Tabel: tiap 15 detik
    fetchAndUpdateTable();
    setInterval(fetchAndUpdateTable, TABLE_INTERVAL);
});
