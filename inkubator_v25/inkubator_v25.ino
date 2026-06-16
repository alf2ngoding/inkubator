/*
 * ============================================================
 *  INKUBATOR TELUR — v25
 * ============================================================
 *
 *  [v25] GANTI MQTT → FIREBASE REALTIME DATABASE
 *        - Hapus: PubSubClient, HiveMQ, Root CA cert, MQTT topics
 *        - Tambah: Firebase REST API via HTTPClient
 *        - Publish sensor  → PATCH /sensor.json  (setiap 15 detik)
 *        - Publish log     → PATCH /log.json      (setiap 5 menit)
 *        - Publish state   → PATCH /state.json    (setiap perubahan)
 *        - Baca command    → GET /cmd.json         (polling 2 detik)
 *
 *  STRUKTUR FIREBASE RTDB:
 *    /sensor     → data realtime suhu/humi/aktuator
 *    /log        → log 5 menit
 *    /state      → status sistem
 *    /cmd/lampu  → {"state":"ON"|"OFF"|"AUTO"}
 *    /cmd/kipas  → {"state":"ON"|"OFF"|"AUTO"}
 *    /cmd/motor  → {"trigger":true}   (tulis true → ESP baca → reset ke false)
 *
 *  SEMUA FITUR SAFETY v24 DIPERTAHANKAN (tidak ada yang dikurangi):
 *  - Sensor failsafe bertahap + emergency lock
 *  - Relay stuck detection + cooldown mode
 *  - NVS state save/restore
 *  - Watchdog 60 detik
 *  - Task health monitoring
 *  - Temperature trend detection
 *  - Google Sheets logging via Apps Script
 *  - SD Card logging
 *
 *  HARDWARE & PIN (tidak berubah):
 *  ┌─────────────────────────────────────────────────────────┐
 *  │ DHT11          → GPIO 4   (Sensor suhu & kelembapan)    │
 *  │ Relay 2CH                                               │
 *  │   CH1 Lampu1+2 → GPIO 25  (L12 paralel, ACTIVE LOW)    │
 *  │   CH2 Motor    → GPIO 16  (Motor 2.5/3rpm, ACTIVE LOW)  │
 *  │ SSR Lampu 3    → 5V/VIN   (ALWAYS ON, no GPIO)         │
 *  │ IRF520 MOSFET  → GPIO 26  (Fan 12V, ACTIVE HIGH)       │
 *  │ LCD 20x4 I2C   → SDA=21, SCL=22                        │
 *  │ SD Card CS     → GPIO 5                                 │
 *  │   MOSI→23  MISO→19  SCK→18                             │
 *  └─────────────────────────────────────────────────────────┘
 * ============================================================
 */

// ── Library ──────────────────────────────────────────────────
#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <DHT.h>
#include <SD.h>
#include <SPI.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <time.h>
#include <esp_task_wdt.h>
#include <Preferences.h>

// ── WiFi ─────────────────────────────────────────────────────
#define WIFI_SSID   "Polban"
#define WIFI_PASS   "12polban34"

// ── Firebase RTDB ────────────────────────────────────────────
// URL dari screenshot: inkubator-dd12c-default-rtdb.asia-southeast1.firebasedatabase.app
#define FIREBASE_HOST  "inkubator-dd12c-default-rtdb.asia-southeast1.firebasedatabase.app"
#define FIREBASE_BASE  "https://inkubator-dd12c-default-rtdb.asia-southeast1.firebasedatabase.app"
// Secret / Database Secret — ambil dari Firebase Console → Project Settings → Service Accounts → Database Secrets
// Kalau pakai Rules "read/write: true" (dev mode), bisa kosongkan tapi harus tambahkan .json?auth= tetap
// WAJIB ISI INI dengan secret kamu dari Firebase Console
#define FIREBASE_SECRET  "zlmLt45hnlux2XQXBRAizoqOXIt4O06AlR8xOfiE"

// ── Google Apps Script Web App URL ───────────────────────────
#define GSHEET_URL  "https://script.google.com/macros/s/AKfycbw_ULoURjpBwU_z1Zm592UvcQtHY8l0mG3KOCO5r-6GuoGLzLNKaq0rEnDfIK5XCmSe/exec"

// ============================================================
// PIN DEFINITION  (TIDAK BOLEH BERUBAH)
// ============================================================
#define DHTPIN           4
#define DHTTYPE          DHT11

// ACTIVE LOW: HIGH = OFF, LOW = ON
#define L12              25   // Lamp Parallel (2 bulbs via relay)
#define MOTOR            16   // Motor 2.5/3rpm

// ACTIVE HIGH: LOW = OFF, HIGH = ON
// L3 → ALWAYS ON via 5V/VIN langsung
#define FAN              26   // Fan

#define SD_CS             5

#define LCD_ADDR   0x27
#define LCD_COLS   20
#define LCD_ROWS    4

// ============================================================
// NTP / TIME CONFIG
// ============================================================
#define NTP_SERVER_1    "pool.ntp.org"
#define NTP_SERVER_2    "time.nist.gov"
#define WIB_OFFSET_SEC  (7L * 3600L)

// ============================================================
// WATCHDOG
// ============================================================
#define WDT_TIMEOUT_SEC  60

// ============================================================
// THRESHOLD SUHU — HYSTERESIS (°C)
// ============================================================
const float SUHU_L12_ON          = 37.4f;
const float SUHU_L12_OFF         = 37.7f;
const float SUHU_OVERHEAT        = 38.5f;
const float SUHU_KIPAS_OFF       = 38.0f;
const float SUHU_FAILSAFE        = 39.5f;
const float SUHU_EMERGENCY_CLEAR = 38.0f;
const float SUHU_MOTOR_MIN       = 36.0f;
const float SUHU_MOTOR_MAX       = 39.5f;

const float SUHU_SANITY_MIN      = 10.0f;
const float SUHU_SANITY_MAX      = 60.0f;
const float HUMI_SANITY_MAX      = 100.0f;

// ============================================================
// THRESHOLD KELEMBAPAN (%)
// ============================================================
const float HUMI_KIPAS_ON     = 70.0f;
const float HUMI_KIPAS_OFF    = 65.0f;
const float HUMI_NOTIF_RENDAH = 45.0f;

// ============================================================
// BATAS VALIDASI SENSOR
// ============================================================
const float SUHU_VALID_MIN = 20.0f;
const float SUHU_VALID_MAX = 50.0f;
const float HUMI_VALID_MIN = 10.0f;
const float HUMI_VALID_MAX = 99.0f;

// ============================================================
// MOVING AVERAGE BUFFER
// ============================================================
#define MA_SIZE 5
float suhuBuf[MA_SIZE] = {37.5f, 37.5f, 37.5f, 37.5f, 37.5f};
float humiBuf[MA_SIZE] = {60.0f, 60.0f, 60.0f, 60.0f, 60.0f};
uint8_t maBufIdx = 0;

// ============================================================
// TIMING CONSTANTS
// ============================================================
const unsigned long RELAY_MIN_SWITCH_MS  = 10UL * 1000;

const unsigned long INTERVAL_MOTOR_MS   = 3UL * 60 * 60 * 1000;
const unsigned long DURASI_MOTOR_MS     = 13000UL;
const unsigned long MOTOR_JEDA_OFF_MS   = 1000UL;

