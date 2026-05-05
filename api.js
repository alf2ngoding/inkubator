/**
 * api.js — Data fetching layer
 *
 * Bertanggung jawab untuk:
 *   - Semua HTTP request ke backend
 *   - Cache shared antara modul (lastSensorData)
 *   - Resolusi URL (localhost vs ngrok)
 *
 * Tidak mengandung DOM manipulation atau render logic.
 */

const API = (() => {
    // ── URL resolver ───────────────────────────────────────────────────────
    function getUrl(path) {
        const saved = localStorage.getItem('backendUrl');
        return (saved && saved.trim())
            ? saved.replace(/\/$/, '') + path
            : path;
    }

    const defaultHeaders = { 'ngrok-skip-browser-warning': 'true' };

    // ── Shared cache ───────────────────────────────────────────────────────
    // Diakses oleh semua modul tanpa double-fetch dalam window 1.5 detik
    let _lastData      = null;
    let _lastDataTime  = 0;
    const CACHE_TTL_MS = 1500;

    // ── Fetch sensor data (dengan cache) ───────────────────────────────────
    async function fetchData() {
        try {
            const res = await fetch(getUrl('/api/data') + '?t=' + Date.now(), {
                headers: defaultHeaders
            });
            if (!res.ok) {
                console.warn(`[API] /api/data HTTP ${res.status}`);
                return null;
            }
            const data  = await res.json();
            _lastData     = data;
            _lastDataTime = Date.now();
            return data;
        } catch (err) {
            console.error('[API] fetchData error:', err.message);
            return null;
        }
    }

    // Kembalikan cache jika masih fresh, fetch jika stale
    async function getData() {
        if (_lastData && (Date.now() - _lastDataTime) < CACHE_TTL_MS) {
            return _lastData;
        }
        return fetchData();
    }

    // ── Fetch status sistem ────────────────────────────────────────────────
    async function fetchStatus() {
        try {
            const res = await fetch(getUrl('/api/status') + '?t=' + Date.now(), {
                headers: defaultHeaders
            });
            if (!res.ok) return null;
            return await res.json();
        } catch (err) {
            console.warn('[API] fetchStatus error:', err.message);
            return null;
        }
    }

    // ── Control: start / stop ─────────────────────────────────────────────
    async function postControl(action) {
        const res = await fetch(getUrl('/api/control'), {
            method:  'POST',
            headers: { ...defaultHeaders, 'Content-Type': 'application/json' },
            body:    JSON.stringify({ action })
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
    }

    // ── Public API ────────────────────────────────────────────────────────
    return { getUrl, getData, fetchData, fetchStatus, postControl };
})();

// Expose ke global agar bisa dipakai di semua modul
window.API = API;
