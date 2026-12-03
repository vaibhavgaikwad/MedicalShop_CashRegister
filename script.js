/**
 * MedVoice POS — Universal Mobile Browser Cash Register
 * - Zero localStorage (100% Google Drive Sheet cloud storage via Apps Script)
 * - Auto-detects English, Hinglish, Hindi, and Marathi
 * - Continuous silence-proof recording until user taps Stop
 * - SheetJS (.xlsx) daily export
 */

(function () {
  "use strict";

  // =========================================================================
  // 1. CONFIGURATION (OPTIONAL: PASTE YOUR APPS SCRIPT URL INSIDE QUOTES)
  // =========================================================================
  const DEFAULT_APPS_SCRIPT_URL = "https://script.google.com/macros/s/AKfycbyP7Bqa77l4kRZPr34JDgUVRX25mwDW67pSTG3CVt_CP4p1N5UKr8bFxOImh7cRIdED/exec";

  // In-memory state only (NO localStorage used anywhere)
  let appsScriptUrl = getInitialScriptUrl();
  let transactions = [];
  let isRecording = false;
  let userRequestedStop = false;
  let recognition = null;
  let restartTimer = null;
  let activeSpeechLocale = "en-IN";
  let isAutoSaving = false;
  let lastAutoSavedSignature = "";
  let lastAutoSavedTime = 0;

  function getInitialScriptUrl() {
    try {
      const params = new URLSearchParams(window.location.search);
      return params.get("api") || DEFAULT_APPS_SCRIPT_URL;
    } catch (_) {
      return DEFAULT_APPS_SCRIPT_URL;
    }
  }

  // =========================================================================
  // 2. DOM REFERENCES
  // =========================================================================
  const el = {
    currentDate: document.getElementById("current-date"),
    currentTime: document.getElementById("current-time"),
    sheetConfigBtn: document.getElementById("sheet-config-btn"),
    cloudDot: document.getElementById("cloud-dot"),
    cloudStatus: document.getElementById("cloud-status"),
    refreshBtn: document.getElementById("refresh-btn"),
    themeToggle: document.getElementById("theme-toggle"),

    detectedLangBadge: document.getElementById("detected-lang-badge"),
    micBtn: document.getElementById("mic-btn"),
    micLabel: document.getElementById("mic-label"),
    micHint: document.getElementById("mic-hint"),
    transcriptInput: document.getElementById("transcript-input"),
    reparseBtn: document.getElementById("reparse-btn"),
    alertBanner: document.getElementById("alert-banner"),

    entryCardTitle: document.getElementById("entry-card-title"),
    syncIndicator: document.getElementById("sync-indicator"),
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
    confirmClearBtn: document.getElementById("confirm-clear-btn"),

    sheetModal: document.getElementById("sheet-modal"),
    scriptUrlInput: document.getElementById("script-url-input"),
    bookmarkTip: document.getElementById("bookmark-tip"),
    closeSheetModal: document.getElementById("close-sheet-modal"),
    connectSheetBtn: document.getElementById("connect-sheet-btn")
  };

  // =========================================================================
  // 3. DATE & CLOCK
  // =========================================================================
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
    function tick() {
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
    }
    tick();
    setInterval(tick, 1000);
  }

  // =========================================================================
  // 4. AUTOMATIC LANGUAGE DETECTION (ENGLISH / HINGLISH / HINDI / MARATHI)
  // =========================================================================
  const MARATHI_MARKERS = [
    "झाले", "दिले", "दिला", "ग्राहकाने", "दोन", "सहा", "नऊ", "दहा",
    "अकरा", "बारा", "चौदा", "पंधरा", "सोळा", "सतरा", "अठरा",
    "पन्नास", "चाळीस", "नव्वद", "घेतले", "रुपये"
  ];

  const HINDI_MARKERS = [
    "हुआ", "हुए", "दिया", "दिये", "दिए", "ग्राहक", "पचास", "चालीस",
    "नब्बे", "ग्यारह", "बारह", "चौदह", "पंद्रह", "सोलह", "सत्रह", "अठारह",
    "आपने", "लिया", "कीमत"
  ];

  const HINGLISH_MARKERS = [
    "hua", "hue", "diya", "diye", "apne", "liya", "customer", "rupees", "rs"
  ];

  function detectSpokenLanguage(text) {
    const trimmed = (text || "").trim();
    if (!trimmed) {
      return { label: "Auto-Detect: Ready", locale: "en-IN" };
    }

    const hasDevanagari = /[\u0900-\u097F]/.test(trimmed);
    const lower = trimmed.toLowerCase();

    if (hasDevanagari) {
      let mrScore = 0;
      let hiScore = 0;
      MARATHI_MARKERS.forEach((w) => {
        if (trimmed.includes(w)) mrScore++;
      });
      HINDI_MARKERS.forEach((w) => {
        if (trimmed.includes(w)) hiScore++;
      });

      if (mrScore > hiScore) {
        return { label: "Auto-Detected: मराठी (Marathi)", locale: "mr-IN" };
      }
      if (hiScore > mrScore) {
        return { label: "Auto-Detected: हिन्दी (Hindi)", locale: "hi-IN" };
      }
      return { label: "Auto-Detected: हिन्दी / मराठी", locale: "hi-IN" };
    }

    const hasHinglish = HINGLISH_MARKERS.some((w) =>
      new RegExp(`\\b${w}\\b`, "i").test(lower)
    );
    if (hasHinglish) {
      return { label: "Auto-Detected: Hinglish / English", locale: "en-IN" };
    }

    return { label: "Auto-Detected: English", locale: "en-IN" };
  }

  function updateDetectedLanguageBadge(text) {
    const info = detectSpokenLanguage(text);
    if (el.detectedLangBadge) {
      el.detectedLangBadge.textContent = info.label;
    }
    activeSpeechLocale = info.locale;
  }

  // =========================================================================
  // 5. MULTILINGUAL NUMBER PARSER (ENGLISH + HINDI + MARATHI)
  // =========================================================================
  const UNITS = {
    zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5,
    six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
    sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
    "शून्य": 0, shunya: 0,
    "एक": 1, ek: 1,
    "दो": 2, "दोन": 2, do: 2, don: 2,
    "तीन": 3, teen: 3,
    "चार": 4, char: 4, chaar: 4,
    "पांच": 5, "पाँच": 5, panch: 5, paanch: 5,
    "छह": 6, "सहा": 6, chhah: 6, che: 6, saha: 6,
    "सात": 7, saat: 7, sat: 7,
    "आठ": 8, aath: 8, ath: 8,
    "नौ": 9, "नऊ": 9, nau: 9,
    "दस": 10, "दहा": 10, das: 10, daha: 10,
    "ग्यारह": 11, "अकरा": 11, gyarah: 11, akra: 11,
    "बारह": 12, "बारा": 12, barah: 12, bara: 12,
    "तेरह": 13, "तेरा": 13, terah: 13, tera: 13,
    "चौदह": 14, "चौदा": 14, chaudah: 14, chauda: 14,
    "पंद्रह": 15, "पंधरा": 15, pandrah: 15, pandhra: 15,
    "सोलह": 16, "सोळा": 16, solah: 16, sola: 16,
    "सत्रह": 17, "सतरा": 17, satrah: 17, satra: 17,
    "अठारह": 18, "अठरा": 18, atharah: 18, athra: 18,
    "उन्नीस": 19, "एकोणीस": 19, unnis: 19, ekonis: 19
  };

  const TENS = {
    twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50,
    sixty: 60, seventy: 70, eighty: 80, ninety: 90,
    "बीस": 20, "वीस": 20, bees: 20, vees: 20,
    "पच्चीस": 25, "पंचवीस": 25, pachis: 25,
    "तीस": 30, tees: 30,
    "पैंतीस": 35, "पस्तीस": 35, paintis: 35, pastis: 35,
    "चालीस": 40, "चाळीस": 40, chalis: 40,
    "पैंतालीस": 45, "पंचेचाळीस": 45, paintalis: 45,
    "पचास": 50, "पन्नास": 50, pachas: 50, pannas: 50,
    "साठ": 60, saath: 60, sath: 60,
    "सत्तर": 70, sattar: 70,
    "अस्सी": 80, "ऐंशी": 80, assi: 80, ainshi: 80,
    "नब्बे": 90, "नव्वद": 90, nabbe: 90, navvad: 90
  };

  const SCALES = {
    hundred: 100, "सौ": 100, "शे": 100, sau: 100, she: 100,
    thousand: 1000, "हजार": 1000, hajar: 1000, hazaar: 1000
  };

  function normalizeDevanagariDigits(str) {
    const devDigits = "०१२३४५६७८९";
    return str.replace(/[०-९]/g, (d) => String(devDigits.indexOf(d)));
  }

  function parseSingleNumberWord(word) {
    if (Object.prototype.hasOwnProperty.call(UNITS, word)) return UNITS[word];
    if (Object.prototype.hasOwnProperty.call(TENS, word)) return TENS[word];
    if (Object.prototype.hasOwnProperty.call(SCALES, word)) return SCALES[word];
    return null;
  }

  function normalizeSpokenNumbers(text) {
    const cleaned = normalizeDevanagariDigits(text.toLowerCase()).replace(/[,।!?]+/g, " ");
    const tokens = cleaned.split(/\s+/).filter(Boolean);
    const output = [];
    let i = 0;

    while (i < tokens.length) {
      if (parseSingleNumberWord(tokens[i]) === null) {
        output.push(tokens[i]);
        i++;
        continue;
      }

      let total = 0;
      let current = 0;
      let consumed = 0;
      let lastWasUnitBelowTen = false;

      while (i + consumed < tokens.length) {
        const w = tokens[i + consumed];
        if (w === "and" || w === "और" || w === "आणि") {
          if (
            i + consumed + 1 < tokens.length &&
            parseSingleNumberWord(tokens[i + consumed + 1]) !== null
          ) {
            consumed++;
            continue;
          }
          break;
        }

        const val = parseSingleNumberWord(w);
        if (val === null) break;

        if (val === 100) {
          current = (current === 0 ? 1 : current) * 100;
          lastWasUnitBelowTen = false;
        } else if (val === 1000) {
          total += (current === 0 ? 1 : current) * 1000;
          current = 0;
          lastWasUnitBelowTen = false;
        } else if (val >= 20 && val < 100) {
          if (lastWasUnitBelowTen && current >= 1 && current <= 9) {
            current = current * 100 + val;
          } else {
            current += val;
          }
          lastWasUnitBelowTen = false;
        } else {
          current += val;
          lastWasUnitBelowTen = val >= 1 && val <= 9;
        }
        consumed++;
      }

      output.push(String(total + current));
      i += consumed;
    }

    return output.join(" ");
  }

  // =========================================================================
  // 6. SMART SPEECH EXTRACTION ENGINE
  // =========================================================================
  const BILL_KEYWORDS = [
    "bill", "amount", "total", "hua", "hue", "price", "cost",
    "बिल", "अमाउंट", "टोटल", "हुआ", "हुए", "कीमत", "झाले", "रुपये"
  ];

  const RECEIVED_KEYWORDS = [
    "customer gave", "customer paid", "customer ne diye", "customer ne diya",
    "received", "paid", "gave", "diya", "diye", "payment", "cash",
    "रिसीव्ड", "दिया", "दिये", "दिए", "दिले", "पेमेंट", "कैश"
  ];

  function parseVoiceTransaction(rawText) {
    const normalized = normalizeSpokenNumbers(rawText);

    const billPattern = new RegExp(
      `(?:${BILL_KEYWORDS.join("|")})\\s*(?:is|of|rs|rupees|₹|:|-|का|के|चे)?\\s*(\\d+(?:\\.\\d+)?)`,
      "i"
    );

    const receivedPattern = new RegExp(
      `(?:${RECEIVED_KEYWORDS.join("|")})\\s*(?:is|of|rs|rupees|₹|:|-|ने)?\\s*(\\d+(?:\\.\\d+)?)`,
      "i"
    );

    const billMatch = normalized.match(billPattern);
    const receivedMatch = normalized.match(receivedPattern);

    let bill = billMatch ? parseFloat(billMatch[1]) : null;
    let received = receivedMatch ? parseFloat(receivedMatch[1]) : null;

    if (bill === null || received === null) {
      const strippedDosage = normalized.replace(
        /\b([a-z\u0900-\u097F]+)\s+(250|500|650|1000)\b/gi,
        "$1_DOSAGE_$2"
      );
      const nums = [...strippedDosage.matchAll(/\b(\d+(?:\.\d+)?)\b/g)].map((m) =>
        parseFloat(m[1])
      );
      if (bill === null && nums.length >= 1) bill = nums[0];
      if (received === null && nums.length >= 2) received = nums[1];
    }

    const allKeywords = [...BILL_KEYWORDS, ...RECEIVED_KEYWORDS]
      .sort((a, b) => b.length - a.length)
      .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

    const splitRegex = new RegExp(`\\b(?:${allKeywords.join("|")})\\b`, "i");
    let productSegment = normalized.split(splitRegex)[0] || "";

    productSegment = productSegment
      .replace(
        /^(?:apne liya|aapne liya|customer took|medicine|item|product|दवा|गोली|आपने लिया|ग्राहकाने घेतले)\s+/i,
        ""
      )
      .replace(/[,\-]+$/g, "")
      .trim();

    const product = productSegment
      ? productSegment
          .split(/\s+/)
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(" ")
      : "";

    return { product, bill, received };
  }

  // =========================================================================
  // 7. VOICE RECORDING ENGINE (CONTINUOUS + SILENCE-PROOF + AUTO-SAVE)
  // =========================================================================
  function setRecordingUI(active) {
    if (!el.micBtn) return;
    if (active) {
      el.micBtn.classList.add("recording");
      if (el.micLabel) {
        el.micLabel.textContent = "🛑 Stop Recording (Listening...)";
      }
      if (el.micHint) {
        el.micHint.innerHTML =
          "Mic is ACTIVE — speak naturally in English, Hindi, or Marathi. Tap <strong>Stop Recording</strong> when done.";
      }
    } else {
      el.micBtn.classList.remove("recording");
      if (el.micLabel) {
        el.micLabel.textContent = "🎤 Start Recording";
      }
      if (el.micHint) {
        el.micHint.innerHTML =
          'Speak in any language: <em>"Paracetamol 500, bill one hundred forty five, customer gave two hundred"</em>';
      }
    }
  }

  function createRecognitionInstance() {
    const SpeechRecognition =
      window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) return null;

    const rec = new SpeechRecognition();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.lang = activeSpeechLocale || "en-IN";

    rec.onstart = () => {
      isRecording = true;
      setRecordingUI(true);
    };

    rec.onresult = (event) => {
      let interim = "";
      let finalChunk = "";

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const piece = event.results[i][0].transcript;
        if (event.results[i].isFinal) {
          finalChunk += piece;
        } else {
          interim += piece;
        }
      }

      if (interim && el.transcriptInput) {
        el.transcriptInput.value = interim;
        applyParsedSpeechToForm(interim, false);
      }

      if (finalChunk.trim()) {
        const cleanSpeech = finalChunk.trim();
        if (el.transcriptInput) el.transcriptInput.value = cleanSpeech;
        applyParsedSpeechToForm(cleanSpeech, true);
      }
    };

    rec.onerror = (event) => {
      if (
        event.error === "no-speech" ||
        event.error === "aborted" ||
        event.error === "network"
      ) {
        return;
      }

      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        userRequestedStop = true;
        isRecording = false;
        setRecordingUI(false);
        showAlert(
          "error",
          "Microphone permission blocked. Allow mic access in browser settings or use your phone keyboard mic."
        );
      }
    };

    rec.onend = () => {
      if (!userRequestedStop) {
        clearTimeout(restartTimer);
        restartTimer = setTimeout(() => {
          if (userRequestedStop) return;
          try {
            recognition = createRecognitionInstance();
            if (recognition) recognition.start();
          } catch (_) {
            setTimeout(() => {
              if (!userRequestedStop) {
                try {
                  recognition = createRecognitionInstance();
                  if (recognition) recognition.start();
                } catch (__) {}
              }
            }, 500);
          }
        }, 250);
      } else {
        isRecording = false;
        setRecordingUI(false);
      }
    };

    return rec;
  }

  function initSpeechRecognition() {
    if (!el.micBtn) return;

    const SpeechRecognition =
      window.SpeechRecognition || window.webkitSpeechRecognition;

    el.micBtn.addEventListener("click", () => {
      if (!SpeechRecognition) {
        if (el.transcriptInput) el.transcriptInput.focus();
        showAlert(
          "warning",
          "Browser Speech API is unavailable on this browser. Tap the text box and use your phone keyboard mic."
        );
        return;
      }

      if (!userRequestedStop && isRecording) {
        userRequestedStop = true;
        clearTimeout(restartTimer);
        isRecording = false;
        setRecordingUI(false);
        try {
          if (recognition) recognition.stop();
        } catch (_) {}
      } else {
        userRequestedStop = false;
        activeSpeechLocale = "en-IN";
        hideAlert();
        try {
          if (recognition) {
            try {
              recognition.abort();
            } catch (_) {}
          }
          recognition = createRecognitionInstance();
          setRecordingUI(true);
          isRecording = true;
          if (recognition) recognition.start();
        } catch (err) {
          isRecording = false;
          setRecordingUI(false);
          showAlert(
            "error",
            `Could not start recording (${err.message || err.name}). Ensure HTTPS and allow microphone access.`
          );
        }
      }
    });
  }

  async function applyParsedSpeechToForm(text, autoSave = false) {
    updateDetectedLanguageBadge(text);
    const parsed = parseVoiceTransaction(text);

    if (parsed.product && el.fieldProduct) el.fieldProduct.value = parsed.product;
    if (el.fieldBill) el.fieldBill.value = parsed.bill !== null ? parsed.bill : "";
    if (el.fieldReceived) el.fieldReceived.value = parsed.received !== null ? parsed.received : "";

    const isValid = recalculateChangeAndValidate();

    if (autoSave && isValid && !isAutoSaving) {
      const product = (el.fieldProduct && el.fieldProduct.value.trim()) || "General Medicine";
      const bill = parseFloat(el.fieldBill.value);
      const received = parseFloat(el.fieldReceived.value);
      const change = Number((received - bill).toFixed(2));

      const signature = `${product.toLowerCase()}|${bill}|${received}`;
      const nowMs = Date.now();
      if (signature === lastAutoSavedSignature && nowMs - lastAutoSavedTime < 4000) {
        return;
      }

      isAutoSaving = true;
      lastAutoSavedSignature = signature;
      lastAutoSavedTime = nowMs;

      const newTx = {
        id: "tx_" + nowMs + "_" + Math.random().toString(36).slice(2, 6),
        date: getTodayISO(),
        time: formatTime12Hour(),
        product,
        bill,
        received,
        change
      };

      const ok = await sendSheetMutation({ action: "add", transaction: newTx });
      isAutoSaving = false;

      if (ok) {
        transactions.unshift(newTx);
        renderLedgerAndDashboard();
        showAlert(
          "success",
          `Auto-Saved to Sheet: ${product} | Bill: ₹${bill} | Recv: ₹${received} | Change: ₹${change}`
        );

        setTimeout(() => {
          if (!el.editId || !el.editId.value) {
            clearEntryForm(false);
          }
        }, 1200);
      }
    }
  }

  // =========================================================================
  // 8. VALIDATION & CHANGE CALCULATION
  // =========================================================================
  function recalculateChangeAndValidate() {
    const billRaw = el.fieldBill ? el.fieldBill.value.trim() : "";
    const receivedRaw = el.fieldReceived ? el.fieldReceived.value.trim() : "";

    const bill = billRaw === "" ? NaN : parseFloat(billRaw);
    const received = receivedRaw === "" ? NaN : parseFloat(receivedRaw);

    if (el.fieldChange) {
      if (!Number.isNaN(bill) && !Number.isNaN(received)) {
        const change = Number((received - bill).toFixed(2));
        el.fieldChange.value = change;
        el.fieldChange.classList.toggle("negative", change < 0);
      } else {
        el.fieldChange.value = "";
        el.fieldChange.classList.remove("negative");
      }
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

  function showAlert(type, message) {
    if (!el.alertBanner) return;
    el.alertBanner.className = `alert ${type}`;
    el.alertBanner.textContent = message;
  }

  function hideAlert() {
    if (!el.alertBanner) return;
    el.alertBanner.className = "alert hidden";
    el.alertBanner.textContent = "";
  }

  // =========================================================================
  // 9. GOOGLE DRIVE SHEET CLOUD API (ZERO LOCALSTORAGE)
  // =========================================================================
  function updateConnectionUI(connected, labelText) {
    if (el.cloudDot) {
      el.cloudDot.className = `status-dot ${connected ? "online" : "offline"}`;
    }
    if (el.cloudStatus) {
      el.cloudStatus.textContent = labelText;
    }
  }

  async function fetchSheetTransactions() {
    if (!appsScriptUrl) {
      updateConnectionUI(false, "Connect Drive Sheet");
      if (el.emptyState) {
        el.emptyState.textContent =
          "Tap 'Connect Drive Sheet' at the top to link your Google Sheet.";
      }
      renderLedgerAndDashboard();
      return;
    }

    updateConnectionUI(true, "Syncing...");
    if (el.syncIndicator) {
      el.syncIndicator.textContent = "Loading from Google Sheet...";
    }

    try {
      const res = await fetch(appsScriptUrl, { method: "GET" });
      const data = await res.json();

      if (data.status === "ok" && Array.isArray(data.transactions)) {
        transactions = data.transactions;
        updateConnectionUI(true, "Drive Sheet Connected");
        if (el.syncIndicator) {
          el.syncIndicator.textContent = "Auto-Syncing to Google Drive";
        }
        if (el.emptyState) {
          el.emptyState.textContent = "No transactions recorded for this date/filter.";
        }
        renderLedgerAndDashboard();
      } else {
        throw new Error(data.message || "Unexpected response from Google Sheet");
      }
    } catch (err) {
      console.error(err);
      updateConnectionUI(false, "Sheet Sync Error");
      if (el.syncIndicator) {
        el.syncIndicator.textContent = "Connection Failed";
      }
      showAlert(
        "error",
        "Could not load Google Sheet. Verify your Apps Script Web App URL & 'Anyone' access."
      );
    }
  }

  async function sendSheetMutation(payload) {
    if (!appsScriptUrl) {
      showAlert("error", "Please connect your Google Drive Sheet URL first.");
      if (el.sheetModal) el.sheetModal.classList.remove("hidden");
      return false;
    }

    if (el.syncIndicator) {
      el.syncIndicator.textContent = "Saving to Google Drive...";
    }

    try {
      const res = await fetch(appsScriptUrl, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(payload)
      });
      const result = await res.json();
      if (result.status !== "ok") {
        throw new Error(result.message || "Google Sheet write failed");
      }
      if (el.syncIndicator) {
        el.syncIndicator.textContent = "Saved to Google Drive";
      }
      return true;
    } catch (err) {
      console.error(err);
      if (el.syncIndicator) {
        el.syncIndicator.textContent = "Save Error";
      }
      showAlert("error", "Failed to save to Google Drive Sheet. Check internet connection.");
      return false;
    }
  }

  // =========================================================================
  // 10. MANUAL FORM SUBMIT, EDIT, DELETE & RENDERING
  // =========================================================================
  async function handleFormSubmit(e) {
    e.preventDefault();
    if (!recalculateChangeAndValidate()) return;

    const product = (el.fieldProduct && el.fieldProduct.value.trim()) || "General Medicine";
    const bill = parseFloat(el.fieldBill.value);
    const received = parseFloat(el.fieldReceived.value);
    const change = Number((received - bill).toFixed(2));
    const editingId = el.editId ? el.editId.value : "";

    if (el.saveBtn) {
      el.saveBtn.disabled = true;
      el.saveBtn.textContent = "Saving to Drive...";
    }

    if (editingId) {
      const existing = transactions.find((t) => t.id === editingId);
      const updatedTx = {
        id: editingId,
        date: existing ? existing.date : getTodayISO(),
        time: existing ? existing.time : formatTime12Hour(),
        product,
        bill,
        received,
        change
      };

      const ok = await sendSheetMutation({ action: "update", transaction: updatedTx });
      if (ok) {
        const idx = transactions.findIndex((t) => t.id === editingId);
        if (idx !== -1) transactions[idx] = updatedTx;
        clearEntryForm(false);
        showAlert("success", "Updated in Google Drive Sheet!");
        renderLedgerAndDashboard();
      }
    } else {
      const newTx = {
        id: "tx_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
        date: getTodayISO(),
        time: formatTime12Hour(),
        product,
        bill,
        received,
        change
      };

      const ok = await sendSheetMutation({ action: "add", transaction: newTx });
      if (ok) {
        transactions.unshift(newTx);
        clearEntryForm(false);
        showAlert("success", `Saved to Google Sheet: ${product} (Change: ₹${change})`);
        renderLedgerAndDashboard();
      }
    }

    if (el.saveBtn) {
      el.saveBtn.disabled = false;
      el.saveBtn.textContent =
        el.editId && el.editId.value ? "✔ Update Transaction" : "💾 Save Transaction";
    }
  }

  function clearEntryForm(clearAlert = true) {
    if (el.editId) el.editId.value = "";
    if (el.entryCardTitle) el.entryCardTitle.textContent = "Transaction Entry";
    if (el.saveBtn) el.saveBtn.textContent = "💾 Save Transaction";
    if (el.fieldProduct) el.fieldProduct.value = "";
    if (el.fieldBill) el.fieldBill.value = "";
    if (el.fieldReceived) el.fieldReceived.value = "";
    if (el.fieldChange) {
      el.fieldChange.value = "";
      el.fieldChange.classList.remove("negative");
    }
    if (el.transcriptInput) el.transcriptInput.value = "";
    updateDetectedLanguageBadge("");
    if (clearAlert) hideAlert();
  }

  function startEditTransaction(id) {
    const tx = transactions.find((t) => t.id === id);
    if (!tx) return;

    if (el.editId) el.editId.value = tx.id;
    if (el.entryCardTitle) el.entryCardTitle.textContent = "Edit Transaction";
    if (el.saveBtn) el.saveBtn.textContent = "✔ Update Transaction";
    if (el.fieldProduct) el.fieldProduct.value = tx.product;
    if (el.fieldBill) el.fieldBill.value = tx.bill;
    if (el.fieldReceived) el.fieldReceived.value = tx.received;
    recalculateChangeAndValidate();
    if (el.fieldProduct) {
      el.fieldProduct.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }

  async function deleteTransaction(id) {
    const ok = await sendSheetMutation({ action: "delete", id });
    if (ok) {
      transactions = transactions.filter((t) => t.id !== id);
      renderLedgerAndDashboard();
      showAlert("success", "Row deleted from Google Drive Sheet.");
    }
  }

  function getFilteredTransactions() {
    const selectedDate = el.dateFilter ? el.dateFilter.value : "";
    const query = el.searchInput ? el.searchInput.value.trim().toLowerCase() : "";

    return transactions.filter((tx) => {
      const matchesDate = !selectedDate || tx.date === selectedDate;
      const matchesProduct = !query || tx.product.toLowerCase().includes(query);
      return matchesDate && matchesProduct;
    });
  }

  function formatCurrency(amount) {
    return (
      "₹" +
      Number(amount || 0).toLocaleString("en-IN", {
        maximumFractionDigits: 2
      })
    );
  }

  function renderLedgerAndDashboard() {
    const filtered = getFilteredTransactions();

    const totalCount = filtered.length;
    const totalSales = filtered.reduce((sum, t) => sum + Number(t.bill), 0);
    const totalReceived = filtered.reduce((sum, t) => sum + Number(t.received), 0);
    const totalChange = filtered.reduce((sum, t) => sum + Number(t.change), 0);

    if (el.statCount) el.statCount.textContent = totalCount;
    if (el.statSales) el.statSales.textContent = formatCurrency(totalSales);
    if (el.statReceived) el.statReceived.textContent = formatCurrency(totalReceived);
    if (el.statChange) el.statChange.textContent = formatCurrency(totalChange);
    if (el.runningTotalPill) {
      el.runningTotalPill.textContent = `Running Total: ${formatCurrency(totalSales)}`;
    }

    if (!el.txTbody) return;
    el.txTbody.innerHTML = "";

    if (filtered.length === 0) {
      if (el.emptyState) el.emptyState.classList.remove("hidden");
      return;
    }

    if (el.emptyState) el.emptyState.classList.add("hidden");

    filtered.forEach((tx) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${escapeHTML(tx.date)}</td>
        <td>${escapeHTML(tx.time)}</td>
        <td><strong>${escapeHTML(tx.product)}</strong></td>
        <td class="num">${formatCurrency(tx.bill)}</td>
        <td class="num">${formatCurrency(tx.received)}</td>
        <td class="num change-cell">${formatCurrency(tx.change)}</td>
        <td class="actions-col">
          <button type="button" class="row-btn" data-action="edit" data-id="${tx.id}" title="Edit">✏️</button>
          <button type="button" class="row-btn" data-action="delete" data-id="${tx.id}" title="Delete">🗑️</button>
        </td>
      `;
      el.txTbody.appendChild(tr);
    });
  }

  function escapeHTML(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // =========================================================================
  // 11. EXCEL EXPORT USING SHEETJS (XLSX)
  // =========================================================================
  function exportToExcel() {
    if (typeof XLSX === "undefined") {
      showAlert("error", "SheetJS library failed to load.");
      return;
    }

    const targetDate = (el.dateFilter && el.dateFilter.value) || getTodayISO();
    const rowsToExport = transactions.filter((t) => t.date === targetDate);

    if (rowsToExport.length === 0) {
      showAlert("warning", `No transactions found for ${targetDate} to export.`);
      return;
    }

    const totalSales = rowsToExport.reduce((s, t) => s + Number(t.bill), 0);
    const totalReceived = rowsToExport.reduce((s, t) => s + Number(t.received), 0);
    const totalChange = rowsToExport.reduce((s, t) => s + Number(t.change), 0);

    const sheetData = rowsToExport.map((t) => ({
      Date: t.date,
      Time: t.time,
      Product: t.product,
      "Bill Amount": Number(t.bill),
      "Received Amount": Number(t.received),
      Change: Number(t.change)
    }));

    sheetData.push({});
    sheetData.push({
      Date: "TOTALS",
      Time: "",
      Product: `Total Transactions: ${rowsToExport.length}`,
      "Bill Amount": totalSales,
      "Received Amount": totalReceived,
      Change: totalChange
    });

    const worksheet = XLSX.utils.json_to_sheet(sheetData);
    worksheet["!cols"] = [
      { wch: 14 },
      { wch: 12 },
      { wch: 28 },
      { wch: 15 },
      { wch: 18 },
      { wch: 14 }
    ];

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "Daily Cash Register");

    const [yyyy, mm, dd] = targetDate.split("-");
    const fileName = `MedicalShop_${dd}-${mm}-${yyyy}.xlsx`;

    XLSX.writeFile(workbook, fileName);
    showAlert("success", `Exported ${fileName}`);
  }

  // =========================================================================
  // 12. EVENT LISTENERS & INITIALIZATION
  // =========================================================================
  function bindEvents() {
    if (el.transcriptInput) {
      el.transcriptInput.addEventListener("input", () => {
        applyParsedSpeechToForm(el.transcriptInput.value, false);
      });
    }

    if (el.reparseBtn) {
      el.reparseBtn.addEventListener("click", () => {
        applyParsedSpeechToForm(el.transcriptInput ? el.transcriptInput.value : "", true);
      });
    }

    [el.fieldBill, el.fieldReceived].forEach((input) => {
      if (input) {
        input.addEventListener("input", recalculateChangeAndValidate);
      }
    });

    if (el.form) {
      el.form.addEventListener("submit", handleFormSubmit);
    }

    if (el.clearFormBtn) {
      el.clearFormBtn.addEventListener("click", () => clearEntryForm(true));
    }

    if (el.txTbody) {
      el.txTbody.addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-action]");
        if (!btn) return;
        const { action, id } = btn.dataset;
        if (action === "edit") startEditTransaction(id);
        if (action === "delete") deleteTransaction(id);
      });
    }

    if (el.searchInput) {
      el.searchInput.addEventListener("input", renderLedgerAndDashboard);
    }

    if (el.dateFilter) {
      el.dateFilter.addEventListener("change", renderLedgerAndDashboard);
    }

    if (el.todayBtn) {
      el.todayBtn.addEventListener("click", () => {
        if (el.dateFilter) el.dateFilter.value = getTodayISO();
        renderLedgerAndDashboard();
      });
    }

    if (el.exportExcelBtn) {
      el.exportExcelBtn.addEventListener("click", exportToExcel);
    }

    if (el.refreshBtn) {
      el.refreshBtn.addEventListener("click", fetchSheetTransactions);
    }

    if (el.themeToggle) {
      el.themeToggle.addEventListener("click", () => {
        const isDark = document.body.classList.toggle("dark-mode");
        el.themeToggle.textContent = isDark ? "☀️" : "🌙";
      });
    }

    if (el.clearAllBtn && el.confirmModal) {
      el.clearAllBtn.addEventListener("click", () => {
        el.confirmModal.classList.remove("hidden");
      });
    }

    if (el.cancelClearBtn && el.confirmModal) {
      el.cancelClearBtn.addEventListener("click", () => {
        el.confirmModal.classList.add("hidden");
      });
    }

    if (el.confirmClearBtn) {
      el.confirmClearBtn.addEventListener("click", async () => {
        if (el.confirmModal) el.confirmModal.classList.add("hidden");
        const ok = await sendSheetMutation({ action: "clearAll" });
        if (ok) {
          transactions = [];
          renderLedgerAndDashboard();
          showAlert("success", "All rows cleared from Google Drive Sheet.");
        }
      });
    }

    if (el.sheetConfigBtn && el.sheetModal) {
      el.sheetConfigBtn.addEventListener("click", () => {
        if (el.scriptUrlInput) el.scriptUrlInput.value = appsScriptUrl;
        el.sheetModal.classList.remove("hidden");
      });
    }

    if (el.closeSheetModal && el.sheetModal) {
      el.closeSheetModal.addEventListener("click", () => {
        el.sheetModal.classList.add("hidden");
      });
    }

    if (el.connectSheetBtn) {
      el.connectSheetBtn.addEventListener("click", () => {
        const url = el.scriptUrlInput ? el.scriptUrlInput.value.trim() : "";
        if (!url.startsWith("https://script.google.com/")) {
          alert("Please enter a valid Google Apps Script Web App URL (https://script.google.com/...).");
          return;
        }
        appsScriptUrl = url;
        try {
          const nextUrl = new URL(window.location.href);
          nextUrl.searchParams.set("api", url);
          window.history.replaceState({}, "", nextUrl.toString());
        } catch (_) {}
        if (el.bookmarkTip) el.bookmarkTip.classList.remove("hidden");
        if (el.sheetModal) el.sheetModal.classList.add("hidden");
        fetchSheetTransactions();
      });
    }
  }

  function init() {
    startClock();
    if (el.dateFilter) el.dateFilter.value = getTodayISO();
    updateDetectedLanguageBadge("");
    initSpeechRecognition();
    bindEvents();

    if (appsScriptUrl) {
      fetchSheetTransactions();
    } else {
      renderLedgerAndDashboard();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