const unsigned long INTERVAL_LOG_MS     = 5UL * 60 * 1000;
const unsigned long INTERVAL_SENSOR_MS  = 15UL * 1000;
const unsigned long MANUAL_TIMEOUT_MS   = 30UL * 60 * 1000;
const unsigned long INTERVAL_LCD_MS     = 1000UL;
const unsigned long INTERVAL_DIAG_MS    = 30UL * 1000;

// Firebase polling interval (baca command dari Firebase)
const unsigned long INTERVAL_FB_POLL_MS = 2000UL;   // 2 detik

#define DHT_FAIL_LIMIT          3
#define DHT_FAIL_LIMIT_HARD     10
const unsigned long SENSOR_FAIL_TIMEOUT_MS     = 30UL * 1000;
const unsigned long SENSOR_REINIT_INTERVAL_MS  = 60UL * 1000;

const float         TREND_DELTA_C      = 3.0f;
const unsigned long TREND_WINDOW_MS    = 10UL * 1000;

const float         STUCK_RISE_C       = 1.5f;
const unsigned long STUCK_WINDOW_MS    = 30UL * 1000;

const unsigned long HEALTH_WINDOW_MS   = 60UL * 1000;
const uint32_t      HEALTH_MIN_LOOPS   = 10;

const unsigned long NVS_SAVE_INTERVAL_MS = 5UL * 60 * 1000;

const unsigned long WIFI_RETRY_INIT_MS = 10UL * 1000;
const unsigned long WIFI_RETRY_MAX_MS  = 5UL * 60 * 1000;
const uint64_t      SD_FREE_MIN_BYTES  = 500UL * 1024;

// ============================================================
// OBJEK GLOBAL
// ============================================================
DHT               dht(DHTPIN, DHTTYPE);
LiquidCrystal_I2C lcd(LCD_ADDR, LCD_COLS, LCD_ROWS);
Preferences       prefs;

// ============================================================
// ENUM & STATE AKTUATOR
// ============================================================
enum ModeAktuator { MODE_AUTO, MODE_MANUAL_ON, MODE_MANUAL_OFF };

ModeAktuator  modeLampu          = MODE_AUTO;
unsigned long waktuManualLampu   = 0;
bool          statusLampu12      = false;
unsigned long waktuSwitchLampu12 = 0;
unsigned long waktuSwitchKipas   = 0;
unsigned long waktuLampu12On     = 0;
unsigned long waktuKipasOn       = 0;

ModeAktuator  modeKipas         = MODE_AUTO;
unsigned long waktuManualKipas  = 0;
bool          statusKipas       = false;

unsigned long waktuMotorAuto   = 0;
bool          motorSedangAktif = false;

// ============================================================
// STATE SENSOR
// ============================================================
float suhu              = 37.5f;
float humi              = 60.0f;
float suhuLastValid     = 37.5f;
float humiLastValid     = 60.0f;
bool  sensorPernahValid = false;
bool  startupStabilDone = false;
bool  sensorError       = false;

uint8_t       dhtFailCount      = 0;
uint8_t       dhtFailCountHard  = 0;
unsigned long waktuSensorError  = 0;
unsigned long waktuSensorReinit = 0;

float         suhuTrendRef      = 37.5f;
unsigned long waktuTrendRef     = 0;
bool          trendAlarmAktif   = false;

float         suhuStuckRef      = 37.5f;
unsigned long waktuStuckMonitor = 0;
bool          stuckMonitorAktif = false;
bool          relayStuckDeteksi = false;

bool sensorFailsafeAktif = false;
bool emergencyLock       = false;
bool cooldownAktif       = false;

// ============================================================
// STATE SD & NETWORK
// ============================================================
bool sdReady   = false;
bool rtcSynced = false;
bool sdBusy    = false;

float sdTotalMB = 0;
float sdUsedMB  = 0;
float sdFreeMB  = 0;

// ============================================================
// TIMER
// ============================================================
unsigned long waktuSensorTerakhir = 0;
unsigned long waktuLogTerakhir    = 0;
unsigned long waktuLCDTerakhir    = 0;
unsigned long waktuDiagTerakhir   = 0;
unsigned long waktuNvsSave        = 0;
unsigned long waktuHealthCheck    = 0;
unsigned long waktuFbPoll         = 0;   // timer polling Firebase
uint32_t      loopCount           = 0;

unsigned long wifiRetryTimer    = 0;
unsigned long wifiRetryInterval = WIFI_RETRY_INIT_MS;
bool          wifiWasConnected  = false;

// ============================================================
// FORWARD DECLARATIONS
// ============================================================
bool   isRTCValid();
void   syncNTP();
String getWaktuStr();
String getCsvFilename();
const char* getStateStr();

bool bolehSwitch(unsigned long& waktuSwitch);
void setLampu12(bool nyala);
void setLampu12Force(bool nyala);
void setKipas(bool nyala);
void setKipasForce(bool nyala);
void jalankanMotor();
void forceLampu12Off();

void updateMovingAverage(float s, float h);
bool sanityCheck(float s, float h);

void updateLampuAuto();
void updateKipasAuto();
void cekTimeoutManual();
void updateMotorAuto();
void cekHumiRendah();

void cekSensorFailsafe();
void cekTrendSuhu();
void cekRelayStuck();
void cekCooldownMode();
void reinitSensor();
void cekTaskHealth();

void nvsLoad();
void nvsSave();

void setupWifi();
void handleWifiReconnect(unsigned long sekarang);

// ── Firebase functions ────────────────────────────────────────
bool  fbPatch(const String& path, const String& jsonBody);
bool  fbGet(const String& path, String& outBody);
bool  fbPut(const String& path, const String& jsonBody);
void  fbPublishSensor(const String& wStr);
void  fbPublishLog(const String& wStr);
void  fbPublishState();
void  fbPollCommand();

void updateSDCapacity();
void tulisLog(const String& wStr);
void kirimKeGoogleSheets(const String& wStr);
void inisialisasiCSV(const String& csvFile);
void updateLCD();
void printSystemStatus();

// ============================================================
// ── SECTION: MANAJEMEN WAKTU
// ============================================================

bool isRTCValid() {
  struct tm t;
  if (!getLocalTime(&t, 0)) return false;
  return (t.tm_year > (2020 - 1900));
}

void syncNTP() {
  if (WiFi.status() != WL_CONNECTED) return;
  Serial.print("[NTP] Sync...");
  configTime(WIB_OFFSET_SEC, 0, NTP_SERVER_1, NTP_SERVER_2);
  struct tm t;
  int tries = 0;
  while (!getLocalTime(&t, 1000) && tries < 10) {
    esp_task_wdt_reset();
    Serial.print(".");
    tries++;
  }
  if (isRTCValid()) {
    rtcSynced = true;
    char buf[32];
    strftime(buf, sizeof(buf), "%d/%m/%Y %H:%M:%S", &t);
    Serial.printf(" OK → %s WIB\n", buf);
  } else {
    Serial.println(" Gagal — pakai millis()");
  }
}

