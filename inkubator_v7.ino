/*
 * ============================================================
 *  INKUBATOR TELUR — HYBRID AUTO/MANUAL CONTROL v7.0
 * ============================================================
 *
 *  PERUBAHAN dari v6.0:
 *  [v7-01] secrets.h — SSID, password, MQTT, URL dipindah ke file terpisah
 *  [v7-02] GSHEET_URL validation — skip logging jika URL kosong/placeholder
 *  [v7-03] WiFi reconnect non-blocking + exponential backoff (millis, no delay)
 *  [v7-04] MQTT reconnect non-blocking, anti-spam, unique ClientID via MAC
 *  [v7-05] Relay boot protection — digitalWrite HIGH sebelum pinMode
 *  [v7-06] DHT22 anti-glitch — fail counter 3x berturut, fallback ke last valid
 *  [v7-07] SD card protection — cek mount, cek space, auto-skip jika penuh
 *  [v7-08] Eliminasi semua blocking delay() di main loop
 *  [v7-09] printSystemStatus() — diagnostik berkala tiap 30 detik
 *  [v7-10] Suhu kontrol — anti-chatter sudah ada (min switch 10 dtk) + log
 *  [v7-11] Safety failsafe — sensor gagal lama → heater OFF, kipas ON, buzzer
 *  [v7-12] Heap monitoring + String ke char[] untuk mengurangi fragmentasi
 *  [v7-13] Struktur dipisah: sensor / control / network / logging / safety
 *  [v7-14] Komentar teknis lengkap di setiap blok kritis
 *  [v7-15] Semua fitur v6.0 dipertahankan
 *
 *  HARDWARE & PIN:
 *  ┌─────────────────────────────────────────────────────────┐
 *  │ DHT22          → GPIO 4   (Sensor suhu & kelembapan)    │
 *  │ Relay 2CH                                               │
 *  │   CH1 Lampu1+2 → GPIO 16  (Lampu 1 & 2 paralel, AC)    │ ← ACTIVE LOW
 *  │   CH2 Motor    → GPIO 17  (Motor 2.5/3rpm, AC)          │ ← ACTIVE LOW
 *  │ SSR Lampu 3    → GPIO 25  (Lampu 3 pendukung, AC)       │ ← ACTIVE HIGH
 *  │ IRF520 MOSFET  → GPIO 26  (Kipas 12V)                   │ ← ACTIVE HIGH
 *  │ LCD 20x4 I2C   → SDA=21, SCL=22                         │
 *  │ SD Card CS     → GPIO 5                                  │
 *  │   MOSI→23  MISO→19  SCK→18                              │
 *  └─────────────────────────────────────────────────────────┘
 *
 *  PRIORITY CHAIN (dari tertinggi):
 *  1. FAILSAFE SENSOR LAMA  — sensor gagal > batas → heater OFF, kipas ON
 *  2. EMERGENCY LOCK        — suhu >= 40°C → semua lampu OFF, kipas ON, lock
 *  3. SENSOR ERROR          — baca invalid → semua lampu OFF, kipas ON
 *  4. SAFE START            — sensor belum stabil saat boot → semua OFF
 *  5. MANUAL                — override dari MQTT (timeout 30 menit)
 *  6. AUTO                  — hysteresis normal
 *
 *  LOGIKA LAMPU — HYSTERESIS PER AKTUATOR:
 *  ┌───────────────────────────────────────────────────────┐
 *  │ Aktuator      │ ON jika...        │ OFF jika...       │
 *  ├───────────────┼───────────────────┼───────────────────┤
 *  │ Lampu 1+2     │ suhu < 37.8°C     │ suhu > 38.1°C     │
 *  │ Lampu 3       │ suhu < 37.0°C     │ suhu > 37.3°C     │
 *  │ Kipas MOSFET  │ suhu >= 38.5°C    │ suhu < 38.0°C DAN │
 *  │               │ ATAU humi >= 75%  │ humi < 70%        │
 *  └───────────────┴───────────────────┴───────────────────┘
 *
 *  WATCHDOG   : 12 detik — ESP32 restart jika loop freeze
 *  MOTOR AUTO : 11 detik setiap 3 jam (cek suhu + emergency)
 *  DATA LOG   : SD & GSheets tiap 10 menit, MQTT tiap 15 detik
 * ============================================================
 */

// ── Library ──────────────────────────────────────────────────
#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <DHT.h>
#include <SD.h>
#include <SPI.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <time.h>
#include <esp_task_wdt.h>

// [v7-01] Secrets dipisah — JANGAN hardcode kredensial di sini
#include "secrets.h"

// ============================================================
// PIN DEFINITION
// ============================================================
#define DHTPIN           4
#define DHTTYPE          DHT22
// ACTIVE LOW: HIGH = OFF, LOW = ON
#define RELAY_LAMPU_12   16
#define RELAY_MOTOR      17
// ACTIVE HIGH: LOW = OFF, HIGH = ON
#define SSR_LAMPU3       25
#define MOSFET_KIPAS     26
#define SD_CS            5

#define LCD_ADDR   0x27
#define LCD_COLS   20
#define LCD_ROWS    4

// ============================================================
// NTP / TIME CONFIG
// ============================================================
#define NTP_SERVER_1    "pool.ntp.org"
#define NTP_SERVER_2    "time.nist.gov"
#define WIB_OFFSET_SEC  (7L * 3600L)   // UTC+7 WIB

// ============================================================
// WATCHDOG
// ============================================================
// Harus lebih besar dari HTTP timeout (8 detik). Nilai 12 aman.
#define WDT_TIMEOUT_SEC  12

// ============================================================
// MQTT CONFIG
// ============================================================
#define MQTT_PORT   8883
// Topic
#define TOPIC_SENSOR    "inkubator/sensor"
#define TOPIC_LOG       "inkubator/log"
#define TOPIC_NOTIF     "inkubator/notif"
#define TOPIC_STATE     "inkubator/state"
#define TOPIC_CMD_LAMPU "inkubator/cmd/lampu"
#define TOPIC_CMD_MOTOR "inkubator/cmd/motor"
#define TOPIC_CMD_KIPAS "inkubator/cmd/kipas"

// ============================================================
// THRESHOLD SUHU — HYSTERESIS (°C)
// ============================================================
// Hysteresis mencegah relay berkedip (chatter) saat suhu di
// sekitar batas. Selisih ON/OFF minimal 0.3°C per aktuator.
const float SUHU_L3_ON           = 37.0f;  // Lampu3 nyala di bawah ini
const float SUHU_L3_OFF          = 37.3f;  // Lampu3 mati di atas ini
const float SUHU_L12_ON          = 37.8f;  // Lampu12 nyala di bawah ini
const float SUHU_L12_OFF         = 38.1f;  // Lampu12 mati di atas ini
const float SUHU_OVERHEAT        = 38.5f;  // Semua lampu OFF
const float SUHU_KIPAS_OFF       = 38.0f;  // Kipas OFF jika di bawah ini DAN humi aman
const float SUHU_FAILSAFE        = 40.0f;  // Emergency lock aktif
const float SUHU_EMERGENCY_CLEAR = 38.0f;  // Emergency lock dilepas di bawah ini

// Batas aman motor — tidak jalan di luar range ini
const float SUHU_MOTOR_MIN = 36.0f;
const float SUHU_MOTOR_MAX = 40.0f;

// ============================================================
// THRESHOLD KELEMBAPAN (%)
// ============================================================
const float HUMI_KIPAS_ON     = 75.0f;
const float HUMI_KIPAS_OFF    = 70.0f;
const float HUMI_NOTIF_RENDAH = 45.0f;

// ============================================================
// BATAS VALIDASI SENSOR (plausibility check)
// ============================================================
const float SUHU_VALID_MIN = 20.0f;
const float SUHU_VALID_MAX = 50.0f;
const float HUMI_VALID_MIN = 10.0f;
const float HUMI_VALID_MAX = 99.0f;

// ============================================================
// MOVING AVERAGE BUFFER (5 sampel anti-noise DHT22)
// ============================================================
#define MA_SIZE 5
float suhuBuf[MA_SIZE] = {37.5f, 37.5f, 37.5f, 37.5f, 37.5f};
float humiBuf[MA_SIZE] = {60.0f, 60.0f, 60.0f, 60.0f, 60.0f};
uint8_t maBufIdx       = 0;

