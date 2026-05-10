/**
 * js/api.js — Data fetching layer v3
 *
 * Sinkronisasi dengan inkubator_v7.ino:
 *   - Header ngrok DIHAPUS
 *   - Tidak ada referensi dht11/tmp36/lm35/mq2 — hanya suhu (DHT22) & humi
 *   - fetchDataFiltered(date, hour) untuk download data
 */

const API = (() => {
    // ── URL resolver ─────────────────────────────────────────────
    function getUrl(path) {
        const saved = localStorage.getItem('backendUrl');
        return (saved && saved.trim())
            ? saved.replace(/\/$/, '') + path
            : path;   // fallback ke relative path (localhost)
    }

    const defaultHeaders = { 'Content-Type': 'application/json' };

    // ── Cache 1.5 detik — mengurangi request duplikat ────────────
    let _lastData     = null;
    let _lastDataTime = 0;
    const CACHE_TTL   = 1500;

    // ── Fetch data sensor terbaru (dengan cache) ─────────────────
    async function fetchData() {
        try {
            const res = await fetch(getUrl('/api/data') + '?t=' + Date.now());
            if (!res.ok) {
                console.warn(`[API] /api/data HTTP ${res.status}`);
                return null;
            }
            const data    = await res.json();
            _lastData     = data;
            _lastDataTime = Date.now();
            return data;
        } catch (err) {
            console.error('[API] fetchData error:', err.message);
            return null;
        }
    }

    async function getData() {
        if (_lastData && (Date.now() - _lastDataTime) < CACHE_TTL) {
            return _lastData;
        }
        return fetchData();
    }

    // ── Fetch data dengan filter tanggal/jam (untuk download) ────
    async function fetchDataFiltered(date, hour) {
        try {
            let url = getUrl('/api/data') + '?t=' + Date.now();
            if (date) url += `&date=${encodeURIComponent(date)}`;
            if (hour !== undefined && hour !== '') url += `&hour=${encodeURIComponent(hour)}`;
            const res = await fetch(url);
            if (!res.ok) return [];
            return await res.json();
        } catch (err) {
            console.error('[API] fetchDataFiltered error:', err.message);
            return [];
        }
    }

    // ── Status ESP + server ───────────────────────────────────────
    async function fetchStatus() {
        try {
            const res = await fetch(getUrl('/api/status') + '?t=' + Date.now());
            if (!res.ok) return null;
            return await res.json();
        } catch (err) {
            console.warn('[API] fetchStatus error:', err.message);
            return null;
        }
    }

    // ── Control: start / stop ─────────────────────────────────────
    async function postControl(action) {
        const res = await fetch(getUrl('/api/control'), {
            method:  'POST',
            headers: defaultHeaders,
            body:    JSON.stringify({ action })
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
    }

    return { getUrl, getData, fetchData, fetchDataFiltered, fetchStatus, postControl };
})();

window.API = API;