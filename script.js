/**
 * MedVoice POS — v1.10 (GitHub Actions Config Injection + Async Sheet Sync + IndexedDB)
 * Sheet Columns: ID | Date | Time | Product | Bill Amount | Received Amount | Change
 * - Zero localStorage
 * - Only mandatory rule: Bill Amount > 0 (Product, Received Amount, Change optional)
 * - Reads window.__MEDVOICE_CONFIG__.appsScriptUrl (injected at deploy time; optional ?api= override)
 * - Async IndexedDB mirror + async queued Google Apps Script sync + JSON backup/restore
 */

const SCRIPT_VERSION = "v1.10";
const ELEVENLABS_STT_URL = "https://api.elevenlabs.io/v1/speech-to-text";
const ELEVENLABS_STT_MODEL = "scribe_v1";
const SHERPA_WASM_BASE_URL = "";

const DB_NAME = "MedVoicePOS_DB";
const DB_VERSION = 1;
const STORE_NAME = "transactions";

const NON_SPEECH_TAG_RE =
  /^\s*[\[(](?:speaking in foreign language|music|applause|laughter|silence|inaudible|noise|foreign)[\])]\s*$/i;

function getInitialScriptUrl() {
  try {
    const params = new URLSearchParams(window.location.search);
    const paramUrl = (params.get("api") || "").trim();
    if (paramUrl) return paramUrl;
  } catch (_) {}
  const injectedUrl =
    typeof window !== "undefined" &&
    window.__MEDVOICE_CONFIG__ &&
    typeof window.__MEDVOICE_CONFIG__.appsScriptUrl === "string"
      ? window.__MEDVOICE_CONFIG__.appsScriptUrl.trim()
      : "";
  return injectedUrl;
}

let appsScriptUrl = getInitialScriptUrl();
let dbPromise = null;
let transactions = [];
let entryQueue = [];
let queueTotalCount = 0;
let isProcessingQueue = false;
let queueTimer = null;

// Async Google Sheet sync queue
let sheetSyncQueue = [];
let isSyncingSheet = false;

let recState = "idle";
let speechRec = null;
let speechRestartTimer = null;
let processedFinalChunks = new Set();
let processedClearTimer = null;

let mediaStream = null;
let mediaRecorder = null;
let recordedChunks = [];
let segmentTimer = null;
let meterTimer = null;
let monitorCtx = null;
let analyser = null;
let lastVoiceDetectedAt = 0;
let segmentHadVoice = false;
let isTranscribing = false;
let sherpaReady = false;

const el = {
  currentDate: document.getElementById("current-date"),
  currentTime: document.getElementById("current-time"),
  themeToggle: document.getElementById("theme-toggle"),
  sttEngine: document.getElementById("stt-engine"),
  apiKeyInput: document.getElementById("elevenlabs-api-key"),
  toggleKeyVisibility: document.getElementById("toggle-key-visibility"),
  apiKeyStatus: document.getElementById("api-key-status"),
  voiceLang: document.getElementById("voice-lang"),
  micBtn: document.getElementById("mic-btn"),
  micLabel: document.getElementById("mic-label"),
  micHint: document.getElementById("mic-hint"),
  transcriptInput: document.getElementById("transcript-input"),
  reparseBtn: document.getElementById("reparse-btn"),
  alertBanner: document.getElementById("alert-banner"),
  entryCardTitle: document.getElementById("entry-card-title"),
  entryModeBadge: document.getElementById("entry-mode-badge"),
  form: document.getElementById("transaction-form"),
  editId: document.getElementById("edit-id"),
  fieldProduct: document.getElementById("field-product"),
  fieldBill: document.getElementById("field-bill"),
  fieldReceived: document.getElementById("field-received"),
  fieldChange: document.getElementById("field-change"),
  saveBtn: document.getElementById("save-btn"),
  clearFormBtn: document.getElementById("clear-form-btn"),
  statCount: document.getElementById("stat-count"),
  statSales: document.getElementById("stat-sales"),
  statReceived: document.getElementById("stat-received"),
  statChange: document.getElementById("stat-change"),
  runningTotalPill: document.getElementById("running-total-pill"),
  searchInput: document.getElementById("search-input"),
  dateFilter: document.getElementById("date-filter"),
  todayBtn: document.getElementById("today-btn"),
  exportExcelBtn: document.getElementById("export-excel-btn"),
  clearAllBtn: document.getElementById("clear-all-btn"),
  txTbody: document.getElementById("tx-tbody"),
  emptyState: document.getElementById("empty-state"),
  confirmModal: document.getElementById("confirm-modal"),
  cancelClearBtn: document.getElementById("cancel-clear-btn"),
  confirmClearBtn: document.getElementById("confirm-clear-btn")
};

let sheetUrlInput = null;
let sheetStatusPill = null;

// --- Optional Field Helpers & Sole Mandatory Rule (Bill Amount > 0) ---
function toOptionalNumber(val) {
  if (val === null || val === undefined) return "";
  const trimmed = String(val).trim();
  if (trimmed === "") return "";
  const n = Number(trimmed);
  return Number.isNaN(n) ? "" : n;
}

function isValidBillAmount(val) {
  const n = toOptionalNumber(val);
  return n !== "" && Number(n) > 0;
}

function computeOptionalChange(bill, received) {
  if (bill === "" || received === "") return "";
  return Number((Number(received) - Number(bill)).toFixed(2));
}

function applyMandatoryBillRule() {
  if (el.fieldProduct) el.fieldProduct.removeAttribute("required");
  if (el.fieldReceived) el.fieldReceived.removeAttribute("required");
  if (el.fieldChange) el.fieldChange.removeAttribute("required");
  if (el.fieldBill) {
    el.fieldBill.setAttribute("required", "");
    el.fieldBill.setAttribute("min", "0.01");
  }
}

// --- Async IndexedDB Persistence ---
function openHistoryDB() {
  if (dbPromise) return dbPromise;
  if (typeof indexedDB === "undefined") {
    dbPromise = Promise.resolve(null);
    return dbPromise;
  }
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
          store.createIndex("date", "date", { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch (_) {
      resolve(null);
    }
  });
  return dbPromise;
}

async function loadHistoryFromDB() {
  const db = await openHistoryDB();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? req.result : [];
        rows.sort((a, b) => String(b.id).localeCompare(String(a.id)));
        resolve(rows);
      };
      req.onerror = () => resolve([]);
    } catch (_) {
      resolve([]);
    }
  });
}

async function replaceAllInDB(rows) {
  const db = await openHistoryDB();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      store.clear();
      rows.forEach((r) => store.put(r));
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch (_) {
      resolve(false);
    }
  });
}

function saveTxToDBAsync(txObj) {
  openHistoryDB()
    .then((db) => {
      if (!db) return;
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(txObj);
    })
    .catch(() => {});
}

function deleteTxFromDBAsync(id) {
  openHistoryDB()
    .then((db) => {
      if (!db) return;
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(id);
    })
    .catch(() => {});
}

function clearHistoryDBAsync() {
  return openHistoryDB()
    .then((db) => {
      if (!db) return;
      return new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).clear();
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    })
    .catch(() => {});
}

