/**
 * MedVoice POS — Complete Voice Cash Register Script
 * - Zero localStorage (in-memory Transactional History + SheetJS .xlsx export)
 * - Free Whisper (Transformers.js) + Optional ElevenLabs STT (UI xi-api-key)
 * - Explicit Whisper language hint ("mr" in Mixed mode) + silence/hallucination filtering
 * - Voice-activity-aware segment rotation + force-stop state machine
 * - One-by-one Transaction Entry queue + Test Parser quick-check
 */

const ELEVENLABS_STT_URL = "https://api.elevenlabs.io/v1/speech-to-text";
const ELEVENLABS_STT_MODEL = "scribe_v1";
const WHISPER_MODEL_ID = "onnx-community/whisper-small";
const TRANSFORMERS_CDN = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3";

const NON_SPEECH_TAG_RE =
  /^\s*[\[(](?:speaking in foreign language|music|applause|laughter|silence|inaudible|noise|foreign)[\])]\s*$/i;

let transactions = [];
let entryQueue = [];
let queueTotalCount = 0;
let isProcessingQueue = false;

// State machine: "idle" | "recording" | "stopping"
let recState = "idle";
let mediaStream = null;
let mediaRecorder = null;
let recordedChunks = [];
let segmentTimer = null;
let rafId = null;
let monitorCtx = null;
let analyser = null;
let lastVoiceDetectedAt = 0;
let segmentHadVoice = false;
let whisperPipePromise = null;
let isTranscribing = false;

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
    const sample =
      "Crocin bill eighty received hundred, Dolo bill एकशेवीस दिले दोनशे, Paracetamol 50";
    if (el.transcriptInput) el.transcriptInput.value = sample;
    const entries = extractMultipleTransactions(sample);
    if (entries.length) {
      enqueueEntriesOneByOne(entries);
    } else {
      showAlert("warning", "Test Parser found no entries.");
    }
  });
  header.insertBefore(testBtn, el.reparseBtn);
}

function getEngine() {
  return (el.sttEngine && el.sttEngine.value) || "whisper";
}

function getApiKey() {
  return el.apiKeyInput ? el.apiKeyInput.value.trim() : "";
}