String getWaktuStr() {
  struct tm t;
  if (getLocalTime(&t, 0) && isRTCValid()) {
    char buf[10];
    strftime(buf, sizeof(buf), "%H:%M:%S", &t);
    return String(buf);
  }
  unsigned long d = millis() / 1000;
  char buf[16];
  snprintf(buf, sizeof(buf), "T+%02lu:%02lu:%02lu",
           d / 3600, (d % 3600) / 60, d % 60);
  return String(buf);
}

String getCsvFilename() {
  struct tm t;
  if (getLocalTime(&t, 0) && isRTCValid()) {
    char buf[20];
    strftime(buf, sizeof(buf), "/ink%y%m%d.csv", &t);
    return String(buf);
  }
  return String("/inkubator.csv");
}

const char* getStateStr() {
  if (relayStuckDeteksi)   return "RELAY_STUCK";
  if (sensorFailsafeAktif) return "SENSOR_FAILSAFE";
  if (emergencyLock)       return "EMERGENCY";
  if (cooldownAktif)       return "COOLDOWN";
  if (sensorError)         return "SENSOR_ERR";
  if (!startupStabilDone)  return "STARTUP";
  if (trendAlarmAktif)     return "TREND_ALARM";
  if (modeLampu != MODE_AUTO || modeKipas != MODE_AUTO) return "MANUAL";
  if (suhu >= SUHU_OVERHEAT) return "COOLING";
  if (suhu >= SUHU_L12_OFF)  return "STABLE";
  if (suhu >= SUHU_L12_ON)   return "HEATING_MILD";
  return "HEATING_STRONG";
}

// ============================================================
// ── SECTION: NVS STATE
// ============================================================

void nvsLoad() {
  prefs.begin("inkubator", true);
  uint8_t ml = prefs.getUChar("modeLampu", (uint8_t)MODE_AUTO);
  uint8_t mk = prefs.getUChar("modeKipas", (uint8_t)MODE_AUTO);
  float   sv = prefs.getFloat("suhuLV",    37.5f);
  float   hv = prefs.getFloat("humiLV",    60.0f);
  prefs.end();

  if (ml <= 2) modeLampu = (ModeAktuator)ml;
  if (mk <= 2) modeKipas = (ModeAktuator)mk;
  if (sv >= SUHU_VALID_MIN && sv <= SUHU_VALID_MAX) suhuLastValid = sv;
  if (hv >= HUMI_VALID_MIN && hv <= HUMI_VALID_MAX) humiLastValid = hv;

  Serial.printf("[NVS] Load — modeLampu:%d modeKipas:%d suhuLV:%.2f humiLV:%.1f\n",
                ml, mk, sv, hv);
}

void nvsSave() {
  prefs.begin("inkubator", false);
  prefs.putUChar("modeLampu", (uint8_t)modeLampu);
  prefs.putUChar("modeKipas", (uint8_t)modeKipas);
  prefs.putBool ("emergency",  emergencyLock);
  prefs.putFloat("suhuLV",    suhuLastValid);
  prefs.putFloat("humiLV",    humiLastValid);
  prefs.end();
  Serial.println("[NVS] State tersimpan ke flash");
}

// ============================================================
// ── SECTION: AKTUATOR HELPER
// ============================================================

bool bolehSwitch(unsigned long& waktuSwitch) {
  return (millis() - waktuSwitch >= RELAY_MIN_SWITCH_MS);
}

void setLampu12(bool nyala) {
  if (statusLampu12 == nyala) return;
  if (!bolehSwitch(waktuSwitchLampu12)) return;
  if (!nyala && statusLampu12 && (millis() - waktuLampu12On < RELAY_MIN_SWITCH_MS)) return;
  statusLampu12      = nyala;
  waktuSwitchLampu12 = millis();
  if (nyala) waktuLampu12On = millis();
  digitalWrite(L12, nyala ? LOW : HIGH);
}

void setLampu12Force(bool nyala) {
  statusLampu12      = nyala;
  waktuSwitchLampu12 = millis();
  if (nyala) waktuLampu12On = millis();
  digitalWrite(L12, nyala ? LOW : HIGH);
}

void setKipas(bool nyala) {
  if (statusKipas == nyala) return;
  if (!bolehSwitch(waktuSwitchKipas)) return;
  if (!nyala && statusKipas && (millis() - waktuKipasOn < RELAY_MIN_SWITCH_MS)) return;
  statusKipas      = nyala;
  waktuSwitchKipas = millis();
  if (nyala) waktuKipasOn = millis();
  digitalWrite(FAN, nyala ? HIGH : LOW);
}

void setKipasForce(bool nyala) {
  statusKipas      = nyala;
  waktuSwitchKipas = millis();
  if (nyala) waktuKipasOn = millis();
  digitalWrite(FAN, nyala ? HIGH : LOW);
}

void forceLampu12Off() {
  statusLampu12      = false;
  waktuSwitchLampu12 = millis();
  digitalWrite(L12, HIGH);
}

// ============================================================
// ── SECTION: SENSOR
// ============================================================

void updateMovingAverage(float s, float h) {
  suhuBuf[maBufIdx] = s;
  humiBuf[maBufIdx] = h;
  maBufIdx = (maBufIdx + 1) % MA_SIZE;
  float sumS = 0, sumH = 0;
  for (int i = 0; i < MA_SIZE; i++) { sumS += suhuBuf[i]; sumH += humiBuf[i]; }
  suhu = sumS / MA_SIZE;
  humi = sumH / MA_SIZE;
}

bool sanityCheck(float s, float h) {
  if (isnan(s) || isnan(h))  return false;
  if (s < SUHU_SANITY_MIN)   { Serial.printf("[SANITY] Suhu terlalu rendah: %.2f\n", s); return false; }
  if (s > SUHU_SANITY_MAX)   { Serial.printf("[SANITY] Suhu terlalu tinggi: %.2f\n", s); return false; }
  if (h > HUMI_SANITY_MAX)   { Serial.printf("[SANITY] Humi tidak valid: %.1f\n",   h); return false; }
  return true;
}

void reinitSensor() {
  unsigned long now = millis();
  if (now - waktuSensorReinit < SENSOR_REINIT_INTERVAL_MS) return;
  waktuSensorReinit = now;
  Serial.println("[DHT] Reinitialize sensor...");
  dht.begin();
  delay(500);
  esp_task_wdt_reset();
  dhtFailCount     = 0;
  dhtFailCountHard = 0;
  Serial.println("[DHT] Reinit selesai");
}

// ============================================================
// ── SECTION: SAFETY CHECKS (identik v24)
// ============================================================

void cekSensorFailsafe() {
  if (!sensorError) return;
  unsigned long now = millis();
  if (now - waktuSensorError > SENSOR_FAIL_TIMEOUT_MS) {
    reinitSensor();
  }
}

void cekTrendSuhu() {
  if (sensorError || emergencyLock) return;
  unsigned long now = millis();
  if (now - waktuTrendRef >= TREND_WINDOW_MS) {
    float delta = suhu - suhuTrendRef;
    if (delta >= TREND_DELTA_C && !trendAlarmAktif) {
      trendAlarmAktif = true;
      Serial.printf("[TREND] ALARM! +%.2fC dalam %lu detik\n", delta, TREND_WINDOW_MS / 1000);
      fbPublishState();
    } else if (delta < TREND_DELTA_C && trendAlarmAktif) {
      trendAlarmAktif = false;
    }
    waktuTrendRef = now;
    suhuTrendRef  = suhu;
  }
}