// --- Async Queued Google Sheet Sync ---
function updateSheetStatus(ready, text) {
  if (!sheetStatusPill) return;
  sheetStatusPill.textContent = text;
  sheetStatusPill.classList.toggle("ready", Boolean(ready));
}

function enqueueSheetSync(payload) {
  if (!appsScriptUrl) return;
  sheetSyncQueue.push(payload);
  if (!isSyncingSheet) {
    drainSheetSyncQueueAsync();
  }
}

async function drainSheetSyncQueueAsync() {
  if (isSyncingSheet) return;
  isSyncingSheet = true;

  while (sheetSyncQueue.length && appsScriptUrl) {
    const payload = sheetSyncQueue.shift();
    updateSheetStatus(true, `Syncing (${sheetSyncQueue.length + 1})...`);
    try {
      const res = await fetch(appsScriptUrl, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(payload)
      });
      if (res && res.ok) {
        const data = await res.json().catch(() => ({ status: "ok" }));
        if (data && data.status === "error") {
          throw new Error(data.message || "Sheet error");
        }
      }
      updateSheetStatus(true, sheetSyncQueue.length ? "Syncing..." : "Sheet Synced");
    } catch (err) {
      updateSheetStatus(false, "Sync Retry Queued");
      if (!payload._retried) {
        sheetSyncQueue.unshift({ ...payload, _retried: true });
        await new Promise((r) => setTimeout(r, 1500));
      } else {
        showAlert("warning", `Sheet sync pending (${err.message}). Saved in IndexedDB.`);
        break;
      }
    }
  }

  isSyncingSheet = false;
}