function updateEngineStatus() {
  if (!el.apiKeyStatus) return;
  if (getEngine() === "whisper") {
    el.apiKeyStatus.textContent = "Whisper Ready (Free)";
    el.apiKeyStatus.classList.add("ready");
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

// --- Multilingual Number & Amount Parser (Marathi + Hindi + English) ---
const EXACT_NUMBERS = {
  "सव्वाशे": 125, savvashe: 125,
  "दीडशे": 150, didshe: 150, deedshe: 150,
  "पावणेदोनशे": 175, "सव्वादोनशे": 225,
  "अडीचशे": 250, adichshe: 250,
  "पावणेतीनशे": 275, "सव्वातीनशे": 325,
  "साडेतीनशे": 350, "साडेचारशे": 450, "साडेपाचशे": 550,
  zero: 0, "शून्य": 0, shunya: 0,
  one: 1, "एक": 1, ek: 1,
  two: 2, "दोन": 2, "दो": 2, don: 2, do: 2,
  three: 3, "तीन": 3, teen: 3, tin: 3,
  four: 4, "चार": 4, char: 4,
  five: 5, "पाच": 5, "पांच": 5, "पाँच": 5, panch: 5,
  six: 6, "सहा": 6, "छह": 6, saha: 6,
  seven: 7, "सात": 7, sat: 7,
  eight: 8, "आठ": 8, ath: 8,
  nine: 9, "नऊ": 9, "नौ": 9, nau: 9,
  ten: 10, "दहा": 10, "दस": 10,
  eleven: 11, "अकरा": 11, "ग्यारह": 11,
  twelve: 12, "बारा": 12, "बारह": 12,
  thirteen: 13, "तेरा": 13, "तेरह": 13,
  fourteen: 14, "चौदा": 14, "चौदह": 14,
  fifteen: 15, "पंधरा": 15, "पंद्रह": 15,
  sixteen: 16, "सोळा": 16, "सोलह": 16,
  seventeen: 17, "सतरा": 17, "सत्रह": 17,
  eighteen: 18, "अठरा": 18, "अठारह": 18,
  nineteen: 19, "एकोणीस": 19, "उन्नीस": 19,
  twenty: 20, "वीस": 20, "बीस": 20, vis: 20, vees: 20,
  "एकवीस": 21, "बावीस": 22, "तेवीस": 23, "चोवीस": 24,
  "पंचवीस": 25, "पच्चीस": 25, panchavis: 25, pachis: 25,
  "सव्वीस": 26, "सत्तावीस": 27, "अठ्ठावीस": 28, "एकोणतीस": 29,
  thirty: 30, "तीस": 30, tis: 30,
  "एकतीस": 31, "बत्तीस": 32, "तेत्तीस": 33, "चौतीस": 34,
  "पस्तीस": 35, "पैंतीस": 35, "छत्तीस": 36, "सदतीस": 37, "अडतीस": 38, "एकोणचाळीस": 39,
  forty: 40, fourty: 40, "चाळीस": 40, "चालीस": 40, chalis: 40,
  "एक्केचाळीस": 41, "बेचाळीस": 42, "त्रेचाळीस": 43, "चव्वेचाळीस": 44,
  "पंचेचाळीस": 45, "पैंतालीस": 45, "सत्तेचाळीस": 47, "अठ्ठेचाळीस": 48, "एकोणपन्नास": 49,
  fifty: 50, "पन्नास": 50, "पचास": 50, pannas: 50, panchas: 50,
  "एक्कावन्न": 51, "बावन्न": 52, "त्रेपन्न": 53, "चोपन्न": 54, "पंचावन्न": 55,
  "छप्पन्न": 56, "सत्तावन्न": 57, "अठ्ठावन्न": 58, "एकोणसाठ": 59,
  sixty: 60, "साठ": 60, sath: 60,
  "एकसष्ट": 61, "बासष्ट": 62, "त्रेसष्ट": 63, "चौसष्ट": 64,
  "पासष्ट": 65, "सहासष्ट": 66, "सदुसष्ट": 67, "अडुसष्ट": 68, "एकोणसत्तर": 69,
  seventy: 70, "सत्तर": 70, sattar: 70,
  "एक्काहत्तर": 71, "बहात्तर": 72, "त्र्याहत्तर": 73,
  "पंच्याहत्तर": 75, "शहात्तर": 76, "सत्त्याहत्तर": 77, "अठ्ठ्याहत्तर": 78, "एकोणऐंशी": 79,
  eighty: 80, "ऐंशी": 80, "अस्सी": 80, ainshi: 80, assi: 80,
  "एक्याऐंशी": 81, "ब्याऐंशी": 82, "त्र्याऐंशी": 83, "पंच्याऐंशी": 85, "एकोणनव्वद": 89,
  ninety: 90, "नव्वद": 90, "नब्बे": 90, navvad: 90, nabbe: 90,
  "एक्याण्णव": 91, "ब्याण्णव": 92, "त्र्याण्णव": 93, "पंच्याण्णव": 95, "नव्याण्णव": 99
};

const FIXED_HUNDREDS = {
  "एकशे": 100, ekashe: 100,
  "दोनशे": 200, donashe: 200,
  "तीनशे": 300, tinshe: 300,
  "चारशे": 400, charshe: 400,
  "पाचशे": 500, "पाचसे": 500, "पाँचशे": 500, panchashe: 500,
  "सहाशे": 600, sahashe: 600,
  "सातशे": 700, satshe: 700,
  "आठशे": 800, athshes: 800,
  "नऊशे": 900, naushe: 900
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
    let total = 0,
      current = 0,
      consumed = 0,
      lastUnit = false;
    while (i + consumed < tokens.length) {
      const w = tokens[i + consumed];
      if (
        (w === "and" || w === "और" || w === "आणि") &&
        isNumberToken(tokens[i + consumed + 1] || "")
      ) {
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
        current =
          val >= 20 && val < 100 && lastUnit && current >= 1 && current <= 9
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
  if (!cleaned) return "General Medicine";
  return cleaned
    .split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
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
      const bill = bMatch ? parseFloat(bMatch[1]) : parseFloat(rMatch[1]);
      const received = rMatch ? parseFloat(rMatch[1]) : bill;
      entries.push({
        product: formatProductName(part.split(kwRe)[0] || ""),
        bill,
        received,
        change: Number((received - bill).toFixed(2))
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
        entries.push({
          product: formatProductName(label),
          bill: val,
          received: val,
          change: 0
        });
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
  const stripped = cleaned.replace(/\[[^\]]*\]|\([^)]*\)/g, " ").trim();
  return stripped.length === 0;
}

// --- Lazy Whisper Loader + ElevenLabs Transcription ---
async function getWhisperPipe() {
  if (!whisperPipePromise) {
    if (el.entryModeBadge) el.entryModeBadge.textContent = "Loading Whisper AI...";
    whisperPipePromise = (async () => {
      const mod = await import(TRANSFORMERS_CDN);
      return mod.pipeline("automatic-speech-recognition", WHISPER_MODEL_ID, {
        dtype: "q8"
      });
    })().catch((err) => {
      whisperPipePromise = null;
      throw err;
    });
  }
  return whisperPipePromise;
}

async function decodeToMono16k(audioBlob) {
  const arrayBuf = await audioBlob.arrayBuffer();
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(arrayBuf);
    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const offline = new OfflineCtx(
      1,
      Math.max(1, Math.ceil(decoded.duration * 16000)),
      16000
    );
    const src = offline.createBufferSource();
    src.buffer = decoded;
    src.connect(offline.destination);
    src.start();
    const rendered = await offline.startRendering();
    return rendered.getChannelData(0);
  } finally {
    try {
      await ctx.close();
    } catch (_) {}
  }
}

async function transcribeWithWhisper(audioBlob) {
  const pipe = await getWhisperPipe();
  const pcm16k = await decodeToMono16k(audioBlob);

  let peak = 0;
  for (let i = 0; i < pcm16k.length; i += 4) {
    const v = Math.abs(pcm16k[i]);
    if (v > peak) peak = v;
  }
  if (peak < 0.025) return "";

  const mode = el.voiceLang ? el.voiceLang.value : "auto";
  const lang = mode === "auto" ? "mr" : mode;
  const result = await pipe(pcm16k, {
    task: "transcribe",
    language: lang,
    condition_on_previous_text: false
  });
  if (el.entryModeBadge) el.entryModeBadge.textContent = "One-by-One Queue Ready";
  return String((result && result.text) || "").trim();
}

async function transcribeWithElevenLabs(audioBlob) {
  const apiKey = getApiKey();
  if (!apiKey) {
    showAlert("error", "Enter your ElevenLabs API key above or switch to Free Whisper.");
    return "";
  }
  const formData = new FormData();
  const ext = audioBlob.type.includes("mp4") ? "mp4" : "webm";
  formData.append("file", audioBlob, `recording.${ext}`);
  formData.append("model_id", ELEVENLABS_STT_MODEL);
  const mode = el.voiceLang ? el.voiceLang.value : "auto";
  if (mode !== "auto") formData.append("language_code", mode);

  const res = await fetch(ELEVENLABS_STT_URL, {
    method: "POST",
    headers: { "xi-api-key": apiKey },
    body: formData
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.detail?.message || data?.message || `HTTP ${res.status}`);
  }
  return String(data?.text || "").trim();
}

async function handleRecordedBlob(blob) {
  if (!blob || blob.size < 1200 || isTranscribing) return;
  isTranscribing = true;
  try {
    const rawText =
      getEngine() === "elevenlabs"
        ? await transcribeWithElevenLabs(blob)
        : await transcribeWithWhisper(blob);
    if (!rawText || isHallucinatedTag(rawText)) return;

    const text = rawText
      .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) return;

    if (el.transcriptInput) el.transcriptInput.value = text;
    const entries = extractMultipleTransactions(text);
    if (entries.length) {
      enqueueEntriesOneByOne(entries);
    } else {
      showAlert("warning", `Heard: "${text}" — no amount detected.`);
    }
  } catch (err) {
    if (el.entryModeBadge) el.entryModeBadge.textContent = "STT Fallback Ready";
    showAlert(
      "error",
      `Transcription error: ${err.message}. You can also paste/type text and click Add Entries One-by-One.`
    );
  } finally {
    isTranscribing = false;
  }
}

// --- Deterministic Recording Controls (Voice-Activity-Aware Rotation) ---
function setRecordingUI(state) {
  if (!el.micBtn) return;
  const active = state === "recording";
  el.micBtn.classList.toggle("recording", active);
  el.micBtn.disabled = state === "stopping";
  if (!el.micLabel) return;
  if (state === "recording") el.micLabel.textContent = "Stop Recording (Live)";
  else if (state === "stopping") el.micLabel.textContent = "Stopping...";
  else el.micLabel.textContent = "Start Recording";
}

function startLevelMeter(stream) {
  stopLevelMeter();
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

    const updateMeter = () => {
      if (recState !== "recording" || !analyser) return;
      analyser.getByteFrequencyData(buf);
      const avg = Math.round(buf.reduce((a, b) => a + b, 0) / buf.length);
      const now = Date.now();
      if (avg > 10) {
        lastVoiceDetectedAt = now;
        segmentHadVoice = true;
      }
      if (el.micHint) {
        el.micHint.textContent = `Recording live — mic input level: ${avg}%. Tap Stop Recording when finished.`;
      }
      // Rotate after a natural pause only once speech occurred in this segment
      if (
        segmentHadVoice &&
        now - lastVoiceDetectedAt > 1800 &&
        mediaRecorder &&
        mediaRecorder.state === "recording"
      ) {
        clearTimeout(segmentTimer);
        try {
          mediaRecorder.stop();
        } catch (_) {}
      }
      rafId = requestAnimationFrame(updateMeter);
    };
    rafId = requestAnimationFrame(updateMeter);
  } catch (_) {}
}

function stopLevelMeter() {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  analyser = null;
  if (monitorCtx) {
    const ctxToClose = monitorCtx;
    monitorCtx = null;
    ctxToClose.close().catch(() => {});
  }
}

function forceStopRecording() {
  recState = "stopping";
  setRecordingUI("stopping");
  clearTimeout(segmentTimer);
  segmentTimer = null;
  stopLevelMeter();

  const recorder = mediaRecorder;
  mediaRecorder = null;
  const hadVoice = segmentHadVoice;

  const finishCleanup = () => {
    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch (_) {}
      });
      mediaStream = null;
    }
    recordedChunks = [];
    segmentHadVoice = false;
    recState = "idle";
    setRecordingUI("idle");
    if (el.micHint) {
      el.micHint.textContent = "Recording stopped. Tap Start Recording to record again.";
    }
  };

  if (recorder && recorder.state !== "inactive") {
    recorder.onstop = () => {
      const blob = new Blob(recordedChunks, {
        type: recorder.mimeType || "audio/webm"
      });
      finishCleanup();
      if (hadVoice && blob.size >= 1200) handleRecordedBlob(blob);
    };
    try {
      recorder.stop();
    } catch (_) {
      finishCleanup();
    }
    setTimeout(() => {
      if (recState === "stopping") finishCleanup();
    }, 800);
  } else {
    finishCleanup();
  }
}