void cekRelayStuck() {
  if (sensorError || !statusLampu12 || emergencyLock) {
    stuckMonitorAktif = false;
    relayStuckDeteksi = false;
    return;
  }
  unsigned long now = millis();
  if (!stuckMonitorAktif) {
    stuckMonitorAktif = true;
    waktuStuckMonitor = now;
    suhuStuckRef      = suhu;
    return;
  }
  if (now - waktuStuckMonitor >= STUCK_WINDOW_MS) {
    float rise = suhu - suhuStuckRef;
    if (rise < STUCK_RISE_C && statusLampu12) {
      relayStuckDeteksi = true;
      forceLampu12Off();
      Serial.printf("[STUCK] Relay stuck! Suhu hanya naik %.2fC dalam %lu detik\n",
                    rise, STUCK_WINDOW_MS / 1000);
      fbPublishState();
    }
    stuckMonitorAktif = false;
  }
}

void cekCooldownMode() {
  if (!cooldownAktif) return;
  if (suhu <= SUHU_EMERGENCY_CLEAR) {
    cooldownAktif = false;
    Serial.println("[COOLDOWN] Selesai — kembali AUTO");
  }
}

// ============================================================
// ── SECTION: KONTROL AKTUATOR AUTO
// ============================================================

void updateLampuAuto() {
  if (modeLampu != MODE_AUTO) return;
  if (!startupStabilDone) return;
  if (sensorError) { setLampu12Force(false); return; }
  if (emergencyLock || sensorFailsafeAktif || cooldownAktif || relayStuckDeteksi) {
    setLampu12Force(false);
    return;
  }
  if (suhu >= SUHU_FAILSAFE) {
    emergencyLock = true;
    setLampu12Force(false);
    Serial.printf("[EMERGENCY] Suhu %.2f >= %.2f — LOCK!\n", suhu, SUHU_FAILSAFE);
    fbPublishState();
    return;
  }
  if (suhu >= SUHU_OVERHEAT) {
    cooldownAktif = true;
    setLampu12Force(false);
    Serial.printf("[COOLDOWN] Suhu %.2f >= %.2f\n", suhu, SUHU_OVERHEAT);
    return;
  }
  if (suhu < SUHU_L12_ON) {
    setLampu12(true);
  } else if (suhu >= SUHU_L12_OFF) {
    setLampu12(false);
  }
}

void updateKipasAuto() {
  if (modeKipas != MODE_AUTO) return;
  if (!startupStabilDone) return;
  if (sensorError) { setKipasForce(false); return; }
  if (humi >= HUMI_KIPAS_ON || suhu >= SUHU_KIPAS_OFF) {
    setKipas(true);
  } else if (humi <= HUMI_KIPAS_OFF && suhu < SUHU_KIPAS_OFF) {
    setKipas(false);
  }
}

void cekTimeoutManual() {
  unsigned long now = millis();
  if (modeLampu != MODE_AUTO && (now - waktuManualLampu >= MANUAL_TIMEOUT_MS)) {
    modeLampu = MODE_AUTO;
    Serial.println("[MANUAL] Lampu timeout → AUTO");
    nvsSave();
  }
  if (modeKipas != MODE_AUTO && (now - waktuManualKipas >= MANUAL_TIMEOUT_MS)) {
    modeKipas = MODE_AUTO;
    Serial.println("[MANUAL] Kipas timeout → AUTO");
    nvsSave();
  }
}

void updateMotorAuto() {
  unsigned long sekarang = millis();
  if (!motorSedangAktif &&
      (sekarang - waktuMotorAuto >= INTERVAL_MOTOR_MS)) {
    Serial.println(F("[MOTOR] AUTO 3 JAM"));
    jalankanMotor();
  }
}

void jalankanMotor() {
  if (motorSedangAktif) {
    Serial.println(F("[MOTOR] MASIH AKTIF"));
    return;
  }
  motorSedangAktif = true;
  Serial.println(F("[MOTOR] ON"));
  digitalWrite(MOTOR, LOW);   // ACTIVE LOW = ON

  unsigned long mulai = millis();
  while (millis() - mulai < 13000) {
    esp_task_wdt_reset();
    delay(10);
  }

  digitalWrite(MOTOR, HIGH);  // OFF
  delay(1000);
  Serial.println(F("[MOTOR] OFF"));
  motorSedangAktif = false;
  waktuMotorAuto   = millis();
}

void cekHumiRendah() {
  if (!startupStabilDone) return;
  static bool flagNotif = false;
  if (humi <= HUMI_NOTIF_RENDAH && !flagNotif) {
    // Kirim notif ke Firebase
    String notif = "{\"alert\":\"HUMI_RENDAH\",\"humi\":" + String(humi, 1) + ",\"pesan\":\"Tambahkan air ke nampan!\"}";
    fbPatch("/notif", notif);
    flagNotif = true;
    Serial.println("[NOTIF] Humi rendah → Firebase");
  }
  if (humi > HUMI_NOTIF_RENDAH + 5.0f) flagNotif = false;
}

void cekTaskHealth() {
  unsigned long now = millis();
  if (now - waktuHealthCheck < HEALTH_WINDOW_MS) return;
  if (loopCount < HEALTH_MIN_LOOPS) {
    Serial.printf("[HEALTH] PERINGATAN! Loop hanya %u kali dalam %lu detik\n",
                  loopCount, HEALTH_WINDOW_MS / 1000);
  }
  loopCount        = 0;
  waktuHealthCheck = now;
}

// ============================================================
// ── SECTION: WIFI
// ============================================================

