/**
 * js/app.js — Dashboard Logic v3
 *
 * Sinkronisasi penuh dengan inkubator_v7.ino publishSensor():
 *   Field yang diterima: waktu, suhu, humi, lampu12, lampu3, kipas,
 *   motor, modeLampu, modeKipas, state, emergency, sensorErr,
 *   sensorFailsafe, rtcOK
 *
 *   DIHAPUS: dht11, tmp36, lm35, mq2/PPM — tidak ada di Arduino v7
 *
 * State values dari getStateStr() Arduino:
 *   SENSOR_FAILSAFE, EMERGENCY, SENSOR_ERR, STARTUP,
 *   MANUAL, COOLING, STABLE, HEATING_MILD, HEATING_STRONG
 */

// ════════════════════════════════════════════════════════════════════
// JAM REALTIME (WIB / Asia Jakarta)
// ════════════════════════════════════════════════════════════════════
(function startClock() {
    function tick() {
        const el = document.getElementById('realtime-clock');
        if (!el) return;
        el.textContent = new Date().toLocaleTimeString('id-ID', {
            timeZone: 'Asia/Jakarta',
            hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
        });
    }
    tick();
    setInterval(tick, 1000);
})();

// ════════════════════════════════════════════════════════════════════
// SETTINGS PANEL
// ════════════════════════════════════════════════════════════════════
function toggleSettingsPanel() {
    const panel = document.getElementById('settings-panel');
    if (!panel) return;
    panel.classList.toggle('visible');

    // Isi field dengan nilai tersimpan
    const urlInput = document.getElementById('input-backend-url');
    if (urlInput) urlInput.value = localStorage.getItem('backendUrl') || '';

    const intInput = document.getElementById('input-interval');
    const saved    = parseInt(localStorage.getItem('tableInterval'), 10);
    if (intInput && !isNaN(saved)) intInput.value = saved;
}

function simpanServerUrl() {
    const input  = document.getElementById('input-backend-url');
    const status = document.getElementById('server-url-status');
    if (!input) return;

    const val = input.value.trim();
    localStorage.setItem('backendUrl', val);

    if (status) {
        status.textContent = val ? `✓ Disimpan: ${val}` : '✓ Mode localhost aktif';
        status.style.color = '#4ade80';
        setTimeout(() => { status.textContent = ''; }, 3000);
    }
}

// ════════════════════════════════════════════════════════════════════
// INTERVAL REFRESH TABEL
// ════════════════════════════════════════════════════════════════════
let tableIntervalId  = null;
let tableIntervalSec = 15;

function applyTableInterval() {
    const input   = document.getElementById('input-interval');
    const msgEl   = document.getElementById('interval-current');
    const badgeEl = document.getElementById('interval-badge');
    if (!input) return;

    let v = parseInt(input.value, 10);
    if (isNaN(v) || v < 15) {
        v = 15;
        input.value = 15;
        if (msgEl) {
            msgEl.textContent = '⚠ Minimal 15 detik — diset ke 15s';
            msgEl.style.color = '#f87171';
            setTimeout(() => { msgEl.style.color = ''; }, 2500);
        }
    }

    tableIntervalSec = v;
    localStorage.setItem('tableInterval', v);

    if (msgEl) msgEl.textContent = `Interval aktif: ${v}s`;
    if (badgeEl) badgeEl.textContent = `${v}s`;

    // Restart interval tabel
    if (tableIntervalId) clearInterval(tableIntervalId);
    tableIntervalId = setInterval(fetchTableData, v * 1000);
}

// Inisialisasi interval dari localStorage
(function initInterval() {
    const saved = parseInt(localStorage.getItem('tableInterval'), 10);
    if (!isNaN(saved) && saved >= 15) tableIntervalSec = saved;

    const inp = document.getElementById('input-interval');
    if (inp) inp.value = tableIntervalSec;

    const badge = document.getElementById('interval-badge');
    if (badge) badge.textContent = `${tableIntervalSec}s`;

    const lbl = document.getElementById('interval-current');
    if (lbl) lbl.textContent = `Interval aktif: ${tableIntervalSec}s`;
})();