function startRecordingSegment() {
  if (recState !== "recording" || !mediaStream) return;
  recordedChunks = [];
  segmentHadVoice = false;
  lastVoiceDetectedAt = Date.now();

  let recorder;
  try {
    const mime = MediaRecorder.isTypeSupported?.("audio/webm;codecs=opus")
      ? "audio/webm;codecs=opus"
      : MediaRecorder.isTypeSupported?.("audio/mp4")
      ? "audio/mp4"
      : "";
    recorder = mime
      ? new MediaRecorder(mediaStream, { mimeType: mime })
      : new MediaRecorder(mediaStream);
  } catch (err) {
    forceStopRecording();
    showAlert("error", `MediaRecorder failed: ${err.message}`);
    return;
  }

  mediaRecorder = recorder;

  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) recordedChunks.push(e.data);
  };

  recorder.onstop = () => {
    const blob = new Blob(recordedChunks, {
      type: recorder.mimeType || "audio/webm"
    });
    const hadVoice = segmentHadVoice;
    recordedChunks = [];
    if (hadVoice && blob.size >= 1200) handleRecordedBlob(blob);

    if (recState === "recording" && mediaStream) {
      startRecordingSegment();
    } else if (recState === "stopping") {
      forceStopRecording();
    }
  };

  recorder.start(500);
  clearTimeout(segmentTimer);
  segmentTimer = setTimeout(() => {
    if (recState === "recording" && mediaRecorder && mediaRecorder.state === "recording") {
      try {
        mediaRecorder.stop();
      } catch (_) {}
    }
  }, 8000);
}

