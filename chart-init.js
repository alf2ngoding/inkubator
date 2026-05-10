/**
 * js/chart-init.js — Inisialisasi Chart.js v3
 *
 * Sinkronisasi dengan inkubator_v7.ino:
 *   - DHT22 mengirim satu nilai suhu (bukan dht11 + tmp36)
 *   - TIDAK ADA MQ2/PPM gauge — dihapus karena Arduino v7 tidak kirim PPM
 *   - Chart hanya satu dataset: Suhu (DHT22)
 *   - window.pushChartPoint(suhu) — satu argumen
 */

// ── Suhu Line Chart (DHT22 only) ──────────────────────────────────────────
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
                    label: 'Suhu DHT22',
                    data: [],
                    borderColor: '#f97316',
                    backgroundColor: 'rgba(249,115,22,0.08)',
                    borderWidth: 2,
                    tension: 0.3,
                    pointRadius: 0,
                    pointHitRadius: 20,
                    fill: true,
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
                    backgroundColor: 'rgba(15,15,20,0.95)',
                    titleFont: { family: 'IBM Plex Mono', size: 12, weight: '600' },
                    bodyFont:  { family: 'IBM Plex Mono', size: 13 },
                    borderColor: 'rgba(249,115,22,0.4)',
                    borderWidth: 1,
                    padding: 10,
                    callbacks: {
                        label: ctx => ` Suhu: ${ctx.parsed.y} °C`
                    }
                }
            },
            scales: {
                x: {
                    reverse: true,
                    grid: { display: false },
                    border: { display: true, color: 'rgba(255,255,255,0.08)', width: 1 },
                    ticks: { display: false }
                },
                y: {
                    min: 30,
                    suggestedMax: 42,
                    grid: {
                        display: true,
                        color: 'rgba(255,255,255,0.04)'
                    },
                    border: { display: true, color: 'rgba(255,255,255,0.08)', width: 1 },
                    ticks: {
                        display: true,
                        color: '#555',
                        font: { family: 'IBM Plex Mono', size: 10 },
                        callback: v => `${v}°`
                    },
                    title: {
                        display: true,
                        text: 'Suhu (°C)',
                        color: '#444',
                        font: { family: 'IBM Plex Mono', size: 10 }
                    }
                }
            }
        }
    });
})();

const CHART_MAX_POINTS = 100;

/**
 * pushChartPoint(suhu)
 * Tambahkan satu titik suhu ke chart.
 * Panggil null untuk memutus garis saat ESP offline.
 */
window.pushChartPoint = function(suhu) {
    if (!window.myChart) return;

    const label = new Date().toLocaleTimeString('id-ID', {
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).replace(/:/g, '.');

    const chart = window.myChart;
    chart.data.labels.push(label);
    chart.data.datasets[0].data.push(suhu);

    if (chart.data.labels.length > CHART_MAX_POINTS) {
        chart.data.labels.shift();
        chart.data.datasets[0].data.shift();
    }

    chart.update('none');
};