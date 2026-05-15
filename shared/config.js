/**
 * shared/config.js — SINGLE SOURCE OF TRUTH
 * =============================================
 * Semua konstanta penting inkubator ada di sini.
 * Dipakai oleh: server.js (require), frontend via <script> (window.INK_CONFIG)
 *
 * ⚠️  JANGAN ubah nilai tanpa juga mengupdate Arduino .ino
 *
 * Sinkronisasi dengan: inkubatur.ino v21
 *
 * CHANGELOG FIX:
 *   - sensorFields: field Arduino ASLI yang dipublish di publishSensor()
 *     yaitu: temperature, humidity, L12, L3, fan, motor, modeLampu, modeFan
 *     (bukan suhu/humi/lampu12/kipas — itu field hasil normalisasi server)
 *   - suhu thresholds: dikoreksi sesuai nilai di inkubatur.ino v21
 *     (SUHU_L12_ON=37.4, SUHU_L12_OFF=37.7, SUHU_OVERHEAT=38.5, SUHU_FAILSAFE=39.5)
 *   - timing.motorDurationMs: 12500 → 13000 (DURASI_MOTOR_MS v21)
 *   - states: ditambah RELAY_STUCK, COOLDOWN, TREND_ALARM (ada di getStateStr())
 *   - stateColors: ditambah RELAY_STUCK, COOLDOWN, TREND_ALARM
 *   - api: ditambah /api/debug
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
    // PENTING: Ada dua set field — raw Arduino dan normalized server
    //
    // Arduino kirim (raw)     → server normalisasi ke (internal)
    //   temperature  "37.50"  → suhu   37.5  (float)
    //   humidity     "60.0"   → humi   60.0  (float)
    //   L12 "ACTIVE"/"IDLE"   → lampu12 "ON"/"OFF"
    //   L3  "YES"             → lampu3  "ON" (always)
    //   fan "ACTIVE"/"IDLE"   → kipas   "ON"/"OFF"
    //   motor "ACTIVE"/"IDLE" → motor   "AKTIF"/"IDLE"
    //   modeFan               → modeKipas  (bukan modeKipas dari Arduino!)
    sensorFields: {
        // Field Arduino raw (MQTT payload dari publishSensor())
        arduino: {
            waktu:          'waktu',          // string "HH:MM:SS" dari getWaktuStr()
            temperature:    'temperature',    // float string "37.50"
            humidity:       'humidity',       // float string "60.0"
            L12:            'L12',            // "ACTIVE" | "IDLE"
            L3:             'L3',             // "YES" (ALWAYS ON, hardwired)
            fan:            'fan',            // "ACTIVE" | "IDLE"
            motor:          'motor',          // "ACTIVE" | "IDLE"
            modeLampu:      'modeLampu',      // "AUTO" | "MANUAL"
            modeFan:        'modeFan',        // "AUTO" | "MANUAL" (BUKAN modeKipas!)
            state:          'state',
            emergency:      'emergency',      // bool
            sensorErr:      'sensorErr',      // bool
            sensorFailsafe: 'sensorFailsafe', // bool
            trendAlarm:     'trendAlarm',     // bool
            relayStuck:     'relayStuck',     // bool
            cooldown:       'cooldown',       // bool
            rtcOK:          'rtcOK',          // bool
            sd_status:      'sd_status',      // "OK" | "FAIL"
            sd_total_mb:    'sd_total_mb',    // float string "xx.x"
            sd_used_mb:     'sd_used_mb',     // float string "xx.x"
            sd_free_mb:     'sd_free_mb',     // float string "xx.x"
        },
        // Field internal setelah prosesData() normalisasi — ini yang disimpan dan dikirim SSE
        normalized: {
            waktu:          'waktu',
            suhu:           'suhu',           // float
            humi:           'humi',           // float
            lampu12:        'lampu12',        // "ON" | "OFF"
            lampu3:         'lampu3',         // "ON"
            kipas:          'kipas',          // "ON" | "OFF"
            motor:          'motor',          // "AKTIF" | "IDLE"
            modeLampu:      'modeLampu',
            modeKipas:      'modeKipas',      // dari modeFan Arduino
            state:          'state',
            emergency:      'emergency',
            sensorErr:      'sensorErr',
            sensorFailsafe: 'sensorFailsafe',
            rtcOK:          'rtcOK',
            trendAlarm:     'trendAlarm',
            relayStuck:     'relayStuck',
            cooldown:       'cooldown',
            sdStatus:       'sdStatus',       // dari sd_status Arduino
            sdTotalMb:      'sdTotalMb',      // dari sd_total_mb Arduino
            sdUsedMb:       'sdUsedMb',       // dari sd_used_mb Arduino
            sdFreeMb:       'sdFreeMb',       // dari sd_free_mb Arduino
        },
    },

    // ── SYSTEM STATES (urutan prioritas dari getStateStr() inkubatur.ino) ─────
    states: {
        RELAY_STUCK:     'RELAY_STUCK',      // relayStuckDeteksi = true
        SENSOR_FAILSAFE: 'SENSOR_FAILSAFE',  // sensorFailsafeAktif = true
        EMERGENCY:       'EMERGENCY',         // emergencyLock = true
        COOLDOWN:        'COOLDOWN',          // cooldownAktif = true
        SENSOR_ERR:      'SENSOR_ERR',        // sensorError = true
        STARTUP:         'STARTUP',           // !startupStabilDone
        TREND_ALARM:     'TREND_ALARM',       // trendAlarmAktif = true
        MANUAL:          'MANUAL',            // modeLampu/modeKipas != AUTO
        COOLING:         'COOLING',           // suhu >= 38.5
        STABLE:          'STABLE',            // suhu >= 37.7
        HEATING_MILD:    'HEATING_MILD',      // suhu >= 37.4
        HEATING_STRONG:  'HEATING_STRONG',    // suhu <  37.4
    },

    // ── SUHU THRESHOLDS ───────────────────────────────────────────────────────
    // IDENTIK dengan konstanta float di inkubatur.ino v21
    suhu: {
        l12On:            37.4,   // const float SUHU_L12_ON
        l12Off:           37.7,   // const float SUHU_L12_OFF
        overheat:         38.5,   // const float SUHU_OVERHEAT
        kipasOff:         38.0,   // const float SUHU_KIPAS_OFF
        failsafe:         39.5,   // const float SUHU_FAILSAFE
        emergencyClear:   38.0,   // const float SUHU_EMERGENCY_CLEAR
        motorMin:         36.0,   // const float SUHU_MOTOR_MIN
        motorMax:         39.5,   // const float SUHU_MOTOR_MAX

        // Server-side failsafe (server.js checkFailsafe)
        failsafeAktif:    39.5,   // = SUHU_FAILSAFE
        failsafeClear:    38.0,   // = SUHU_EMERGENCY_CLEAR

        // Chart Y-axis
        chartMin:          34,
        chartSuggestedMax: 42,
    },

    // ── KELEMBAPAN THRESHOLDS ─────────────────────────────────────────────────
    // IDENTIK dengan konstanta float di inkubatur.ino v21
    humi: {
        kipasOn:        70.0,   // const float HUMI_KIPAS_ON
        kipasOff:       65.0,   // const float HUMI_KIPAS_OFF
        notifRendah:    45.0,   // const float HUMI_NOTIF_RENDAH
        validMin:       10.0,   // const float HUMI_VALID_MIN
        validMax:       99.0,   // const float HUMI_VALID_MAX
    },

    // ── TIMING ───────────────────────────────────────────────────────────────
    // IDENTIK dengan konstanta unsigned long di inkubatur.ino v21
    timing: {
        sensorIntervalMs:  15000,    // INTERVAL_SENSOR_MS
        espTimeoutMs:      20000,    // server: timeout ESP dianggap offline
        manualTimeoutMs:   1800000,  // MANUAL_TIMEOUT_MS — 30 menit
        motorDurationMs:   13000,    // DURASI_MOTOR_MS v21 (13 detik!)
        motorJedaMs:       1000,     // MOTOR_JEDA_OFF_MS
        motorScheduleHrs:  3,        // INTERVAL_MOTOR_MS / (3600*1000)
        logIntervalMs:     300000,   // INTERVAL_LOG_MS — 5 menit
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
        events:     '/api/events',      // SSE stream
        status:     '/api/status',      // GET status sistem
        latest:     '/api/latest',      // GET data sensor terbaru
        data:       '/api/data',        // GET array data historis
        ctrl:       '/api/ctrl',        // GET/POST control state
        mode:       '/api/mode',        // POST mode switch
        cmdHistory: '/api/cmd-history', // GET command history
        control:    '/api/control',     // POST start/stop dashboard
        push:       '/api/push',        // POST ESP32 HTTP push (fallback tanpa MQTT)
        debug:      '/api/debug',       // GET diagnostic (mqtt conn, data count, dll)
    },
};

// ── EXPORT ────────────────────────────────────────────────────────────────────

// Node.js
if (typeof module !== 'undefined' && module.exports) {
    module.exports = INK_CONFIG;
}

// Browser
if (typeof window !== 'undefined') {
    window.INK_CONFIG = INK_CONFIG;
}