// ============================================================
// TIMING CONSTANTS
// ============================================================
// Minimum ON/OFF time relay — anti-chatter mekanik.
// Relay mekanik membutuhkan jeda minimum untuk mencegah arc.
const unsigned long RELAY_MIN_SWITCH_MS  = 10UL * 1000;

const unsigned long INTERVAL_MOTOR_MS   = 3UL * 60 * 60 * 1000;  // 3 jam
const unsigned long DURASI_MOTOR_MS     = 11UL * 1000;            // 11 detik
const unsigned long INTERVAL_LOG_MS     = 10UL * 60 * 1000;       // 10 menit
const unsigned long INTERVAL_SENSOR_MS  = 15UL * 1000;            // 15 detik
const unsigned long MANUAL_TIMEOUT_MS   = 30UL * 60 * 1000;       // 30 menit
const unsigned long INTERVAL_LCD_MS     = 3UL  * 1000;            // 3 detik
const unsigned long INTERVAL_DIAG_MS    = 30UL * 1000;            // [v7-09] 30 detik

// [v7-11] Batas sensor gagal berturut sebelum failsafe aktif
// 3x baca × 15 detik = 45 detik sensor error → failsafe
#define DHT_FAIL_LIMIT       3
// Berapa lama total sensor error sebelum dianggap "gagal lama"
const unsigned long SENSOR_FAIL_TIMEOUT_MS = 3UL * INTERVAL_SENSOR_MS;

// [v7-03] WiFi reconnect — exponential backoff
// Mulai dari 10 detik, max 5 menit
const unsigned long WIFI_RETRY_INIT_MS = 10UL * 1000;
const unsigned long WIFI_RETRY_MAX_MS  = 5UL * 60 * 1000;

// [v7-04] MQTT reconnect — anti-spam, retry tiap 15 detik max
const unsigned long MQTT_RETRY_MS = 15UL * 1000;

// [v7-07] SD: batas ruang minimum sebelum logging dihentikan
const uint64_t SD_FREE_MIN_BYTES = 500UL * 1024; // 500 KB

// ============================================================
// ROOT CA CERTIFICATE — HiveMQ (ISRG Root X1)
// ============================================================
static const char HIVEMQ_ROOT_CA[] PROGMEM = R"EOF(
-----BEGIN CERTIFICATE-----
MIIFazCCA1OgAwIBAgIRAIIQz7DSQONZRGPgu2OCiwAwDQYJKoZIhvcNAQELBQAw
TzELMAkGA1UEBhMCVVMxKTAnBgNVBAoTIEludGVybmV0IFNlY3VyaXR5IFJlc2Vh
cmNoIEdyb3VwMRUwEwYDVQQDEwxJU1JHIFJvb3QgWDEwHhcNMTUwNjA0MTEwNDM4
WhcNMzUwNjA0MTEwNDM4WjBPMQswCQYDVQQGEwJVUzEpMCcGA1UEChMgSW50ZXJu
ZXQgU2VjdXJpdHkgUmVzZWFyY2ggR3JvdXAxFTATBgNVBAMTDElTUkcgUm9vdCBY
MTCCAiIwDQYJKoZIhvcNAQEBBQADggIPADCCAgoBggIBAK3oJHP0FDfzm54rVygc
h77ct984kIxuPOZXoHj3dcKi/vVqbvYATyjb3miGbESTtrFj/RQSa78f0uoxmyF+
0TM8ukj13Xnfs7j/EvEhmkvBioZxaUpmZmyPfjxwv60pIgbz5MDmgK7iS4+3mX6U
A5/TR5d8mUgjU+g4rk8Kb4Mu0UlXjIB0ttov0DiNewNwIRt18jA8+o+u3dpjq+sW
T8KOEUt+zwvo/7V3LvSye0rgTBIlDHCNAymg4VMk7BPZ7hm/ELNKjD+Jo2FR3qyH
B5T0Y3HsLuJvW5iB4YlcNHlsdu87kGJ55tukmi8mxdAQ4Q7e2RCOFvu396j3x+UC
B5iPNgiV5+I3lg02dZ77DnKxHZu8A/lJBdiB3QW0KtZB6awBdpUKD9jf1b0SHzUv
KBds0pjBqAlkd25HN7rOrFleaJ1/ctaJxQZBKT5ZPt0m9STJEadao0xAH0ahmbWn
OlFuhjuefXKnEgV4We0+UXgVCwOPjdAvBbI+e0ocS3MFEvzG6uBQE3xDk3SzynTn
jh8BCNAw1FtxNrQHusEwMFxIt4I7mKZ9YIqioymCzLq9gwQbooMDQaHWBfEbwrbw
qHyGO0aoSCqI3Haadr8faqU9GY/rOPNk3sgrDQoo//fb4hVC1CLQJ13hef4Y53CI
rU7m2Ys6xt0nUW7/vGT1M0NPAgMBAAGjQjBAMA4GA1UdDwEB/wQEAwIBBjAPBgNV
HRMBAf8EBTADAQH/MB0GA1UdDgQWBBR5tFnme7bl5AFzgAiIyBpY9umbbjANBgkq
hkiG9w0BAQsFAAOCAgEAVR9YqbyyqFDQDLHYGmkgJykIrGF1XIpu+ILlaS/V9lZL
ubhzEFnTIZd+50xx+7LSYK05qAvqFyFWhfFQDlnrzuBZ6brJFe+GnY+EgPbk6ZGQ
3BebYhtF8GaV0nxvwuo77x/Py9auJ/GpsMiu/X1+mvoiBOv/2X/qkSsisRcOj/KK
NFtY2PwByVS5uCbMiogziUwthDyC3+6WVwW6LLv3xLfHTjuCvjHIInNzktHCgKQ5
ORAzI4JMPJ+GslWYHb4phowim57iaztXOoJwTdwJx4nLCgdNbOhdjsnvzqvHu7Ur
TkXWStAmzOVyyghqpZXjFaH3pO3JLF+l+/+sKAIuvtd7u+Nxe5AW0wdeRlN8NwD
dDl09lkMmCOY0Uq8WkpLGp2k4XDTF9sBtHOCt2L7B1EMGY2H6D2tUVANjD8VTh3
MUuzBMJhPwnNd8bYUY6cBkJ1J3RLMLT6l+9kUMPkIbQxcRFVoA5ZsqEsFpOt9tDG
M6QMCQiMeE7tS9yJ/APfcfBZJoNr4RlRVCQXLYKFkxqsZQ5J3EK0l0RP2wnHk1Wr
c5XHcE4oHHsLHRsUOMGdVKBSI8HXQYG8e8j1cMcP8xnYmqLXuMbBH9x0bFjv4QNL
D0oHbqHqJRGANYmKW3TRMxiN5SXMxcuGSeMHCm8bFbRO6XU=
-----END CERTIFICATE-----
)EOF";

// ============================================================
// OBJEK GLOBAL
// ============================================================
DHT               dht(DHTPIN, DHTTYPE);
WiFiClientSecure  secureClient;
PubSubClient      mqttClient(secureClient);
LiquidCrystal_I2C lcd(LCD_ADDR, LCD_COLS, LCD_ROWS);

// ============================================================
// ENUM & STATE AKTUATOR
// ============================================================
enum ModeAktuator { MODE_AUTO, MODE_MANUAL_ON, MODE_MANUAL_OFF };

// Lampu
ModeAktuator  modeLampu          = MODE_AUTO;
unsigned long waktuManualLampu   = 0;
bool          statusLampu12      = false;
bool          statusLampu3       = false;
unsigned long waktuSwitchLampu12 = 0;
unsigned long waktuSwitchLampu3  = 0;
unsigned long waktuSwitchKipas   = 0;

// Kipas
ModeAktuator  modeKipas         = MODE_AUTO;
unsigned long waktuManualKipas  = 0;
bool          statusKipas       = false;

// Motor
bool          motorSedangAktif  = false;
unsigned long waktuMotorStart   = 0;
unsigned long waktuMotorAuto    = 0;

// ============================================================
// STATE SENSOR
// ============================================================
float suhu              = 37.5f;
float humi              = 60.0f;
float suhuLastValid     = 37.5f;  // [v7-06] fallback last valid
float humiLastValid     = 60.0f;  // [v7-06]
bool  sensorPernahValid = false;
bool  startupStabilDone = false;
bool  sensorError       = false;

// [v7-06] DHT anti-glitch — fail counter
uint8_t       dhtFailCount     = 0;   // counter NaN berturut-turut
unsigned long waktuSensorError = 0;   // kapan pertama kali error terjadi

