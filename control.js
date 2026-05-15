/**
 * control.js — Remote Control System v2.0
 * =========================================
 * Fitur:
 *   - Socket.IO realtime bidirectional (dengan SSE fallback)
 *   - State manager terpusat
 *   - Auto/Manual mode toggle
 *   - Remote control: Lampu 1+2, Kipas, Motor
 *   - Failsafe override display
 *   - Reconnect automatic + retry queue
 *   - Anti-duplicate event
 *   - Command logger + history
 *   - Persistence via localStorage
 *   - Optimistic UI update
 *
 * Sinkronisasi Arduino MQTT topics (TIDAK DIUBAH):
 *   inkubator/cmd/lampu → {state: "ON"|"OFF"|"AUTO"}
 *   inkubator/cmd/kipas → {state: "ON"|"OFF"|"AUTO"}
 *   inkubator/cmd/motor → {trigger: true}
 *
 * Tidak ada modifikasi pada chart.js, script.js, atau tampilan lama.
 */

// ─── GUARD: jalankan satu kali ────────────────────────────────────────────────
if (window._ctrlInitialized) {
    console.warn('[CTRL] control.js sudah dimuat sebelumnya — skip');
} else {
    window._ctrlInitialized = true;
    initRemoteControl();
}

function initRemoteControl() {

// ─── CONSTANTS ────────────────────────────────────────────────────────────────
const MANUAL_TIMEOUT_MS = 30 * 60 * 1000; // 30 menit (sesuai Arduino)
const CMD_DEBOUNCE_MS   = 300;             // debounce tombol
const CMD_LOG_MAX       = 50;
const STORAGE_KEY_CTRL  = 'inkCtrlState';

// ─── LOGGER ───────────────────────────────────────────────────────────────────
const ctrlLogger = {
    info:  (...a) => console.log ('[CTRL]',  ...a),
    warn:  (...a) => console.warn('[CTRL]',  ...a),
    error: (...a) => console.error('[CTRL]', ...a),
};

// ─── STATE ────────────────────────────────────────────────────────────────────
const ctrlState = {
    mode:     'AUTO',
    lampu:    'AUTO',
    kipas:    'AUTO',
    motor:    'IDLE',
    failsafe: false,
    lastUpdateAt: null,
};

let socketConn      = null;
let socketConnected = false;
let manualStartedAt = 0;
let cmdQueue        = [];
let cmdLog          = [];
let _pendingCmds    = {};    // device → timer (debounce)
let _optimisticState = {};   // device → { value, ts }

// ─── LOAD PERSISTED STATE ─────────────────────────────────────────────────────
function loadPersistedCtrl() {
    try {
        const s = localStorage.getItem(STORAGE_KEY_CTRL);
        if (s) {
            const parsed = JSON.parse(s);
            Object.assign(ctrlState, parsed);
            if (ctrlState.mode === 'MANUAL') manualStartedAt = Date.now() - (Date.now() - (parsed._manualTs || Date.now()));
        }
    } catch {}
}

function savePersistedCtrl() {
    try {
        localStorage.setItem(STORAGE_KEY_CTRL, JSON.stringify({
            ...ctrlState,
            _manualTs: manualStartedAt,
        }));
    } catch {}
}

loadPersistedCtrl();

// ─── SOCKET.IO CONNECTION ─────────────────────────────────────────────────────
function connectSocket() {
    // Paksa HTTP fallback — Socket.IO tidak kompatibel dengan Railway
    ctrlLogger.info('Menggunakan HTTP + SSE fallback');
    startHttpFallback();
    updateConnStatus(true);
    return;

    // eslint-disable-next-line no-unreachable
    if (typeof io === 'undefined') {
        ctrlLogger.warn('Socket.IO tidak tersedia — pakai HTTP fallback');
        startHttpFallback();
        return;
    }

    const serverUrl = (function() {
        const saved = localStorage.getItem('backendUrl');
        return (saved && saved.trim()) ? saved.replace(/\/$/, '') : window.location.origin;
    })();

    ctrlLogger.info('Socket.IO connecting:', serverUrl);

    try {
        socketConn = io(serverUrl, {
            reconnection:        true,
            reconnectionAttempts: Infinity,
            reconnectionDelay:   1000,
            reconnectionDelayMax: 10000,
            timeout:             10000,
        });

        socketConn.on('connect', () => {
            socketConnected = true;
            ctrlLogger.info('Socket.IO terhubung:', socketConn.id);
            updateConnStatus(true);
            // Flush retry queue
            flushCmdQueue();
        });

        socketConn.on('disconnect', (reason) => {
            socketConnected = false;
            ctrlLogger.warn('Socket.IO disconnect:', reason);
            updateConnStatus(false);
        });

        socketConn.on('reconnect', (n) => {
            ctrlLogger.info('Socket.IO reconnect attempt:', n);
        });

        // Inisialisasi state dari server
        socketConn.on('init', (data) => {
            ctrlLogger.info('Socket.IO init:', data);
            if (data.ctrlState) syncCtrlState(data.ctrlState);
        });

        // Update state control realtime
        socketConn.on('ctrl', (data) => {
            if (data.ctrlState) syncCtrlState(data.ctrlState);
        });

        // Acknowledgement command
        socketConn.on('cmdAck', (ack) => {
            ctrlLogger.info('cmdAck:', ack);
            addCmdLog(ack.device || '--', ack.action || '--', ack.result || '--', ack.reason);
        });

        // Data sensor — update status realtime
        socketConn.on('data', (payload) => {
            onSensorData(payload);
        });

        // Status ESP
        socketConn.on('status', (status) => {
            ctrlLogger.info('Socket status:', status);
        });

        // Notif dari Arduino
        socketConn.on('notif', (notif) => {
            ctrlLogger.warn('Notif Arduino:', notif);
            showNotif(notif.alert || notif.pesan || JSON.stringify(notif));
        });

        // Arduino state dari MQTT inkubator/state
        socketConn.on('arduinoState', (data) => {
            if (data.arduinoState) onArduinoState(data.arduinoState);
        });

    } catch (e) {
        ctrlLogger.error('Socket.IO init gagal:', e.message);
        startHttpFallback();
    }
}

// ─── HTTP FALLBACK POLLING ─────────────────────────────────────────────────────
let _httpFallbackTimer = null;

function startHttpFallback() {
    if (_httpFallbackTimer) return;
    ctrlLogger.info('HTTP polling fallback aktif');
    _httpFallbackTimer = setInterval(async () => {
        try {
            const res = await fetch(getApiUrl('/api/ctrl') + '?t=' + Date.now());
            if (res.ok) {
                const data = await res.json();
                syncCtrlState(data);
            }
        } catch {}
    }, 3000);
}

function stopHttpFallback() {
    if (_httpFallbackTimer) {
        clearInterval(_httpFallbackTimer);
        _httpFallbackTimer = null;
    }
}

function getApiUrl(path) {
    if (typeof window.getApiUrl === 'function') return window.getApiUrl(path);
    const saved = localStorage.getItem('backendUrl');
    return (saved && saved.trim()) ? saved.replace(/\/$/, '') + path : path;
}

// ─── STATE SYNC ───────────────────────────────────────────────────────────────
function syncCtrlState(remote) {
    if (!remote) return;
    const prevMode    = ctrlState.mode;
    const prevFailsafe = ctrlState.failsafe;

    Object.assign(ctrlState, remote);

    // Mode baru MANUAL → mulai timer
    if (ctrlState.mode === 'MANUAL' && prevMode !== 'MANUAL') {
        manualStartedAt = Date.now();
    }

    savePersistedCtrl();
    renderControlUI();

    if (prevFailsafe !== ctrlState.failsafe) {
        renderFailsafeAlert();
    }
}

// ─── SENSOR DATA HANDLER ──────────────────────────────────────────────────────
function onSensorData(d) {
    if (!d) return;
    // Update status chip last update
    const el = document.getElementById('ctrl-last-update');
    if (el) {
        const t = d.waktu ? new Date(d.waktu).toLocaleTimeString('id-ID', { hour12: false }) : '--';
        el.textContent = `UPDATE: ${t}`;
    }
    // Sync mode badges dari data sensor (Arduino melaporkan modeLampu / modeKipas)
    if (d.modeLampu) updateDeviceStatus('lampu', d.modeLampu === 'AUTO' ? 'AUTO' : d.lampu12 || ctrlState.lampu);
    if (d.modeKipas) updateDeviceStatus('kipas', d.modeKipas === 'AUTO' ? 'AUTO' : d.kipas || ctrlState.kipas);
    updateDeviceStatus('motor', d.motor === 'AKTIF' ? 'AKTIF' : 'IDLE');
}

function onArduinoState(s) {
    // Arduino melaporkan state internal (dari MQTT inkubator/state)
    if (s.emergency) {
        const emergencyEl = document.getElementById('ctrl-emergency-active');
        if (emergencyEl) emergencyEl.style.display = 'flex';
    }
}

// ─── COMMAND SENDER ───────────────────────────────────────────────────────────
function sendCommand(device, action, fromDebounce) {
    // Debounce rapid clicks
    if (!fromDebounce) {
        if (_pendingCmds[device]) clearTimeout(_pendingCmds[device]);
        _pendingCmds[device] = setTimeout(() => {
            delete _pendingCmds[device];
            sendCommand(device, action, true);
        }, CMD_DEBOUNCE_MS);
        // Optimistic update segera
        applyOptimistic(device, action);
        return;
    }

    const cmd = { device, action, clientId: getClientId() };

    if (socketConnected && socketConn) {
        ctrlLogger.info(`Socket.IO send: ${device} → ${action}`);
        socketConn.emit('control', cmd);
    } else {
        // Antri command — akan dikirim saat reconnect / via HTTP
        cmdQueue.push({ cmd, ts: Date.now() });
        sendCommandHttp(cmd);   // Coba HTTP langsung
    }

    addCmdLog(device, action, 'PENDING', null);
}

async function sendCommandHttp(cmd) {
    try {
        const res = await fetch(getApiUrl('/api/ctrl'), {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify(cmd),
        });
        const data = await res.json();
        ctrlLogger.info(`HTTP cmd result:`, data);
        addCmdLog(cmd.device, cmd.action, data.ok ? 'OK' : 'REJECTED', data.reason);
        if (data.ok && data.ctrlState) syncCtrlState(data.ctrlState);
    } catch (e) {
        ctrlLogger.error('HTTP cmd gagal:', e.message);
        addCmdLog(cmd.device, cmd.action, 'ERROR', e.message);
    }
}

function flushCmdQueue() {
    if (cmdQueue.length === 0) return;
    ctrlLogger.info(`Flush ${cmdQueue.length} queued commands`);
    const stale = 30000;
    const now   = Date.now();
    cmdQueue = cmdQueue.filter(item => now - item.ts < stale);
    cmdQueue.forEach(item => {
        if (socketConn && socketConnected) socketConn.emit('control', item.cmd);
    });
    cmdQueue = [];
}

// ─── MODE SWITCH ──────────────────────────────────────────────────────────────
function setMode(mode) {
    ctrlLogger.info('Set mode:', mode);

    if (socketConnected && socketConn) {
        socketConn.emit('setMode', { mode });
    } else {
        fetch(getApiUrl('/api/mode'), {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify({ mode, clientId: getClientId() }),
        }).then(r => r.json()).then(d => {
            if (d.ok && d.ctrlState) syncCtrlState(d.ctrlState);
        }).catch(e => ctrlLogger.error('setMode HTTP gagal:', e.message));
    }

    // Optimistic
    ctrlState.mode = mode;
    if (mode === 'AUTO') { ctrlState.lampu = 'AUTO'; ctrlState.kipas = 'AUTO'; manualStartedAt = 0; }
    else                 { manualStartedAt = Date.now(); }
    savePersistedCtrl();
    renderControlUI();
}

// ─── EMERGENCY ALL-OFF ────────────────────────────────────────────────────────
function emergencyAllOff() {
    ctrlLogger.warn('EMERGENCY ALL-OFF triggered');
    sendCommand('lampu', 'AUTO', true);
    sendCommand('kipas',  'AUTO', true);
    setMode('AUTO');
    addCmdLog('SYSTEM', 'EMERGENCY_AUTO', 'OK', null);
}

// ─── OPTIMISTIC UI ────────────────────────────────────────────────────────────
function applyOptimistic(device, action) {
    _optimisticState[device] = { value: action, ts: Date.now() };
    updateDeviceStatus(device, action);
    setCardBusy(device, true);
    setTimeout(() => {
        setCardBusy(device, false);
        delete _optimisticState[device];
    }, 2000);
}

function updateDeviceStatus(device, value) {
    const dotEl    = document.getElementById(`ctrl-dot-${device}`);
    const statusEl = document.getElementById(`ctrl-status-${device}`);

    if (dotEl) {
        dotEl.className = 'ctrl-status-dot';
        if (value === 'ON' || value === 'AKTIF') dotEl.classList.add('on');
        else if (value === 'AUTO')               dotEl.classList.add('auto');
        else                                     dotEl.classList.add('off');
    }

    if (statusEl) {
        statusEl.className = 'ctrl-status-text';
        if (value === 'ON' || value === 'AKTIF') {
            statusEl.textContent = '● AKTIF';
            statusEl.classList.add('status-on');
        } else if (value === 'AUTO') {
            statusEl.textContent = '◌ AUTO';
            statusEl.classList.add('status-auto');
        } else if (value === 'IDLE') {
            statusEl.textContent = '○ IDLE';
        } else {
            statusEl.textContent = '○ OFF';
            statusEl.classList.add('status-off');
        }
    }

    // Update button active state
    ['ON', 'OFF', 'AUTO'].forEach(act => {
        const btn = document.getElementById(`ctrl-btn-${device}-${act.toLowerCase()}`);
        if (!btn) return;
        btn.classList.remove('active-on', 'active-off', 'active-auto');
        if (act === value) {
            if (act === 'ON')   btn.classList.add('active-on');
            if (act === 'OFF')  btn.classList.add('active-off');
            if (act === 'AUTO') btn.classList.add('active-auto');
        }
    });
}

function setCardBusy(device, busy) {
    const dot = document.getElementById(`ctrl-dot-${device}`);
    if (busy) dot?.classList.add('busy');
    else      dot?.classList.remove('busy');
}

// ─── RENDER CONTROL UI ────────────────────────────────────────────────────────
function renderControlUI() {
    const isManual = ctrlState.mode === 'MANUAL';

    // Mode buttons
    const btnAuto   = document.getElementById('mode-btn-auto');
    const btnManual = document.getElementById('mode-btn-manual');
    if (btnAuto) {
        btnAuto.classList.toggle('active', !isManual);
        btnAuto.classList.toggle('auto',    !isManual);
    }
    if (btnManual) {
        btnManual.classList.toggle('active', isManual);
        btnManual.classList.toggle('manual', isManual);
    }

    // Enable/disable control buttons
    const controlBtns = document.querySelectorAll('.ctrl-btn, .ctrl-btn-trigger');
    controlBtns.forEach(btn => {
        btn.disabled = !isManual || ctrlState.failsafe;
    });

    // Toggle switches
    ['lampu', 'kipas'].forEach(dev => {
        const sw = document.getElementById(`ctrl-toggle-${dev}`);
        if (sw) {
            sw.disabled = !isManual || ctrlState.failsafe;
            sw.checked  = (ctrlState[dev] === 'ON');
        }
        updateDeviceStatus(dev, ctrlState[dev] || 'AUTO');
    });

    updateDeviceStatus('motor', ctrlState.motor);

    // Failsafe badge
    renderFailsafeAlert();

    // Manual timeout bar
    renderManualTimeout();

    // Mode chip di status panel
    const modeChip = document.getElementById('ctrl-chip-mode');
    if (modeChip) {
        modeChip.textContent = isManual ? 'MANUAL MODE' : 'AUTO MODE';
        modeChip.className   = 'status-chip ' + (isManual ? 'chip-manual' : 'chip-auto');
    }
}

function renderFailsafeAlert() {
    const badge = document.getElementById('ctrl-failsafe-badge');
    if (badge) {
        badge.className = 'failsafe-badge ' + (ctrlState.failsafe ? 'active' : 'inactive');
        badge.textContent = ctrlState.failsafe ? '⚠ FAILSAFE AKTIF' : 'FAILSAFE: CLEAR';
    }
    const emergencyBar = document.getElementById('ctrl-emergency-active');
    if (emergencyBar) {
        emergencyBar.style.display = ctrlState.failsafe ? 'flex' : 'none';
    }
}

let _manualTimeoutTimer = null;

function renderManualTimeout() {
    const bar    = document.getElementById('ctrl-manual-timeout-fill');
    const label  = document.getElementById('ctrl-manual-timeout-label');
    if (!bar || !label) return;

    if (ctrlState.mode !== 'MANUAL' || manualStartedAt === 0) {
        bar.style.width = '0%';
        label.textContent = '';
        if (_manualTimeoutTimer) { clearInterval(_manualTimeoutTimer); _manualTimeoutTimer = null; }
        return;
    }

    function tick() {
        const elapsed  = Date.now() - manualStartedAt;
        const pct      = Math.min(100, (elapsed / MANUAL_TIMEOUT_MS) * 100);
        const remaining = Math.max(0, MANUAL_TIMEOUT_MS - elapsed);
        const rm = Math.ceil(remaining / 60000);
        bar.style.width = pct + '%';
        label.textContent = `AUTO kembali dalam ${rm} mnt`;

        if (remaining <= 0) {
            // Arduino sudah auto-reset — sync state
            ctrlState.mode = 'AUTO';
            ctrlState.lampu = 'AUTO';
            ctrlState.kipas = 'AUTO';
            savePersistedCtrl();
            renderControlUI();
            if (_manualTimeoutTimer) { clearInterval(_manualTimeoutTimer); _manualTimeoutTimer = null; }
        }
    }

    tick();
    if (!_manualTimeoutTimer) {
        _manualTimeoutTimer = setInterval(tick, 10000);
    }
}

// ─── CMD LOG ──────────────────────────────────────────────────────────────────
function addCmdLog(device, action, result, reason) {
    const entry = {
        ts: new Date().toLocaleTimeString('id-ID', { hour12: false }),
        device, action, result, reason,
    };
    cmdLog.unshift(entry);
    if (cmdLog.length > CMD_LOG_MAX) cmdLog.pop();
    renderCmdLog();
}

function renderCmdLog() {
    const container = document.getElementById('ctrl-log-entries');
    if (!container) return;

    const frag = document.createDocumentFragment();
    cmdLog.slice(0, 20).forEach(e => {
        const div = document.createElement('div');
        div.className = 'log-entry';
        const resultClass = e.result === 'OK' || e.result === 'OK_NO_MQTT' ? 'ok'
                          : e.result === 'REJECTED' || e.result === 'ERROR' ? 'rejected'
                          : e.result === 'FAILSAFE_OVERRIDE' ? 'override' : '';
        div.innerHTML = `
            <span class="log-ts">${e.ts}</span>
            <span class="log-dev">${e.device}</span>
            <span class="log-act">${e.action}</span>
            <span class="log-result ${resultClass}">${e.result}</span>
            ${e.reason ? `<span class="log-reason">${e.reason}</span>` : ''}
        `;
        frag.appendChild(div);
    });
    container.innerHTML = '';
    container.appendChild(frag);
}

// ─── CONNECTION STATUS ────────────────────────────────────────────────────────
function updateConnStatus(online) {
    const chip = document.getElementById('ctrl-chip-conn');
    if (!chip) return;
    chip.textContent  = online ? 'HTTP: ONLINE' : 'HTTP: OFFLINE';
    chip.className    = 'status-chip ' + (online ? 'chip-online' : 'chip-offline');
}

// ─── NOTIF ────────────────────────────────────────────────────────────────────
function showNotif(msg) {
    const el = document.getElementById('ctrl-notif-banner');
    if (!el) return;
    el.textContent = '⚠ ' + msg;
    el.style.display = 'block';
    setTimeout(() => { el.style.display = 'none'; }, 8000);
}

// ─── CLIENT ID ────────────────────────────────────────────────────────────────
function getClientId() {
    let id = sessionStorage.getItem('ctrlClientId');
    if (!id) {
        id = 'web-' + Math.random().toString(36).slice(2, 10);
        sessionStorage.setItem('ctrlClientId', id);
    }
    return id;
}

// ─── BUILD HTML — inject control panel ke DOM ─────────────────────────────────
function buildControlPanel() {
    const container = document.getElementById('remote-control-section');
    if (!container) {
        ctrlLogger.warn('Element #remote-control-section tidak ditemukan');
        return;
    }

    container.innerHTML = `
        <!-- Notif Banner -->
        <div id="ctrl-notif-banner" style="display:none;padding:10px 16px;background:rgba(239,68,68,0.12);
             border:1px solid rgba(239,68,68,0.3);border-radius:6px;color:#ef4444;font-size:11px;
             letter-spacing:1px;margin-bottom:16px;"></div>

        <!-- Status Panel -->
        <div class="status-panel">
            <span id="ctrl-chip-conn"   class="status-chip chip-online">HTTP: ONLINE</span>
            <span id="ctrl-chip-mode"   class="status-chip chip-auto">AUTO MODE</span>
            <span id="ctrl-failsafe-badge" class="failsafe-badge inactive">FAILSAFE: CLEAR</span>
            <span id="ctrl-chip-mqtt"   class="status-chip chip-neutral">MQTT</span>
            <span id="ctrl-last-update" class="status-chip chip-neutral" style="margin-left:auto;">--</span>
        </div>

        <!-- Emergency Bar (hidden by default) -->
        <div id="ctrl-emergency-active" class="emergency-bar" style="display:none;">
            <span class="emergency-bar-label">⚠ KONDISI BAHAYA — FAILSAFE OVERRIDE AKTIF — SEMUA DEVICE KEMBALI KE AUTO</span>
            <button class="btn-emergency-off" onclick="window._ctrlEmergencyOff()">RESET AUTO</button>
        </div>

        <!-- Mode Bar -->
        <div class="mode-bar">
            <span class="mode-label">MODE KONTROL</span>
            <div class="mode-btn-group">
                <button id="mode-btn-auto"   class="mode-btn active auto"
                    onclick="window._ctrlSetMode('AUTO')">AUTO</button>
                <button id="mode-btn-manual" class="mode-btn"
                    onclick="window._ctrlSetMode('MANUAL')">MANUAL</button>
            </div>
            <div class="manual-timeout-row" id="ctrl-manual-timeout-row">
                <span id="ctrl-manual-timeout-label" style="white-space:nowrap;"></span>
                <div class="manual-timeout-bar">
                    <div class="manual-timeout-fill" id="ctrl-manual-timeout-fill" style="width:0%;"></div>
                </div>
            </div>
        </div>

        <!-- Control Grid -->
        <div class="control-grid">

            <!-- Lampu 1+2 -->
            <div class="ctrl-card" id="ctrl-card-lampu">
                <div class="ctrl-card-header">
                    <span class="ctrl-device-name">Lampu 1+2</span>
                    <span class="ctrl-status-dot auto" id="ctrl-dot-lampu"></span>
                </div>
                <label class="toggle-row">
                    <span class="toggle-label-text">Power</span>
                    <label class="toggle-switch">
                        <input type="checkbox" id="ctrl-toggle-lampu" disabled
                            onchange="window._ctrlToggle('lampu', this.checked)">
                        <span class="toggle-track"></span>
                    </label>
                </label>
                <div class="ctrl-btn-row">
                    <button id="ctrl-btn-lampu-on"   class="ctrl-btn btn-on"   disabled
                        onclick="window._ctrlCmd('lampu','ON')">ON</button>
                    <button id="ctrl-btn-lampu-off"  class="ctrl-btn btn-off"  disabled
                        onclick="window._ctrlCmd('lampu','OFF')">OFF</button>
                    <button id="ctrl-btn-lampu-auto" class="ctrl-btn btn-auto active-auto" disabled
                        onclick="window._ctrlCmd('lampu','AUTO')">AUTO</button>
                </div>
                <span class="ctrl-status-text status-auto" id="ctrl-status-lampu">◌ AUTO</span>
                <span style="font-size:9px;color:#333;letter-spacing:0.5px;">L3 ALWAYS ON — tidak dapat dikontrol</span>
            </div>

            <!-- Kipas / Fan -->
            <div class="ctrl-card" id="ctrl-card-kipas">
                <div class="ctrl-card-header">
                    <span class="ctrl-device-name">Kipas / Fan</span>
                    <span class="ctrl-status-dot auto" id="ctrl-dot-kipas"></span>
                </div>
                <label class="toggle-row">
                    <span class="toggle-label-text">Power</span>
                    <label class="toggle-switch">
                        <input type="checkbox" id="ctrl-toggle-kipas" disabled
                            onchange="window._ctrlToggle('kipas', this.checked)">
                        <span class="toggle-track"></span>
                    </label>
                </label>
                <div class="ctrl-btn-row">
                    <button id="ctrl-btn-kipas-on"   class="ctrl-btn btn-on"   disabled
                        onclick="window._ctrlCmd('kipas','ON')">ON</button>
                    <button id="ctrl-btn-kipas-off"  class="ctrl-btn btn-off"  disabled
                        onclick="window._ctrlCmd('kipas','OFF')">OFF</button>
                    <button id="ctrl-btn-kipas-auto" class="ctrl-btn btn-auto active-auto" disabled
                        onclick="window._ctrlCmd('kipas','AUTO')">AUTO</button>
                </div>
                <span class="ctrl-status-text status-auto" id="ctrl-status-kipas">◌ AUTO</span>
            </div>

            <!-- Motor -->
            <div class="ctrl-card" id="ctrl-card-motor">
                <div class="ctrl-card-header">
                    <span class="ctrl-device-name">Motor Telur</span>
                    <span class="ctrl-status-dot off" id="ctrl-dot-motor"></span>
                </div>
                <div style="font-size:10px;color:#555;letter-spacing:1px;margin-bottom:4px;">
                    Jadwal auto: tiap 3 jam · 12.5 detik
                </div>
                <button class="ctrl-btn-trigger" id="ctrl-btn-motor-trigger" disabled
                    onclick="window._ctrlMotorTrigger()">
                    ▶ TRIGGER SEKARANG
                </button>
                <span class="ctrl-status-text" id="ctrl-status-motor">○ IDLE</span>
                <span style="font-size:9px;color:#333;letter-spacing:0.5px;">
                    Range aman: 36°C – 39.5°C · Emergency lock diblokir
                </span>
            </div>

            <!-- System Status -->
            <div class="ctrl-card">
                <div class="ctrl-card-header">
                    <span class="ctrl-device-name">System</span>
                    <span class="ctrl-status-dot" id="ctrl-dot-system"></span>
                </div>
                <div style="display:flex;flex-direction:column;gap:6px;">
                    <div style="display:flex;justify-content:space-between;align-items:center;">
                        <span style="font-size:10px;color:#555;letter-spacing:1px;">MQTT</span>
                        <span id="ctrl-sys-mqtt" style="font-size:10px;color:#444;letter-spacing:1px;">--</span>
                    </div>
                    <div style="display:flex;justify-content:space-between;align-items:center;">
                        <span style="font-size:10px;color:#555;letter-spacing:1px;">SSE CLIENTS</span>
                        <span id="ctrl-sys-sse" style="font-size:10px;color:#444;letter-spacing:1px;">--</span>
                    </div>
                    <div style="display:flex;justify-content:space-between;align-items:center;">
                        <span style="font-size:10px;color:#555;letter-spacing:1px;">LAST CMD</span>
                        <span id="ctrl-sys-lastcmd" style="font-size:10px;color:#444;letter-spacing:0.5px;max-width:100px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">--</span>
                    </div>
                </div>
            </div>

        </div>

        <!-- Command Log -->
        <div class="log-panel">
            <div class="log-panel-title">COMMAND LOG</div>
            <div class="log-entries" id="ctrl-log-entries"></div>
        </div>
    `;

    // Expose ke window untuk onclick handlers
    window._ctrlCmd          = (device, action) => sendCommand(device, action);
    window._ctrlToggle       = (device, checked) => sendCommand(device, checked ? 'ON' : 'OFF');
    window._ctrlMotorTrigger = () => {
        const btn = document.getElementById('ctrl-btn-motor-trigger');
        if (btn) { btn.classList.add('triggered'); setTimeout(() => btn.classList.remove('triggered'), 500); }
        sendCommand('motor', 'TRIGGER');
    };
    window._ctrlSetMode      = (mode) => setMode(mode);
    window._ctrlEmergencyOff = () => emergencyAllOff();

    renderControlUI();
    ctrlLogger.info('Control panel built');
}

// ─── SYSTEM STATUS POLLING (ringan) ──────────────────────────────────────────
async function pollSystemStatus() {
    try {
        const res = await fetch(getApiUrl('/api/status') + '?t=' + Date.now());
        if (!res.ok) return;
        const data = await res.json();

        // MQTT status chip
        const mqttChip = document.getElementById('ctrl-chip-mqtt');
        if (mqttChip) {
            mqttChip.textContent = data.mqttOk ? 'MQTT: OK' : 'MQTT: OFFLINE';
            mqttChip.className   = 'status-chip ' + (data.mqttOk ? 'chip-mqtt-ok' : 'chip-offline');
        }
        const sysMqtt = document.getElementById('ctrl-sys-mqtt');
        if (sysMqtt) sysMqtt.textContent = data.mqttOk ? 'ONLINE' : 'OFFLINE';

        const sysSse = document.getElementById('ctrl-sys-sse');
        if (sysSse) sysSse.textContent = data.sseClients ?? '--';

        // Sync ctrl state dari status
        if (data.ctrlState) syncCtrlState(data.ctrlState);

    } catch {}
}
// Dijalankan dari init() setelah panel ter-render

// ─── SSE SUBSCRIPTION (subscribe ke event ctrl dari server) ──────────────────
function subscribeSSECtrl() {
    if (typeof window.API !== 'undefined' && window.API.on) {
        // Integrasikan dengan api.js jika ada
        window.API.on('ctrl', (data) => {
            if (data.ctrlState) syncCtrlState(data.ctrlState);
        });
        window.API.on('notif', (data) => {
            showNotif(data.alert || data.pesan || JSON.stringify(data));
        });
        window.API.on('arduinoState', (data) => {
            if (data.arduinoState) onArduinoState(data.arduinoState);
        });
        ctrlLogger.info('SSE ctrl handlers terpasang via window.API');
    } else {
        // Fallback: buat SSE connection sendiri jika window.API tidak tersedia
        ctrlLogger.info('window.API tidak tersedia — SSE standalone');
        // Socket.IO sudah handle ini, tidak perlu SSE ganda
    }
}

// ─── INIT ─────────────────────────────────────────────────────────────────────
function init() {
    buildControlPanel();
    subscribeSSECtrl();
    connectSocket();

    // Last cmd updater
    setInterval(() => {
        if (cmdLog.length > 0) {
            const el = document.getElementById('ctrl-sys-lastcmd');
            if (el) el.textContent = `${cmdLog[0].device}:${cmdLog[0].action}`;
        }
    }, 2000);

    // Poll status segera setelah panel render
    setTimeout(() => {
        pollSystemStatus();
        setInterval(pollSystemStatus, 5000);
    }, 500);

    ctrlLogger.info('✅ Remote Control System v2.0 initialized');
}

// ─── BOOT ─────────────────────────────────────────────────────────────────────
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}

} // end initRemoteControl()