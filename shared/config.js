/**
 * shared/config.js — SINGLE SOURCE OF TRUTH
 * =============================================
 * Semua konstanta penting inkubator ada di sini.
 * Dipakai oleh: server.js (require), frontend via <script> (window.INK_CONFIG)
 *
 * ⚠️  JANGAN ubah nilai tanpa juga mengupdate Arduino .ino
 *
 * Sinkronisasi dengan: inkubatur.ino v23
 *
 * CATATAN PENTING — FILE INI HARUS ADA DI FOLDER shared/:
 *   Struktur repo yang BENAR:
 *     /
 *     ├── server.js
 *     ├── shared/
 *     │   └── config.js   ← FILE INI
 *     ├── index.html
 *     └── ...
 *
 *   server.js melakukan: require('./shared/config.js')
 *   Jika file ini ada di root (bukan di shared/), server CRASH saat startup!
 */

const INK_CONFIG = {

    // ── MQTT TOPICS ──────────────────────────────────────────────────────────
    // Harus identik dengan #define TOPIC_* di inkubatur.ino
    mqtt: {
        // Arduino PUBLISH ke sini → server SUBSCRIBE
        topicSensor:   'inkubator/sensor',    // payload: lihat sensorFields.arduino
        topicState:    'inkubator/state',     // payload: { state, emergency, sensorErr, ... }
        topicNotif:    'inkubator/notif',     // payload: { alert, pesan }
        topicLog:      'inkubator/log',       // payload: extended sensor log

        // Server PUBLISH ke sini → Arduino SUBSCRIBE
        topicCmdLampu: 'inkubator/cmd/lampu', // payload: { state: "ON"|"OFF"|"AUTO" }
        topicCmdKipas: 'inkubator/cmd/kipas', // payload: { state: "ON"|"OFF"|"AUTO" }
        topicCmdMotor: 'inkubator/cmd/motor', // payload: { trigger: true }
    },

    // ── SENSOR FIELDS — PAYLOAD ARDUINO ASLI ─────────────────────────────────
    sensorFields: {
        arduino: {
            waktu:          'waktu',
            temperature:    'temperature',
            humidity:       'humidity',
            L12:            'L12',
            L3:             'L3',
            fan:            'fan',
            motor:          'motor',
            modeLampu:      'modeLampu',
            modeFan:        'modeFan',
            state:          'state',
            emergency:      'emergency',
            sensorErr:      'sensorErr',
            sensorFailsafe: 'sensorFailsafe',
            trendAlarm:     'trendAlarm',
            relayStuck:     'relayStuck',
            cooldown:       'cooldown',
            rtcOK:          'rtcOK',
            sd_status:      'sd_status',
            sd_total_mb:    'sd_total_mb',
            sd_used_mb:     'sd_used_mb',
            sd_free_mb:     'sd_free_mb',
        },
        normalized: {
            waktu:          'waktu',
            suhu:           'suhu',
            humi:           'humi',
            lampu12:        'lampu12',
            lampu3:         'lampu3',
            kipas:          'kipas',
            motor:          'motor',
            modeLampu:      'modeLampu',
            modeKipas:      'modeKipas',
            state:          'state',
            emergency:      'emergency',
            sensorErr:      'sensorErr',
            sensorFailsafe: 'sensorFailsafe',
            rtcOK:          'rtcOK',
            trendAlarm:     'trendAlarm',
            relayStuck:     'relayStuck',
            cooldown:       'cooldown',
            sdStatus:       'sdStatus',
            sdTotalMb:      'sdTotalMb',
            sdUsedMb:       'sdUsedMb',
            sdFreeMb:       'sdFreeMb',
        },
    },

    // ── SYSTEM STATES ─────────────────────────────────────────────────────────
    states: {
        RELAY_STUCK:     'RELAY_STUCK',
        SENSOR_FAILSAFE: 'SENSOR_FAILSAFE',
        EMERGENCY:       'EMERGENCY',
        COOLDOWN:        'COOLDOWN',
        SENSOR_ERR:      'SENSOR_ERR',
        STARTUP:         'STARTUP',
        TREND_ALARM:     'TREND_ALARM',
        MANUAL:          'MANUAL',
        COOLING:         'COOLING',
        STABLE:          'STABLE',
        HEATING_MILD:    'HEATING_MILD',
        HEATING_STRONG:  'HEATING_STRONG',
    },

    // ── SUHU THRESHOLDS ───────────────────────────────────────────────────────
    suhu: {
        l12On:            37.4,
        l12Off:           37.7,
        overheat:         38.5,
        kipasOff:         38.0,
        failsafe:         39.5,
        emergencyClear:   38.0,
        motorMin:         36.0,
        motorMax:         39.5,
        failsafeAktif:    39.5,
        failsafeClear:    38.0,
        chartMin:          34,
        chartSuggestedMax: 42,
    },

    // ── KELEMBAPAN THRESHOLDS ─────────────────────────────────────────────────
    humi: {
        kipasOn:        70.0,
        kipasOff:       65.0,
        notifRendah:    45.0,
        validMin:       10.0,
        validMax:       99.0,
    },

    // ── TIMING ───────────────────────────────────────────────────────────────
    // [FIX] espTimeoutMs dinaikkan 20000 → 45000
    // Alasan: interval sensor 15 detik, timeout 20 detik terlalu sempit (margin 5 detik).
    // Satu paket terlambat = ESP dianggap offline = statusRunning false = data dibuang.
    timing: {
        sensorIntervalMs:  15000,
        espTimeoutMs:      45000,   // ← FIX: was 20000, naik ke 45000
        manualTimeoutMs:   1800000,
        motorDurationMs:   13000,
        motorJedaMs:       1000,
        motorScheduleHrs:  3,
        logIntervalMs:     300000,
        chartMaxPoints:    300,
        maxDataCache:      500,
        maxTableRows:      100,
    },

    // ── CONTROL MODES ────────────────────────────────────────────────────────
    modes: {
        AUTO:   'AUTO',
        MANUAL: 'MANUAL',
    },

    // ── DEVICE NAMES ─────────────────────────────────────────────────────────
    devices: {
        lampu: 'Lampu 1+2',
        kipas: 'Kipas / Fan',
        motor: 'Motor Telur',
    },

    // ── MOTOR STATES ─────────────────────────────────────────────────────────
    motorStates: {
        IDLE:    'IDLE',
        AKTIF:   'AKTIF',
        TRIGGER: 'TRIGGER',
    },

    // ── STATE COLORS (UI frontend) ────────────────────────────────────────────
    stateColors: {
        RELAY_STUCK:     '#ef4444',
        SENSOR_FAILSAFE: '#ef4444',
        EMERGENCY:       '#ef4444',
        TREND_ALARM:     '#eab308',
        SENSOR_ERR:      '#eab308',
        STARTUP:         '#8a9099',
        MANUAL:          '#3b82f6',
        COOLDOWN:        '#14b8a6',
        COOLING:         '#14b8a6',
        STABLE:          '#22c55e',
        HEATING_MILD:    '#f97316',
        HEATING_STRONG:  '#f97316',
    },

    // ── API ENDPOINTS ─────────────────────────────────────────────────────────
    api: {
        events:     '/api/events',
        status:     '/api/status',
        latest:     '/api/latest',
        data:       '/api/data',
        ctrl:       '/api/ctrl',
        mode:       '/api/mode',
        cmdHistory: '/api/cmd-history',
        control:    '/api/control',
        push:       '/api/push',
        debug:      '/api/debug',
    },
};

// ── EXPORT ────────────────────────────────────────────────────────────────────
if (typeof module !== 'undefined' && module.exports) {
    module.exports = INK_CONFIG;
}
if (typeof window !== 'undefined') {
    window.INK_CONFIG = INK_CONFIG;
}