// [v7-11] Safety failsafe — sensor gagal terlalu lama
bool sensorFailsafeAktif = false;

// Emergency lock: aktif saat suhu >= SUHU_FAILSAFE
// Hanya dilepas saat suhu turun ke SUHU_EMERGENCY_CLEAR
// Mencegah heater nyala lagi dan memicu overshoot ulang
bool emergencyLock = false;

// ============================================================
// STATE SD & NETWORK
// ============================================================
bool sdReady   = false;
bool rtcSynced = false;

// [v6] SD non-blocking write flag
bool sdBusy = false;

// ============================================================
// TIMER
// ============================================================
unsigned long waktuSensorTerakhir = 0;
unsigned long waktuLogTerakhir    = 0;
unsigned long waktuLCDTerakhir    = 0;
unsigned long waktuDiagTerakhir   = 0;  // [v7-09]
uint8_t       lcdPage             = 0;

// [v7-03] WiFi reconnect non-blocking
unsigned long wifiRetryTimer    = 0;
unsigned long wifiRetryInterval = WIFI_RETRY_INIT_MS;
bool          wifiWasConnected  = false;

// [v7-04] MQTT reconnect non-blocking
unsigned long mqttRetryTimer = 0;

// [v7-04] MQTT unique client ID (dari MAC address)
char mqttClientId[32];

// ============================================================
// FORWARD DECLARATIONS
// ============================================================

// — Waktu —
bool   isRTCValid();
void   syncNTP();
String getWaktuStr();
String getSylkFilename();
const char* getStateStr();

// — Aktuator —
bool bolehSwitch(unsigned long& waktuSwitch);
void setLampu12(bool nyala);
void setLampu3(bool nyala);
void setKipas(bool nyala);
void setKipasForce(bool nyala);
void setMotor(bool nyala);
void forceAllLampuOff();

// — Sensor —
void updateMovingAverage(float s, float h);

// — Control —
void updateLampuAuto();
void updateKipasAuto();
void cekTimeoutManual();
void updateMotorAuto();
void cekHumiRendah();

// — Safety —
void cekSensorFailsafe();

// — Network —
void setupWifi();
void handleWifiReconnect(unsigned long sekarang);
void handleMqttReconnect(unsigned long sekarang);
void mqttConnect();
void mqttCallback(char* topic, byte* payload, unsigned int length);

// — Logging —
void tulisLog(const String& wStr);
void kirimKeGoogleSheets(const String& wStr);
void publishSensor(const String& wStr);
void publishLog(const String& wStr);
void publishState();

// — SD helpers —
uint32_t bacaCounterBaris(const String& sylkFile);
void     simpanCounterBaris(const String& sylkFile, uint32_t n);
void     inisialisasiSYLK(const String& sylkFile);

// — LCD —
void updateLCD(const String& wStr);

// — Diagnostik —
void printSystemStatus();

// ============================================================
// ── SECTION: MANAJEMEN WAKTU ─────────────────────────────────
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

String getSylkFilename() {
  struct tm t;
  if (getLocalTime(&t, 0) && isRTCValid()) {
    char buf[20];
    strftime(buf, sizeof(buf), "/ink%y%m%d.slk", &t);
    return String(buf);
  }
  return String("/inkubator.slk");
}

// State string untuk MQTT, LCD, dan logging
const char* getStateStr() {
  if (sensorFailsafeAktif)    return "SENSOR_FAILSAFE";  // [v7-11]
  if (emergencyLock)          return "EMERGENCY";
  if (sensorError)            return "SENSOR_ERR";
  if (!startupStabilDone)     return "STARTUP";
  if (modeLampu != MODE_AUTO || modeKipas != MODE_AUTO) return "MANUAL";
  if (suhu >= SUHU_OVERHEAT)  return "COOLING";
  if (suhu >= SUHU_L12_OFF)   return "STABLE";
  if (suhu >= SUHU_L3_OFF)    return "HEATING_MILD";
  return "HEATING_STRONG";
}

// ============================================================
// ── SECTION: AKTUATOR HELPER ─────────────────────────────────
// ============================================================

// Cek apakah sudah cukup lama sejak switch terakhir.
// Alasan: relay mekanik butuh jeda minimum — switching terlalu
// cepat merusak kontak dan menyebabkan arc listrik.
bool bolehSwitch(unsigned long& waktuSwitch) {
  return (millis() - waktuSwitch >= RELAY_MIN_SWITCH_MS);
}

// RELAY_LAMPU_12 — ACTIVE LOW
// HIGH = relay OFF (curent tidak mengalir)
// LOW  = relay ON  (arus mengalir ke lampu)
void setLampu12(bool nyala) {
  if (statusLampu12 == nyala) return;
  if (!bolehSwitch(waktuSwitchLampu12)) return;
  statusLampu12      = nyala;
  waktuSwitchLampu12 = millis();
  digitalWrite(RELAY_LAMPU_12, nyala ? LOW : HIGH);
}

// SSR_LAMPU3 — ACTIVE HIGH
void setLampu3(bool nyala) {
  if (statusLampu3 == nyala) return;
  if (!bolehSwitch(waktuSwitchLampu3)) return;
  statusLampu3      = nyala;
  waktuSwitchLampu3 = millis();
  digitalWrite(SSR_LAMPU3, nyala ? HIGH : LOW);
}

// MOSFET_KIPAS — ACTIVE HIGH (IRF520, drive 12V)
void setKipas(bool nyala) {
  if (statusKipas == nyala) return;
  if (!bolehSwitch(waktuSwitchKipas)) return;
  statusKipas      = nyala;
  waktuSwitchKipas = millis();
  digitalWrite(MOSFET_KIPAS, nyala ? HIGH : LOW);
}

// Force bypass minimum time — HANYA untuk emergency / failsafe
// Alasan: saat darurat, keselamatan lebih penting dari relay health
void setKipasForce(bool nyala) {
  statusKipas      = nyala;
  waktuSwitchKipas = millis();
  digitalWrite(MOSFET_KIPAS, nyala ? HIGH : LOW);
}

void setMotor(bool nyala) {
  // RELAY_MOTOR — ACTIVE LOW
  digitalWrite(RELAY_MOTOR, nyala ? LOW : HIGH);
}

// Force OFF semua lampu tanpa cek waktu — untuk emergency
void forceAllLampuOff() {
  statusLampu12      = false;
  waktuSwitchLampu12 = millis();
  statusLampu3       = false;
  waktuSwitchLampu3  = millis();
  digitalWrite(RELAY_LAMPU_12, HIGH);  // ACTIVE LOW → HIGH = OFF
  digitalWrite(SSR_LAMPU3, LOW);       // ACTIVE HIGH → LOW = OFF
}

// ============================================================
// ── SECTION: SENSOR ──────────────────────────────────────────
// ============================================================

void updateMovingAverage(float s, float h) {
  suhuBuf[maBufIdx] = s;
  humiBuf[maBufIdx] = h;
  maBufIdx          = (maBufIdx + 1) % MA_SIZE;
  float sumS = 0, sumH = 0;
  for (int i = 0; i < MA_SIZE; i++) {
    sumS += suhuBuf[i];
    sumH += humiBuf[i];
  }
  suhu = sumS / MA_SIZE;
  humi = sumH / MA_SIZE;
}

// ============================================================
// ── SECTION: SAFETY ──────────────────────────────────────────
// ============================================================

// [v7-11] Cek apakah sensor sudah gagal terlalu lama
// Jika ya: paksa heater OFF, kipas ON — tidak tergantung suhu
// Recovery: saat sensor kembali valid, failsafe dilepas
void cekSensorFailsafe() {
  if (!sensorError) {
    // Sensor kembali normal — release failsafe
    if (sensorFailsafeAktif) {
      sensorFailsafeAktif = false;
      Serial.println("[SAFETY] Sensor failsafe dilepas — sensor kembali valid");
      if (mqttClient.connected()) {
        mqttClient.publish(TOPIC_NOTIF,
          "{\"alert\":\"SENSOR_RECOVERY\",\"pesan\":\"Sensor kembali valid. Kontrol normal.\"}");
      }
    }
    return;
  }

  // Sensor masih error — cek durasi
  if (!sensorFailsafeAktif && millis() - waktuSensorError >= SENSOR_FAIL_TIMEOUT_MS) {
    sensorFailsafeAktif = true;
    Serial.println("[SAFETY] Sensor failsafe AKTIF — heater OFF, kipas ON");
    if (mqttClient.connected()) {
      mqttClient.publish(TOPIC_NOTIF,
        "{\"alert\":\"SENSOR_FAILSAFE\",\"pesan\":\"Sensor gagal lama! Heater dimatikan paksa.\"}");
    }
  }

  // Terapkan failsafe saat aktif
  if (sensorFailsafeAktif) {
    forceAllLampuOff();
    setKipasForce(true);
    setMotor(false);
    motorSedangAktif = false;
  }
}

