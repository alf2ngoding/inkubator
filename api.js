/**
 * api.js — SSE + HTTP API Layer v3.0
 * ====================================
 * Layer komunikasi tunggal antara frontend dan server.
 * Dimuat SEBELUM script.js dan control.js.
 *
 * Arsitektur:
 *   1. SSE (Server-Sent Events) → realtime push dari server
 *   2. HTTP polling fallback → otomatis aktif saat SSE putus
 *   3. Event bus sederhana → script.js & control.js subscribe di sini
 *
 * Events yang di-emit:
 *   'data'         → payload sensor baru (dari SSE event: data)
 *   'status'       → { running, espOnline }
 *   'ctrl'         → { ctrlState }
 *   'notif'        → { alert, level }
 *   'arduinoState' → { arduinoState }
 *   'connected'    → SSE terhubung
 *   'disconnected' → SSE putus
 *
 * Tidak ada polling ganda — hanya satu sumber data yang aktif.
 *
 * Sinkronisasi dengan server.js:
 *   broadcastSSE('data', payload)    → event: data
 *   broadcastSSE('status', payload)  → event: status
 *   broadcastSSE('ctrl', payload)    → event: ctrl
 *   broadcastSSE('notif', payload)   → event: notif
 *   broadcastSSE('arduinoState', ..) → event: arduinoState
 */