void setupWifi() {
  Serial.printf("[WiFi] Connecting: %s\n", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  int coba = 0;
  while (WiFi.status() != WL_CONNECTED && coba < 20) {
    esp_task_wdt_reset();
    delay(500); Serial.print("."); coba++;
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("\n[WiFi] OK — IP: %s\n", WiFi.localIP().toString().c_str());
    wifiRetryInterval = WIFI_RETRY_INIT_MS;
  } else {
    Serial.println("\n[WiFi] Gagal — OFFLINE mode");
  }
}

void handleWifiReconnect(unsigned long sekarang) {
  bool nowConnected = (WiFi.status() == WL_CONNECTED);
  if (nowConnected && !wifiWasConnected) {
    Serial.printf("[WiFi] Reconnected! IP: %s\n", WiFi.localIP().toString().c_str());
    wifiRetryInterval = WIFI_RETRY_INIT_MS;
    syncNTP();
  }
  if (!nowConnected && wifiWasConnected) {
    Serial.println("[WiFi] Terputus");
    wifiRetryTimer = sekarang;
  }
  wifiWasConnected = nowConnected;
  if (!nowConnected && sekarang - wifiRetryTimer >= wifiRetryInterval) {
    wifiRetryTimer = sekarang;
    WiFi.reconnect();
    wifiRetryInterval = min(wifiRetryInterval * 2, WIFI_RETRY_MAX_MS);
  }
}

// ============================================================
// ── SECTION: FIREBASE REST API
// ============================================================

// Helper: buat URL Firebase dengan auth
String fbUrl(const String& path) {
  String url = FIREBASE_BASE;
  url += path;
  url += ".json?auth=";
  url += FIREBASE_SECRET;
  return url;
}

// PATCH — update sebagian field di path (tidak hapus field lain)
bool fbPatch(const String& path, const String& jsonBody) {
  if (WiFi.status() != WL_CONNECTED) return false;
  WiFiClientSecure client;
  client.setInsecure();  // Firebase pakai TLS — setInsecure() cukup untuk dev
  HTTPClient http;
  http.begin(client, fbUrl(path));
  http.addHeader("Content-Type", "application/json");
  http.setTimeout(8000);
  int code = http.sendRequest("PATCH", jsonBody);
  http.end();
  esp_task_wdt_reset();
  if (code == 200) return true;
  Serial.printf("[FB] PATCH %s → HTTP %d\n", path.c_str(), code);
  return false;
}

// PUT — timpa seluruh path (dipakai untuk reset cmd/motor setelah dibaca)
bool fbPut(const String& path, const String& jsonBody) {
  if (WiFi.status() != WL_CONNECTED) return false;
  WiFiClientSecure client;
  client.setInsecure();
  HTTPClient http;
  http.begin(client, fbUrl(path));
  http.addHeader("Content-Type", "application/json");
  http.setTimeout(8000);
  int code = http.PUT(jsonBody);
  http.end();
  esp_task_wdt_reset();
  if (code == 200) return true;
  Serial.printf("[FB] PUT %s → HTTP %d\n", path.c_str(), code);
  return false;
}

// GET — baca node Firebase, hasilnya di-store ke outBody
bool fbGet(const String& path, String& outBody) {
  if (WiFi.status() != WL_CONNECTED) return false;
  WiFiClientSecure client;
  client.setInsecure();
  HTTPClient http;
  http.begin(client, fbUrl(path));
  http.setTimeout(6000);
  int code = http.GET();
  if (code == 200) {
    outBody = http.getString();
    http.end();
    esp_task_wdt_reset();
    return true;
  }
  Serial.printf("[FB] GET %s → HTTP %d\n", path.c_str(), code);
  http.end();
  esp_task_wdt_reset();
  return false;
}

// ============================================================
// Publish sensor → /sensor
// ============================================================
void fbPublishSensor(const String& wStr) {
  char buf[700];
  StaticJsonDocument<700> doc;
  doc["waktu"]          = wStr;
  doc["temperature"]    = serialized(String(suhu, 2));
  doc["humidity"]       = serialized(String(humi, 1));
  doc["L12"]            = digitalRead(L12)    == LOW  ? "ACTIVE" : "IDLE";
  doc["L3"]             = "YES";
  doc["motor"]          = digitalRead(MOTOR)  == LOW  ? "ACTIVE" : "IDLE";
  doc["fan"]            = digitalRead(FAN)    == HIGH ? "ACTIVE" : "IDLE";
  doc["modeLampu"]      = modeLampu == MODE_AUTO ? "AUTO" : "MANUAL";
  doc["modeFan"]        = modeKipas == MODE_AUTO ? "AUTO" : "MANUAL";
  doc["state"]          = getStateStr();
  doc["emergency"]      = emergencyLock;
  doc["sensorErr"]      = sensorError;
  doc["sensorFailsafe"] = sensorFailsafeAktif;
  doc["trendAlarm"]     = trendAlarmAktif;
  doc["relayStuck"]     = relayStuckDeteksi;
  doc["cooldown"]       = cooldownAktif;
  doc["rtcOK"]          = rtcSynced;
  doc["sd_total_mb"]    = serialized(String(sdTotalMB, 1));
  doc["sd_used_mb"]     = serialized(String(sdUsedMB,  1));
  doc["sd_free_mb"]     = serialized(String(sdFreeMB,  1));
  doc["sd_status"]      = sdReady ? "OK" : "FAIL";
  serializeJson(doc, buf);
  if (fbPatch("/sensor", String(buf))) {
    Serial.println("[FB] Sensor terkirim");
  }
}

// ============================================================
// Publish log → /log
// ============================================================
void fbPublishLog(const String& wStr) {
  char buf[700];
  StaticJsonDocument<700> doc;
  doc["waktu"]       = wStr;
  doc["temperature"] = serialized(String(suhu, 2));
  doc["humidity"]    = serialized(String(humi, 1));
  doc["L12"]         = digitalRead(L12)   == LOW  ? "ACTIVE" : "IDLE";
  doc["L3"]          = "YES";
  doc["fan"]         = digitalRead(FAN)   == HIGH ? "ACTIVE" : "IDLE";
  doc["motor"]       = digitalRead(MOTOR) == LOW  ? "ACTIVE" : "IDLE";
  doc["state"]       = getStateStr();
  doc["emergency"]   = emergencyLock;
  doc["trendAlarm"]  = trendAlarmAktif;
  doc["relayStuck"]  = relayStuckDeteksi;
  doc["sd_total_mb"] = serialized(String(sdTotalMB, 1));
  doc["sd_used_mb"]  = serialized(String(sdUsedMB,  1));
  doc["sd_free_mb"]  = serialized(String(sdFreeMB,  1));
  doc["sd_status"]   = sdReady ? "OK" : "FAIL";
  serializeJson(doc, buf);
  if (fbPatch("/log", String(buf))) {
    Serial.println("[FB] Log terkirim");
  }
}

// ============================================================
// Publish state → /state
// ============================================================
void fbPublishState() {
  char buf[256];
  StaticJsonDocument<256> doc;
  doc["state"]          = getStateStr();
  doc["emergency"]      = emergencyLock;
  doc["sensorErr"]      = sensorError;
  doc["sensorFailsafe"] = sensorFailsafeAktif;
  doc["trendAlarm"]     = trendAlarmAktif;
  doc["relayStuck"]     = relayStuckDeteksi;
  doc["cooldown"]       = cooldownAktif;
  serializeJson(doc, buf);
  fbPatch("/state", String(buf));
}

// ============================================================
// Poll command dari Firebase → /cmd
//
// Struktur /cmd di Firebase:
//   cmd/lampu  = {"state":"ON"} atau {"state":"OFF"} atau {"state":"AUTO"}
//   cmd/kipas  = {"state":"ON"} / {"state":"OFF"} / {"state":"AUTO"}
//   cmd/motor  = {"trigger":true}
//
// Setelah ESP baca dan eksekusi, motor di-reset ke {"trigger":false}
// ============================================================
void fbPollCommand() {
  if (WiFi.status() != WL_CONNECTED) return;

  String body;
  if (!fbGet("/cmd", body)) return;

  // Firebase mengembalikan null jika node tidak ada
  if (body == "null" || body.length() < 2) return;

  StaticJsonDocument<512> doc;
  if (deserializeJson(doc, body) != DeserializationError::Ok) {
    Serial.println("[FB] Poll cmd: JSON error");
    return;
  }

  // ── CMD LAMPU ────────────────────────────────────────────
  if (doc.containsKey("lampu")) {
    const char* st = doc["lampu"]["state"] | "";
    if (strlen(st) > 0) {
      Serial.printf("[FB] CMD lampu → %s\n", st);
      if (strcmp(st, "ON") == 0) {
        if (modeLampu != MODE_MANUAL_ON) { modeLampu = MODE_MANUAL_ON; waktuManualLampu = millis(); }
        statusLampu12 = true; waktuSwitchLampu12 = 0;
        digitalWrite(L12, LOW);
      } else if (strcmp(st, "OFF") == 0) {
        if (modeLampu != MODE_MANUAL_OFF) { modeLampu = MODE_MANUAL_OFF; waktuManualLampu = millis(); }
        statusLampu12 = false; waktuSwitchLampu12 = 0;
        digitalWrite(L12, HIGH);
      } else if (strcmp(st, "AUTO") == 0) {
        modeLampu = MODE_AUTO;
      }
      nvsSave();
      fbPublishState();
    }
  }

  // ── CMD KIPAS ────────────────────────────────────────────
  if (doc.containsKey("kipas")) {
    const char* st = doc["kipas"]["state"] | "";
    if (strlen(st) > 0) {
      Serial.printf("[FB] CMD kipas → %s\n", st);
      if (strcmp(st, "ON") == 0) {
        if (modeKipas != MODE_MANUAL_ON) { modeKipas = MODE_MANUAL_ON; waktuManualKipas = millis(); }
        statusKipas = true; waktuSwitchKipas = 0;
        digitalWrite(FAN, HIGH);
      } else if (strcmp(st, "OFF") == 0) {
        if (modeKipas != MODE_MANUAL_OFF) { modeKipas = MODE_MANUAL_OFF; waktuManualKipas = millis(); }
        statusKipas = false; waktuSwitchKipas = 0;
        digitalWrite(FAN, LOW);
      } else if (strcmp(st, "AUTO") == 0) {
        modeKipas = MODE_AUTO;
      }
      nvsSave();
      fbPublishState();
    }
  }

  // ── CMD MOTOR ────────────────────────────────────────────
  if (doc.containsKey("motor")) {
    bool trigger = doc["motor"]["trigger"] | false;
    if (trigger) {
      Serial.println("[FB] CMD motor trigger!");
      // Safety gate
      if (emergencyLock)     { Serial.println("[MOTOR] Ditolak: Emergency Lock"); }
      else if (relayStuckDeteksi) { Serial.println("[MOTOR] Ditolak: Relay Stuck"); }
      else if (suhu < SUHU_MOTOR_MIN || suhu >= SUHU_FAILSAFE) {
        Serial.printf("[MOTOR] Ditolak: suhu %.2f di luar batas\n", suhu);
      } else {
        // Reset trigger ke false dulu sebelum blocking jalankanMotor()
        fbPut("/cmd/motor", "{\"trigger\":false}");
        Serial.println("[MOTOR] Firebase trigger → jalankanMotor()");
        jalankanMotor();
        return;  // fbPublishState sudah dipanggil setelah motor selesai tidak perlu double
      }
      // Kalau ditolak, tetap reset trigger
      fbPut("/cmd/motor", "{\"trigger\":false}");
    }
  }
}

// ============================================================
// ── SECTION: SD CAPACITY
// ============================================================

void updateSDCapacity() {
  if (!sdReady) { sdTotalMB = 0; sdUsedMB = 0; sdFreeMB = 0; return; }
  uint64_t totalBytes = SD.totalBytes();
  uint64_t usedBytes  = SD.usedBytes();
  uint64_t freeBytes  = (totalBytes > usedBytes) ? (totalBytes - usedBytes) : 0;
  sdTotalMB = totalBytes / (1024.0f * 1024.0f);
  sdUsedMB  = usedBytes  / (1024.0f * 1024.0f);
  sdFreeMB  = freeBytes  / (1024.0f * 1024.0f);
}

uint64_t sdFreeBytes() {
  if (!sdReady) return 0;
  uint64_t total = SD.totalBytes();
  uint64_t used  = SD.usedBytes();
  return (total > used) ? (total - used) : 0;
}

void inisialisasiCSV(const String& csvFile) {
  if (SD.exists(csvFile.c_str())) return;
  File f = SD.open(csvFile.c_str(), FILE_WRITE);
  if (!f) { Serial.println("[SD] Gagal buat CSV file"); return; }
  f.println("Waktu,Suhu (C),Humi (%),L12,L3,Fan,Motor,Mode Lampu,Mode Fan,State,Emergency,Trend Alarm,Relay Stuck,SD_Total_MB,SD_Used_MB,SD_Free_MB,SD_Status");
  f.close();
  Serial.println("[SD] CSV file dibuat dengan header");
}

void tulisLog(const String& wStr) {
  if (!sdReady) return;
  if (sdBusy) { sdBusy = false; return; }
  if (sdFreeBytes() < SD_FREE_MIN_BYTES) return;

  String cf = getCsvFilename();
  inisialisasiCSV(cf);

  sdBusy = true;
  File f = SD.open(cf.c_str(), FILE_APPEND);
  if (!f) { sdBusy = false; return; }

  f.print(wStr);                                        f.print(",");
  f.print(suhu, 2);                                     f.print(",");
  f.print(humi, 1);                                     f.print(",");
  f.print(statusLampu12    ? "ON"    : "OFF");          f.print(",");
  f.print("ON");                                        f.print(",");
  f.print(statusKipas      ? "ON"    : "OFF");          f.print(",");
  f.print(digitalRead(MOTOR) == LOW ? "AKTIF" : "IDLE"); f.print(",");
  f.print(modeLampu == MODE_AUTO ? "AUTO" : "MANUAL");  f.print(",");
  f.print(modeKipas == MODE_AUTO ? "AUTO" : "MANUAL");  f.print(",");
  f.print(getStateStr());                               f.print(",");
  f.print(emergencyLock     ? "YA" : "TDK");            f.print(",");
  f.print(trendAlarmAktif   ? "YA" : "TDK");            f.print(",");
  f.print(relayStuckDeteksi ? "YA" : "TDK");            f.print(",");
  f.print(sdTotalMB, 1);                                f.print(",");
  f.print(sdUsedMB,  1);                                f.print(",");
  f.print(sdFreeMB,  1);                                f.print(",");
  f.println(sdReady ? "OK" : "FAIL");

  f.close();
  sdBusy = false;
}

void kirimKeGoogleSheets(const String& wStr) {
  if (WiFi.status() != WL_CONNECTED) return;
  if (GSHEET_URL == nullptr || strlen(GSHEET_URL) == 0) return;

  char url[800];
  char tmpBuf[16];
  strncpy(url, GSHEET_URL, sizeof(url) - 1);
  url[sizeof(url) - 1] = '\0';

  auto sc = [&](const char* s) {
    size_t rem = sizeof(url) - strlen(url) - 1;
    if (rem > 0) strncat(url, s, rem);
  };

  sc("?waktu=");       sc(wStr.c_str());
  sc("&suhu=");        snprintf(tmpBuf, sizeof(tmpBuf), "%.2f", suhu);     sc(tmpBuf);
  sc("&humi=");        snprintf(tmpBuf, sizeof(tmpBuf), "%.1f", humi);     sc(tmpBuf);
  sc("&lampu12=");     sc(statusLampu12    ? "ACTIVE" : "IDLE");
  sc("&lampu3=");      sc("YES");
  sc("&fan=");         sc(statusKipas      ? "ACTIVE" : "IDLE");
  sc("&motor=");       sc(digitalRead(MOTOR) == LOW ? "ACTIVE" : "IDLE");
  sc("&state=");       sc(getStateStr());
  sc("&emergency=");   sc(emergencyLock       ? "1" : "0");
  sc("&stuck=");       sc(relayStuckDeteksi   ? "1" : "0");
  sc("&sd_total_mb="); snprintf(tmpBuf, sizeof(tmpBuf), "%.1f", sdTotalMB); sc(tmpBuf);
  sc("&sd_used_mb=");  snprintf(tmpBuf, sizeof(tmpBuf), "%.1f", sdUsedMB);  sc(tmpBuf);
  sc("&sd_free_mb=");  snprintf(tmpBuf, sizeof(tmpBuf), "%.1f", sdFreeMB);  sc(tmpBuf);
  sc("&sd_status=");   sc(sdReady ? "OK" : "FAIL");

  if (strstr(url, "sd_status=") == nullptr) {
    Serial.println("[GSHEET] URL overflow — batalkan kirim");
    return;
  }

  const int MAX_RETRY = 2;
  for (int attempt = 1; attempt <= MAX_RETRY; attempt++) {
    esp_task_wdt_reset();
    WiFiClientSecure secClient;
    secClient.setInsecure();
    HTTPClient http;
    http.begin(secClient, url);
    http.setFollowRedirects(HTTPC_STRICT_FOLLOW_REDIRECTS);
    http.setTimeout(8000);
    int code = http.GET();
    http.end();
    esp_task_wdt_reset();
    Serial.printf("[GSHEET] Attempt %d/%d — HTTP %d\n", attempt, MAX_RETRY, code);
    if (code == 200 || code == 302) {
      Serial.println("[GSHEET] Berhasil");
      return;
    }
    if (attempt < MAX_RETRY) {
      for (int w = 0; w < 6; w++) { delay(500); esp_task_wdt_reset(); }
    }
  }
  Serial.println("[GSHEET] Gagal semua retry");
}

// ============================================================
// ── SECTION: LCD
// ============================================================

void updateLCD() {
  lcd.setCursor(0, 0);
  char row0[21];
  snprintf(row0, sizeof(row0), "TEMP:%-5.1fC HUM:%3.0f%%", suhu, humi);
  lcd.print(row0);

  lcd.setCursor(0, 1);
  bool l12On = (digitalRead(L12) == LOW);
  char row1[21];
  snprintf(row1, sizeof(row1), "L12: %-3s    L3:  ON ", l12On ? "ON " : "OFF");
  lcd.print(row1);

  lcd.setCursor(0, 2);
  bool motorOn = (digitalRead(MOTOR) == LOW);
  bool fanOn   = (digitalRead(FAN)   == HIGH);
  char row2[21];
  snprintf(row2, sizeof(row2), "MOT: %-3s    FAN: %-3s",
           motorOn ? "ON " : "OFF", fanOn ? "ON " : "OFF");
  lcd.print(row2);

  lcd.setCursor(0, 3);
  char row3[21];
  // Tampilkan Firebase status di baris 3
  bool wifiOk = (WiFi.status() == WL_CONNECTED);
  snprintf(row3, sizeof(row3), "FB:%-4s SD:%-10s",
           wifiOk ? "OK" : "ERR", sdReady ? "OK" : "FAIL");
  lcd.print(row3);
}

// ============================================================
// ── SECTION: DIAGNOSTIK
// ============================================================

void printSystemStatus() {
  unsigned long upSec = millis() / 1000;
  Serial.println("====== SYSTEM STATUS v25 ======");
  Serial.printf("Uptime   : %02lu:%02lu:%02lu\n",
                upSec / 3600, (upSec % 3600) / 60, upSec % 60);
  Serial.printf("Free Heap: %u bytes\n", ESP.getFreeHeap());
  Serial.printf("WiFi     : %s\n", WiFi.status() == WL_CONNECTED ? "OK" : "PUTUS");
  Serial.printf("Firebase : %s\n", WiFi.status() == WL_CONNECTED ? "SIAP" : "OFFLINE");
  Serial.printf("Sensor   : %s | Suhu:%.2fC Humi:%.1f%%\n",
                sensorError ? "ERROR" : "OK", suhu, humi);
  Serial.printf("L12      : %s | L3: ALWAYS ON\n", digitalRead(L12) == LOW ? "ACTIVE" : "IDLE");
  Serial.printf("MOTOR    : %s | FAN: %s\n",
                digitalRead(MOTOR) == LOW  ? "ACTIVE" : "IDLE",
                digitalRead(FAN)   == HIGH ? "ACTIVE" : "IDLE");
  Serial.printf("SD       : %s | Total:%.1fMB Used:%.1fMB Free:%.1fMB\n",
                sdReady ? "OK" : "FAIL", sdTotalMB, sdUsedMB, sdFreeMB);
  Serial.printf("State    : %s\n", getStateStr());
  Serial.println("================================");
}

// ============================================================
// SETUP
// ============================================================
void setup() {
  Serial.begin(115200);
  Serial.println("\n======== INKUBATOR TELUR v25 (Firebase) ========");

#if ESP_ARDUINO_VERSION_MAJOR >= 3
  {
    esp_task_wdt_config_t wdtCfg = {
      .timeout_ms    = WDT_TIMEOUT_SEC * 1000U,
      .idle_core_mask = 0,
      .trigger_panic  = true
    };
    esp_task_wdt_reconfigure(&wdtCfg);
  }
#else
  esp_task_wdt_init(WDT_TIMEOUT_SEC, true);
#endif
  esp_task_wdt_add(NULL);

  // ── LCD ───────────────────────────────────────────────────
  Wire.begin();
  lcd.init();
  lcd.backlight();
  lcd.clear();
  lcd.setCursor(0, 0); lcd.print("INKUBATOR TELUR v25 ");
  lcd.setCursor(0, 1); lcd.print("Booting...          ");

  // ── Relay OFF dulu sebelum pinMode ────────────────────────
  Serial.println("[BOOT] Brownout guard — relay OFF...");
  Serial.println("[BOOT] L3 — ALWAYS ON via 5V/VIN (no GPIO)");

  digitalWrite(L12,   HIGH);
  digitalWrite(MOTOR, HIGH);
  digitalWrite(FAN,   LOW);
  pinMode(L12,   OUTPUT);
  pinMode(MOTOR, OUTPUT);
  digitalWrite(MOTOR, HIGH);
  pinMode(FAN,   OUTPUT);

  for (int i = 0; i < 4; i++) { esp_task_wdt_reset(); delay(500); }
  Serial.println("[BOOT] Relay aman");

  nvsLoad();

  // ── DHT11 ─────────────────────────────────────────────────
  lcd.setCursor(0, 2); lcd.print("Init DHT...         ");
  dht.begin();
  delay(1500);
  esp_task_wdt_reset();

  float s = dht.readTemperature();
  float h = dht.readHumidity();

  if (sanityCheck(s, h) &&
      s >= SUHU_VALID_MIN && s <= SUHU_VALID_MAX &&
      h >= HUMI_VALID_MIN && h <= HUMI_VALID_MAX) {
    for (int i = 0; i < MA_SIZE; i++) { suhuBuf[i] = s; humiBuf[i] = h; }
    suhu = s; humi = h;
    suhuLastValid = s; humiLastValid = h;
    sensorPernahValid  = true;
    sensorError        = false;
    startupStabilDone  = true;
    Serial.printf("[DHT11] Ready — Suhu: %.2f C | Humi: %.1f%%\n", suhu, humi);
  } else {
    suhu = suhuLastValid; humi = humiLastValid;
    sensorError       = true;
    waktuSensorError  = millis();
    startupStabilDone = true;
    Serial.printf("[DHT11] Gagal — pakai NVS last valid %.2fC/%.1f%%\n",
                  suhuLastValid, humiLastValid);
  }

  // ── SD Card ───────────────────────────────────────────────
  lcd.setCursor(0, 2); lcd.print("Init SD...          ");
  if (SD.begin(SD_CS)) {
    sdReady = true;
    updateSDCapacity();
    Serial.printf("[SD] OK — Total:%.1fMB Used:%.1fMB Free:%.1fMB\n",
                  sdTotalMB, sdUsedMB, sdFreeMB);
    lcd.setCursor(0, 2); lcd.print("SD: OK              ");
  } else {
    sdReady = false;
    Serial.println("[SD] GAGAL");
    lcd.setCursor(0, 2); lcd.print("SD: FAIL            ");
  }
  esp_task_wdt_reset();
  delay(500);

  // ── WiFi ──────────────────────────────────────────────────
  lcd.setCursor(0, 3); lcd.print("Connecting WiFi...  ");
  setupWifi();

  // ── NTP ───────────────────────────────────────────────────
  if (WiFi.status() == WL_CONNECTED) syncNTP();

  // ── Init timer ────────────────────────────────────────────
  unsigned long now   = millis();
  waktuMotorAuto      = now;
  waktuSensorTerakhir = now;
  waktuLogTerakhir    = now;
  waktuLCDTerakhir    = now;
  waktuDiagTerakhir   = now;
  waktuNvsSave        = now;
  waktuHealthCheck    = now;
  waktuTrendRef       = now;
  waktuFbPoll         = now;
  suhuTrendRef        = suhu;
  wifiWasConnected    = (WiFi.status() == WL_CONNECTED);

  lcd.clear();
  updateLCD();

  // ── BOOT MOTOR ────────────────────────────────────────────
  Serial.println("[BOOT] Motor boot sequence — ON 13 detik...");
  lcd.setCursor(0, 2); lcd.print("Motor Boot...       ");
  digitalWrite(MOTOR, LOW);
  for (int i = 0; i < 26; i++) { esp_task_wdt_reset(); delay(500); }
  digitalWrite(MOTOR, HIGH);
  esp_task_wdt_reset();
  Serial.println("[BOOT] Motor boot sequence — OFF");
  lcd.setCursor(0, 2); lcd.print("                    ");
  updateLCD();
  waktuMotorAuto = millis();

  // ── Publish state awal ke Firebase ────────────────────────
  if (WiFi.status() == WL_CONNECTED) {
    fbPublishState();
    Serial.println("[FB] State awal terkirim");
  }

  Serial.println("[BOOT] Sistem siap — v25 Firebase");
  Serial.println("==============================================\n");
}

// ============================================================
// LOOP
// ============================================================
void loop() {
  unsigned long sekarang = millis();

  esp_task_wdt_reset();
  loopCount++;

  // 1. WiFi reconnect
  handleWifiReconnect(sekarang);

  // 2. Firebase polling command (setiap 2 detik)
  if (sekarang - waktuFbPoll >= INTERVAL_FB_POLL_MS) {
    waktuFbPoll = sekarang;
    fbPollCommand();
  }

  // 3. Baca sensor tiap 15 detik
  if (sekarang - waktuSensorTerakhir >= INTERVAL_SENSOR_MS) {
    waktuSensorTerakhir = sekarang;

    float s = dht.readTemperature();
    float h = dht.readHumidity();

    bool passedSanity = sanityCheck(s, h);
    bool sValid = passedSanity && s >= SUHU_VALID_MIN && s <= SUHU_VALID_MAX;
    bool hValid = passedSanity && h >= HUMI_VALID_MIN && h <= HUMI_VALID_MAX;

    if (sValid && hValid) {
      dhtFailCount     = 0;
      dhtFailCountHard = 0;
      suhuLastValid    = s;
      humiLastValid    = h;
      sensorError      = false;
      sensorPernahValid = true;
      updateMovingAverage(s, h);
    } else {
      dhtFailCount++;
      dhtFailCountHard++;
      Serial.printf("[SENSOR] Gagal — soft:%u/%d hard:%u/%d\n",
                    dhtFailCount, DHT_FAIL_LIMIT, dhtFailCountHard, DHT_FAIL_LIMIT_HARD);
      if (dhtFailCount >= DHT_FAIL_LIMIT) {
        if (!sensorError) { sensorError = true; waktuSensorError = sekarang; }
      }
      if (dhtFailCountHard >= DHT_FAIL_LIMIT_HARD && !sensorFailsafeAktif) {
        sensorFailsafeAktif = true;
        Serial.printf("[SENSOR] Hard failsafe aktif — %u kali gagal\n", dhtFailCountHard);
        // Kirim notif ke Firebase
        fbPatch("/notif", "{\"alert\":\"SENSOR_FAILSAFE\",\"pesan\":\"Sensor gagal hard limit! SAFE MODE aktif!\"}");
      }
      suhu = suhuLastValid;
      humi = humiLastValid;
    }

    Serial.printf("[SENSOR] Suhu: %.2f C | Humi: %.1f%% | State: %s\n",
                  suhu, humi, getStateStr());
    fbPublishSensor(getWaktuStr());
  }

  // 4. Safety checks
  cekSensorFailsafe();
  cekTrendSuhu();
  cekRelayStuck();
  cekCooldownMode();

  // 5. Kontrol L12 AUTO
  updateLampuAuto();

  // 6. Kontrol FAN AUTO
  updateKipasAuto();

  // 7. Timeout MANUAL
  cekTimeoutManual();

  // 8. Motor AUTO
  updateMotorAuto();

  // 9. Notif humi rendah
  cekHumiRendah();

  // 10. LOG tiap 5 menit
  if (sekarang - waktuLogTerakhir >= INTERVAL_LOG_MS) {
    waktuLogTerakhir += INTERVAL_LOG_MS;
    String wStr = getWaktuStr();
    updateSDCapacity();
    tulisLog(wStr);
    fbPublishLog(wStr);
    kirimKeGoogleSheets(wStr);
  }

  // 11. LCD tiap 1 detik
  if (sekarang - waktuLCDTerakhir >= INTERVAL_LCD_MS) {
    waktuLCDTerakhir = sekarang;
    updateLCD();
  }

  // 12. Diagnostik tiap 30 detik
  if (sekarang - waktuDiagTerakhir >= INTERVAL_DIAG_MS) {
    waktuDiagTerakhir = sekarang;
    printSystemStatus();
  }

  // 13. Task health check
  cekTaskHealth();

  // 14. NVS auto-save tiap 5 menit
  if (sekarang - waktuNvsSave >= NVS_SAVE_INTERVAL_MS) {
    waktuNvsSave = sekarang;
    nvsSave();
  }
}