async function startRecording() {
  if (recState !== "idle") return;
  if (getEngine() === "elevenlabs" && !getApiKey()) {
    showAlert("error", "Enter your ElevenLabs API key above or switch to Free Whisper.");
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    showAlert(
      "error",
      "This browser does not support microphone MediaRecorder over this connection."
    );
    return;
  }

  hideAlert();
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true }
    });
  } catch (err) {
    recState = "idle";
    setRecordingUI("idle");
    showAlert("error", `Microphone permission failed: ${err.message || err.name}`);
    return;
  }

  recState = "recording";
  setRecordingUI("recording");
  startLevelMeter(mediaStream);
  startRecordingSegment();

  if (getEngine() === "whisper") {
    getWhisperPipe().catch((err) => {
      if (el.entryModeBadge) el.entryModeBadge.textContent = "Whisper Unavailable";
      showAlert(
        "warning",
        `Whisper model load warning: ${err.message}. You can paste text or use ElevenLabs.`
      );
    });
  }
}

// --- One-by-One Queue & History ---
function populateEntryCard(item, step, total) {
  if (el.editId) el.editId.value = "";
  if (el.entryCardTitle) {
    el.entryCardTitle.textContent =
      total > 1 ? `Transaction Entry (${step} of ${total})` : "Transaction Entry";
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
    showAlert(
      "warning",
      `Entry ${step}: Amount received is less than bill amount (${item.product})`
    );
    setTimeout(processNextQueuedEntry, 900);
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
  showAlert(
    "success",
    `Added to History (${step}): ${tx.product} | Bill: ₹${tx.bill} | Change: ₹${tx.change}`
  );

  setTimeout(() => {
    if (entryQueue.length) processNextQueuedEntry();
    else {
      isProcessingQueue = false;
      queueTotalCount = 0;
      if (!el.editId?.value) clearEntryForm(false);
    }
  }, 900);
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
  if (!showErrors) {
    hideAlert();
    return !Number.isNaN(bill) && !Number.isNaN(received) && received >= bill;
  }
  if (Number.isNaN(bill)) {
    showAlert("error", "Bill amount not found");
    return false;
  }
  if (Number.isNaN(received)) {
    showAlert("error", "Received amount not found");
    return false;
  }
  if (received < bill) {
    showAlert("warning", "Amount received is less than bill amount");
    return false;
  }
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
  entryQueue = [];
  queueTotalCount = 0;
  isProcessingQueue = false;
  if (el.editId) el.editId.value = "";
  if (el.entryCardTitle) el.entryCardTitle.textContent = "Transaction Entry";
  if (el.fieldProduct) el.fieldProduct.value = "";
  if (el.fieldBill) el.fieldBill.value = "";
  if (el.fieldReceived) el.fieldReceived.value = "";
  if (el.fieldChange) {
    el.fieldChange.value = "";
    el.fieldChange.classList.remove("negative");
  }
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
  return "₹" + Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 });
}