function normalizeSheetDate(val) {
  if (!val) return "";
  const s = String(val).trim();
  // Already YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  // ISO timestamp from Google Sheets (e.g., 2026-12-22T00:00:00.000Z)
  const isoMatch = s.match(/^(\d{4}-\d{2}-\d{2})T/);
  if (isoMatch) return isoMatch[1];
  // DD/MM/YYYY or DD-MM-YYYY
  const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (dmy) {
    return `${dmy[3]}-${String(dmy[2]).padStart(2, "0")}-${String(dmy[1]).padStart(2, "0")}`;
  }
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    const y = parsed.getFullYear();
    const m = String(parsed.getMonth() + 1).padStart(2, "0");
    const d = String(parsed.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return s;
}

async function fetchFromGoogleSheetAsync() {
  if (!appsScriptUrl) {
    updateSheetStatus(false, "Not Connected");
    return false;
  }
  updateSheetStatus(true, "Loading Sheet...");
  try {
    const res = await fetch(appsScriptUrl, { method: "GET" });
    const data = await res.json();
    if (data.status === "ok" && Array.isArray(data.transactions)) {
      const remoteRows = data.transactions.map((row) => {
        const bill = toOptionalNumber(row.bill);
        const received = toOptionalNumber(row.received);
        const change =
          row.change === "" || row.change === undefined
            ? computeOptionalChange(bill, received)
            : toOptionalNumber(row.change);
        return {
          id: String(row.id || `tx_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`),
          date: normalizeSheetDate(row.date),
          time: String(row.time || ""),
          product: String(row.product || ""),
          bill,
          received,
          change
        };
      });

      const byId = new Map(remoteRows.map((r) => [r.id, r]));
      transactions.forEach((localRow) => {
        if (!byId.has(localRow.id)) byId.set(localRow.id, localRow);
      });

      // Sort by date (newest first), then id (newest first)
      transactions = [...byId.values()].sort((a, b) => {
        const dateCmp = String(b.date || "").localeCompare(String(a.date || ""));
        if (dateCmp !== 0) return dateCmp;
        return String(b.id || "").localeCompare(String(a.id || ""));
      });

      await replaceAllInDB(transactions);
      updateSheetStatus(true, `Sheet Connected (${transactions.length})`);
      renderLedgerAndDashboard();
      return true;
    }
    throw new Error(data.message || "Unexpected response");
  } catch (err) {
    updateSheetStatus(false, "Sync Error");
    showAlert("warning", `Sheet fetch failed (${err.message}). Using IndexedDB.`);
    return false;
  }
}



function addTransactionRecord(txObj) {
  transactions = [txObj, ...transactions.filter((t) => t.id !== txObj.id)];
  saveTxToDBAsync(txObj);
  enqueueSheetSync({ action: "add", transaction: txObj });
}

function updateTransactionRecord(txObj) {
  transactions = transactions.map((t) => (t.id === txObj.id ? txObj : t));
  saveTxToDBAsync(txObj);
  enqueueSheetSync({ action: "update", transaction: txObj });
}

function removeTransactionRecord(id) {
  transactions = transactions.filter((t) => t.id !== id);
  deleteTxFromDBAsync(id);
  enqueueSheetSync({ action: "delete", id });
}

function injectGoogleSheetBar() {
  if (document.getElementById("google-sheet-bar")) return;
  const anchor = document.querySelector(".api-panel") || document.querySelector(".top-bar");
  if (!anchor || !anchor.parentElement) return;

  const bar = document.createElement("section");
  bar.id = "google-sheet-bar";
  bar.className = "panel api-panel";
  bar.setAttribute("aria-label", "Google Sheet Auto-Sync");
  bar.innerHTML = `
    <div class="api-bar">
      <div class="form-group api-key-group">
        <label for="google-sheet-url-input">Google Sheet Web App URL (Injected via Actions Secret)</label>
        <input
          type="url"
          id="google-sheet-url-input"
          placeholder="Configured via GitHub Actions APPS_SCRIPT_URL secret"
          autocomplete="off"
        />
      </div>
      <button id="connect-google-sheet-btn" class="btn btn-primary" type="button">Connect &amp; Sync</button>
      <span id="google-sheet-status" class="status-pill">Not Connected</span>
    </div>
  `;
  anchor.parentElement.insertBefore(bar, anchor.nextSibling);

  sheetUrlInput = bar.querySelector("#google-sheet-url-input");
  sheetStatusPill = bar.querySelector("#google-sheet-status");
  if (sheetUrlInput) {
    sheetUrlInput.value = appsScriptUrl ? "(Loaded from Actions config)" : "";
    sheetUrlInput.addEventListener("focus", () => {
      if (sheetUrlInput.value === "(Loaded from Actions config)") {
        sheetUrlInput.value = appsScriptUrl;
      }
    });
  }

  bar.querySelector("#connect-google-sheet-btn")?.addEventListener("click", () => {
    const raw = (sheetUrlInput?.value || "").trim();
    const url = raw === "(Loaded from Actions config)" ? appsScriptUrl : raw;
    if (!url.startsWith("https://script.google.com/")) {
      showAlert("error", "Enter a valid Google Apps Script Web App URL or set APPS_SCRIPT_URL in GitHub Secrets.");
      return;
    }
    appsScriptUrl = url;
    void fetchFromGoogleSheetAsync();
  });

  updateSheetStatus(Boolean(appsScriptUrl), appsScriptUrl ? "Config Ready" : "Not Connected");
}

function injectBackupControls() {
  const toolbar = el.clearAllBtn && el.clearAllBtn.parentElement;
  if (!toolbar || document.getElementById("export-json-btn")) return;

  const exportBtn = document.createElement("button");
  exportBtn.id = "export-json-btn";
  exportBtn.type = "button";
  exportBtn.className = "btn btn-outline";
  exportBtn.textContent = "Backup JSON";
  exportBtn.addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(transactions, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `MedVoice_History_${getTodayISO()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  const importInput = document.createElement("input");
  importInput.id = "import-json-input";
  importInput.type = "file";
  importInput.accept = "application/json";
  importInput.style.display = "none";

  const importBtn = document.createElement("button");
  importBtn.id = "import-json-btn";
  importBtn.type = "button";
  importBtn.className = "btn btn-outline";
  importBtn.textContent = "Restore JSON";
  importBtn.addEventListener("click", () => importInput.click());

  importInput.addEventListener("change", async () => {
    const file = importInput.files && importInput.files[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (!Array.isArray(parsed)) throw new Error("Invalid backup file.");
      let savedCount = 0;
      for (const item of parsed) {
        if (!item || !item.id) continue;
        const bill = toOptionalNumber(item.bill);
        if (!isValidBillAmount(bill)) continue;
        const received = toOptionalNumber(item.received);
        const clean = {
          id: String(item.id),
          date: String(item.date || ""),
          time: String(item.time || ""),
          product: String(item.product || ""),
          bill,
          received,
          change:
            item.change === "" || item.change === undefined
              ? computeOptionalChange(bill, received)
              : toOptionalNumber(item.change)
        };
        addTransactionRecord(clean);
        savedCount++;
      }
      renderLedgerAndDashboard();
      showAlert("success", `Restored ${savedCount} valid record(s) (Bill Amount > 0).`);
    } catch (err) {
      showAlert("error", `Restore failed: ${err.message}`);
    } finally {
      importInput.value = "";
    }
  });

  toolbar.insertBefore(exportBtn, el.clearAllBtn);
  toolbar.insertBefore(importBtn, el.clearAllBtn);
  toolbar.insertBefore(importInput, el.clearAllBtn);
}

// --- Voice Engine Options ---
function upgradeEngineOptions() {
  if (!el.sttEngine) return;
  const hasWebSpeech = Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
  el.sttEngine.innerHTML = "";

  [
    {
      value: "webspeech",
      label: hasWebSpeech ? "Browser Speech API (Fastest)" : "Browser Speech API (Unavailable)"
    },
    { value: "elevenlabs", label: "ElevenLabs STT (Use UI API Key)" },
    {
      value: "sherpa-onnx",
      label: SHERPA_WASM_BASE_URL ? "sherpa-onnx WASM (Self-Hosted)" : "sherpa-onnx WASM (Needs Model URL)"
    }
  ].forEach((o) => {
    const opt = document.createElement("option");
    opt.value = o.value;
    opt.textContent = o.label;
    el.sttEngine.appendChild(opt);
  });

  el.sttEngine.value = hasWebSpeech ? "webspeech" : "elevenlabs";
}

function upgradeLangOptions() {
  if (!el.voiceLang) return;
  el.voiceLang.innerHTML = "";
  [
    { value: "mr-IN", label: "मराठी + English (mr-IN)" },
    { value: "hi-IN", label: "हिन्दी + English (hi-IN)" },
    { value: "en-IN", label: "English / Hinglish (en-IN)" }
  ].forEach((c) => {
    const opt = document.createElement("option");
    opt.value = c.value;
    opt.textContent = c.label;
    el.voiceLang.appendChild(opt);
  });
  el.voiceLang.value = "mr-IN";
}

function injectTestParserButton() {
  const header = el.reparseBtn && el.reparseBtn.parentElement;
  if (!header || document.getElementById("test-parser-btn")) return;

  const testBtn = document.createElement("button");
  testBtn.id = "test-parser-btn";
  testBtn.type = "button";
  testBtn.className = "btn-link";
  testBtn.textContent = "Test Parser";
  testBtn.style.marginRight = "10px";
  testBtn.addEventListener("click", () => {
    const sample = "डोलो वन हंड्रेड, Crocin bill eighty received hundred, Dolo bill एकशेवीस दिले दोनशे";
    if (el.transcriptInput) el.transcriptInput.value = sample;
    const entries = extractMultipleTransactions(sample);
    if (entries.length) enqueueEntriesOneByOne(entries);
    else showAlert("warning", "Test Parser found no entries.");
  });
  header.insertBefore(testBtn, el.reparseBtn);
}

function getEngine() {
  return (el.sttEngine && el.sttEngine.value) || "webspeech";
}

function getApiKey() {
  return el.apiKeyInput ? el.apiKeyInput.value.trim() : "";
}

function updateEngineStatus() {
  if (!el.apiKeyStatus) return;
  const eng = getEngine();
  if (eng === "webspeech") {
    el.apiKeyStatus.textContent = `Browser Speech Ready (${SCRIPT_VERSION})`;
    el.apiKeyStatus.classList.add("ready");
    return;
  }
  if (eng === "sherpa-onnx") {
    const ok = Boolean(SHERPA_WASM_BASE_URL);
    el.apiKeyStatus.textContent = ok ? "sherpa-onnx Configured" : "Host Model URL First";
    el.apiKeyStatus.classList.toggle("ready", ok);
    return;
  }
  const hasKey = getApiKey().length > 0;
  el.apiKeyStatus.textContent = hasKey ? "ElevenLabs Key Ready" : "Key Required";
  el.apiKeyStatus.classList.toggle("ready", hasKey);
}

function getTodayISO() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatTime12Hour(dateObj = new Date()) {
  return dateObj.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true
  });
}

function startClock() {
  const tick = () => {
    const now = new Date();
    if (el.currentDate) {
      el.currentDate.textContent = now.toLocaleDateString("en-IN", {
        weekday: "short",
        day: "2-digit",
        month: "short",
        year: "numeric"
      });
    }
    if (el.currentTime) {
      el.currentTime.textContent = now.toLocaleTimeString("en-US", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: true
      });
    }
  };
  tick();
  setInterval(tick, 1000);
}

// --- Marathi + Hindi + English (incl. Devanagari Transliteration) Number Parser ---
const EXACT_NUMBERS = {
  "सव्वाशे": 125, savvashe: 125, "दीडशे": 150, didshe: 150, deedshe: 150,
  "पावणेदोनशे": 175, "सव्वादोनशे": 225, "अडीचशे": 250, adichshe: 250,
  "पावणेतीनशे": 275, "सव्वातीनशे": 325, "साडेतीनशे": 350, "साडेचारशे": 450, "साडेपाचशे": 550,
  zero: 0, "शून्य": 0, shunya: 0, "झिरो": 0,
  one: 1, "एक": 1, ek: 1, "वन": 1,
  two: 2, "दोन": 2, "दो": 2, don: 2, do: 2, "टू": 2, "टु": 2,
  three: 3, "तीन": 3, teen: 3, tin: 3, "थ्री": 3,
  four: 4, "चार": 4, char: 4, "फोर": 4, "फ़ोर": 4,
  five: 5, "पाच": 5, "पांच": 5, "पाँच": 5, panch: 5, "फाइव": 5, "फ़ाइव": 5,
  six: 6, "सहा": 6, "छह": 6, saha: 6, "सिक्स": 6,
  seven: 7, "सात": 7, sat: 7, "सेवन": 7,
  eight: 8, "आठ": 8, ath: 8, "एट": 8, "ऐट": 8,
  nine: 9, "नऊ": 9, "नौ": 9, nau: 9, "नाइन": 9,
  ten: 10, "दहा": 10, "दस": 10, "टेन": 10,
  eleven: 11, "अकरा": 11, "ग्यारह": 11, "इलेवन": 11,
  twelve: 12, "बारा": 12, "बारह": 12, "ट्वेल्व": 12,
  thirteen: 13, "तेरा": 13, "तेरह": 13, "थर्टीन": 13,
  fourteen: 14, "चौदा": 14, "चौदह": 14, "फोर्टीन": 14,
  fifteen: 15, "पंधरा": 15, "पंद्रह": 15, "फिफ्टीम": 15, "फिफ्टी": 50, "फिफ्टीन": 15,
  sixteen: 16, "सोळा": 16, "सोलह": 16, "सिक्स्टीन": 16,
  seventeen: 17, "सतरा": 17, "सत्रह": 17,
  eighteen: 18, "अठरा": 18, "अठारह": 18,
  nineteen: 19, "एकोणीस": 19, "उन्नीस": 19,
  twenty: 20, "वीस": 20, "बीस": 20, vis: 20, vees: 20, "ट्वेंटी": 20,
  "एकवीस": 21, "बावीस": 22, "तेवीस": 23, "चोवीस": 24,
  "पंचवीस": 25, "पच्चीस": 25, panchavis: 25, pachis: 25,
  "सव्वीस": 26, "सत्तावीस": 27, "अठ्ठावीस": 28, "एकोणतीस": 29,
  thirty: 30, "तीस": 30, tis: 30, "थर्टी": 30,
  "एकतीस": 31, "बत्तीस": 32, "तेत्तीस": 33, "चौतीस": 34,
  "पस्तीस": 35, "पैंतीस": 35, "छत्तीस": 36, "सदतीस": 37, "अडतीस": 38, "एकोणचाळीस": 39,
  forty: 40, fourty: 40, "चाळीस": 40, "चालीस": 40, chalis: 40, "फोर्टी": 40,
  "एक्केचाळीस": 41, "बेचाळीस": 42, "त्रेचाळीस": 43, "चव्वेचाळीस": 44,
  "पंचेचाळीस": 45, "पैंतालीस": 45, "सत्तेचाळीस": 47, "अठ्ठेचाळीस": 48, "एकोणपन्नास": 49,
  fifty: 50, "पन्नास": 50, "पचास": 50, pannas: 50, panchas: 50, "फिफ्टी": 50,
  "एक्कावन्न": 51, "बावन्न": 52, "त्रेपन्न": 53, "चोपन्न": 54, "पंचावन्न": 55,
  "छप्पन्न": 56, "सत्तावन्न": 57, "अठ्ठावन्न": 58, "एकोणसाठ": 59,
  sixty: 60, "साठ": 60, sath: 60, "सिक्स्टी": 60,
  "एकसष्ट": 61, "बासष्ट": 62, "त्रेसष्ट": 63, "चौसष्ट": 64,
  "पासष्ट": 65, "सहासष्ट": 66, "सदुसष्ट": 67, "अडुसष्ट": 68, "एकोणसत्तर": 69,
  seventy: 70, "सत्तर": 70, sattar: 70, "सेवेंटी": 70,
  "एक्काहत्तर": 71, "बहात्तर": 72, "त्र्याहत्तर": 73,
  "पंच्याहत्तर": 75, "शहात्तर": 76, "सत्त्याहत्तर": 77, "अठ्ठ्याहत्तर": 78, "एकोणऐंशी": 79,
  eighty: 80, "ऐंशी": 80, "अस्सी": 80, ainshi: 80, assi: 80, "एटी": 80,
  "एक्याऐंशी": 81, "ब्याऐंशी": 82, "त्र्याऐंशी": 83, "पंच्याऐंशी": 85, "एकोणनव्वद": 89,
  ninety: 90, "नव्वद": 90, "नब्बे": 90, navvad: 90, nabbe: 90, "नाइंटी": 90,
  "एक्याण्णव": 91, "ब्याण्णव": 92, "त्र्याण्णव": 93, "पंच्याण्णव": 95, "नव्याण्णव": 99
};

const FIXED_HUNDREDS = {
  "एकशे": 100, ekashe: 100, "दोनशे": 200, donashe: 200, "तीनशे": 300, tinshe: 300,
  "चारशे": 400, charshe: 400, "पाचशे": 500, "पाचसे": 500, "पाँचशे": 500, panchashe: 500,
  "सहाशे": 600, sahashe: 600, "सातशे": 700, satshe: 700, "आठशे": 800, athshes: 800, "नऊशे": 900, naushe: 900
};
const HUNDRED_TOKENS = new Set([
  "hundred", "hundreds", "हंड्रेड", "हन्ड्रेड", "हंड्रेड्स",
  "शंभर", "सौ", "शे", "sau", "she"
]);
const THOUSAND_TOKENS = new Set(["thousand", "हजार", "हज़ार", "hajar", "थाउजेंड", "थाउज़ेंड"]);

function normalizeDevanagariDigits(str) {
  const dev = "०१२३४५६७८९";
  return str.replace(/[०-९]/g, (d) => String(dev.indexOf(d)));
}

function isNumberToken(t) {
  return (
    Object.prototype.hasOwnProperty.call(EXACT_NUMBERS, t) ||
    Object.prototype.hasOwnProperty.call(FIXED_HUNDREDS, t) ||
    HUNDRED_TOKENS.has(t) ||
    THOUSAND_TOKENS.has(t)
  );
}

function normalizeSpokenNumbers(raw) {
  let text = normalizeDevanagariDigits(String(raw || "").toLowerCase()).replace(/[।!?]+/g, " ");
  text = text.replace(/(\d+(?:\.\d+)?)([a-z\u0900-\u097F]+)/gi, "$1 $2");
  text = text.replace(/([a-z\u0900-\u097F]+)(\d+(?:\.\d+)?)/gi, "$1 $2");
  const hKeys = Object.keys(FIXED_HUNDREDS).sort((a, b) => b.length - a.length);
  text = text.replace(new RegExp(`(${hKeys.join("|")})([a-z\\u0900-\\u097F]+)`, "gi"), "$1 $2");

  const tokens = text.split(/\s+/).filter(Boolean);
  const out = [];
  let i = 0;
  while (i < tokens.length) {
    if (!isNumberToken(tokens[i])) {
      out.push(tokens[i++]);
      continue;
    }
    let total = 0, current = 0, consumed = 0, lastUnit = false;
    while (i + consumed < tokens.length) {
      const w = tokens[i + consumed];
      if ((w === "and" || w === "और" || w === "आणि") && isNumberToken(tokens[i + consumed + 1] || "")) {
        consumed++;
        continue;
      }
      if (!isNumberToken(w)) break;
      if (Object.prototype.hasOwnProperty.call(FIXED_HUNDREDS, w)) {
        current += FIXED_HUNDREDS[w];
        lastUnit = false;
      } else if (HUNDRED_TOKENS.has(w)) {
        current = (current || 1) * 100;
        lastUnit = false;
      } else if (THOUSAND_TOKENS.has(w)) {
        total += (current || 1) * 1000;
        current = 0;
        lastUnit = false;
      } else if (/^\d+(?:\.\d+)?$/.test(w)) {
        const numVal = parseFloat(w);
        if (tokens[i + consumed + 1] && HUNDRED_TOKENS.has(tokens[i + consumed + 1])) {
          current += numVal * 100;
          consumed++;
          lastUnit = false;
        } else {
          current += numVal;
          lastUnit = numVal >= 1 && numVal <= 9;
        }
      } else {
        const val = EXACT_NUMBERS[w];
        current = val >= 20 && val < 100 && lastUnit && current >= 1 && current <= 9
          ? current * 100 + val
          : current + val;
        lastUnit = val >= 1 && val <= 9;
      }
      consumed++;
    }
    out.push(String(total + current));
    i += consumed;
  }
  return out.join(" ");
}

const BILL_KEYWORDS = [
  "bill", "amount", "total", "hua", "hue", "price", "cost",
  "बिल", "अमाउंट", "टोटल", "हुआ", "हुए", "कीमत", "झाले", "झाला", "रुपये"
];
const RECEIVED_KEYWORDS = [
  "customer gave", "customer paid", "customer ne diye", "customer ne diya",
  "received", "paid", "gave", "diya", "diye", "payment", "cash",
  "रिसीव्ड", "दिया", "दिये", "दिए", "दिले", "दिला", "पेमेंट", "कैश"
];

function formatProductName(raw) {
  const cleaned = String(raw || "")
    .replace(
      /^(?:apne liya|aapne liya|customer took|medicine|item|product|दवा|गोली|आपने लिया|ग्राहकाने घेतले|घेतले)\s+/i,
      ""
    )
    .replace(/[,:\-]+$/g, "")
    .trim();
  if (!cleaned) return "";
  return cleaned.split(/\s+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

function extractMultipleTransactions(rawText) {
  const normalized = normalizeSpokenNumbers(rawText);
  if (!normalized.trim()) return [];
  const clauses = normalized
    .split(/\s*(?:,|;|\bnext\b|\baur\b|\baani\b|\bआणि\b|\band then\b|\bthen\b)\s*/i)
    .filter(Boolean);
  const billRe = new RegExp(
    `(?:${BILL_KEYWORDS.join("|")})\\s*(?:is|of|rs|rupees|₹|:|-|का|के|चे|ला)?\\s*(\\d+(?:\\.\\d+)?)`,
    "i"
  );
  const recvRe = new RegExp(
    `(?:${RECEIVED_KEYWORDS.join("|")})\\s*(?:is|of|rs|rupees|₹|:|-|ने)?\\s*(\\d+(?:\\.\\d+)?)`,
    "i"
  );
  const kwRe = new RegExp(
    `(?:${[...BILL_KEYWORDS, ...RECEIVED_KEYWORDS].sort((a, b) => b.length - a.length).join("|")})`,
    "i"
  );
  const entries = [];

  clauses.forEach((part) => {
    const nums = [...part.matchAll(/\b(\d+(?:\.\d+)?)\b/g)].map((m) => parseFloat(m[1]));
    if (!nums.length) return;
    const bMatch = part.match(billRe);
    const rMatch = part.match(recvRe);
    if (bMatch || rMatch) {
      const bill = bMatch ? parseFloat(bMatch[1]) : "";
      const received = rMatch ? parseFloat(rMatch[1]) : "";
      if (!isValidBillAmount(bill)) return;
      entries.push({
        product: formatProductName(part.split(kwRe)[0] || ""),
        bill,
        received,
        change: computeOptionalChange(bill, received)
      });
      return;
    }
    const chunks = part.split(/(\b\d+(?:\.\d+)?\b)/);
    let label = "";
    for (const chunk of chunks) {
      const piece = chunk.trim();
      if (!piece) continue;
      if (/^\d+(?:\.\d+)?$/.test(piece)) {
        const val = parseFloat(piece);
        if (isValidBillAmount(val)) {
          entries.push({ product: formatProductName(label), bill: val, received: "", change: "" });
        }
        label = "";
      } else {
        label += " " + piece;
      }
    }
  });
  return entries;
}

function isHallucinatedTag(text) {
  const cleaned = String(text || "").trim();
  if (!cleaned) return true;
  if (NON_SPEECH_TAG_RE.test(cleaned)) return true;
  return cleaned.replace(/\[[^\]]*\]|\([^)]*\)/g, " ").trim().length === 0;
}

function acceptFinalTranscript(rawText) {
  const clean = String(rawText || "")
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean || isHallucinatedTag(clean)) return;

  const key = clean.toLowerCase();
  if (processedFinalChunks.has(key)) return;
  processedFinalChunks.add(key);
  clearTimeout(processedClearTimer);
  processedClearTimer = setTimeout(() => processedFinalChunks.clear(), 2500);

  if (el.transcriptInput) el.transcriptInput.value = clean;
  const entries = extractMultipleTransactions(clean);
  if (entries.length) enqueueEntriesOneByOne(entries);
  else showAlert("warning", `Heard: "${clean}" — no Bill Amount > 0 detected.`);
}

// --- Fast Web Speech API ---
function startWebSpeechLoop() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    recState = "idle";
    setRecordingUI("idle");
    showAlert("error", "Browser Speech API not supported here. Switch to ElevenLabs STT or type text.");
    return;
  }

  clearTimeout(speechRestartTimer);
  const rec = new SR();
  speechRec = rec;
  rec.continuous = true;
  rec.interimResults = true;
  rec.maxAlternatives = 1;
  rec.lang = (el.voiceLang && el.voiceLang.value) || "mr-IN";

  rec.onresult = (event) => {
    let interim = "";
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const res = event.results[i];
      const txt = res[0].transcript;
      if (res.isFinal) acceptFinalTranscript(txt);
      else interim += " " + txt;
    }
    const shown = interim.trim();
    if (shown && el.transcriptInput && !isProcessingQueue) {
      el.transcriptInput.value = shown;
    }
  };

  rec.onerror = (e) => {
    if (e.error === "no-speech" || e.error === "aborted" || e.error === "network") return;
    if (e.error === "not-allowed" || e.error === "service-not-allowed") {
      forceStopRecording();
      showAlert("error", "Microphone permission denied in browser settings.");
    }
  };

  rec.onend = () => {
    if (recState === "recording") {
      speechRestartTimer = setTimeout(startWebSpeechLoop, 60);
    } else {
      recState = "idle";
      setRecordingUI("idle");
    }
  };

  try {
    rec.start();
  } catch (err) {
    recState = "idle";
    setRecordingUI("idle");
    showAlert("error", `Speech start failed: ${err.message}`);
  }
}

// --- ElevenLabs STT & Optional sherpa-onnx ---
async function transcribeWithElevenLabs(audioBlob) {
  const apiKey = getApiKey();
  if (!apiKey) {
    showAlert("error", "Enter your ElevenLabs API key above first.");
    return "";
  }
  const formData = new FormData();
  const ext = audioBlob.type.includes("mp4") ? "mp4" : "webm";
  formData.append("file", audioBlob, `recording.${ext}`);
  formData.append("model_id", ELEVENLABS_STT_MODEL);
  const lang = (el.voiceLang && el.voiceLang.value) || "mr-IN";
  formData.append("language_code", lang.split("-")[0]);

  const res = await fetch(ELEVENLABS_STT_URL, {
    method: "POST",
    headers: { "xi-api-key": apiKey },
    body: formData
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.detail?.message || data?.message || `HTTP ${res.status}`);
  return String(data?.text || "").trim();
}

async function ensureSherpaReady() {
  if (sherpaReady) return true;
  if (!SHERPA_WASM_BASE_URL) {
    showAlert("warning", "Set SHERPA_WASM_BASE_URL to use sherpa-onnx, or use Browser Speech API.");
    return false;
  }
  const res = await fetch(`${SHERPA_WASM_BASE_URL.replace(/\/$/, "")}/sherpa-onnx-asr.js`);
  if (!res.ok) throw new Error(`sherpa-onnx bundle not found (${res.status})`);
  sherpaReady = true;
  return true;
}

async function handleSegmentedBlob(blob) {
  if (!blob || blob.size < 1200 || !segmentHadVoice || isTranscribing) return;
  isTranscribing = true;
  if (el.entryModeBadge) el.entryModeBadge.textContent = "Transcribing...";
  try {
    let raw = "";
    if (getEngine() === "elevenlabs") {
      raw = await transcribeWithElevenLabs(blob);
    } else if (getEngine() === "sherpa-onnx") {
      await ensureSherpaReady();
      showAlert("warning", "sherpa-onnx runtime check passed; attach your hosted recognizer instance.");
      return;
    }
    acceptFinalTranscript(raw);
  } catch (err) {
    showAlert("error", `STT error: ${err.message}`);
  } finally {
    isTranscribing = false;
    if (el.entryModeBadge) el.entryModeBadge.textContent = "One-by-One Queue Ready";
  }
}

function startThrottledMeter(stream) {
  stopThrottledMeter();
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    monitorCtx = new AudioCtx();
    analyser = monitorCtx.createAnalyser();
    analyser.fftSize = 256;
    monitorCtx.createMediaStreamSource(stream).connect(analyser);
    const buf = new Uint8Array(analyser.frequencyBinCount);
    lastVoiceDetectedAt = Date.now();
    segmentHadVoice = false;

    meterTimer = setInterval(() => {
      if (recState !== "recording" || !analyser) return;
      analyser.getByteFrequencyData(buf);
      const avg = Math.round(buf.reduce((a, b) => a + b, 0) / buf.length);
      const now = Date.now();
      if (avg > 10) {
        lastVoiceDetectedAt = now;
        segmentHadVoice = true;
      }
      if (el.micHint) {
        el.micHint.textContent = `Recording live — mic level: ${avg}%. Tap Stop Recording when finished.`;
      }
      if (
        segmentHadVoice &&
        now - lastVoiceDetectedAt > 1100 &&
        mediaRecorder &&
        mediaRecorder.state === "recording"
      ) {
        clearTimeout(segmentTimer);
        try { mediaRecorder.stop(); } catch (_) {}
      }
    }, 250);
  } catch (_) {}
}

function stopThrottledMeter() {
  clearInterval(meterTimer);
  meterTimer = null;
  analyser = null;
  if (monitorCtx) {
    const ctx = monitorCtx;
    monitorCtx = null;
    ctx.close().catch(() => {});
  }
}

function startMediaSegment() {
  if (recState !== "recording" || !mediaStream) return;
  recordedChunks = [];
  segmentHadVoice = false;
  lastVoiceDetectedAt = Date.now();

  const mime = MediaRecorder.isTypeSupported?.("audio/webm;codecs=opus")
    ? "audio/webm;codecs=opus"
    : MediaRecorder.isTypeSupported?.("audio/mp4")
    ? "audio/mp4"
    : "";
  const rec = mime ? new MediaRecorder(mediaStream, { mimeType: mime }) : new MediaRecorder(mediaStream);
  mediaRecorder = rec;

  rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) recordedChunks.push(e.data); };
  rec.onstop = () => {
    const blob = new Blob(recordedChunks, { type: rec.mimeType || "audio/webm" });
    recordedChunks = [];
    void handleSegmentedBlob(blob);
    if (recState === "recording" && mediaStream) startMediaSegment();
    else finishMediaCleanup();
  };

  rec.start(400);
  clearTimeout(segmentTimer);
  segmentTimer = setTimeout(() => {
    if (recState === "recording" && mediaRecorder && mediaRecorder.state === "recording") {
      try { mediaRecorder.stop(); } catch (_) {}
    }
  }, 5500);
}

function finishMediaCleanup() {
  if (mediaStream) {
    mediaStream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
    mediaStream = null;
  }
  mediaRecorder = null;
  recordedChunks = [];
  recState = "idle";
  setRecordingUI("idle");
}

function setRecordingUI(state) {
  if (!el.micBtn) return;
  el.micBtn.classList.toggle("recording", state === "recording");
  el.micBtn.disabled = state === "stopping";
  if (!el.micLabel) return;
  if (state === "recording") el.micLabel.textContent = "Stop Recording (Live)";
  else if (state === "stopping") el.micLabel.textContent = "Stopping...";
  else el.micLabel.textContent = "Start Recording";
}

function forceStopRecording() {
  recState = "stopping";
  setRecordingUI("stopping");
  clearTimeout(speechRestartTimer);
  speechRestartTimer = null;
  clearTimeout(segmentTimer);
  segmentTimer = null;
  stopThrottledMeter();

  if (speechRec) {
    const r = speechRec;
    speechRec = null;
    r.onend = null;
    try { r.stop(); } catch (_) {}
  }

  if (mediaRecorder && mediaRecorder.state !== "inactive") {
    const mr = mediaRecorder;
    mediaRecorder = null;
    try { mr.stop(); } catch (_) { finishMediaCleanup(); }
    setTimeout(() => { if (recState === "stopping") finishMediaCleanup(); }, 500);
  } else {
    finishMediaCleanup();
  }

  if (el.micHint) {
    el.micHint.textContent = "Recording stopped. Tap Start Recording to record again.";
  }
}

async function startRecording() {
  if (recState !== "idle") return;
  hideAlert();

  const eng = getEngine();
  if (eng === "webspeech") {
    recState = "recording";
    setRecordingUI("recording");
    if (el.micHint) el.micHint.textContent = "Listening live — speak clearly. Tap Stop Recording when finished.";
    startWebSpeechLoop();
    return;
  }

  if (eng === "elevenlabs" && !getApiKey()) {
    showAlert("error", "Enter your ElevenLabs API key above first.");
    return;
  }
  if (eng === "sherpa-onnx" && !(await ensureSherpaReady())) return;
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    showAlert("error", "Microphone recording is unavailable in this browser.");
    return;
  }

  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true }
    });
  } catch (err) {
    finishMediaCleanup();
    showAlert("error", `Microphone permission failed: ${err.message || err.name}`);
    return;
  }

  recState = "recording";
  setRecordingUI("recording");
  startThrottledMeter(mediaStream);
  startMediaSegment();
}

// --- One-by-One Queue & History (Bill Amount > 0 Mandatory) ---
function populateEntryCard(item, step, total) {
  if (el.editId) el.editId.value = "";
  if (el.entryCardTitle) {
    el.entryCardTitle.textContent = total > 1 ? `Transaction Entry (${step} of ${total})` : "Transaction Entry";
  }
  if (el.fieldProduct) el.fieldProduct.value = item.product ?? "";
  if (el.fieldBill) el.fieldBill.value = item.bill ?? "";
  if (el.fieldReceived) el.fieldReceived.value = item.received ?? "";
  recalculateChange();
}

function enqueueEntriesOneByOne(entries) {
  const validEntries = (entries || []).filter((item) => isValidBillAmount(item.bill));
  if (!validEntries.length) {
    showAlert("warning", "Bill Amount must be greater than 0 to save.");
    return;
  }
  entryQueue = entryQueue.concat(validEntries);
  queueTotalCount = entryQueue.length;
  if (!isProcessingQueue) processNextQueuedEntry();
}

function processNextQueuedEntry() {
  clearTimeout(queueTimer);
  if (!entryQueue.length) {
    isProcessingQueue = false;
    queueTotalCount = 0;
    if (el.entryCardTitle) el.entryCardTitle.textContent = "Transaction Entry";
    return;
  }
  isProcessingQueue = true;
  const item = entryQueue.shift();
  const step = queueTotalCount - entryQueue.length;
  populateEntryCard(item, step, queueTotalCount);

  const bill = toOptionalNumber(item.bill);
  if (!isValidBillAmount(bill)) {
    showAlert("warning", `Skipped entry ${step}: Bill Amount must be > 0.`);
    queueTimer = setTimeout(processNextQueuedEntry, 180);
    return;
  }

  const received = toOptionalNumber(item.received);
  const change = computeOptionalChange(bill, received);

  const tx = {
    id: `tx_${Date.now()}_${step}_${Math.random().toString(36).slice(2, 5)}`,
    date: getTodayISO(),
    time: formatTime12Hour(),
    product: item.product ?? "",
    bill,
    received,
    change
  };
  addTransactionRecord(tx);
  renderLedgerAndDashboard();
  showAlert("success", `Saved (${step}): ${tx.product || "(no product)"} | Bill: ₹${tx.bill}`);

  const nextDelay = entryQueue.length ? 180 : 450;
  queueTimer = setTimeout(() => {
    if (entryQueue.length) processNextQueuedEntry();
    else {
      isProcessingQueue = false;
      queueTotalCount = 0;
      if (!el.editId?.value) clearEntryForm(false);
    }
  }, nextDelay);
}

function recalculateChange() {
  const bill = toOptionalNumber(el.fieldBill?.value);
  const received = toOptionalNumber(el.fieldReceived?.value);
  const change = computeOptionalChange(bill, received);
  if (el.fieldChange) {
    el.fieldChange.value = change;
    el.fieldChange.classList.toggle("negative", change !== "" && Number(change) < 0);
  }
}

function showAlert(type, msg) {
  if (!el.alertBanner) return;
  el.alertBanner.className = `alert ${type}`;
  el.alertBanner.textContent = msg;
}
function hideAlert() {
  if (!el.alertBanner) return;
  el.alertBanner.className = "alert hidden";
  el.alertBanner.textContent = "";
}

function clearEntryForm(clearAlert = true) {
  clearTimeout(queueTimer);
  entryQueue = [];
  queueTotalCount = 0;
  isProcessingQueue = false;
  if (el.editId) el.editId.value = "";
  if (el.entryCardTitle) el.entryCardTitle.textContent = "Transaction Entry";
  if (el.fieldProduct) el.fieldProduct.value = "";
  if (el.fieldBill) el.fieldBill.value = "";
  if (el.fieldReceived) el.fieldReceived.value = "";
  if (el.fieldChange) { el.fieldChange.value = ""; el.fieldChange.classList.remove("negative"); }
  if (el.transcriptInput) el.transcriptInput.value = "";
  if (clearAlert) hideAlert();
}

function escapeHTML(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatINR(n) {
  if (n === "" || n === null || n === undefined) return "—";
  return "₹" + Number(n).toLocaleString("en-IN", { maximumFractionDigits: 2 });
}

function renderLedgerAndDashboard() {
  const dateVal = el.dateFilter?.value || "";
  const q = (el.searchInput?.value || "").trim().toLowerCase();

  const rows = transactions
    .filter((t) => (!dateVal || t.date === dateVal) && (!q || String(t.product || "").toLowerCase().includes(q)))
    .sort((a, b) => {
      const dateCmp = String(b.date || "").localeCompare(String(a.date || ""));
      if (dateCmp !== 0) return dateCmp;
      return String(b.id || "").localeCompare(String(a.id || ""));
    });

  const sales = rows.reduce((s, t) => s + (t.bill === "" ? 0 : Number(t.bill)), 0);
  const recv = rows.reduce((s, t) => s + (t.received === "" ? 0 : Number(t.received)), 0);
  const chg = rows.reduce((s, t) => s + (t.change === "" ? 0 : Number(t.change)), 0);

  if (el.statCount) el.statCount.textContent = rows.length;
  if (el.statSales) el.statSales.textContent = formatINR(sales);
  if (el.statReceived) el.statReceived.textContent = formatINR(recv);
  if (el.statChange) el.statChange.textContent = formatINR(chg);
  if (el.runningTotalPill) el.runningTotalPill.textContent = `Running Total: ${formatINR(sales)}`;

  if (!el.txTbody) return;
  el.txTbody.innerHTML = "";
  el.emptyState?.classList.toggle("hidden", rows.length > 0);

  let lastDate = null;
  rows.forEach((tx) => {
    const rowDate = tx.date || "No Date";
    // Insert a date group header when viewing multiple dates
    if (!dateVal && rowDate !== lastDate) {
      lastDate = rowDate;
      const dayRows = rows.filter((r) => (r.date || "No Date") === rowDate);
      const dayTotal = dayRows.reduce((s, r) => s + (r.bill === "" ? 0 : Number(r.bill)), 0);
      const groupTr = document.createElement("tr");
      groupTr.className = "date-group-row";
      groupTr.innerHTML = `
        <td colspan="7" style="background: rgba(14,165,233,0.12); font-weight: 700; padding: 8px 12px;">
          ${escapeHTML(rowDate)} — ${dayRows.length} txn(s) | Day Total: ${formatINR(dayTotal)}
        </td>`;
      el.txTbody.appendChild(groupTr);
    }

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escapeHTML(tx.date || "")}</td>
      <td>${escapeHTML(tx.time || "")}</td>
      <td><strong>${escapeHTML(tx.product || "")}</strong></td>
      <td class="num">${formatINR(tx.bill)}</td>
      <td class="num">${formatINR(tx.received)}</td>
      <td class="num change-cell">${formatINR(tx.change)}</td>
      <td class="actions-col">
        <button type="button" class="row-btn" data-action="edit" data-id="${tx.id}">Edit</button>
        <button type="button" class="row-btn" data-action="delete" data-id="${tx.id}">Delete</button>
      </td>`;
    el.txTbody.appendChild(tr);
  });
}

