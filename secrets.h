#pragma once
/*
 * ============================================================
 *  secrets.h — KONFIGURASI RAHASIA & ENDPOINT
 * ============================================================
 *  JANGAN commit file ini ke version control (git).
 *  Tambahkan "secrets.h" ke .gitignore
 *
 *  Isi semua field di bawah sesuai konfigurasi hardware Anda.
 * ============================================================
 */

// ── WiFi ─────────────────────────────────────────────────────
#define WIFI_SSID   "iyah"
#define WIFI_PASS   "12435768"

// ── HiveMQ Cloud (atau broker MQTT lain) ─────────────────────
#define MQTT_HOST   "0adb055ed632459baec8e3ca0a4408a5.s1.eu.hivemq.cloud"
#define MQTT_USER   "inkubator"
#define MQTT_PASS   "Njir1234"

// ── Google Apps Script Web App URL ───────────────────────────
// Kosongkan string ("") untuk menonaktifkan Google Sheets logging.
// Jika diisi, pastikan URL benar; sistem akan skip logging jika kosong.
#define GSHEET_URL  "https://script.google.com/macros/s/AKfycbwW_uy_EuKY6hqKMYiLX7Tcm08LsPH6yuqdxhw9AtpK3TJbd0yDrrXw6uHPcVnN4fwt/exec"
