/**
 * api.js — SSE + HTTP API Layer v3.1 (FIXED)
 * ============================================
 * FIX v3.1:
 *   - Auto-detect URL: localhost → pakai origin (port 3000), selain itu → Railway
 *   - Ini penyebab utama data tidak masuk: sebelumnya selalu hardcode Railway
 *     meski server berjalan di localhost
 */

(function () {
    'use strict';

    if (window.API) {
        console.warn('[API] api.js sudah dimuat sebelumnya — skip');
        return;
    }

    // ── BASE URL: auto-detect ─────────────────────────────────────────────────
    // Priority:
    //   1. window.BACKEND_URL — di-set oleh index.html (single source of truth)
    //   2. localhost/LAN      — dev mode, pakai origin sendiri
    //   3. Railway domain     — jika frontend di-serve dari Railway itu sendiri
    //   4. Fallback hardcode  — Vercel / domain lain → pakai Railway URL
    const RAILWAY_URL = 'https://yuyu-production.up.railway.app';

    function getBaseUrl() {
        // Single source of truth dari index.html
        if (window.BACKEND_URL) return window.BACKEND_URL;

        const host = window.location.hostname;
        // Dev mode: server jalan lokal
        if (host === 'localhost' || host === '127.0.0.1' || host.startsWith('192.168.')) {
            return window.location.origin;
        }
        // Jika frontend di-serve langsung dari Railway
        if (host.includes('railway.app')) {
            return window.location.origin;
        }
        // Vercel, GitHub Pages, atau domain lain → arahkan ke Railway
        return RAILWAY_URL;
    }

    function apiUrl(path) {
        return getBaseUrl() + path;
    }

    // ── EVENT BUS ─────────────────────────────────────────────────────────────
    const _listeners = {};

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

        _sseSource.onopen = () => {
            _sseConnected   = true;
            _reconnectDelay = 2000;
            console.log('[API] SSE terhubung ke:', getBaseUrl());
            emit('connected', null);
            // Polling TETAP jalan paralel dengan SSE
            // Railway sering buffer/timeout SSE — polling jadi primary data source
            startPollingFallback();
        };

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

        _sseSource.addEventListener('init', (e) => {
            try {
                const d = JSON.parse(e.data);
                console.log('[API] SSE init:', d);
                if (d.running !== undefined) {
                    if (!window._toggleBusy) window.dashboardRunning = d.running;
                    window.espSedangOnline = d.espOnline ?? false;
                    emit('status', { running: d.running, espOnline: d.espOnline });
                }
                if (d.lastData) emit('data', d.lastData);
                if (d.ctrlState) emit('ctrl', { ctrlState: d.ctrlState });
            } catch (err) {
                console.error('[API] Parse SSE init gagal:', err.message);
            }
        });

        _sseSource.addEventListener('data', (e) => {
            try {
                const payload = JSON.parse(e.data);
                emit('data', payload);
                emit('newData', payload);
            } catch (err) {
                console.error('[API] Parse SSE data gagal:', err.message);
            }
        });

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

        _sseSource.addEventListener('ctrl', (e) => {
            try {
                const payload = JSON.parse(e.data);
                emit('ctrl', payload);
            } catch (err) {
                console.error('[API] Parse SSE ctrl gagal:', err.message);
            }
        });

        _sseSource.addEventListener('notif', (e) => {
            try {
                const payload = JSON.parse(e.data);
                emit('notif', payload);
            } catch (err) {
                console.error('[API] Parse SSE notif gagal:', err.message);
            }
        });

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
        console.log('[API] Polling aktif (paralel SSE), target:', getBaseUrl());

        async function pollOnce() {
            // Polling SELALU jalan — Railway sering buffer/timeout SSE
            try {
                const res = await fetch(apiUrl('/api/latest') + '?t=' + Date.now());
                if (res.ok) {
                    const d = await res.json();
                    if (d && d.waktu) {
                        emit('data', d);
                        emit('newData', d);
                    }
                }
            } catch {}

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

        _pollingTimer = setInterval(pollOnce, 5000);
        pollOnce(); // Poll pertama langsung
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
            return await res.json();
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
            return await res.json();
        } catch (e) {
            console.error('[API] setMode gagal:', e.message);
            return { ok: false, reason: e.message };
        }
    }

    // [v4] MQTT topics diganti Firebase REST paths
    const VALID_FIREBASE_PATHS = [
        '/inkubator/sensor.json', '/inkubator/cmd.json',
    ];

    function isValidTopic(path) { return VALID_FIREBASE_PATHS.includes(path); }

    // ── PUBLIC API ────────────────────────────────────────────────────────────
    window.API = {
        on, off, emit,
        fetchData, fetchStatus, fetchLatest,
        sendControl, setMode,
        isSSEConnected: () => _sseConnected,
        isPollingActive: () => _pollingActive,
        getBaseUrl, apiUrl, isValidTopic,
        reconnect: connectSSE,
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', connectSSE);
    } else {
        connectSSE();
    }

    console.log('[API] api.js v4.0 loaded (FIREBASE) — baseUrl:', getBaseUrl());
})();