function renderLedgerAndDashboard() {
  const dateVal = el.dateFilter?.value || "";
  const q = (el.searchInput?.value || "").trim().toLowerCase();
  const rows = transactions.filter(
    (t) => (!dateVal || t.date === dateVal) && (!q || t.product.toLowerCase().includes(q))
  );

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
  if (typeof XLSX === "undefined") {
    showAlert("error", "SheetJS not loaded.");
    return;
  }
  const target = el.dateFilter?.value || getTodayISO();
  const rows = transactions.filter((t) => t.date === target);
  if (!rows.length) {
    showAlert("warning", `No transactions for ${target}.`);
    return;
  }
  const sheetRows = rows.map((t) => ({
    Date: t.date,
    Time: t.time,
    Product: t.product,
    "Bill Amount": t.bill,
    "Received Amount": t.received,
    Change: t.change
  }));
  sheetRows.push(
    {},
    {
      Date: "TOTALS",
      Time: "",
      Product: `Total Transactions: ${rows.length}`,
      "Bill Amount": rows.reduce((s, t) => s + t.bill, 0),
      "Received Amount": rows.reduce((s, t) => s + t.received, 0),
      Change: rows.reduce((s, t) => s + t.change, 0)
    }
  );
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sheetRows), "Daily Cash Register");
  const [y, m, d] = target.split("-");
  XLSX.writeFile(wb, `MedicalShop_${d}-${m}-${y}.xlsx`);
}

function bindEvents() {
  injectTestParserButton();
  el.sttEngine?.addEventListener("change", updateEngineStatus);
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
    if (!el.editId?.value && multi.length > 1) {
      enqueueEntriesOneByOne(multi);
      return;
    }
    if (!recalculateChangeAndValidate(true)) return;
    const product = el.fieldProduct?.value.trim() || "General Medicine";
    const bill = parseFloat(el.fieldBill.value);
    const received = parseFloat(el.fieldReceived.value);
    const change = Number((received - bill).toFixed(2));
    const editId = el.editId?.value;
    if (editId) {
      const idx = transactions.findIndex((t) => t.id === editId);
      if (idx !== -1) {
        transactions[idx] = { ...transactions[idx], product, bill, received, change };
      }
    } else {
      transactions.unshift({
        id: `tx_${Date.now()}`,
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
    renderLedgerAndDashboard();
  });
}

startClock();
if (el.dateFilter) el.dateFilter.value = getTodayISO();
updateEngineStatus();
bindEvents();
renderLedgerAndDashboard();
