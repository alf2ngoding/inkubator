/**
 * script.js — Dashboard Inkubator v4.1
 * ======================================
 * FIXES v4.1:
 *   [FIX-1] CSV filter field: row.timestamp → row._ts || row.timestamp
 *           Server menyimpan field _ts (bukan timestamp), filter tanggal/jam sekarang benar.
 *   [FIX-2] d.waktu di-parse sebagai ISO di ctrl-last-update → langsung pakai string HH:MM:SS
 *
 * FEATURES (tidak berubah dari v4.0):
 *   - Data tidak masuk tabel → subscribe API 'data' event dengan benar
 *   - "Menghubungkan..." tidak hilang → handle 'connected' event
 *   - Tabel max 50 baris, FIFO (data lama dibuang otomatis)
 *   - Interval masuk data ke tabel: bisa diset (15s, 30s, 1m, 2m, 5m)
 *   - Download CSV dengan filter tanggal + range jam
 *
 * Bergantung pada: api.js (dimuat lebih dulu), chart.js (Chart instance: window.myChart)
 */

(function () {
    'use strict';

    // ── REALTIME CLOCK ────────────────────────────────────────────────────────
    function startClock() {
        function tick() {
            const el = document.getElementById('realtime-clock');
            if (!el) return;
            const now = new Date();
            const hh  = String(now.getHours()).padStart(2, '0');
            const mm  = String(now.getMinutes()).padStart(2, '0');
            const ss  = String(now.getSeconds()).padStart(2, '0');
            el.textContent = `${hh}:${mm}:${ss}`;
        }
        tick();
        setInterval(tick, 1000);
    }
    startClock();

    // ── KONSTANTA ─────────────────────────────────────────────────────────────
    const MAX_TABLE_ROWS  = 50;
    const MAX_CHART_PTS   = 300;

    // ── STATE ─────────────────────────────────────────────────────────────────
    let tableBuffer = [];          // Array data untuk tabel, max 50
    let tableIntervalSec = 15;     // Interval default sesuai sensor Arduino
    let lastTableUpdate  = 0;      // Timestamp last row ditambah

    // ── WAIT UNTUK API ────────────────────────────────────────────────────────
    function waitAPI(cb) {
        if (window.API) { cb(); return; }
        document.addEventListener('DOMContentLoaded', () => {
            const t = setInterval(() => {
                if (window.API) { clearInterval(t); cb(); }
            }, 50);
        });
    }

    // ── UTILITY ───────────────────────────────────────────────────────────────
    function fmtSuhu(v) {
        if (v === null || v === undefined || isNaN(v)) return '--';
        return parseFloat(v).toFixed(1);
    }
    function fmtHumi(v) {
        if (v === null || v === undefined || isNaN(v)) return '--';
        return parseFloat(v).toFixed(1);
    }
    function badgeClass(val, type) {
        if (type === 'lampu' || type === 'kipas') {
            return val === 'ON' ? 'badge-on' : 'badge-off';
        }
        if (type === 'motor') {
            return val === 'AKTIF' ? 'badge-on' : 'badge-off';
        }
        return 'badge-off';
    }
    function stateColor(state) {
        const map = {
            RELAY_STUCK: '#ef4444', SENSOR_FAILSAFE: '#ef4444', EMERGENCY: '#ef4444',
            TREND_ALARM: '#eab308', SENSOR_ERR: '#eab308', STARTUP: '#8a9099',
            MANUAL: '#3b82f6', COOLDOWN: '#14b8a6', COOLING: '#14b8a6',
            STABLE: '#22c55e', HEATING_MILD: '#f97316', HEATING_STRONG: '#f97316',
        };
        return map[state] || '#666';
    }

    // ── TABEL ─────────────────────────────────────────────────────────────────
    function renderTable() {
        const tbody = document.getElementById('dataTableBody');
        if (!tbody) return;

        if (tableBuffer.length === 0) {
            tbody.innerHTML = `
                <tr>
                    <td colspan="8" style="text-align:center;color:#555;padding:40px 0;font-family:'Space Mono',monospace;font-size:12px;">
                        Menunggu data dari Arduino...
                    </td>
                </tr>`;
            return;
        }

        tbody.innerHTML = tableBuffer.map((d, i) => {
            const isNew = i === 0;
            return `<tr class="${isNew ? 'row-new' : ''}">
                <td>${d.waktu || '--'}</td>
                <td>${fmtSuhu(d.suhu)} °C</td>
                <td>${fmtHumi(d.humi)} %</td>
                <td><span class="badge ${badgeClass(d.lampu12, 'lampu')}">${d.lampu12 || '--'}</span></td>
                <td><span class="badge ${badgeClass(d.lampu3, 'lampu')}">${d.lampu3 || '--'}</span></td>
                <td><span class="badge ${badgeClass(d.kipas, 'kipas')}">${d.kipas || '--'}</span></td>
                <td><span class="badge ${badgeClass(d.motor, 'motor')}">${d.motor || '--'}</span></td>
                <td><span class="state-badge" style="color:${stateColor(d.state)}">${d.state || '--'}</span></td>
            </tr>`;
        }).join('');
    }

    function addTableRow(data) {
        const now = Date.now();
        // Throttle: hanya tambah baris sesuai interval yang diset user
        if (now - lastTableUpdate < tableIntervalSec * 1000) return;
        lastTableUpdate = now;

        // Tambah ke depan (terbaru di atas)
        tableBuffer.unshift({ ...data });

        // FIFO: buang data lama jika melebihi batas
        if (tableBuffer.length > MAX_TABLE_ROWS) {
            tableBuffer = tableBuffer.slice(0, MAX_TABLE_ROWS);
        }

        renderTable();
        updateTableInfo();
    }

    function updateTableInfo() {
        const el = document.getElementById('tableRowCount');
        if (el) el.textContent = `${tableBuffer.length}/${MAX_TABLE_ROWS}`;
    }

    // ── CHART ─────────────────────────────────────────────────────────────────
    function addChartPoint(data) {
        if (!window.myChart) return;
        const chart = window.myChart;
        const suhu = (data.suhu !== null && data.suhu !== undefined) ? parseFloat(data.suhu) : null;

        chart.data.labels.unshift(data.waktu || '');
        chart.data.datasets[0].data.unshift(suhu);

        if (chart.data.labels.length > MAX_CHART_PTS) {
            chart.data.labels.pop();
            chart.data.datasets[0].data.pop();
        }

        chart.update('none');
    }

    // ── STATUS CARDS ──────────────────────────────────────────────────────────
    function updateStatusCards(data) {
        // ── Bubble: suhu & humidity ──────────────────────────────────────────
        const bubbleDht = document.getElementById('bubble-dht');
        const bubbleHum = document.getElementById('bubble-hum');
        if (bubbleDht) bubbleDht.textContent = fmtSuhu(data.suhu);
        if (bubbleHum) bubbleHum.textContent = fmtHumi(data.humi);

        // ── Aktuator badges ──────────────────────────────────────────────────
        function setAkt(id, val, activeVal) {
            const el = document.getElementById(id);
            if (!el) return;
            el.textContent = val || '--';
            el.className   = 'akt-badge';
            if (val === activeVal)      el.classList.add('on');
            else if (val === 'AKTIF')   el.classList.add('aktif');
            else if (val === 'AUTO')    el.classList.add('mode');
            else if (val === 'MANUAL')  el.classList.add('manual');
            else                        el.classList.add('off');
        }

        setAkt('akt-lampu12',    data.lampu12,    'ON');
        setAkt('akt-lampu3',     data.lampu3,     'ON');
        setAkt('akt-kipas',      data.kipas,      'ON');
        setAkt('akt-motor',      data.motor,      'AKTIF');
        setAkt('akt-mode-lampu', data.modeLampu,  'AUTO');
        setAkt('akt-mode-kipas', data.modeKipas,  'AUTO');

        // ── System state badge ───────────────────────────────────────────────
        const stateEl = document.getElementById('akt-state');
        if (stateEl) {
            stateEl.textContent = data.state || '--';
            stateEl.style.color = stateColor(data.state);
            stateEl.style.borderColor = stateColor(data.state) + '44';
        }

        // ── Flags ────────────────────────────────────────────────────────────
        function setFlag(id, active, isRtc) {
            const el = document.getElementById(id);
            if (!el) return;
            el.className = 'flag';
            if (isRtc) el.classList.add(active ? 'rtc-on' : 'off');
            else       el.classList.add(active ? 'on'     : 'off');
        }

        setFlag('flag-emergency',  data.emergency,      false);
        setFlag('flag-sensor-err', data.sensorErr,      false);
        setFlag('flag-failsafe',   data.sensorFailsafe, false);
        setFlag('flag-rtc',        data.rtcOK,          true);

        // ── Navbar pulse: hijau kalau data fresh ────────────────────────────
        const pulse = document.getElementById('pulse-icon');
        if (pulse && window.espSedangOnline) {
            pulse.style.backgroundColor = '#22c55e';
            pulse.style.boxShadow       = '0 0 10px #22c55e';
        }
    }

    // ── INTERVAL SELECTOR ────────────────────────────────────────────────────
    function initIntervalSelector() {
        const sel = document.getElementById('tableIntervalSelect');
        if (!sel) return;

        // Isi options
        const opts = [
            { label: '15 detik', value: 15 },
            { label: '30 detik', value: 30 },
            { label: '1 menit',  value: 60 },
            { label: '2 menit',  value: 120 },
            { label: '5 menit',  value: 300 },
            { label: '10 menit', value: 600 },
        ];
        sel.innerHTML = opts.map(o =>
            `<option value="${o.value}" ${o.value === 15 ? 'selected' : ''}>${o.label}</option>`
        ).join('');

        sel.addEventListener('change', () => {
            tableIntervalSec = parseInt(sel.value, 10);
            lastTableUpdate  = 0; // Reset agar baris berikutnya langsung masuk
            console.log('[TABLE] Interval diubah ke:', tableIntervalSec, 'detik');
        });
    }

    // ── DOWNLOAD CSV ─────────────────────────────────────────────────────────
    function initDownloadCSV() {
        const btn = document.getElementById('btnDownloadCSV');
        if (!btn) return;

        btn.addEventListener('click', async () => {
            const startDate = document.getElementById('dlStartDate')?.value || '';
            const endDate   = document.getElementById('dlEndDate')?.value   || '';
            const startHour = document.getElementById('dlStartHour')?.value ?? '';
            const endHour   = document.getElementById('dlEndHour')?.value   ?? '';

            btn.textContent = 'Mengambil data...';
            btn.disabled = true;

            try {
                // Ambil semua data dari API
                const allData = await API.fetchData() || [];

                // Filter berdasarkan tanggal & jam jika diisi
                let filtered = allData;

                if (startDate || endDate || startHour !== '' || endHour !== '') {
                    filtered = allData.filter(row => {
                        // [FIX-1] Server simpan field _ts (ISO), bukan timestamp
                        // Fallback ke row.timestamp untuk kompatibilitas ke depan
                        const tsRaw = row._ts || row.timestamp;
                        const ts = tsRaw ? new Date(tsRaw) : null;

                        if (ts && !isNaN(ts.getTime())) {
                            const rowDate = ts.toISOString().split('T')[0]; // YYYY-MM-DD
                            const rowHour = ts.getUTCHours();

                            if (startDate && rowDate < startDate) return false;
                            if (endDate   && rowDate > endDate)   return false;
                            if (startHour !== '' && rowHour < parseInt(startHour)) return false;
                            if (endHour   !== '' && rowHour > parseInt(endHour))   return false;
                        }

                        return true;
                    });
                }

                if (filtered.length === 0) {
                    alert('Tidak ada data untuk range yang dipilih.');
                    return;
                }

                downloadAsCSV(filtered, buildFilename(startDate, endDate, startHour, endHour));

            } catch (err) {
                console.error('[CSV] Download gagal:', err);
                alert('Gagal mengambil data: ' + err.message);
            } finally {
                btn.textContent = 'Download CSV';
                btn.disabled = false;
            }
        });
    }

    function buildFilename(sd, ed, sh, eh) {
        let name = 'inkubator';
        if (sd) name += '_' + sd;
        if (ed && ed !== sd) name += '_sd_' + ed;
        if (sh !== '') name += '_jam' + sh;
        if (eh !== '' && eh !== sh) name += '-' + eh;
        name += '.csv';
        return name;
    }

    function downloadAsCSV(data, filename) {
        const headers = ['Waktu', 'Tanggal', 'Suhu (°C)', 'Humi (%)', 'Lampu 1+2', 'Lampu 3', 'Kipas', 'Motor', 'State', 'Emergency', 'SensorErr'];
        const keys    = ['waktu', 'tanggal', 'suhu', 'humi', 'lampu12', 'lampu3', 'kipas', 'motor', 'state', 'emergency', 'sensorErr'];

        const rows = data.map(row =>
            keys.map(k => {
                let val = row[k];
                // Untuk field 'tanggal' yang tidak ada di payload,
                // ekstrak dari _ts jika tersedia
                if (k === 'tanggal' && (val === null || val === undefined)) {
                    const tsRaw = row._ts || row.timestamp;
                    val = tsRaw ? tsRaw.split('T')[0] : '';
                }
                if (val === null || val === undefined) val = '';
                // Escape koma dan newline untuk CSV
                val = String(val).replace(/"/g, '""');
                if (val.includes(',') || val.includes('\n') || val.includes('"')) {
                    val = `"${val}"`;
                }
                return val;
            }).join(',')
        );

        const csv = [headers.join(','), ...rows].join('\n');
        const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' }); // BOM untuk Excel
        const url  = URL.createObjectURL(blob);
        const a    = document.createElement('a');
        a.href     = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        console.log('[CSV] Downloaded:', filename, '— rows:', data.length);
    }

    // ── KONEKSI STATUS ────────────────────────────────────────────────────────
    function setConnectionStatus(connected) {
        // connDot & connLabel tidak ada di index.html — pakai pulse-icon navbar
        const pulse = document.getElementById('pulse-icon');
        if (pulse) {
            pulse.style.backgroundColor = connected ? '#22c55e' : '#ef4444';
            pulse.style.boxShadow       = connected
                ? '0 0 10px #22c55e'
                : '0 0 10px #ef4444';
        }
        // Update connDot di logging section jika ada
        const dot = document.getElementById('connDot');
        const lbl = document.getElementById('connLabel');
        if (dot) dot.style.background = connected ? '#22c55e' : '#ef4444';
        if (lbl) lbl.textContent = connected ? 'ONLINE' : 'OFFLINE';
    }

    // ── INISIALISASI LOAD AWAL ────────────────────────────────────────────────
    async function loadInitialData() {
        const data = await API.fetchData();
        if (Array.isArray(data) && data.length > 0) {
            // Isi buffer tabel dengan data historis (maks 50)
            const slice = data.slice(0, MAX_TABLE_ROWS);
            tableBuffer = slice;
            lastTableUpdate = Date.now(); // Hindari duplikasi langsung
            renderTable();
            updateTableInfo();

            // Isi chart
            const chartSlice = data.slice(0, MAX_CHART_PTS);
            chartSlice.forEach(d => addChartPoint(d));

            // Status cards dari data terbaru
            updateStatusCards(data[0]);

            console.log('[SCRIPT] Initial data loaded:', data.length, 'rows');
        } else {
            renderTable(); // Tampilkan "menunggu data"
        }
    }

    // ── MAIN INIT ─────────────────────────────────────────────────────────────
    waitAPI(async () => {
        console.log('[SCRIPT] Inisialisasi, baseUrl:', API.getBaseUrl());

        // UI components
        initIntervalSelector();
        initDownloadCSV();

        // Set tanggal default untuk download (hari ini)
        const today = new Date().toISOString().split('T')[0];
        const sdEl = document.getElementById('dlStartDate');
        const edEl = document.getElementById('dlEndDate');
        if (sdEl) sdEl.value = today;
        if (edEl) edEl.value = today;

        // Load data awal
        await loadInitialData();

        // ── SSE EVENT HANDLERS ─────────────────────────────────────────────

        API.on('connected', () => {
            console.log('[SCRIPT] SSE connected');
            setConnectionStatus(true);
            // Hapus pesan "menghubungkan"
            const tbody = document.getElementById('dataTableBody');
            if (tbody && tableBuffer.length === 0) {
                tbody.innerHTML = `
                    <tr>
                        <td colspan="8" style="text-align:center;color:#555;padding:40px 0;font-family:'Space Mono',monospace;font-size:12px;">
                            Terhubung — menunggu data pertama dari Arduino...
                        </td>
                    </tr>`;
            }
        });

        API.on('disconnected', () => {
            setConnectionStatus(false);
        });

        API.on('data', (payload) => {
            if (!payload) return;
            console.log('[SCRIPT] Data diterima:', payload);

            updateStatusCards(payload);
            addChartPoint(payload);
            addTableRow(payload);    // FIFO max 50, throttle by interval
        });

        API.on('status', (payload) => {
            if (!payload) return;
            window.dashboardRunning = payload.running;
            window.espSedangOnline  = payload.espOnline;
            if (typeof window.updateTampilanUI === 'function') window.updateTampilanUI();
        });

        // Polling fallback juga emit 'dataArray' — gunakan untuk tabel awal
        API.on('dataArray', (arr) => {
            if (!Array.isArray(arr) || arr.length === 0) return;
            if (tableBuffer.length === 0) {
                tableBuffer = arr.slice(0, MAX_TABLE_ROWS);
                renderTable();
                updateTableInfo();
            }
        });

        console.log('[SCRIPT] script.js v4.1 siap');
    });

})();