(function () {
    'use strict';

    // ── GUARD ─────────────────────────────────────────────────────────────────
    if (window.API) {
        console.warn('[API] api.js sudah dimuat sebelumnya — skip');
        return;
    }

    // ── HELPERS ───────────────────────────────────────────────────────────────

    // URL Railway backend — ganti sesuai deployment kamu
    // localStorage 'backendUrl' bisa override ini dari UI settings
    const RAILWAY_URL = 'inkubator-production.up.railway.app';

    function getBaseUrl() {
        const saved = localStorage.getItem('backendUrl');
        // Prioritas: localStorage (dari UI settings) → RAILWAY_URL hardcode → '' (same-origin)
        if (saved && saved.trim()) return saved.replace(/\/$/, '');
        return RAILWAY_URL;
    }

    function apiUrl(path) {
        return getBaseUrl() + path;
    }

    // ── EVENT BUS ─────────────────────────────────────────────────────────────
    const _listeners = {};  // eventName → [fn]

    function on(event, fn) {
        if (!_listeners[event]) _listeners[event] = [];
        _listeners[event].push(fn);
    }

    function off(event, fn) {
        if (!_listeners[event]) return;
        _listeners[event] = _listeners[event].filter(f => f !== fn);
    }

    function emit(event, data) {
        (_listeners[event] || []).forEach(fn => {
            try { fn(data); } catch (e) { console.error('[API] emit error:', e); }
        });
    }

    // ── STATE ─────────────────────────────────────────────────────────────────
    let _sseSource       = null;
    let _sseConnected    = false;
    let _pollingActive   = false;
    let _pollingTimer    = null;
    let _reconnectTimer  = null;
    let _reconnectDelay  = 2000;
    const MAX_RECONNECT_DELAY = 30000;

    // ── SSE ───────────────────────────────────────────────────────────────────
    function connectSSE() {
        if (_sseSource) {
            _sseSource.close();
            _sseSource = null;
        }

        const url = apiUrl('/api/events') + '?t=' + Date.now();
        console.log('[API] SSE connecting:', url);

        try {
            _sseSource = new EventSource(url);
        } catch (e) {
            console.error('[API] EventSource tidak tersedia:', e.message);
            startPollingFallback();
            return;
        }

        // ── SSE OPEN ──────────────────────────────────────────────────────────
        _sseSource.onopen = () => {
            _sseConnected   = true;
            _reconnectDelay = 2000;
            console.log('[API] SSE terhubung');
            emit('connected', null);
            stopPollingFallback();
        };

        // ── SSE ERROR ─────────────────────────────────────────────────────────
        _sseSource.onerror = (e) => {
            _sseConnected = false;
            console.warn('[API] SSE error — reconnect dalam', _reconnectDelay, 'ms');
            emit('disconnected', null);
            startPollingFallback();

            if (_sseSource) { _sseSource.close(); _sseSource = null; }

            clearTimeout(_reconnectTimer);
            _reconnectTimer = setTimeout(() => {
                connectSSE();
            }, _reconnectDelay);

            _reconnectDelay = Math.min(_reconnectDelay * 2, MAX_RECONNECT_DELAY);
        };

        // ── NAMED EVENTS dari server ──────────────────────────────────────────

        // Init saat pertama connect
        _sseSource.addEventListener('init', (e) => {
            try {
                const d = JSON.parse(e.data);
                console.log('[API] SSE init:', d);

                if (d.running !== undefined) {
                    if (!window._toggleBusy) window.dashboardRunning = d.running;
                    window.espSedangOnline = d.espOnline ?? false;
                    emit('status', { running: d.running, espOnline: d.espOnline });
                }
                if (d.lastData) {
                    emit('data', d.lastData);
                }
                if (d.ctrlState) {
                    emit('ctrl', { ctrlState: d.ctrlState });
                }
            } catch (err) {
                console.error('[API] Parse SSE init gagal:', err.message);
            }
        });

        // Data sensor realtime
        _sseSource.addEventListener('data', (e) => {
            try {
                const payload = JSON.parse(e.data);
                emit('data', payload);
                // Alias untuk kompatibilitas script.js lama
                emit('newData', payload);
            } catch (err) {
                console.error('[API] Parse SSE data gagal:', err.message);
            }
        });

        // Status ESP / server
        _sseSource.addEventListener('status', (e) => {
            try {
                const payload = JSON.parse(e.data);
                if (!window._toggleBusy) window.dashboardRunning = payload.running;
                window.espSedangOnline = payload.espOnline ?? false;
                emit('status', payload);
                if (typeof window.updateTampilanUI === 'function') window.updateTampilanUI();
            } catch (err) {
                console.error('[API] Parse SSE status gagal:', err.message);
            }
        });

        // Control state update
        _sseSource.addEventListener('ctrl', (e) => {
            try {
                const payload = JSON.parse(e.data);
                emit('ctrl', payload);
            } catch (err) {
                console.error('[API] Parse SSE ctrl gagal:', err.message);
            }
        });

        // Notif dari Arduino
        _sseSource.addEventListener('notif', (e) => {
            try {
                const payload = JSON.parse(e.data);
                emit('notif', payload);
            } catch (err) {
                console.error('[API] Parse SSE notif gagal:', err.message);
            }
        });

        // Arduino internal state
        _sseSource.addEventListener('arduinoState', (e) => {
            try {
                const payload = JSON.parse(e.data);
                emit('arduinoState', payload);
            } catch (err) {
                console.error('[API] Parse SSE arduinoState gagal:', err.message);
            }
        });
    }

    // ── POLLING FALLBACK ──────────────────────────────────────────────────────
    function startPollingFallback() {
        if (_pollingActive) return;
        _pollingActive = true;
        console.log('[API] Polling fallback aktif');

        async function pollOnce() {
            if (_sseConnected) {
                stopPollingFallback();
                return;
            }

            // Poll data
            try {
                const res = await fetch(apiUrl('/api/data') + '?t=' + Date.now());
                if (res.ok) {
                    const dataArr = await res.json();
                    if (Array.isArray(dataArr) && dataArr.length > 0) {
                        emit('data', dataArr[0]);
                        emit('newData', dataArr[0]);
                        emit('dataArray', dataArr);
                    }
                }
            } catch {}

            // Poll status
            try {
                const res = await fetch(apiUrl('/api/status') + '?t=' + Date.now());
                if (res.ok) {
                    const status = await res.json();
                    if (!window._toggleBusy) window.dashboardRunning = status.running;
                    window.espSedangOnline = status.espOnline ?? false;
                    emit('status', { running: status.running, espOnline: status.espOnline });
                    if (status.ctrlState) emit('ctrl', { ctrlState: status.ctrlState });
                    if (typeof window.updateTampilanUI === 'function') window.updateTampilanUI();
                }
            } catch {}
        }

        _pollingTimer = setInterval(pollOnce, 2000);
        pollOnce(); // poll langsung
    }

    function stopPollingFallback() {
        if (!_pollingActive) return;
        _pollingActive = false;
        if (_pollingTimer) { clearInterval(_pollingTimer); _pollingTimer = null; }
        console.log('[API] Polling fallback dimatikan');
    }

    // ── HTTP METHODS ──────────────────────────────────────────────────────────
    async function fetchData(dateFilter, hourFilter) {
        try {
            let url = apiUrl('/api/data') + '?t=' + Date.now();
            if (dateFilter) url += '&date=' + dateFilter;
            if (hourFilter !== undefined) url += '&hour=' + hourFilter;
            const res = await fetch(url);
            if (!res.ok) return null;
            return await res.json();
        } catch (e) {
            console.error('[API] fetchData gagal:', e.message);
            return null;
        }
    }

    async function fetchStatus() {
        try {
            const res = await fetch(apiUrl('/api/status') + '?t=' + Date.now());
            if (!res.ok) return null;
            return await res.json();
        } catch (e) {
            console.error('[API] fetchStatus gagal:', e.message);
            return null;
        }
    }

    async function fetchLatest() {
        try {
            const res = await fetch(apiUrl('/api/latest') + '?t=' + Date.now());
            if (!res.ok) return null;
            return await res.json();
        } catch (e) {
            console.error('[API] fetchLatest gagal:', e.message);
            return null;
        }
    }

    async function sendControl(device, action, clientId) {
        try {
            const res = await fetch(apiUrl('/api/ctrl'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ device, action, clientId }),
            });
            const data = await res.json();
            console.log('[API] sendControl result:', data);
            return data;
        } catch (e) {
            console.error('[API] sendControl gagal:', e.message);
            return { ok: false, reason: e.message };
        }
    }

    async function setMode(mode, clientId) {
        try {
            const res = await fetch(apiUrl('/api/mode'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ mode, clientId }),
            });
            const data = await res.json();
            console.log('[API] setMode result:', data);
            return data;
        } catch (e) {
            console.error('[API] setMode gagal:', e.message);
            return { ok: false, reason: e.message };
        }
    }

    // ── VALIDASI TOPIC MQTT ───────────────────────────────────────────────────
    // Dipakai untuk validasi payload dari server sebelum diproses UI
    const VALID_TOPICS = [
        'inkubator/sensor',
        'inkubator/state',
        'inkubator/notif',
        'inkubator/log',
        'inkubator/cmd/lampu',
        'inkubator/cmd/kipas',
        'inkubator/cmd/motor',
    ];

    function isValidTopic(topic) {
        return VALID_TOPICS.includes(topic);
    }

    // ── PUBLIC API ────────────────────────────────────────────────────────────
    window.API = {
        on,
        off,
        emit,
        fetchData,
        fetchStatus,
        fetchLatest,
        sendControl,
        setMode,
        isSSEConnected: () => _sseConnected,
        isPollingActive: () => _pollingActive,
        getBaseUrl,
        apiUrl,
        isValidTopic,
        reconnect: connectSSE,
    };

    // ── INIT ──────────────────────────────────────────────────────────────────
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', connectSSE);
    } else {
        connectSSE();
    }

    console.log('[API] api.js v3.0 loaded');

})();