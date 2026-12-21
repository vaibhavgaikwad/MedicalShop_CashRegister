/**
 * MedVoice POS — Low-Latency Voice Cash Register + Strict Mic Permission Guard
 * - Zero localStorage (in-memory Transactional History + SheetJS .xlsx export)
 * - Primary: Web Speech API (mr-IN / hi-IN / en-IN) without conflicting getUserMedia calls
 * - Optional: ElevenLabs STT (UI xi-api-key) / sherpa-onnx slot
 * - Permission modal opens only on true permission denials (NotAllowedError / not-allowed)
 */

const ELEVENLABS_STT_URL = "https://api.elevenlabs.io/v1/speech-to-text";
const ELEVENLABS_STT_MODEL = "scribe_v1";
const SHERPA_WASM_BASE_URL = "";

const NON_SPEECH_TAG_RE =
  /^\s*[\[(](?:speaking in foreign language|music|applause|laughter|silence|inaudible|noise|foreign)[\])]\s*$/i;

let transactions = [];
let entryQueue = [];
let queueTotalCount = 0;
let isProcessingQueue = false;
let queueTimer = null;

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

let micPermModal = null;

function isPermissionDeniedError(errOrCode) {
  const val =
    typeof errOrCode === "string"
      ? errOrCode
      : errOrCode?.name || errOrCode?.error || "";
  return (
    val === "NotAllowedError" ||
    val === "PermissionDeniedError" ||
    val === "not-allowed" ||
    val === "service-not-allowed"
  );
}

