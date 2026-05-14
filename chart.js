/**
 * chart.js — Inisialisasi Chart.js
 *
 * Sinkronisasi dengan inkubator_v7.ino:
 *   - Sensor: DHT11 (GPIO 4) — satu sensor suhu
 *   - Satu dataset: Suhu DHT11 (field: suhu)
 *   - null = garis putus saat ESP offline
 *
 * Tampilan dipertahankan sama persis dengan chart-1.js (warna #a855f7, style monoton)
 */

const ctx = document.getElementById('tempChart').getContext('2d');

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
                spanGaps: false  // Putuskan garis jika data terhenti (null)
            }
        ]
    },
    options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false, 
        interaction: {
            mode: 'index',
            intersect: false, 
        },
        plugins: {
            legend: { display: false }, 
            tooltip: {
                enabled: true,
                backgroundColor: 'rgba(0, 0, 0, 0.9)',
                titleFont: { family: 'Space Mono', size: 14, weight: 'bold' },
                bodyFont: { family: 'Space Mono', size: 14 },
                borderColor: '#fff',
                borderWidth: 1,
                padding: 12,
                displayColors: true,
                boxPadding: 6, 
                callbacks: {
                    label: (context) => ` ${context.dataset.label}: ${context.parsed.y !== null ? context.parsed.y : '--'} °C`
                }
            }
        },
        scales: {
            x: {
                reverse: true,
                grid: { display: false },
                border: {
                    display: true,
                    color: '#ffffff', 
                    width: 1
                },
                ticks: { display: false } 
            },
            y: {
                min: 34,       // DHT11 v7: suhu inkubator normal 37–38°C, min 34 agar grafik informatif
                suggestedMax: 42, // Emergency lock di 40°C, buffer 2°C di atas
                grid: { display: false },
                border: {
                    display: true,
                    color: '#ffffff',
                    width: 1
                },
                ticks: {
                    display: true,
                    color: '#888888',
                    font: { family: 'Space Mono', size: 10 },
                    callback: (value) => `${value}°C`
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