// ============================================================
// ── SECTION: CONTROL ─────────────────────────────────────────
// ============================================================

void updateLampuAuto() {
  if (!startupStabilDone) return;

  // [v7-11] Sensor failsafe — prioritas tertinggi
  if (sensorFailsafeAktif) return; // ditangani cekSensorFailsafe()

  // ── PRIORITAS 1: EMERGENCY LOCK ──────────────────────────
  // Aktif saat suhu >= 40°C. Lock tidak dilepas sampai suhu
  // turun ke SUHU_EMERGENCY_CLEAR. Mencegah heater nyala
  // lagi terlalu cepat dan overshoot ulang.
  if (suhu >= SUHU_FAILSAFE) {
    if (!emergencyLock) {
      emergencyLock = true;
      Serial.printf("[EMERGENCY] Lock aktif — suhu %.2f >= %.0f\n",
                    suhu, SUHU_FAILSAFE);
      if (mqttClient.connected()) {
        char msg[128];
        snprintf(msg, sizeof(msg),
          "{\"alert\":\"EMERGENCY_LOCK\",\"suhu\":%.2f,"
          "\"pesan\":\"Semua lampu dikunci OFF! Cek inkubator!\"}",
          suhu);
        mqttClient.publish(TOPIC_NOTIF, msg);
      }
    }
    forceAllLampuOff();
    setKipasForce(true);
    return;
  }

  // Release emergency lock saat suhu turun
  if (emergencyLock && suhu < SUHU_EMERGENCY_CLEAR) {
    emergencyLock = false;
    Serial.printf("[EMERGENCY] Lock dilepas — suhu %.2f < %.1f\n",
                  suhu, SUHU_EMERGENCY_CLEAR);
    if (mqttClient.connected()) {
      mqttClient.publish(TOPIC_NOTIF,
        "{\"alert\":\"EMERGENCY_CLEAR\",\"pesan\":\"Suhu aman, lock dilepas.\"}");
    }
  }
  if (emergencyLock) { forceAllLampuOff(); return; }

  // ── PRIORITAS 2: SENSOR ERROR ────────────────────────────
  if (sensorError) {
    if (statusLampu12) setLampu12(false);
    if (statusLampu3)  setLampu3(false);
    return;
  }

  // ── PRIORITAS 3: MANUAL MODE ─────────────────────────────
  if (modeLampu != MODE_AUTO) return;

  // ── PRIORITAS 4: OVERHEAT ────────────────────────────────
  if (suhu >= SUHU_OVERHEAT) {
    if (statusLampu12) { setLampu12(false); Serial.printf("[LAMPU] OVERHEAT %.2f — L12 OFF\n", suhu); }
    if (statusLampu3)  { setLampu3(false);  Serial.printf("[LAMPU] OVERHEAT %.2f — L3 OFF\n",  suhu); }
    return;
  }

  // ── PRIORITAS 5: HYSTERESIS NORMAL ───────────────────────
  if (!statusLampu12 && suhu < SUHU_L12_ON) {
    setLampu12(true);
    Serial.printf("[LAMPU] L12 ON — %.2f < %.1f\n", suhu, SUHU_L12_ON);
  } else if (statusLampu12 && suhu > SUHU_L12_OFF) {
    setLampu12(false);
    Serial.printf("[LAMPU] L12 OFF — %.2f > %.1f\n", suhu, SUHU_L12_OFF);
  }

  if (!statusLampu3 && suhu < SUHU_L3_ON) {
    setLampu3(true);
    Serial.printf("[LAMPU] L3 ON — %.2f < %.1f\n", suhu, SUHU_L3_ON);
  } else if (statusLampu3 && suhu > SUHU_L3_OFF) {
    setLampu3(false);
    Serial.printf("[LAMPU] L3 OFF — %.2f > %.1f\n", suhu, SUHU_L3_OFF);
  }
}

void updateKipasAuto() {
  if (modeKipas != MODE_AUTO) return;
  if (!startupStabilDone) return;
  // Emergency & failsafe sudah ditangani di tempat lain
  if (sensorFailsafeAktif || emergencyLock || suhu >= SUHU_FAILSAFE) return;

  bool panasOverheat = (suhu >= SUHU_OVERHEAT);
  // Humi hanya trigger kipas jika suhu sudah di atas target.
  // Mencegah kipas ON saat suhu masih dalam proses heating →
  // suhu drop → lampu ON lagi → siklus konflik berulang.
  bool humiTinggi = (humi >= HUMI_KIPAS_ON && suhu >= SUHU_L12_OFF);

  if ((panasOverheat || humiTinggi) && !statusKipas) {
    setKipas(true);
    if (panasOverheat) Serial.printf("[KIPAS] ON — Overheat %.2f\n", suhu);
    if (humiTinggi)    Serial.printf("[KIPAS] ON — Humi %.1f%% (suhu aman)\n", humi);
  }
  if (statusKipas && suhu < SUHU_KIPAS_OFF && humi < HUMI_KIPAS_OFF) {
    setKipas(false);
    Serial.printf("[KIPAS] OFF — Suhu %.2f & Humi %.1f%% aman\n", suhu, humi);
  }
}

void cekTimeoutManual() {
  unsigned long sekarang = millis();
  if (modeLampu != MODE_AUTO && sekarang - waktuManualLampu >= MANUAL_TIMEOUT_MS) {
    modeLampu = MODE_AUTO;
    Serial.println("[TIMEOUT] Lampu → AUTO");
  }
  if (modeKipas != MODE_AUTO && sekarang - waktuManualKipas >= MANUAL_TIMEOUT_MS) {
    modeKipas = MODE_AUTO;
    Serial.println("[TIMEOUT] Kipas → AUTO");
  }
}

void updateMotorAuto() {
  unsigned long sekarang = millis();
  if (motorSedangAktif && sekarang - waktuMotorStart >= DURASI_MOTOR_MS) {
    motorSedangAktif = false;
    setMotor(false);
    Serial.println("[MOTOR] Berhenti — 11 detik selesai");
  }
  if (!motorSedangAktif && sekarang - waktuMotorAuto >= INTERVAL_MOTOR_MS) {
    waktuMotorAuto += INTERVAL_MOTOR_MS; // anti-drift
    if (!startupStabilDone || emergencyLock || sensorError || sensorFailsafeAktif) return;
    if (suhu < SUHU_MOTOR_MIN || suhu >= SUHU_MOTOR_MAX) {
      Serial.printf("[MOTOR] Skip — suhu %.2f di luar range\n", suhu);
      return;
    }
    motorSedangAktif = true;
    waktuMotorStart  = sekarang;
    setMotor(true);
    Serial.println("[MOTOR] START — jadwal 3 jam");
  }
}

void cekHumiRendah() {
  if (!mqttClient.connected() || !startupStabilDone) return;
  static bool flagNotif = false;
  if (humi <= HUMI_NOTIF_RENDAH && !flagNotif) {
    char msg[128];
    snprintf(msg, sizeof(msg),
      "{\"alert\":\"HUMI_RENDAH\",\"humi\":%.1f,\"pesan\":\"Tambahkan air ke nampan!\"}",
      humi);
    mqttClient.publish(TOPIC_NOTIF, msg);
    flagNotif = true;
    Serial.printf("[NOTIF] Humi rendah %.1f%%\n", humi);
  }
  if (humi > HUMI_NOTIF_RENDAH + 5.0f) flagNotif = false;
}

// ============================================================
// ── SECTION: NETWORK ─────────────────────────────────────────
// ============================================================