function createMicPermissionModal() {
  if (micPermModal) return micPermModal;

  const backdrop = document.createElement("div");
  backdrop.id = "mic-permission-modal";
  backdrop.className = "modal-backdrop hidden";
  backdrop.setAttribute("role", "dialog");
  backdrop.setAttribute("aria-modal", "true");
  backdrop.innerHTML = `
    <div class="modal-card">
      <h3>Microphone Permission Needed</h3>
      <p>Browsers block websites from opening OS Settings directly. Follow these steps to allow the mic:</p>
      <ul style="margin: 8px 0 12px 18px; line-height: 1.5;">
        <li><strong>Chrome / Edge:</strong> Tap the lock or tune icon in the address bar → <strong>Permissions</strong> → <strong>Microphone</strong> → <strong>Allow</strong>.</li>
        <li><strong>Android / Tablet OS:</strong> Settings → Apps → Browser → Permissions → Microphone → Allow.</li>
        <li><strong>iPhone / iPad Safari:</strong> Tap <strong>aA</strong> / Page Settings → Website Settings → Microphone → Allow.</li>
      </ul>
      <div class="modal-actions" style="flex-wrap: wrap; gap: 8px;">
        <button type="button" id="retry-mic-perm-btn" class="btn btn-primary">Ask Permission Again</button>
        <button type="button" id="copy-mic-url-btn" class="btn btn-outline">Copy Chrome Mic URL</button>
        <button type="button" id="close-mic-perm-btn" class="btn btn-secondary">Close</button>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);

  backdrop.querySelector("#close-mic-perm-btn")?.addEventListener("click", () => {
    backdrop.classList.add("hidden");
  });

  backdrop.querySelector("#copy-mic-url-btn")?.addEventListener("click", async () => {
    const url = "chrome://settings/content/microphone";
    try {
      await navigator.clipboard?.writeText(url);
      showAlert("success", `Copied ${url} — paste it into a new browser tab.`);
    } catch (_) {
      showAlert("warning", `Open a new tab and go to ${url}`);
    }
  });

  backdrop.querySelector("#retry-mic-perm-btn")?.addEventListener("click", async () => {
    backdrop.classList.add("hidden");
    await requestMicPermissionAndStart();
  });

  micPermModal = backdrop;
  return backdrop;
}

function openMicPermissionModal() {
  createMicPermissionModal().classList.remove("hidden");
}

function showAlertWithPermissionAction(msg) {
  if (!el.alertBanner) return;
  el.alertBanner.className = "alert error";
  el.alertBanner.innerHTML = "";
  const span = document.createElement("span");
  span.textContent = msg + " ";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn-link";
  btn.textContent = "Open Mic Settings";
  btn.addEventListener("click", openMicPermissionModal);
  el.alertBanner.appendChild(span);
  el.alertBanner.appendChild(btn);
}

async function queryMicrophonePermissionState() {
  try {
    if (!navigator.permissions?.query) return "unknown";
    const status = await navigator.permissions.query({ name: "microphone" });
    return status?.state || "unknown";
  } catch (_) {
    return "unknown";
  }
}

async function requestMicPermissionAndStart() {
  hideAlert();
  if (getEngine() === "webspeech") {
    await startRecording();
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    showAlert("error", "getUserMedia is unavailable in this browser context.");
    return;
  }
  try {
    const tempStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    tempStream.getTracks().forEach((t) => {
      try { t.stop(); } catch (_) {}
    });
    await startRecording();
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      showAlertWithPermissionAction("Microphone permission is blocked.");
      openMicPermissionModal();
    } else {
      showAlert("warning", `Could not acquire mic (${err?.name || "error"}). Close other mic apps and retry.`);
    }
  }
}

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
    const sample = "Crocin bill eighty received hundred, Dolo bill एकशेवीस दिले दोनशे, Paracetamol 50";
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
    el.apiKeyStatus.textContent = "Browser Speech Ready";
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
        weekday: "short", day: "2-digit", month: "short", year: "numeric"
      });
    }
    if (el.currentTime) {
      el.currentTime.textContent = now.toLocaleTimeString("en-US", {
        hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true
      });
    }
  };
  tick();
  setInterval(tick, 1000);
}

// --- Marathi + Hindi + English Spoken Number Parser ---
const EXACT_NUMBERS = {
  "सव्वाशे": 125, savvashe: 125, "दीडशे": 150, didshe: 150, deedshe: 150,
  "पावणेदोनशे": 175, "सव्वादोनशे": 225, "अडीचशे": 250, adichshe: 250,
  "पावणेतीनशे": 275, "सव्वातीनशे": 325, "साडेतीनशे": 350, "साडेचारशे": 450, "साडेपाचशे": 550,
  zero: 0, "शून्य": 0, shunya: 0, one: 1, "एक": 1, ek: 1,
  two: 2, "दोन": 2, "दो": 2, don: 2, do: 2, three: 3, "तीन": 3, teen: 3, tin: 3,
  four: 4, "चार": 4, char: 4, five: 5, "पाच": 5, "पांच": 5, "पाँच": 5, panch: 5,
  six: 6, "सहा": 6, "छह": 6, saha: 6, seven: 7, "सात": 7, sat: 7,
  eight: 8, "आठ": 8, ath: 8, nine: 9, "नऊ": 9, "नौ": 9, nau: 9,
  ten: 10, "दहा": 10, "दस": 10, eleven: 11, "अकरा": 11, "ग्यारह": 11,
  twelve: 12, "बारा": 12, "बारह": 12, thirteen: 13, "तेरा": 13, "तेरह": 13,
  fourteen: 14, "चौदा": 14, "चौदह": 14, fifteen: 15, "पंधरा": 15, "पंद्रह": 15,
  sixteen: 16, "सोळा": 16, "सोलह": 16, seventeen: 17, "सतरा": 17, "सत्रह": 17,
  eighteen: 18, "अठरा": 18, "अठारह": 18, nineteen: 19, "एकोणीस": 19, "उन्नीस": 19,
  twenty: 20, "वीस": 20, "बीस": 20, vis: 20, vees: 20,
  "एकवीस": 21, "बावीस": 22, "तेवीस": 23, "चोवीस": 24,
  "पंचवीस": 25, "पच्चीस": 25, panchavis: 25, pachis: 25,
  "सव्वीस": 26, "सत्तावीस": 27, "अठ्ठावीस": 28, "एकोणतीस": 29,
  thirty: 30, "तीस": 30, tis: 30, "एकतीस": 31, "बत्तीस": 32, "तेत्तीस": 33, "चौतीस": 34,
  "पस्तीस": 35, "पैंतीस": 35, "छत्तीस": 36, "सदतीस": 37, "अडतीस": 38, "एकोणचाळीस": 39,
  forty: 40, fourty: 40, "चाळीस": 40, "चालीस": 40, chalis: 40,
  "एक्केचाळीस": 41, "बेचाळीस": 42, "त्रेचाळीस": 43, "चव्वेचाळीस": 44,
  "पंचेचाळीस": 45, "पैंतालीस": 45, "सत्तेचाळीस": 47, "अठ्ठेचाळीस": 48, "एकोणपन्नास": 49,
  fifty: 50, "पन्नास": 50, "पचास": 50, pannas: 50, panchas: 50,
  "एक्कावन्न": 51, "बावन्न": 52, "त्रेपन्न": 53, "चोपन्न": 54, "पंचावन्न": 55,
  "छप्पन्न": 56, "सत्तावन्न": 57, "अठ्ठावन्न": 58, "एकोणसाठ": 59,
  sixty: 60, "साठ": 60, sath: 60, "एकसष्ट": 61, "बासष्ट": 62, "त्रेसष्ट": 63, "चौसष्ट": 64,
  "पासष्ट": 65, "सहासष्ट": 66, "सदुसष्ट": 67, "अडुसष्ट": 68, "एकोणसत्तर": 69,
  seventy: 70, "सत्तर": 70, sattar: 70, "एक्काहत्तर": 71, "बहात्तर": 72, "त्र्याहत्तर": 73,
  "पंच्याहत्तर": 75, "शहात्तर": 76, "सत्त्याहत्तर": 77, "अठ्ठ्याहत्तर": 78, "एकोणऐंशी": 79,
  eighty: 80, "ऐंशी": 80, "अस्सी": 80, ainshi: 80, assi: 80,
  "एक्याऐंशी": 81, "ब्याऐंशी": 82, "त्र्याऐंशी": 83, "पंच्याऐंशी": 85, "एकोणनव्वद": 89,
  ninety: 90, "नव्वद": 90, "नब्बे": 90, navvad: 90, nabbe: 90,
  "एक्याण्णव": 91, "ब्याण्णव": 92, "त्र्याण्णव": 93, "पंच्याण्णव": 95, "नव्याण्णव": 99
};

const FIXED_HUNDREDS = {
  "एकशे": 100, ekashe: 100, "दोनशे": 200, donashe: 200, "तीनशे": 300, tinshe: 300,
  "चारशे": 400, charshe: 400, "पाचशे": 500, "पाचसे": 500, "पाँचशे": 500, panchashe: 500,
  "सहाशे": 600, sahashe: 600, "सातशे": 700, satshe: 700, "आठशे": 800, athshes: 800, "नऊशे": 900, naushe: 900
};
const HUNDRED_TOKENS = new Set(["hundred", "शंभर", "सौ", "शे", "sau", "she"]);
const THOUSAND_TOKENS = new Set(["thousand", "हजार", "हज़ार", "hajar"]);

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
    .replace(/^(?:apne liya|aapne liya|customer took|medicine|item|product|दवा|गोली|आपने लिया|ग्राहकाने घेतले|घेतले)\s+/i, "")
    .replace(/[,:\-]+$/g, "")
    .trim();
  if (!cleaned) return "General Medicine";
  return cleaned.split(/\s+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

function extractMultipleTransactions(rawText) {
  const normalized = normalizeSpokenNumbers(rawText);
  if (!normalized.trim()) return [];
  const clauses = normalized.split(/\s*(?:,|;|\bnext\b|\baur\b|\baani\b|\bआणि\b|\band then\b|\bthen\b)\s*/i).filter(Boolean);
  const billRe = new RegExp(`(?:${BILL_KEYWORDS.join("|")})\\s*(?:is|of|rs|rupees|₹|:|-|का|के|चे|ला)?\\s*(\\d+(?:\\.\\d+)?)`, "i");
  const recvRe = new RegExp(`(?:${RECEIVED_KEYWORDS.join("|")})\\s*(?:is|of|rs|rupees|₹|:|-|ने)?\\s*(\\d+(?:\\.\\d+)?)`, "i");
  const kwRe = new RegExp(`(?:${[...BILL_KEYWORDS, ...RECEIVED_KEYWORDS].sort((a, b) => b.length - a.length).join("|")})`, "i");
  const entries = [];

  clauses.forEach((part) => {
    const nums = [...part.matchAll(/\b(\d+(?:\.\d+)?)\b/g)].map((m) => parseFloat(m[1]));
    if (!nums.length) return;
    const bMatch = part.match(billRe);
    const rMatch = part.match(recvRe);
    if (bMatch || rMatch) {
      const bill = bMatch ? parseFloat(bMatch[1]) : parseFloat(rMatch[1]);
      const received = rMatch ? parseFloat(rMatch[1]) : bill;
      entries.push({
        product: formatProductName(part.split(kwRe)[0] || ""),
        bill, received, change: Number((received - bill).toFixed(2))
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
        entries.push({ product: formatProductName(label), bill: val, received: val, change: 0 });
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
  const clean = String(rawText || "").replace(/\[[^\]]*\]|\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  if (!clean || isHallucinatedTag(clean)) return;

  const key = clean.toLowerCase();
  if (processedFinalChunks.has(key)) return;
  processedFinalChunks.add(key);
  clearTimeout(processedClearTimer);
  processedClearTimer = setTimeout(() => processedFinalChunks.clear(), 2500);

  if (el.transcriptInput) el.transcriptInput.value = clean;
  const entries = extractMultipleTransactions(clean);
  if (entries.length) enqueueEntriesOneByOne(entries);
  else showAlert("warning", `Heard: "${clean}" — no amount detected.`);
}

// --- Fast Web Speech API (No concurrent getUserMedia) ---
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

  rec.onerror = async (e) => {
    if (e.error === "no-speech" || e.error === "aborted" || e.error === "network") return;
    if (isPermissionDeniedError(e.error)) {
      const permState = await queryMicrophonePermissionState();
      forceStopRecording();
      if (permState === "granted") {
        showAlert("warning", "Speech engine hit an audio-focus error even though mic is allowed. Close other mic apps and tap Start Recording.");
      } else {
        showAlertWithPermissionAction("Microphone permission denied.");
        openMicPermissionModal();
      }
    } else {
      showAlert("warning", `Speech recognition issue (${e.error}). Retrying...`);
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
    if (isPermissionDeniedError(err)) {
      showAlertWithPermissionAction("Microphone permission denied.");
      openMicPermissionModal();
    } else {
      showAlert("warning", `Speech start failed: ${err.message}`);
    }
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
    showAlert("warning", "Set SHERPA_WASM_BASE_URL to your hosted sherpa-onnx WASM + model folder, or use Browser Speech API.");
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
      showAlert("warning", "sherpa-onnx runtime check passed; attach your hosted recognizer instance to decode PCM.");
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
    handleSegmentedBlob(blob);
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
    if (isPermissionDeniedError(err)) {
      showAlertWithPermissionAction(`Microphone permission failed: ${err.message || err.name}.`);
      openMicPermissionModal();
    } else {
      showAlert("warning", `Could not open mic (${err?.name || "error"}). Close other mic apps and retry.`);
    }
    return;
  }

  recState = "recording";
  setRecordingUI("recording");
  startThrottledMeter(mediaStream);
  startMediaSegment();
}

// --- One-by-One Queue & History ---
function populateEntryCard(item, step, total) {
  if (el.editId) el.editId.value = "";
  if (el.entryCardTitle) {
    el.entryCardTitle.textContent = total > 1 ? `Transaction Entry (${step} of ${total})` : "Transaction Entry";
  }
  if (el.fieldProduct) el.fieldProduct.value = item.product;
  if (el.fieldBill) el.fieldBill.value = item.bill;
  if (el.fieldReceived) el.fieldReceived.value = item.received;
  recalculateChangeAndValidate(false);
}

function enqueueEntriesOneByOne(entries) {
  entryQueue = entryQueue.concat(entries);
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

  if (item.received < item.bill) {
    showAlert("warning", `Entry ${step}: Amount received is less than bill amount (${item.product})`);
    queueTimer = setTimeout(processNextQueuedEntry, 350);
    return;
  }

  const tx = {
    id: `tx_${Date.now()}_${step}_${Math.random().toString(36).slice(2, 5)}`,
    date: getTodayISO(),
    time: formatTime12Hour(),
    product: item.product,
    bill: item.bill,
    received: item.received,
    change: Number((item.received - item.bill).toFixed(2))
  };
  transactions.unshift(tx);
  renderLedgerAndDashboard();
  showAlert("success", `Added (${step}): ${tx.product} | Bill: ₹${tx.bill} | Change: ₹${tx.change}`);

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

function recalculateChangeAndValidate(showErrors = true) {
  const bill = parseFloat(el.fieldBill?.value ?? "");
  const received = parseFloat(el.fieldReceived?.value ?? "");
  if (el.fieldChange) {
    if (!Number.isNaN(bill) && !Number.isNaN(received)) {
      const chg = Number((received - bill).toFixed(2));
      el.fieldChange.value = chg;
      el.fieldChange.classList.toggle("negative", chg < 0);
    } else {
      el.fieldChange.value = "";
      el.fieldChange.classList.remove("negative");
    }
  }
  if (!showErrors) { hideAlert(); return !Number.isNaN(bill) && !Number.isNaN(received) && received >= bill; }
  if (Number.isNaN(bill)) { showAlert("error", "Bill amount not found"); return false; }
  if (Number.isNaN(received)) { showAlert("error", "Received amount not found"); return false; }
  if (received < bill) { showAlert("warning", "Amount received is less than bill amount"); return false; }
  hideAlert();
  return true;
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
  entryQueue = []; queueTotalCount = 0; isProcessingQueue = false;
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
  return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function formatINR(n) {
  return "₹" + Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 });
}

function renderLedgerAndDashboard() {
  const dateVal = el.dateFilter?.value || "";
  const q = (el.searchInput?.value || "").trim().toLowerCase();
  const rows = transactions.filter((t) => (!dateVal || t.date === dateVal) && (!q || t.product.toLowerCase().includes(q)));

  const sales = rows.reduce((s, t) => s + Number(t.bill), 0);
  const recv = rows.reduce((s, t) => s + Number(t.received), 0);
  const chg = rows.reduce((s, t) => s + Number(t.change), 0);

  if (el.statCount) el.statCount.textContent = rows.length;
  if (el.statSales) el.statSales.textContent = formatINR(sales);
  if (el.statReceived) el.statReceived.textContent = formatINR(recv);
  if (el.statChange) el.statChange.textContent = formatINR(chg);
  if (el.runningTotalPill) el.runningTotalPill.textContent = `Running Total: ${formatINR(sales)}`;

  if (!el.txTbody) return;
  el.txTbody.innerHTML = "";
  el.emptyState?.classList.toggle("hidden", rows.length > 0);

  rows.forEach((tx) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escapeHTML(tx.date)}</td>
      <td>${escapeHTML(tx.time)}</td>
      <td><strong>${escapeHTML(tx.product)}</strong></td>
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
    Date: t.date, Time: t.time, Product: t.product, "Bill Amount": t.bill, "Received Amount": t.received, Change: t.change
  }));
  sheetRows.push({}, {
    Date: "TOTALS", Time: "", Product: `Total Transactions: ${rows.length}`,
    "Bill Amount": rows.reduce((s, t) => s + t.bill, 0),
    "Received Amount": rows.reduce((s, t) => s + t.received, 0),
    Change: rows.reduce((s, t) => s + t.change, 0)
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sheetRows), "Daily Cash Register");
  const [y, m, d] = target.split("-");
  XLSX.writeFile(wb, `MedicalShop_${d}-${m}-${y}.xlsx`);
}

function bindEvents() {
  upgradeEngineOptions();
  upgradeLangOptions();
  injectTestParserButton();
  createMicPermissionModal();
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
    else if (recState === "idle") startRecording();
  });

  el.reparseBtn?.addEventListener("click", () => {
    const entries = extractMultipleTransactions(el.transcriptInput?.value || "");
    if (entries.length) enqueueEntriesOneByOne(entries);
    else showAlert("warning", "No amount detected in transcript.");
  });

  [el.fieldBill, el.fieldReceived].forEach((inp) =>
    inp?.addEventListener("input", () => recalculateChangeAndValidate(true))
  );

  el.form?.addEventListener("submit", (e) => {
    e.preventDefault();
    const multi = extractMultipleTransactions(el.transcriptInput?.value || "");
    if (!el.editId?.value && multi.length > 1) { enqueueEntriesOneByOne(multi); return; }
    if (!recalculateChangeAndValidate(true)) return;
    const product = el.fieldProduct?.value.trim() || "General Medicine";
    const bill = parseFloat(el.fieldBill.value);
    const received = parseFloat(el.fieldReceived.value);
    const change = Number((received - bill).toFixed(2));
    const editId = el.editId?.value;
    if (editId) {
      const idx = transactions.findIndex((t) => t.id === editId);
      if (idx !== -1) transactions[idx] = { ...transactions[idx], product, bill, received, change };
    } else {
      transactions.unshift({ id: `tx_${Date.now()}`, date: getTodayISO(), time: formatTime12Hour(), product, bill, received, change });
    }
    clearEntryForm(false);
    renderLedgerAndDashboard();
  });

  el.clearFormBtn?.addEventListener("click", () => clearEntryForm(true));

  el.txTbody?.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const { action, id } = btn.dataset;
    if (action === "delete") {
      transactions = transactions.filter((t) => t.id !== id);
      renderLedgerAndDashboard();
    } else if (action === "edit") {
      const tx = transactions.find((t) => t.id === id);
      if (!tx) return;
      if (el.editId) el.editId.value = tx.id;
      if (el.fieldProduct) el.fieldProduct.value = tx.product;
      if (el.fieldBill) el.fieldBill.value = tx.bill;
      if (el.fieldReceived) el.fieldReceived.value = tx.received;
      recalculateChangeAndValidate(true);
    }
  });

  el.searchInput?.addEventListener("input", renderLedgerAndDashboard);
  el.dateFilter?.addEventListener("change", renderLedgerAndDashboard);
  el.todayBtn?.addEventListener("click", () => { if (el.dateFilter) el.dateFilter.value = getTodayISO(); renderLedgerAndDashboard(); });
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
    renderLedgerAndDashboard();
  });
}

startClock();
if (el.dateFilter) el.dateFilter.value = getTodayISO();
bindEvents();
renderLedgerAndDashboard();