// ════════════════════════════════════════════════════════════════════
// DOWNLOAD DATA (CSV / Excel)
// ════════════════════════════════════════════════════════════════════
async function downloadData(format) {
    const dateEl = document.getElementById('filter-date');
    const hourEl = document.getElementById('filter-hour');
    const date   = dateEl ? dateEl.value : '';
    const hour   = hourEl ? hourEl.value : '';

    const rawData = await API.fetchDataFiltered(date || undefined, hour !== '' ? hour : undefined);
    if (!rawData || rawData.length === 0) {
        alert('Tidak ada data untuk filter yang dipilih.');
        return;
    }

    // Header kolom sesuai field Arduino
    const headers = [
        'Waktu', 'Suhu (°C)', 'Humidity (%)',
        'Lampu 1+2', 'Lampu 3', 'Kipas', 'Motor',
        'Mode Lampu', 'Mode Kipas', 'State',
        'Emergency', 'Sensor Error', 'Sensor Failsafe', 'RTC Sync'
    ];

    const rows = rawData.map(d => [
        d.waktu        || '',
        d.suhu         ?? '',
        d.humi         ?? '',
        d.lampu12      || '',
        d.lampu3       || '',
        d.kipas        || '',
        d.motor        || '',
        d.modeLampu    || '',
        d.modeKipas    || '',
        d.state        || '',
        d.emergency    ? 'YA' : 'TDK',
        d.sensorErr    ? 'YA' : 'TDK',
        d.sensorFailsafe ? 'YA' : 'TDK',
        d.rtcOK        ? 'SYNC' : 'MILLIS'
    ]);

    if (format === 'csv') {
        const csv  = [headers, ...rows].map(r => r.join(',')).join('\n');
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
        triggerDownload(blob, `inkubator_${date || 'all'}.csv`);
    } else {
        // Excel-compatible TSV dengan BOM
        const tsv  = [headers, ...rows].map(r => r.join('\t')).join('\n');
        const blob = new Blob(['\uFEFF' + tsv], { type: 'application/vnd.ms-excel' });
        triggerDownload(blob, `inkubator_${date || 'all'}.xls`);
    }
}

