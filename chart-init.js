/**
 * chart-init.js — Inisialisasi Chart.js & update chart realtime
 *
 * Bertanggung jawab untuk:
 *   - Setup window.myChart (temperature line chart)
 *   - Ekspor fungsi pushChartPoint(dht, tmp) untuk dipanggil app.js
 *   - Setup gauge canvas (MQ2 speedometer) via drawGauge / setGaugeValue
 *
 * Tidak mengandung fetch logic.
 */

// ── Temperature Line Chart ─────────────────────────────────────────────────
(function initTempChart() {
    const canvas = document.getElementById('tempChart');
    if (!canvas) return;

    const ctx = canvas.getContext('2d');

    window.myChart = new Chart(ctx, {
        type: 'line',
        data: {
            labels: [],
            datasets: [
                {
                    label: 'DHT11',
                    data: [],
                    borderColor: '#a855f7',
                    backgroundColor: '#a855f7',
                    borderWidth: 2,
                    tension: 0,
                    pointRadius: 0,
                    pointHitRadius: 20,
                    spanGaps: false
                },
                {
                    label: 'TMP36',
                    data: [],
                    borderColor: '#3b82f6',
                    backgroundColor: '#3b82f6',
                    borderWidth: 2,
                    tension: 0,
                    pointRadius: 0,
                    pointHitRadius: 20,
                    spanGaps: false
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            animation: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: { display: false },
                tooltip: {
                    enabled: true,
                    backgroundColor: 'rgba(0,0,0,0.9)',
                    titleFont: { family: 'Space Mono', size: 14, weight: 'bold' },
                    bodyFont:  { family: 'Space Mono', size: 14 },
                    borderColor: '#fff',
                    borderWidth: 1,
                    padding: 12,
                    displayColors: true,
                    boxPadding: 6,
                    callbacks: {
                        label: ctx => ` ${ctx.dataset.label}: ${ctx.parsed.y} °C`
                    }
                }
            },
            scales: {
                x: {
                    reverse: true,
                    grid: { display: false },
                    border: { display: true, color: '#ffffff', width: 1 },
                    ticks: { display: false }
                },
                y: {
                    min: 0,
                    suggestedMax: 60,
                    grid: { display: false },
                    border: { display: true, color: '#ffffff', width: 1 },
                    ticks: {
                        display: true,
                        color: '#888888',
                        font: { family: 'Space Mono', size: 10 },
                        callback: v => `${v}°C`
                    },
                    title: {
                        display: true,
                        text: 'Suhu (°C)',
                        color: '#666666',
                        font: { family: 'Space Mono', size: 10 },
                        padding: { bottom: 6 }
                    }
                }
            }
        }
    });
})();

// ─── MAX DATA POINT DI CHART ──────────────────────────────────────────────
const CHART_MAX_POINTS = 100;

/**
 * pushChartPoint(dht, tmp)
 * Tambahkan satu titik data ke chart. Panggil null untuk kedua nilai
 * saat ESP offline agar garis terputus.
 */
window.pushChartPoint = function(dht, tmp) {
    if (!window.myChart) return;

    const sekarang = new Date();
    const label = sekarang.toLocaleTimeString('id-ID', {
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).replace(/:/g, '.');

    const chart = window.myChart;
    chart.data.labels.push(label);
    chart.data.datasets[0].data.push(dht);
    chart.data.datasets[1].data.push(tmp);

    // Rolling window — buang data lama
    if (chart.data.labels.length > CHART_MAX_POINTS) {
        chart.data.labels.shift();
        chart.data.datasets[0].data.shift();
        chart.data.datasets[1].data.shift();
    }

    chart.update('none');
};


// ── MQ2 Speedometer Gauge ─────────────────────────────────────────────────
(function initGaugeCanvas() {
    const canvas = document.getElementById('gaugeCanvas');
    if (!canvas) return;

    canvas.width  = 640;
    canvas.height = 400;
    canvas.style.maxWidth = '100%';
    canvas.style.height   = 'auto';

    const gctx = canvas.getContext('2d');

    const CX    = 320;
    const CY    = 360;
    const R     = 230;
    const ARC_W = 36;

    const PPM_NORMAL  = 400;
    const PPM_WASPADA = 600;
    const MAX_PPM     = 1000;

    const C_NORMAL  = '#22c55e';
    const C_WASPADA = '#f59e0b';
    const C_BAHAYA  = '#ef4444';
    const C_NORMAL_DIM  = 'rgba(34,197,94,0.15)';
    const C_WASPADA_DIM = 'rgba(245,158,11,0.15)';
    const C_BAHAYA_DIM  = 'rgba(239,68,68,0.15)';

    function toAngle(ppm) {
        return Math.PI + (Math.min(Math.max(ppm, 0), MAX_PPM) / MAX_PPM) * Math.PI;
    }

    function drawArc(from, to, lit, litColor, dimColor) {
        gctx.beginPath();
        gctx.arc(CX, CY, R, from, to, false);
        gctx.strokeStyle = lit ? litColor : dimColor;
        gctx.lineWidth   = ARC_W;
        gctx.lineCap     = 'butt';
        gctx.stroke();
    }

    function drawGauge(ppm) {
        gctx.clearRect(0, 0, canvas.width, canvas.height);

        const needle = toAngle(ppm);
        const a0     = Math.PI;
        const a400   = toAngle(400);
        const a600   = toAngle(600);
        const aEnd   = 2 * Math.PI;

        // Zone normal
        if (ppm <= 0)        drawArc(a0, a400, false, C_NORMAL, C_NORMAL_DIM);
        else if (ppm >= 400) drawArc(a0, a400, true,  C_NORMAL, C_NORMAL_DIM);
        else { drawArc(a0, needle, true, C_NORMAL, C_NORMAL_DIM); drawArc(needle, a400, false, C_NORMAL, C_NORMAL_DIM); }

        // Zone waspada
        if (ppm <= 400)      drawArc(a400, a600, false, C_WASPADA, C_WASPADA_DIM);
        else if (ppm >= 600) drawArc(a400, a600, true,  C_WASPADA, C_WASPADA_DIM);
        else { drawArc(a400, needle, true, C_WASPADA, C_WASPADA_DIM); drawArc(needle, a600, false, C_WASPADA, C_WASPADA_DIM); }

        // Zone bahaya
        if (ppm <= 600)       drawArc(a600, aEnd, false, C_BAHAYA, C_BAHAYA_DIM);
        else if (ppm >= 1000) drawArc(a600, aEnd, true,  C_BAHAYA, C_BAHAYA_DIM);
        else { drawArc(a600, needle, true, C_BAHAYA, C_BAHAYA_DIM); drawArc(needle, aEnd, false, C_BAHAYA, C_BAHAYA_DIM); }

        // Pemisah zona
        [a400, a600].forEach(ang => {
            gctx.beginPath();
            gctx.moveTo(CX + (R - ARC_W/2 - 2) * Math.cos(ang), CY + (R - ARC_W/2 - 2) * Math.sin(ang));
            gctx.lineTo(CX + (R + ARC_W/2 + 2) * Math.cos(ang), CY + (R + ARC_W/2 + 2) * Math.sin(ang));
            gctx.strokeStyle = '#080808';
            gctx.lineWidth   = 4;
            gctx.lineCap     = 'butt';
            gctx.stroke();
        });

        // Tick marks & labels
        [0, 200, 400, 600, 800, 1000].forEach(p => {
            const a   = toAngle(p);
            const cos = Math.cos(a), sin = Math.sin(a);
            const rOut = R + ARC_W / 2;
            gctx.beginPath();
            gctx.moveTo(CX + (rOut + 3) * cos,  CY + (rOut + 3) * sin);
            gctx.lineTo(CX + (rOut + 14) * cos, CY + (rOut + 14) * sin);
            gctx.strokeStyle = '#333';
            gctx.lineWidth   = 2;
            gctx.lineCap     = 'butt';
            gctx.stroke();
            const lr = rOut + 28;
            gctx.font = '12px monospace';
            gctx.fillStyle = '#444';
            gctx.textAlign = 'center';
            gctx.textBaseline = 'middle';
            gctx.fillText(String(p), CX + lr * cos, CY + lr * sin);
        });

        // Inner fill
        gctx.beginPath();
        gctx.arc(CX, CY, R - ARC_W/2 - 2, 0, 2 * Math.PI);
        gctx.fillStyle = '#080808';
        gctx.fill();

        // Needle
        const glowColor = ppm >= PPM_WASPADA ? C_BAHAYA : (ppm >= PPM_NORMAL ? C_WASPADA : C_NORMAL);
        const nLen = R - ARC_W/2 - 12;
        gctx.save();
        gctx.shadowColor = glowColor;
        gctx.shadowBlur  = 12;
        gctx.beginPath();
        gctx.moveTo(CX + 28 * Math.cos(needle + Math.PI), CY + 28 * Math.sin(needle + Math.PI));
        gctx.lineTo(CX + nLen * Math.cos(needle), CY + nLen * Math.sin(needle));
        gctx.strokeStyle = '#ffffff';
        gctx.lineWidth   = 3;
        gctx.lineCap     = 'round';
        gctx.stroke();
        gctx.restore();

        // Pivot
        gctx.beginPath();
        gctx.arc(CX, CY, 14, 0, 2 * Math.PI);
        gctx.fillStyle = '#111';
        gctx.fill();
        gctx.strokeStyle = 'rgba(255,255,255,0.2)';
        gctx.lineWidth = 2;
        gctx.stroke();
        gctx.beginPath();
        gctx.arc(CX, CY, 5, 0, 2 * Math.PI);
        gctx.fillStyle = '#ffffff';
        gctx.fill();

        // Center text
        const textColor = glowColor;
        gctx.font = '13px monospace';
        gctx.fillStyle = '#2a2a2a';
        gctx.textAlign = 'center';
        gctx.textBaseline = 'middle';
        gctx.fillText('MQ2 GAS SENSOR', CX, CY - 148);

        gctx.save();
        gctx.shadowColor = textColor;
        gctx.shadowBlur  = 24;
        gctx.font = 'bold 88px monospace';
        gctx.fillStyle = textColor;
        gctx.textAlign = 'center';
        gctx.textBaseline = 'middle';
        gctx.fillText(String(Math.round(ppm)), CX, CY - 74);
        gctx.restore();

        gctx.font = '13px monospace';
        gctx.fillStyle = '#2a2a2a';
        gctx.textAlign = 'center';
        gctx.textBaseline = 'middle';
        gctx.fillText('P  P  M', CX, CY - 18);
    }

    // ── Animasi gauge ────────────────────────────────────────────────────
    let currentPPM = 0;
    let targetPPM  = 0;
    let animId     = null;

    function animate() {
        const diff = targetPPM - currentPPM;
        if (Math.abs(diff) < 0.3) {
            currentPPM = targetPPM;
            drawGauge(currentPPM);
            animId = null;
            return;
        }
        currentPPM += diff * 0.10;
        drawGauge(currentPPM);
        animId = requestAnimationFrame(animate);
    }

    window.setGaugeValue = function(ppm) {
        targetPPM = ppm;
        if (!animId) animId = requestAnimationFrame(animate);
    };

    window.resetGauge = function() {
        targetPPM  = 0;
        currentPPM = 0;
        animId     = null;
        drawGauge(0);
    };

    // Initial draw
    drawGauge(0);
})();