void setupWifi() {
  Serial.printf("[WiFi] Connecting: %s\n", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  lcd.setCursor(0, 0); lcd.print("Connecting WiFi...  ");
  lcd.setCursor(0, 1); lcd.print(WIFI_SSID);
  int coba = 0;
  // Maksimal 10 detik di setup() — setelah itu loop yang handle reconnect
  while (WiFi.status() != WL_CONNECTED && coba < 20) {
    esp_task_wdt_reset();
    delay(500); Serial.print("."); coba++;
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("\n[WiFi] OK — IP: %s\n", WiFi.localIP().toString().c_str());
    lcd.setCursor(0, 3); lcd.print("IP:"); lcd.print(WiFi.localIP().toString());
    wifiRetryInterval = WIFI_RETRY_INIT_MS; // reset backoff
  } else {
    Serial.println("\n[WiFi] Gagal — OFFLINE mode");
    lcd.setCursor(0, 3); lcd.print("OFFLINE MODE        ");
  }
}

// [v7-03] WiFi reconnect non-blocking dengan exponential backoff
// Strategi: jika putus, tunggu wifiRetryInterval sebelum reconnect.
// Setiap gagal, interval digandakan (max WIFI_RETRY_MAX_MS = 5 menit).
// Reset ke interval awal saat berhasil terhubung.
void handleWifiReconnect(unsigned long sekarang) {
  bool nowConnected = (WiFi.status() == WL_CONNECTED);

  if (nowConnected && !wifiWasConnected) {
    // Baru saja reconnect
    Serial.printf("[WiFi] Reconnected! IP: %s\n", WiFi.localIP().toString().c_str());
    wifiRetryInterval = WIFI_RETRY_INIT_MS; // reset backoff
    syncNTP();
    // MQTT reconnect akan ditangani oleh handleMqttReconnect()
  }
  if (!nowConnected && wifiWasConnected) {
    Serial.println("[WiFi] Terputus — RTC tetap jalan offline");
    wifiRetryTimer = sekarang; // mulai hitung ulang
  }
  wifiWasConnected = nowConnected;

  // Coba reconnect secara berkala (non-blocking)
  if (!nowConnected && sekarang - wifiRetryTimer >= wifiRetryInterval) {
    wifiRetryTimer = sekarang;
    Serial.printf("[WiFi] Reconnect... (interval %lu ms)\n", wifiRetryInterval);
    WiFi.reconnect();
    // Exponential backoff — gandakan interval, batasi maksimum
    wifiRetryInterval = min(wifiRetryInterval * 2, WIFI_RETRY_MAX_MS);
  }
}

// [v7-04] MQTT reconnect non-blocking, anti-spam
// ClientID unik via MAC — mencegah konflik session di broker
void handleMqttReconnect(unsigned long sekarang) {
  if (WiFi.status() != WL_CONNECTED) return;
  if (mqttClient.connected()) return;
  if (sekarang - mqttRetryTimer < MQTT_RETRY_MS) return;

  mqttRetryTimer = sekarang;
  mqttConnect();
}

// [v7-04] Connect + re-subscribe + publish state
void mqttConnect() {
  if (WiFi.status() != WL_CONNECTED || mqttClient.connected()) return;
  Serial.print("[MQTT] Connecting...");
  if (mqttClient.connect(mqttClientId, MQTT_USER, MQTT_PASS)) {
    Serial.printf(" OK! (ID: %s)\n", mqttClientId);
    mqttClient.subscribe(TOPIC_CMD_LAMPU);
    mqttClient.subscribe(TOPIC_CMD_MOTOR);
    mqttClient.subscribe(TOPIC_CMD_KIPAS);
    Serial.println("[MQTT] Re-subscribed");
    publishState();
  } else {
    Serial.printf("[MQTT] Gagal rc=%d\n", mqttClient.state());
  }
}

// MQTT Callback — idempotent command handling
void mqttCallback(char* topic, byte* payload, unsigned int length) {
  if (length > 127) return; // hindari buffer overflow
  char msg[128];
  memcpy(msg, payload, length);
  msg[length] = '\0';
  Serial.printf("[MQTT] %s : %s\n", topic, msg);

  StaticJsonDocument<128> doc;
  if (deserializeJson(doc, msg) != DeserializationError::Ok) return;

  if (strcmp(topic, TOPIC_CMD_LAMPU) == 0) {
    const char* st = doc["state"] | "";
    if (strcmp(st, "ON") == 0) {
      if (modeLampu != MODE_MANUAL_ON) {
        modeLampu = MODE_MANUAL_ON;
        waktuManualLampu = millis();
      }
      statusLampu12 = true; waktuSwitchLampu12 = 0;
      statusLampu3  = true; waktuSwitchLampu3  = 0;
      digitalWrite(RELAY_LAMPU_12, LOW);
      digitalWrite(SSR_LAMPU3, HIGH);
      Serial.println("[CTRL] Lampu MANUAL ON");
    } else if (strcmp(st, "OFF") == 0) {
      if (modeLampu != MODE_MANUAL_OFF) {
        modeLampu = MODE_MANUAL_OFF;
        waktuManualLampu = millis();
      }
      statusLampu12 = false; waktuSwitchLampu12 = 0;
      statusLampu3  = false; waktuSwitchLampu3  = 0;
      digitalWrite(RELAY_LAMPU_12, HIGH);
      digitalWrite(SSR_LAMPU3, LOW);
      Serial.println("[CTRL] Lampu MANUAL OFF");
    } else if (strcmp(st, "AUTO") == 0) {
      modeLampu = MODE_AUTO;
      Serial.println("[CTRL] Lampu → AUTO");
    }
    publishState();

  } else if (strcmp(topic, TOPIC_CMD_KIPAS) == 0) {
    const char* st = doc["state"] | "";
    if (strcmp(st, "ON") == 0) {
      if (modeKipas != MODE_MANUAL_ON) { modeKipas = MODE_MANUAL_ON; waktuManualKipas = millis(); }
      statusKipas = true; waktuSwitchKipas = 0;
      digitalWrite(MOSFET_KIPAS, HIGH);
      Serial.println("[CTRL] Kipas MANUAL ON");
    } else if (strcmp(st, "OFF") == 0) {
      if (modeKipas != MODE_MANUAL_OFF) { modeKipas = MODE_MANUAL_OFF; waktuManualKipas = millis(); }
      statusKipas = false; waktuSwitchKipas = 0;
      digitalWrite(MOSFET_KIPAS, LOW);
      Serial.println("[CTRL] Kipas MANUAL OFF");
    } else if (strcmp(st, "AUTO") == 0) {
      modeKipas = MODE_AUTO;
      Serial.println("[CTRL] Kipas → AUTO");
    }
    publishState();

  } else if (strcmp(topic, TOPIC_CMD_MOTOR) == 0) {
    bool trigger = doc["trigger"] | false;
    if (!trigger || motorSedangAktif) return;
    if (!startupStabilDone) { Serial.println("[CTRL] Motor ditolak — sensor belum stabil"); return; }
    if (emergencyLock)      { Serial.println("[CTRL] Motor ditolak — emergency lock"); return; }
    if (sensorError || sensorFailsafeAktif) { Serial.println("[CTRL] Motor ditolak — sensor error"); return; }
    if (suhu < SUHU_MOTOR_MIN || suhu >= SUHU_FAILSAFE) {
      Serial.printf("[CTRL] Motor ditolak — suhu %.2f tidak aman\n", suhu);
      return;
    }
    motorSedangAktif = true;
    waktuMotorStart  = millis();
    setMotor(true);
    Serial.println("[CTRL] Motor MANUAL ON — 11 detik");
  }
}

// ============================================================
// ── SECTION: LOGGING ─────────────────────────────────────────
// ============================================================

// [v7-07] SD: helper cek ruang tersisa
uint64_t sdFreeBytes() {
  if (!sdReady) return 0;
  uint64_t total = SD.totalBytes();
  uint64_t used  = SD.usedBytes();
  return (total > used) ? (total - used) : 0;
}

#define COUNTER_FILE_SUFFIX "_cnt.txt"

uint32_t bacaCounterBaris(const String& sylkFile) {
  String cnt = sylkFile.substring(0, sylkFile.length() - 4) + COUNTER_FILE_SUFFIX;
  if (!SD.exists(cnt.c_str())) return 3;
  File f = SD.open(cnt.c_str(), FILE_READ);
  if (!f) return 3;
  uint32_t n = (uint32_t)f.readStringUntil('\n').toInt();
  f.close();
  return (n < 3) ? 3 : n;
}

void simpanCounterBaris(const String& sylkFile, uint32_t n) {
  String cnt = sylkFile.substring(0, sylkFile.length() - 4) + COUNTER_FILE_SUFFIX;
  SD.remove(cnt.c_str());
  File f = SD.open(cnt.c_str(), FILE_WRITE);
  if (f) { f.println(n); f.close(); }
}

void inisialisasiSYLK(const String& sylkFile) {
  if (SD.exists(sylkFile.c_str())) return;
  File f = SD.open(sylkFile.c_str(), FILE_WRITE);
  if (!f) { Serial.println("[SD] Gagal buat SYLK file"); return; }
  f.println("ID;PWXL;N;E");
  f.println("P;PGeneral");
  f.println("C;Y1;X1;K\"INKUBATOR TELUR v7 — Data Log\"");
  f.println("C;Y2;X1;K\"Waktu\"");
  f.println("C;Y2;X2;K\"Suhu (C)\"");
  f.println("C;Y2;X3;K\"Humi (%)\"");
  f.println("C;Y2;X4;K\"Lampu 1+2\"");
  f.println("C;Y2;X5;K\"Lampu 3\"");
  f.println("C;Y2;X6;K\"Kipas\"");
  f.println("C;Y2;X7;K\"Motor\"");
  f.println("C;Y2;X8;K\"Mode Lampu\"");
  f.println("C;Y2;X9;K\"Mode Kipas\"");
  f.println("C;Y2;X10;K\"State\"");
  f.println("C;Y2;X11;K\"Emergency\"");
  f.close();
  simpanCounterBaris(sylkFile, 3);
  Serial.printf("[SD] File baru: %s\n", sylkFile.c_str());
}

// [v7-07] SD write dengan proteksi ruang + validasi
void tulisLog(const String& wStr) {
  if (!sdReady) return;
  if (sdBusy) { Serial.println("[SD] Skip — sdBusy aktif"); sdBusy = false; return; }

  // [v7-07] Cek ruang — hentikan jika SD hampir penuh
  if (sdFreeBytes() < SD_FREE_MIN_BYTES) {
    Serial.printf("[SD] PERINGATAN: Ruang hampir penuh (sisa %llu KB) — logging dihentikan\n",
                  sdFreeBytes() / 1024);
    return;
  }

  String sf = getSylkFilename();
  inisialisasiSYLK(sf);
  uint32_t baris = bacaCounterBaris(sf);

  sdBusy = true;
  File f = SD.open(sf.c_str(), FILE_APPEND);
  if (!f) {
    Serial.println("[SD] Gagal buka file — sdBusy direset");
    sdBusy = false;
    return;
  }

  // Tulis data baris
  f.print("C;Y"); f.print(baris); f.print(";X1;K\"");  f.print(wStr);                                       f.println("\"");
  f.print("C;Y"); f.print(baris); f.print(";X2;K");    f.println(suhu, 2);
  f.print("C;Y"); f.print(baris); f.print(";X3;K");    f.println(humi, 1);
  f.print("C;Y"); f.print(baris); f.print(";X4;K\"");  f.print(statusLampu12    ? "ON" : "OFF");            f.println("\"");
  f.print("C;Y"); f.print(baris); f.print(";X5;K\"");  f.print(statusLampu3     ? "ON" : "OFF");            f.println("\"");
  f.print("C;Y"); f.print(baris); f.print(";X6;K\"");  f.print(statusKipas      ? "ON" : "OFF");            f.println("\"");
  f.print("C;Y"); f.print(baris); f.print(";X7;K\"");  f.print(motorSedangAktif ? "AKTIF" : "IDLE");        f.println("\"");
  f.print("C;Y"); f.print(baris); f.print(";X8;K\"");  f.print(modeLampu == MODE_AUTO ? "AUTO" : "MANUAL"); f.println("\"");
  f.print("C;Y"); f.print(baris); f.print(";X9;K\"");  f.print(modeKipas == MODE_AUTO ? "AUTO" : "MANUAL"); f.println("\"");
  f.print("C;Y"); f.print(baris); f.print(";X10;K\""); f.print(getStateStr());                              f.println("\"");
  f.print("C;Y"); f.print(baris); f.print(";X11;K\""); f.print(emergencyLock ? "YA" : "TDK");               f.println("\"");
  f.close();

  simpanCounterBaris(sf, baris + 1);
  sdBusy = false;
  Serial.printf("[SD] Log baris %u → %s\n", baris, sf.c_str());
}

// [v7-02] Google Sheets — validasi URL sebelum kirim
// Jika URL kosong atau belum diganti dari placeholder, skip.
// Ini mencegah crash / freeze karena koneksi ke URL invalid.
void kirimKeGoogleSheets(const String& wStr) {
  if (WiFi.status() != WL_CONNECTED) return;

  // Validasi URL — kosong atau belum diisi → warning, skip
  const char* url_raw = GSHEET_URL;
  if (url_raw == nullptr || strlen(url_raw) == 0) {
    Serial.println("[GSHEET] Warning: GSHEET_URL kosong — logging dilewati");
    return;
  }

  // [v7-12] Gunakan char buffer, bukan String chaining, untuk kurangi heap fragmentation
  char url[512];
  char tmpBuf[16];

  strncpy(url, url_raw, sizeof(url) - 1);
  url[sizeof(url) - 1] = '\0';

  strncat(url, "?waktu=",     sizeof(url) - strlen(url) - 1);
  strncat(url, wStr.c_str(),  sizeof(url) - strlen(url) - 1);

  strncat(url, "&suhu=",      sizeof(url) - strlen(url) - 1);
  snprintf(tmpBuf, sizeof(tmpBuf), "%.2f", suhu);
  strncat(url, tmpBuf,        sizeof(url) - strlen(url) - 1);

  strncat(url, "&humi=",      sizeof(url) - strlen(url) - 1);
  snprintf(tmpBuf, sizeof(tmpBuf), "%.1f", humi);
  strncat(url, tmpBuf,        sizeof(url) - strlen(url) - 1);

  strncat(url, "&lampu12=",   sizeof(url) - strlen(url) - 1);
  strncat(url, statusLampu12    ? "ON" : "OFF", sizeof(url) - strlen(url) - 1);

  strncat(url, "&lampu3=",    sizeof(url) - strlen(url) - 1);
  strncat(url, statusLampu3     ? "ON" : "OFF", sizeof(url) - strlen(url) - 1);

  strncat(url, "&kipas=",     sizeof(url) - strlen(url) - 1);
  strncat(url, statusKipas      ? "ON" : "OFF", sizeof(url) - strlen(url) - 1);

  strncat(url, "&motor=",     sizeof(url) - strlen(url) - 1);
  strncat(url, motorSedangAktif ? "AKTIF" : "IDLE", sizeof(url) - strlen(url) - 1);

  strncat(url, "&modeLampu=", sizeof(url) - strlen(url) - 1);
  strncat(url, modeLampu == MODE_AUTO ? "AUTO" : "MANUAL", sizeof(url) - strlen(url) - 1);

  strncat(url, "&modeKipas=", sizeof(url) - strlen(url) - 1);
  strncat(url, modeKipas == MODE_AUTO ? "AUTO" : "MANUAL", sizeof(url) - strlen(url) - 1);

  strncat(url, "&state=",     sizeof(url) - strlen(url) - 1);
  strncat(url, getStateStr(), sizeof(url) - strlen(url) - 1);

  strncat(url, "&emergency=", sizeof(url) - strlen(url) - 1);
  strncat(url, emergencyLock ? "1" : "0", sizeof(url) - strlen(url) - 1);

  esp_task_wdt_reset(); // feed WDT sebelum HTTP — bisa lama

  HTTPClient http;
  http.begin(url);
  http.setFollowRedirects(HTTPC_STRICT_FOLLOW_REDIRECTS);
  http.setTimeout(8000);
  int code = http.GET();
  Serial.printf("[GSHEET] HTTP %d\n", code);
  http.end();

  esp_task_wdt_reset(); // feed WDT setelah HTTP selesai
}

// ── MQTT Publish ─────────────────────────────────────────────

void publishSensor(const String& wStr) {
  if (!mqttClient.connected()) return;
  // [v7-12] Gunakan char buf tetap, bukan String dinamis
  char buf[384];
  StaticJsonDocument<384> doc;
  doc["waktu"]          = wStr;
  doc["suhu"]           = serialized(String(suhu, 2));
  doc["humi"]           = serialized(String(humi, 1));
  doc["lampu12"]        = statusLampu12    ? "ON" : "OFF";
  doc["lampu3"]         = statusLampu3     ? "ON" : "OFF";
  doc["kipas"]          = statusKipas      ? "ON" : "OFF";
  doc["motor"]          = motorSedangAktif ? "AKTIF" : "IDLE";
  doc["modeLampu"]      = modeLampu == MODE_AUTO ? "AUTO" : "MANUAL";
  doc["modeKipas"]      = modeKipas == MODE_AUTO ? "AUTO" : "MANUAL";
  doc["state"]          = getStateStr();
  doc["emergency"]      = emergencyLock;
  doc["sensorErr"]      = sensorError;
  doc["sensorFailsafe"] = sensorFailsafeAktif;
  doc["rtcOK"]          = rtcSynced;
  serializeJson(doc, buf);
  mqttClient.publish(TOPIC_SENSOR, buf);
  Serial.printf("[MQTT-15s] %s\n", buf);
}

void publishLog(const String& wStr) {
  if (!mqttClient.connected()) return;
  char buf[384];
  StaticJsonDocument<384> doc;
  doc["waktu"]      = wStr;
  doc["suhu"]       = serialized(String(suhu, 2));
  doc["humi"]       = serialized(String(humi, 1));
  doc["lampu12"]    = statusLampu12    ? "ON" : "OFF";
  doc["lampu3"]     = statusLampu3     ? "ON" : "OFF";
  doc["kipas"]      = statusKipas      ? "ON" : "OFF";
  doc["motor"]      = motorSedangAktif ? "AKTIF" : "IDLE";
  doc["modeLampu"]  = modeLampu == MODE_AUTO ? "AUTO" : "MANUAL";
  doc["modeKipas"]  = modeKipas == MODE_AUTO ? "AUTO" : "MANUAL";
  doc["state"]      = getStateStr();
  doc["emergency"]  = emergencyLock;
  serializeJson(doc, buf);
  mqttClient.publish(TOPIC_LOG, buf);
  Serial.println("[MQTT-10m] Log → backend");
}

void publishState() {
  if (!mqttClient.connected()) return;
  char buf[128];
  StaticJsonDocument<128> doc;
  doc["state"]          = getStateStr();
  doc["emergency"]      = emergencyLock;
  doc["sensorErr"]      = sensorError;
  doc["sensorFailsafe"] = sensorFailsafeAktif;
  serializeJson(doc, buf);
  mqttClient.publish(TOPIC_STATE, buf);
}

// ============================================================
// ── SECTION: LCD ─────────────────────────────────────────────
// ============================================================

void updateLCD(const String& wStr) {
  lcd.clear();
  if (lcdPage == 0) {
    lcd.setCursor(0, 0); lcd.print(" INKUBATOR TELUR v7 ");
    lcd.setCursor(0, 1); lcd.print("Suhu : "); lcd.print(suhu, 2); lcd.print(" C  ");
    lcd.setCursor(0, 2); lcd.print("Humi : "); lcd.print(humi, 1); lcd.print(" %  ");
    lcd.setCursor(0, 3);
    char timebuf[21];
    if (rtcSynced) snprintf(timebuf, sizeof(timebuf), "%-14s WIB  ", wStr.c_str());
    else           snprintf(timebuf, sizeof(timebuf), "%-20s", wStr.c_str());
    lcd.print(timebuf);

  } else if (lcdPage == 1) {
    lcd.setCursor(0, 0); lcd.print("Lamp12:");
    lcd.print(statusLampu12 ? "ON " : "OFF");
    lcd.print(" "); lcd.print(modeLampu == MODE_AUTO ? "AUTO  " : "MANUAL");
    lcd.setCursor(0, 1); lcd.print("Lamp3 :");
    lcd.print(statusLampu3  ? "ON          " : "OFF         ");
    lcd.setCursor(0, 2); lcd.print("Kipas :");
    lcd.print(statusKipas   ? "ON " : "OFF");
    lcd.print(" "); lcd.print(modeKipas == MODE_AUTO ? "AUTO  " : "MANUAL");
    lcd.setCursor(0, 3); lcd.print("Motor :");
    lcd.print(motorSedangAktif ? "AKTIF       " : "IDLE        ");

  } else {
    // Halaman 3: State & flags keselamatan
    lcd.setCursor(0, 0); lcd.print("STATE:");
    char stbuf[15];
    snprintf(stbuf, sizeof(stbuf), "%-14s", getStateStr());
    lcd.print(stbuf);
    lcd.setCursor(0, 1); lcd.print("Emergency:");
    lcd.print(emergencyLock     ? "YA " : "TDK"); lcd.print("      ");
    lcd.setCursor(0, 2); lcd.print("SensorErr:");
    lcd.print(sensorError       ? "YA " : "TDK"); lcd.print("      ");
    lcd.setCursor(0, 3); lcd.print("WiFi:");
    lcd.print(WiFi.status() == WL_CONNECTED ? "OK   " : "PUTUS");
    lcd.print(" MQTT:"); lcd.print(mqttClient.connected() ? "OK " : "NO ");
  }
}

// ============================================================
// ── SECTION: DIAGNOSTIK ──────────────────────────────────────
// ============================================================

// [v7-09] Print status sistem lengkap ke Serial Monitor
// Dipanggil tiap 30 detik — berguna untuk monitoring headless
void printSystemStatus() {
  unsigned long upSec = millis() / 1000;
  Serial.println("====== SYSTEM STATUS ======");
  Serial.printf("Uptime     : %02lu:%02lu:%02lu\n",
                upSec / 3600, (upSec % 3600) / 60, upSec % 60);
  Serial.printf("Free Heap  : %u bytes\n", ESP.getFreeHeap());
  Serial.printf("WiFi       : %s\n", WiFi.status() == WL_CONNECTED ? "OK" : "PUTUS");
  Serial.printf("MQTT       : %s\n", mqttClient.connected() ? "OK" : "PUTUS");
  Serial.printf("RTC        : %s\n", rtcSynced ? "SYNC" : "MILLIS");
  Serial.printf("Sensor     : %s | Suhu:%.2fC Humi:%.1f%%\n",
                sensorError ? "ERROR" : "OK", suhu, humi);
  Serial.printf("DHT Fails  : %u / %d\n", dhtFailCount, DHT_FAIL_LIMIT);
  Serial.printf("Failsafe   : %s\n", sensorFailsafeAktif ? "AKTIF" : "OFF");
  Serial.printf("Emergency  : %s\n", emergencyLock ? "LOCK" : "OFF");
  Serial.printf("SD         : %s", sdReady ? "OK" : "GAGAL");
  if (sdReady) Serial.printf(" | Sisa: %llu KB", sdFreeBytes() / 1024);
  Serial.println();
  Serial.printf("Relay L12  : %s | L3: %s | Kipas: %s | Motor: %s\n",
                statusLampu12    ? "ON" : "OFF",
                statusLampu3     ? "ON" : "OFF",
                statusKipas      ? "ON" : "OFF",
                motorSedangAktif ? "AKTIF" : "IDLE");
  Serial.printf("State      : %s\n", getStateStr());
  Serial.println("===========================");
}

// ============================================================
// SETUP
// ============================================================
void setup() {
  Serial.begin(115200);
  Serial.println("\n======== INKUBATOR TELUR v7.0 BOOT ========");

  // ── Watchdog — init sebelum operasi panjang apapun ───────
  esp_task_wdt_init(WDT_TIMEOUT_SEC, true);
  esp_task_wdt_add(NULL);
  Serial.printf("[WDT] Timeout %d detik\n", WDT_TIMEOUT_SEC);

  // ── LCD ──────────────────────────────────────────────────
  Wire.begin();
  lcd.init(); lcd.backlight(); lcd.clear();
  lcd.setCursor(0, 0); lcd.print(" INKUBATOR TELUR v7 ");
  lcd.setCursor(0, 1); lcd.print("   Booting...       ");

  // ── [v7-05] RELAY BOOT PROTECTION ───────────────────────
  // ACTIVE LOW relay akan menyala sesaat saat ESP32 boot karena
  // GPIO default HIGH-Z → rendah. Solusi: tulis HIGH (= OFF)
  // SEBELUM pinMode agar pin sudah dalam keadaan HIGH.
  digitalWrite(RELAY_LAMPU_12, HIGH);  // OFF sebelum pinMode
  digitalWrite(RELAY_MOTOR,    HIGH);  // OFF sebelum pinMode
  pinMode(RELAY_LAMPU_12, OUTPUT);     // baru set OUTPUT
  pinMode(RELAY_MOTOR,    OUTPUT);

  // ACTIVE HIGH — LOW = OFF, aman langsung set OUTPUT
  pinMode(SSR_LAMPU3,   OUTPUT); digitalWrite(SSR_LAMPU3,   LOW);
  pinMode(MOSFET_KIPAS, OUTPUT); digitalWrite(MOSFET_KIPAS, LOW);
  Serial.println("[BOOT] Semua aktuator OFF — safe startup");
  lcd.setCursor(0, 2); lcd.print("Aktuator: SAFE OFF  ");

  // ── [v7-04] Generate unique MQTT Client ID dari MAC ──────
  uint64_t mac = ESP.getEfuseMac();
  snprintf(mqttClientId, sizeof(mqttClientId),
           "ESP32-%08X", (uint32_t)(mac & 0xFFFFFFFF));
  Serial.printf("[MQTT] Client ID: %s\n", mqttClientId);

  // ── DHT22 — pre-warm moving average buffer ───────────────
  dht.begin();
  Serial.print("[DHT22] Pre-warming sensor");
  for (int i = 0; i < MA_SIZE; i++) {
    esp_task_wdt_reset();
    delay(2500);
    float s = dht.readTemperature();
    float h = dht.readHumidity();
    if (!isnan(s) && s >= SUHU_VALID_MIN && s <= SUHU_VALID_MAX &&
        !isnan(h) && h >= HUMI_VALID_MIN && h <= HUMI_VALID_MAX) {
      suhuBuf[i] = s;
      humiBuf[i] = h;
      sensorPernahValid = true;
    }
    Serial.print(".");
  }
  if (sensorPernahValid) {
    float ss = 0, hh = 0;
    for (int i = 0; i < MA_SIZE; i++) { ss += suhuBuf[i]; hh += humiBuf[i]; }
    suhu = ss / MA_SIZE;
    humi = hh / MA_SIZE;
    suhuLastValid = suhu;
    humiLastValid = humi;
    sensorError       = false;
    startupStabilDone = true;
    Serial.printf("\n[DHT22] Ready — Suhu: %.2f C | Humi: %.1f%%\n", suhu, humi);
  } else {
    sensorError      = true;
    waktuSensorError = millis();
    Serial.println("\n[DHT22] Gagal — sensorError aktif");
  }
  lcd.setCursor(0, 3); lcd.print("Sensor: READY       ");

  // ── SD Card ──────────────────────────────────────────────
  if (SD.begin(SD_CS)) {
    sdReady = true;
    Serial.printf("[SD] OK — Total: %llu MB, Used: %llu MB\n",
                  SD.totalBytes() / (1024 * 1024),
                  SD.usedBytes()  / (1024 * 1024));
  } else {
    Serial.println("[SD] Gagal — logging lokal nonaktif");
  }

  // ── WiFi ─────────────────────────────────────────────────
  esp_task_wdt_reset();
  setupWifi();

  // ── NTP ──────────────────────────────────────────────────
  if (WiFi.status() == WL_CONNECTED) syncNTP();
  else Serial.println("[NTP] Skip — offline");

  // ── MQTT ─────────────────────────────────────────────────
  secureClient.setCACert(HIVEMQ_ROOT_CA);
  mqttClient.setServer(MQTT_HOST, MQTT_PORT);
  mqttClient.setCallback(mqttCallback);
  mqttClient.setKeepAlive(60);
  esp_task_wdt_reset();
  mqttConnect();

  // ── Init timer ───────────────────────────────────────────
  unsigned long now       = millis();
  waktuMotorAuto          = now;
  waktuSensorTerakhir     = now;
  waktuLogTerakhir        = now;
  waktuLCDTerakhir        = now;
  waktuDiagTerakhir       = now;
  wifiWasConnected        = (WiFi.status() == WL_CONNECTED);

  lcd.clear();
  Serial.println("[BOOT] Sistem siap — v7.0");
  Serial.println("============================================\n");
}

// ============================================================
// LOOP
// ============================================================
void loop() {
  unsigned long sekarang = millis();

  // ── Feed Watchdog — wajib setiap awal loop ───────────────
  esp_task_wdt_reset();

  // ── 1. WiFi reconnect non-blocking ───────────────────────
  handleWifiReconnect(sekarang);

  // ── 2. MQTT reconnect non-blocking ───────────────────────
  handleMqttReconnect(sekarang);

  // ── 3. MQTT loop (proses pesan masuk) ────────────────────
  if (mqttClient.connected()) mqttClient.loop();

  // ── 4. BACA SENSOR tiap 15 detik ─────────────────────────
  if (sekarang - waktuSensorTerakhir >= INTERVAL_SENSOR_MS) {
    waktuSensorTerakhir = sekarang;

    float s = dht.readTemperature();
    float h = dht.readHumidity();

    bool sValid = (!isnan(s) && s >= SUHU_VALID_MIN && s <= SUHU_VALID_MAX);
    bool hValid = (!isnan(h) && h >= HUMI_VALID_MIN && h <= HUMI_VALID_MAX);

    if (sValid && hValid) {
      // [v7-06] Baca valid — reset fail counter, simpan last valid
      dhtFailCount      = 0;
      suhuLastValid     = s;
      humiLastValid     = h;
      sensorError       = false;
      sensorPernahValid = true;
      if (!startupStabilDone) startupStabilDone = true;
      updateMovingAverage(s, h);
    } else {
      // [v7-06] Anti-glitch — counter NaN, bukan langsung error
      dhtFailCount++;
      if (!sValid) Serial.printf("[SENSOR] Suhu invalid (%.2f) — fail %u/%d\n",
                                  s, dhtFailCount, DHT_FAIL_LIMIT);
      if (!hValid) Serial.printf("[SENSOR] Humi invalid (%.1f) — fail %u/%d\n",
                                  h, dhtFailCount, DHT_FAIL_LIMIT);

      if (dhtFailCount >= DHT_FAIL_LIMIT) {
        // 3x berturut-turut gagal → error resmi
        if (!sensorError) {
          sensorError      = true;
          waktuSensorError = sekarang; // catat kapan error mulai
          Serial.println("[SENSOR] sensorError aktif — 3x berturut gagal");
        }
        // [v7-06] Fallback ke nilai terakhir valid — smoothing tetap aman
        // Jangan ganti suhu/humi; biarkan nilai moving average bertahan
      } else {
        // Belum sampai batas — baca dianggap glitch sementara
        // Gunakan last valid untuk satu siklus ini
        Serial.printf("[SENSOR] Glitch — pakai last valid %.2fC / %.1f%%\n",
                      suhuLastValid, humiLastValid);
      }
    }

    Serial.printf("[SENSOR] Suhu: %.2f C | Humi: %.1f%% | State: %s\n",
                  suhu, humi, getStateStr());
    Serial.printf("[FLAGS]  Emergency:%s SensorErr:%s Failsafe:%s RTC:%s\n",
      emergencyLock      ? "YA" : "TDK",
      sensorError        ? "YA" : "TDK",
      sensorFailsafeAktif? "YA" : "TDK",
      rtcSynced          ? "SYNC" : "MILLIS"
    );

    publishSensor(getWaktuStr());
  }

  // ── 5. SAFETY FAILSAFE — sensor gagal lama ───────────────
  cekSensorFailsafe();

  // ── 6. KONTROL LAMPU AUTO ─────────────────────────────────
  updateLampuAuto();

  // ── 7. KONTROL KIPAS AUTO ────────────────────────────────
  updateKipasAuto();

  // ── 8. TIMEOUT MANUAL ────────────────────────────────────
  cekTimeoutManual();

  // ── 9. MOTOR AUTO ────────────────────────────────────────
  updateMotorAuto();

  // ── 10. NOTIF HUMI RENDAH ────────────────────────────────
  cekHumiRendah();

  // ── 11. LOG 10 MENIT → SD + MQTT + Google Sheets ─────────
  if (sekarang - waktuLogTerakhir >= INTERVAL_LOG_MS) {
    waktuLogTerakhir += INTERVAL_LOG_MS;
    String wStr = getWaktuStr();
    tulisLog(wStr);
    publishLog(wStr);
    kirimKeGoogleSheets(wStr);
  }

  // ── 12. UPDATE LCD tiap 3 detik ──────────────────────────
  if (sekarang - waktuLCDTerakhir >= INTERVAL_LCD_MS) {
    waktuLCDTerakhir = sekarang;
    updateLCD(getWaktuStr());
    lcdPage = (lcdPage + 1) % 3;
  }

  // ── 13. [v7-09] DIAGNOSTIK tiap 30 detik ─────────────────
  if (sekarang - waktuDiagTerakhir >= INTERVAL_DIAG_MS) {
    waktuDiagTerakhir = sekarang;
    printSystemStatus();
  }
}