function triggerDownload(blob, filename) {
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

// ════════════════════════════════════════════════════════════════════
// START / STOP BUTTON
// ════════════════════════════════════════════════════════════════════
let isRunning = false;

async function toggleStartStop() {
    const btn   = document.getElementById('btn-start-stop');
    const icon  = document.getElementById('icon-start-stop');
    const label = document.getElementById('label-start-stop');
    if (!btn) return;

    try {
        const action = isRunning ? 'stop' : 'start';
        const res    = await API.postControl(action);
        if (!res.ok) return;

        isRunning = res.running;
        updateStartStopUI(isRunning);

        if (!isRunning) {
            // Reset chart visual saat stop
            pushChartPoint(null);
        }
    } catch (err) {
        console.error('[CTRL] toggleStartStop error:', err.message);
    }
}

function updateStartStopUI(running) {
    const btn   = document.getElementById('btn-start-stop');
    const icon  = document.getElementById('icon-start-stop');
    const label = document.getElementById('label-start-stop');
    if (!btn) return;

    if (running) {
        btn.className    = 'btn-start-stop running';
        label.textContent = 'STOP';
        icon.innerHTML   = '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>';
    } else {
        btn.className    = 'btn-start-stop stopped';
        label.textContent = 'START';
        icon.innerHTML   = '<polygon points="5,3 19,12 5,21"/>';
    }
}

// ════════════════════════════════════════════════════════════════════
// STATE BADGE — warna sesuai getStateStr() Arduino
// ════════════════════════════════════════════════════════════════════
const STATE_CONFIG = {
    'SENSOR_FAILSAFE': { label: 'SENSOR FAILSAFE', cls: 'state-failsafe' },
    'EMERGENCY':       { label: 'EMERGENCY',        cls: 'state-emergency' },
    'SENSOR_ERR':      { label: 'SENSOR ERROR',     cls: 'state-error' },
    'STARTUP':         { label: 'STARTUP',           cls: 'state-startup' },
    'MANUAL':          { label: 'MANUAL',            cls: 'state-manual' },
    'COOLING':         { label: 'COOLING',           cls: 'state-cooling' },
    'STABLE':          { label: 'STABLE',            cls: 'state-stable' },
    'HEATING_MILD':    { label: 'HEATING MILD',      cls: 'state-heating-mild' },
    'HEATING_STRONG':  { label: 'HEATING STRONG',    cls: 'state-heating-strong' },
};

function renderState(state) {
    const el  = document.getElementById('act-state');
    if (!el) return;
    const cfg = STATE_CONFIG[state] || { label: state || '--', cls: 'state-unknown' };
    el.textContent = cfg.label;
    el.className   = `actuator-value ${cfg.cls}`;
}

// ════════════════════════════════════════════════════════════════════
// UPDATE UI — sesuai field yang dikirim Arduino v7
// ════════════════════════════════════════════════════════════════════
function updateDashboard(d) {
    if (!d) return;

    // ── Suhu & Humidity ───────────────────────────────────────
    setEl('bubble-suhu', d.suhu != null ? d.suhu.toFixed(1) : '--.-');
    setEl('bubble-hum',  d.humi != null ? d.humi.toFixed(1) : '--.-');

    // Chart: satu dataset suhu DHT22
    window.pushChartPoint(d.suhu ?? null);

    // ── Aktuator ──────────────────────────────────────────────
    setActuator('act-lampu12', d.lampu12);
    setActuator('act-lampu3',  d.lampu3);
    setActuator('act-kipas',   d.kipas);
    setActuator('act-motor',   d.motor, true);

    // ── Mode ──────────────────────────────────────────────────
    setEl('act-mode-lampu', d.modeLampu || '--');
    setEl('act-mode-kipas', d.modeKipas || '--');

    // ── State ─────────────────────────────────────────────────
    renderState(d.state);

    // ── Flag status ───────────────────────────────────────────
    setFlagEl('flag-emergency',  d.emergency,      'EMERGENCY',       'flag-danger');
    setFlagEl('flag-sensor-err', d.sensorErr,      'SENSOR ERROR',    'flag-warn');
    setFlagEl('flag-failsafe',   d.sensorFailsafe, 'FAILSAFE AKTIF',  'flag-danger');
    setFlagEl('flag-rtc',        d.rtcOK,          'RTC SYNC',        'flag-ok', 'RTC MILLIS', 'flag-off');

    // ── Waktu terakhir data ───────────────────────────────────
    setEl('last-update', d.waktu || '--');
}

function setEl(id, val) {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
}

function setActuator(id, val, isMotor = false) {
    const el = document.getElementById(id);
    if (!el) return;
    const v = (val || '').toUpperCase();
    if (isMotor) {
        el.textContent = v === 'AKTIF' ? 'AKTIF' : 'IDLE';
        el.className   = `actuator-value ${v === 'AKTIF' ? 'on' : 'off'}`;
    } else {
        el.textContent = v === 'ON' ? 'ON' : 'OFF';
        el.className   = `actuator-value ${v === 'ON' ? 'on' : 'off'}`;
    }
}

function setFlagEl(id, active, labelOn, classOn, labelOff = '', classOff = 'flag-off') {
    const el = document.getElementById(id);
    if (!el) return;
    if (active) {
        el.textContent = labelOn;
        el.className   = `flag-badge ${classOn}`;
    } else {
        el.textContent = labelOff || '';
        el.className   = `flag-badge ${classOff}`;
    }
}

// ════════════════════════════════════════════════════════════════════
// TABEL DATA LOGGING
// ════════════════════════════════════════════════════════════════════
async function fetchTableData() {
    const dateEl = document.getElementById('filter-date');
    const hourEl = document.getElementById('filter-hour');
    const date   = dateEl ? dateEl.value : '';
    const hour   = hourEl ? hourEl.value : '';

    const data = await API.fetchDataFiltered(
        date || undefined,
        hour !== '' ? hour : undefined
    );
    renderTable(data);
}

function renderTable(data) {
    const tbody = document.getElementById('data-container');
    if (!tbody) return;

    if (!data || data.length === 0) {
        tbody.innerHTML = `<tr><td colspan="8" class="td-empty">
            Belum ada data<br>
            <small>Pastikan ESP32 & server.js berjalan</small>
        </td></tr>`;
        return;
    }

    const MAX_ROWS = 100;
    const rows = data.slice(0, MAX_ROWS);

    tbody.innerHTML = rows.map(d => {
        const state   = d.state || '';
        const cfg     = STATE_CONFIG[state] || { label: state, cls: 'state-unknown' };
        const errFlag = (d.emergency || d.sensorErr || d.sensorFailsafe)
            ? '<span class="tbl-flag danger">!</span>' : '';

        return `<tr>
            <td class="td-waktu">${d.waktu || '--'}</td>
            <td class="td-num">${d.suhu != null ? Number(d.suhu).toFixed(2) : '--'} °C</td>
            <td class="td-num">${d.humi != null ? Number(d.humi).toFixed(1) : '--'} %</td>
            <td><span class="act-pill ${(d.lampu12||'').toUpperCase() === 'ON' ? 'on' : 'off'}">${d.lampu12 || '--'}</span></td>
            <td><span class="act-pill ${(d.lampu3||'').toUpperCase()  === 'ON' ? 'on' : 'off'}">${d.lampu3  || '--'}</span></td>
            <td><span class="act-pill ${(d.kipas||'').toUpperCase()   === 'ON' ? 'on' : 'off'}">${d.kipas   || '--'}</span></td>
            <td><span class="act-pill ${(d.motor||'').toUpperCase()   === 'AKTIF' ? 'on' : 'off'}">${d.motor || '--'}</span></td>
            <td><span class="state-pill ${cfg.cls}">${cfg.label}${errFlag}</span></td>
        </tr>`;
    }).join('');
}

// ════════════════════════════════════════════════════════════════════
// MAIN POLLING LOOP — interval 5 detik untuk chart & bubble
// ════════════════════════════════════════════════════════════════════
let espWasOnline = null;
let pulseOn = true;

async function pollSensor() {
    // Status server
    const status = await API.fetchStatus();
    if (status) {
        isRunning = status.running;
        updateStartStopUI(status.running);

        const pulse = document.getElementById('pulse-icon');
        if (pulse) {
            if (status.espOnline) {
                pulse.className = 'pulse-icon online';
                pulse.title = 'ESP32 Online';
            } else {
                pulse.className = 'pulse-icon offline';
                pulse.title = 'ESP32 Offline';
            }
        }

        // ESP reconnect: update chart
        if (espWasOnline === false && status.espOnline) {
            console.log('[ESP] Kembali online');
        }
        espWasOnline = status.espOnline;
    }

    // Data sensor terbaru
    const data = await API.getData();
    if (data && data.length > 0) {
        updateDashboard(data[0]);   // data[0] = entry terbaru
    } else if (!status?.espOnline) {
        // ESP offline — putus garis chart
        window.pushChartPoint(null);
    }
}

// ════════════════════════════════════════════════════════════════════
// INISIALISASI
// ════════════════════════════════════════════════════════════════════
(async function init() {
    // Poll sensor tiap 5 detik (sesuai interval MQTT Arduino)
    await pollSensor();
    setInterval(pollSensor, 5000);

    // Poll tabel dengan interval yang bisa dikonfigurasi
    await fetchTableData();
    tableIntervalId = setInterval(fetchTableData, tableIntervalSec * 1000);
})();

// Expose untuk HTML inline handlers
window.toggleSettingsPanel = toggleSettingsPanel;
window.simpanServerUrl     = simpanServerUrl;
window.applyTableInterval  = applyTableInterval;
window.toggleStartStop     = toggleStartStop;
window.downloadData        = downloadData;