function exportToExcel() {
  if (typeof XLSX === "undefined") { showAlert("error", "SheetJS not loaded."); return; }
  const target = el.dateFilter?.value || getTodayISO();
  const rows = transactions.filter((t) => t.date === target);
  if (!rows.length) { showAlert("warning", `No transactions for ${target}.`); return; }
  const sheetRows = rows.map((t) => ({
    ID: t.id,
    Date: t.date,
    Time: t.time,
    Product: t.product,
    "Bill Amount": t.bill,
    "Received Amount": t.received,
    Change: t.change
  }));
  sheetRows.push({}, {
    ID: "TOTALS",
    Date: "",
    Time: "",
    Product: `Total Transactions: ${rows.length}`,
    "Bill Amount": rows.reduce((s, t) => s + (t.bill === "" ? 0 : Number(t.bill)), 0),
    "Received Amount": rows.reduce((s, t) => s + (t.received === "" ? 0 : Number(t.received)), 0),
    Change: rows.reduce((s, t) => s + (t.change === "" ? 0 : Number(t.change)), 0)
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sheetRows), "Daily Cash Register");
  const [y, m, d] = target.split("-");
  XLSX.writeFile(wb, `MedicalShop_${d}-${m}-${y}.xlsx`);
}

function bindEvents() {
  applyMandatoryBillRule();
  injectGoogleSheetBar();
  upgradeEngineOptions();
  upgradeLangOptions();
  injectTestParserButton();
  injectBackupControls();
  updateEngineStatus();

  el.sttEngine?.addEventListener("change", () => {
    if (recState !== "idle") forceStopRecording();
    updateEngineStatus();
  });
  el.voiceLang?.addEventListener("change", () => {
    if (recState === "recording" && getEngine() === "webspeech") {
      clearTimeout(speechRestartTimer);
      try { speechRec?.stop(); } catch (_) {}
    }
  });
  el.apiKeyInput?.addEventListener("input", updateEngineStatus);
  el.toggleKeyVisibility?.addEventListener("click", () => {
    if (!el.apiKeyInput) return;
    const isPwd = el.apiKeyInput.type === "password";
    el.apiKeyInput.type = isPwd ? "text" : "password";
    if (el.toggleKeyVisibility) el.toggleKeyVisibility.textContent = isPwd ? "Hide" : "Show";
  });

  el.micBtn?.addEventListener("click", () => {
    if (recState === "recording") forceStopRecording();
    else if (recState === "idle") void startRecording();
  });

  el.reparseBtn?.addEventListener("click", () => {
    const entries = extractMultipleTransactions(el.transcriptInput?.value || "");
    if (entries.length) enqueueEntriesOneByOne(entries);
    else showAlert("warning", "Bill Amount must be greater than 0 to save.");
  });

  [el.fieldBill, el.fieldReceived].forEach((inp) => inp?.addEventListener("input", recalculateChange));

  el.form?.addEventListener("submit", (e) => {
    e.preventDefault();
    const multi = extractMultipleTransactions(el.transcriptInput?.value || "");
    if (!el.editId?.value && multi.length > 1) {
      enqueueEntriesOneByOne(multi);
      return;
    }

    const bill = toOptionalNumber(el.fieldBill?.value);
    if (!isValidBillAmount(bill)) {
      showAlert("error", "Bill Amount must be greater than 0 to save.");
      el.fieldBill?.focus();
      return;
    }

    const product = (el.fieldProduct?.value || "").trim();
    const received = toOptionalNumber(el.fieldReceived?.value);
    const change = computeOptionalChange(bill, received);
    const editId = el.editId?.value;

    if (editId) {
      const existing = transactions.find((t) => t.id === editId);
      if (existing) {
        updateTransactionRecord({ ...existing, product, bill, received, change });
      }
    } else {
      addTransactionRecord({
        id: `tx_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        date: getTodayISO(),
        time: formatTime12Hour(),
        product,
        bill,
        received,
        change
      });
    }
    clearEntryForm(false);
    renderLedgerAndDashboard();
    showAlert("success", "Transaction saved (syncing asynchronously).");
  });

  el.clearFormBtn?.addEventListener("click", () => clearEntryForm(true));

  el.txTbody?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const { action, id } = btn.dataset;
    if (action === "delete") {
      removeTransactionRecord(id);
      renderLedgerAndDashboard();
    } else if (action === "edit") {
      const tx = transactions.find((t) => t.id === id);
      if (!tx) return;
      if (el.editId) el.editId.value = tx.id;
      if (el.fieldProduct) el.fieldProduct.value = tx.product ?? "";
      if (el.fieldBill) el.fieldBill.value = tx.bill ?? "";
      if (el.fieldReceived) el.fieldReceived.value = tx.received ?? "";
      recalculateChange();
    }
  });

  el.searchInput?.addEventListener("input", renderLedgerAndDashboard);
  el.dateFilter?.addEventListener("change", renderLedgerAndDashboard);
  el.todayBtn?.addEventListener("click", () => {
    if (el.dateFilter) el.dateFilter.value = getTodayISO();
    renderLedgerAndDashboard();
  });
  el.exportExcelBtn?.addEventListener("click", exportToExcel);
  el.themeToggle?.addEventListener("click", () => {
    const dark = document.body.classList.toggle("dark-mode");
    if (el.themeToggle) el.themeToggle.textContent = dark ? "Light" : "Dark";
  });
  el.clearAllBtn?.addEventListener("click", () => el.confirmModal?.classList.remove("hidden"));
  el.cancelClearBtn?.addEventListener("click", () => el.confirmModal?.classList.add("hidden"));
  el.confirmClearBtn?.addEventListener("click", () => {
    el.confirmModal?.classList.add("hidden");
    transactions = [];
    void clearHistoryDBAsync();
    enqueueSheetSync({ action: "clearAll" });
    renderLedgerAndDashboard();
  });
}

async function init() {
  startClock();
  if (el.dateFilter) el.dateFilter.value = getTodayISO();
  bindEvents();

  const saved = await loadHistoryFromDB();
  if (saved.length) {
    transactions = saved;
    renderLedgerAndDashboard();
  } else {
    renderLedgerAndDashboard();
  }

  if (appsScriptUrl) {
    void fetchFromGoogleSheetAsync();
  }
}

void init();
