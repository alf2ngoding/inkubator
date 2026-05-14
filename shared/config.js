/**
 * shared/config.js — SINGLE SOURCE OF TRUTH
 * =============================================
 * Semua konstanta penting inkubator ada di sini.
 * Dipakai oleh: server.js (require), frontend via <script> (window.INK_CONFIG)
 *
 * ⚠️  JANGAN ubah nilai tanpa juga mengupdate Arduino .ino
 *
 * Sinkronisasi dengan: inkubator_v7.ino
 */

const INK_CONFIG = {

    // ── MQTT TOPICS ──────────────────────────────────────────────────────────
    // Harus identik dengan #define di Arduino .ino
    mqtt: {
        // Arduino PUBLISH ke sini → server SUBSCRIBE
        topicSensor:    'inkubator/sensor',   // payload: SensorPayload
        topicState:     'inkubator/state',    // payload: ArduinoStatePayload
        topicNotif:     'inkubator/notif',    // payload: { alert, level }
        topicLog:       'inkubator/log',      // payload: { msg }

        // Server PUBLISH ke sini → Arduino SUBSCRIBE
        topicCmdLampu:  'inkubator/cmd/lampu', // payload: { state: "ON"|"OFF"|"AUTO" }
        topicCmdKipas:  'inkubator/cmd/kipas', // payload: { state: "ON"|"OFF"|"AUTO" }
        topicCmdMotor:  'inkubator/cmd/motor', // payload: { trigger: true }
    },

    // ── SENSOR FIELDS (Arduino publishSensor payload) ────────────────────────
    // Semua field yang Arduino kirimkan ke inkubator/sensor
    sensorFields: {
        waktu:          'waktu',          // ISO 8601 string dari RTC/NTP
        suhu:           'suhu',           // float, °C — dari DHT11
        humi:           'humi',           // float, % — dari DHT11
        lampu12:        'lampu12',        // "ON" | "OFF"
        lampu3:         'lampu3',         // "ON" (ALWAYS) | "OFF"
        kipas:          'kipas',          // "ON" | "OFF"
        motor:          'motor',          // "AKTIF" | "IDLE"
        modeLampu:      'modeLampu',      // "AUTO" | "MANUAL"
        modeKipas:      'modeKipas',      // "AUTO" | "MANUAL"
        state:          'state',          // lihat STATES di bawah
        emergency:      'emergency',      // bool — suhu >= SUHU_EMERGENCY
        sensorErr:      'sensorErr',      // bool — DHT11 gagal 3x berturut
        sensorFailsafe: 'sensorFailsafe', // bool — failsafe aktif [v7-11]
        rtcOK:          'rtcOK',          // bool — NTP berhasil sync
        trendAlarm:     'trendAlarm',     // bool — suhu naik terlalu cepat
        relayStuck:     'relayStuck',     // bool — relay kemungkinan stuck
        cooldown:       'cooldown',       // bool — dalam cooldown period
        sdStatus:       'sd_status',      // string — status SD card
    },

    // ── SYSTEM STATES (dari getStateStr() Arduino) ────────────────────────────
    states: {
        SENSOR_FAILSAFE: 'SENSOR_FAILSAFE', // sensor gagal lama → emergency
        EMERGENCY:       'EMERGENCY',        // suhu >= 40°C
        SENSOR_ERR:      'SENSOR_ERR',       // DHT11 error 3x berturut
        STARTUP:         'STARTUP',          // belum stabil saat boot
        MANUAL:          'MANUAL',           // MQTT override aktif
        COOLING:         'COOLING',          // suhu >= 38.5°C
        STABLE:          'STABLE',           // suhu >= 38.1°C
        HEATING_MILD:    'HEATING_MILD',     // suhu >= 37.3°C
        HEATING_STRONG:  'HEATING_STRONG',   // suhu < 37.3°C
    },

    // ── SUHU THRESHOLDS (harus sama dengan Arduino) ───────────────────────────
    suhu: {
        targetMin:        37.3,   // SUHU_TARGET_MIN — mulai HEATING_MILD
        targetStable:     38.1,   // SUHU_TARGET_STABLE — zona STABLE
        targetCooling:    38.5,   // SUHU_COOLING — mulai COOLING
        emergency:        40.0,   // SUHU_EMERGENCY — lock semua lampu
        failsafeAktif:    39.5,   // server-side failsafe override
        failsafeClear:    38.0,   // server-side failsafe clear
        chartMin:         34,     // batas bawah grafik
        chartSuggestedMax: 42,    // batas atas grafik
    },

    // ── TIMING ───────────────────────────────────────────────────────────────
    timing: {
        sensorIntervalMs:  15000,  // Arduino publishSensor() interval
        espTimeoutMs:      20000,  // timeout ESP dianggap offline
        manualTimeoutMs:   1800000, // 30 menit — Arduino auto-reset MANUAL
        motorDurationMs:   12500,  // durasi motor tiap trigger (12.5 detik)
        motorScheduleHrs:  3,      // jadwal auto motor tiap 3 jam
        chartMaxPoints:    300,    // max titik grafik (5 menit @ 1s/titik)
        maxDataCache:      500,    // max entries di data_cache.json
        maxTableRows:      100,    // max baris tabel
    },

    // ── CONTROL MODES ────────────────────────────────────────────────────────
    modes: {
        AUTO:   'AUTO',
        MANUAL: 'MANUAL',
    },

    // ── DEVICE NAMES ─────────────────────────────────────────────────────────
    // Key = nama internal, value = label tampilan
    devices: {
        lampu: 'Lampu 1+2',
        kipas: 'Kipas / Fan',
        motor: 'Motor Telur',
    },

    // ── MOTOR STATES ─────────────────────────────────────────────────────────
    motorStates: {
        IDLE:   'IDLE',
        AKTIF:  'AKTIF',
        TRIGGER: 'TRIGGER',
    },

    // ── STATE COLORS (UI) ────────────────────────────────────────────────────
    stateColors: {
        SENSOR_FAILSAFE: '#ef4444',
        EMERGENCY:       '#ef4444',
        SENSOR_ERR:      '#eab308',
        STARTUP:         '#8a9099',
        MANUAL:          '#3b82f6',
        COOLING:         '#14b8a6',
        STABLE:          '#22c55e',
        HEATING_MILD:    '#f97316',
        HEATING_STRONG:  '#f97316',
    },

    // ── API ENDPOINTS ────────────────────────────────────────────────────────
    api: {
        events:     '/api/events',     // SSE stream
        status:     '/api/status',     // GET sistem status
        latest:     '/api/latest',     // GET data sensor terbaru
        data:       '/api/data',       // GET array data historis
        ctrl:       '/api/ctrl',       // GET/POST control state
        mode:       '/api/mode',       // POST mode switch
        cmdHistory: '/api/cmd-history',// GET command history
        control:    '/api/control',    // POST start/stop dashboard
        push:       '/api/push',       // POST ESP32 HTTP direct
    },
};

// Export untuk Node.js (server.js)
if (typeof module !== 'undefined' && module.exports) {
    module.exports = INK_CONFIG;
}

// Export untuk browser (via <script>)
if (typeof window !== 'undefined') {
    window.INK_CONFIG = INK_CONFIG;
}   