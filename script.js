/**
 * MedVoice POS — Universal Mobile Browser Cash Register
 * - Auto-detects English, Hinglish, Hindi, and Marathi (no manual language selection)
 * - Keeps recording continuously during silence until user taps Stop
 * - Automatically extracts Product, Bill, Received & Change and saves to Google Drive Sheet
 * - Zero localStorage
 */

(function () {
  "use strict";

  // =========================================================================
  // 1. CONFIGURATION (OPTIONAL: HARDCODE YOUR APPS SCRIPT URL HERE)
  // =========================================================================
  const DEFAULT_APPS_SCRIPT_URL = "https://script.google.com/macros/s/AKfycbyP7Bqa77l4kRZPr34JDgUVRX25mwDW67pSTG3CVt_CP4p1N5UKr8bFxOImh7cRIdED/exec"; // Paste your https://script.google.com/macros/s/.../exec URL here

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
    const params = new URLSearchParams(window.location.search);
    return params.get("api") || DEFAULT_APPS_SCRIPT_URL;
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

    // Voice & Transcript
    detectedLangBadge: document.getElementById("detected-lang-badge"),
    micBtn: document.getElementById("mic-btn"),
    micLabel: document.getElementById("mic-label"),
    micHint: document.getElementById("mic-hint"),
    transcriptInput: document.getElementById("transcript-input"),
    reparseBtn: document.getElementById("reparse-btn"),
    alertBanner: document.getElementById("alert-banner"),

    // Entry Form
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

    // Dashboard Cards
    statCount: document.getElementById("stat-count"),
    statSales: document.getElementById("stat-sales"),
    statReceived: document.getElementById("stat-received"),
    statChange: document.getElementById("stat-change"),
    runningTotalPill: document.getElementById("running-total-pill"),

    // Ledger Controls & Table
    searchInput: document.getElementById("search-input"),
    dateFilter: document.getElementById("date-filter"),
    todayBtn: document.getElementById("today-btn"),
    exportExcelBtn: document.getElementById("export-excel-btn"),
    clearAllBtn: document.getElementById("clear-all-btn"),
    txTbody: document.getElementById("tx-tbody"),
    emptyState: document.getElementById("empty-state"),

    // Modals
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
      el.currentDate.textContent = now.toLocaleDateString("en-IN", {
        weekday: "short",
        day: "2-digit",
        month: "short",
        year: "numeric"
      });
      el.currentTime.textContent = now.toLocaleTimeString("en-US", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: true
      });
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
      el.detectedLangBadge.textContent = `🌐 ${info.label}`;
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
    let cleaned = normalizeDevanagariDigits(text.toLowerCase()).replace(/[,।!?]+/g, " ");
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
        "\$1_DOSAGE_\$2"
      );
      const nums = [...strippedDosage.matchAll(/\b(\d+(?:\.\d+)?)\b/g)].map((m) =>
        parseFloat(m[1])
      );
      if (bill === null && nums.length >= 1) bill = nums[0];
      if (received === null && nums.length >= 2) received = nums[1];
    }

    const allKeywords = [...BILL_KEYWORDS, ...RECEIVED_KEYWORDS]
      .sort((a, b) => b.length - a.length)
      .map((k) => k.replace(/[.*+?^\${}()|[\]\\]/g, "\\\$&"));

    const splitRegex = new RegExp(`\\b(?:${allKeywords.join("|")})\\b`, "i");
    let productSegment = normalized.split(splitRegex)[0] || "";

    productSegment = productSegment
      .replace(
        /^(?:apne liya|aapne liya|customer took|medicine|item|product|दवा|गोली|आपने लिया|ग्राहकाने घेतले)\s+/i,
        ""
      )
      .replace(/[,\-]+\$/g, "")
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
  // 7. CONTINUOUS SILENCE-PROOF RECORDING & AUTO-SAVE TO GOOGLE SHEET
  // =========================================================================
  function createRecognitionInstance() {
    const SpeechRecognition =
      window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) return null;

    const rec = new SpeechRecognition();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    // Start with "en-IN" (best for English + Hinglish) or the latest detected Indic locale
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

      if (interim) {
        el.transcriptInput.value = interim;
        updateDetectedLanguageBadge(interim);
        applyParsedSpeechToForm(interim, false);
      }

      if (finalChunk.trim()) {
        const cleanSpeech = finalChunk.trim();
        el.transcriptInput.value = cleanSpeech;
        updateDetectedLanguageBadge(cleanSpeech);
        applyParsedSpeechToForm(cleanSpeech, true);
      }
    };

    rec.onerror = (event) => {
      // Never stop recording or display error banners on silence/timeouts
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
          "Mic permission denied. Allow microphone access in browser settings."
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
          } catch (err) {
            setTimeout(() => {
              if (!userRequestedStop && recognition) {
                try {
                  recognition.start();
                } catch (_) {}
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
    const SpeechRecognition =
      window.SpeechRecognition || window.webkitSpeechRecognition;

    if (!SpeechRecognition) {
      el.micLabel.textContent = "Tap to Dictate (Keyboard Mic)";
      el.micHint.innerHTML =
        "Tap above, then tap the <strong>🎤 mic icon</strong> on your phone keyboard in any language.";
      el.micBtn.addEventListener("click", () => {
        el.transcriptInput.focus();
      });
      return;
    }

    recognition = createRecognitionInstance();

    el.micBtn.addEventListener("click", () => {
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
        setRecordingUI(true);
        try {
          recognition = createRecognitionInstance();
          if (recognition) recognition.start();
        } catch (_) {}
      }
    });
  }

  function setRecordingUI(active) {
    if (active) {
      el.micBtn.classList.add("recording");
      el.micLabel.textContent = "🛑 Stop Recording (Auto-Saving...)";
      el.micHint.innerHTML =
        "Auto-detecting English, Hinglish, Hindi &amp; Marathi during silence. Tap <strong>Stop Recording</strong> when done.";
    } else {
      el.micBtn.classList.remove("recording");
      el.micLabel.textContent = "🎤 Start Recording";
      el.micHint.innerHTML =
        'Speak in any language: <em>"Paracetamol 500, bill one hundred forty five, customer gave two hundred"</em>';
    }
  }

  async function applyParsedSpeechToForm(text, autoSave = false) {
    updateDetectedLanguageBadge(text);
    const parsed = parseVoiceTransaction(text);

    if (parsed.product) el.fieldProduct.value = parsed.product;
    el.fieldBill.value = parsed.bill !== null ? parsed.bill : "";
    el.fieldReceived.value = parsed.received !== null ? parsed.received : "";

    const isValid = recalculateChangeAndValidate();

    if (autoSave && isValid && !isAutoSaving) {
      const product = el.fieldProduct.value.trim() || "General Medicine";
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
          `✅ Auto-Saved to Sheet: ${product} | Bill: ₹${bill} | Recv: ₹${received} | Change: ₹${change}`
        );

        setTimeout(() => {
          if (!el.editId.value) {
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
    const billRaw = el.fieldBill.value.trim();
    const receivedRaw = el.fieldReceived.value.trim();

    const bill = billRaw === "" ? NaN : parseFloat(billRaw);
    const received = receivedRaw === "" ? NaN : parseFloat(receivedRaw);

    if (!Number.isNaN(bill) && !Number.isNaN(received)) {
      const change = Number((received - bill).toFixed(2));
      el.fieldChange.value = change;
      el.fieldChange.classList.toggle("negative", change < 0);
    } else {
      el.fieldChange.value = "";
      el.fieldChange.classList.remove("negative");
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
    el.alertBanner.className = `alert ${type}`;
    el.alertBanner.textContent = message;
  }

  function hideAlert() {
    el.alertBanner.className = "alert hidden";
    el.alertBanner.textContent = "";
  }

  // =========================================================================
  // 9. GOOGLE DRIVE SHEET CLOUD API (ZERO LOCALSTORAGE)
  // =========================================================================
  function updateConnectionUI(connected, labelText) {
    el.cloudDot.className = `status-dot ${connected ? "online" : "offline"}`;
    el.cloudStatus.textContent = labelText;
  }

  async function fetchSheetTransactions() {
    if (!appsScriptUrl) {
      updateConnectionUI(false, "Connect Drive Sheet");
      el.emptyState.textContent = "Tap 'Connect Drive Sheet' at the top to link your Google Sheet.";
      renderLedgerAndDashboard();
      return;
    }

    updateConnectionUI(true, "Syncing...");
    el.syncIndicator.textContent = "☁️ Loading from Google Sheet...";

    try {
      const res = await fetch(appsScriptUrl, { method: "GET" });
      const data = await res.json();

      if (data.status === "ok" && Array.isArray(data.transactions)) {
        transactions = data.transactions;
        updateConnectionUI(true, "Drive Sheet Connected");
        el.syncIndicator.textContent = "☁️ Auto-Syncing to Google Drive";
        el.emptyState.textContent = "No transactions recorded for this date/filter.";
        renderLedgerAndDashboard();
      } else {
        throw new Error(data.message || "Unexpected response from Google Sheet");
      }
    } catch (err) {
      console.error(err);
      updateConnectionUI(false, "Sheet Sync Error");
      el.syncIndicator.textContent = "⚠️ Connection Failed";
      showAlert("error", "Could not load Google Sheet. Verify your Apps Script Web App URL & 'Anyone' access.");
    }
  }

  async function sendSheetMutation(payload) {
    if (!appsScriptUrl) {
      showAlert("error", "Please connect your Google Drive Sheet URL first.");
      el.sheetModal.classList.remove("hidden");
      return false;
    }

    el.syncIndicator.textContent = "☁️ Saving to Google Drive...";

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
      el.syncIndicator.textContent = "☁️ Saved to Google Drive";
      return true;
    } catch (err) {
      console.error(err);
      el.syncIndicator.textContent = "⚠️ Save Error";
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

    const product = el.fieldProduct.value.trim() || "General Medicine";
    const bill = parseFloat(el.fieldBill.value);
    const received = parseFloat(el.fieldReceived.value);
    const change = Number((received - bill).toFixed(2));
    const editingId = el.editId.value;

    el.saveBtn.disabled = true;
    el.saveBtn.textContent = "⏳ Saving to Drive...";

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

    el.saveBtn.disabled = false;
    el.saveBtn.textContent = el.editId.value ? "✔ Update Transaction" : "💾 Save Transaction";
  }

  function clearEntryForm(clearAlert = true) {
    el.editId.value = "";
    el.entryCardTitle.textContent = "Transaction Entry";
    el.saveBtn.textContent = "💾 Save Transaction";
    el.fieldProduct.value = "";
    el.fieldBill.value = "";
    el.fieldReceived.value = "";
    el.fieldChange.value = "";
    el.fieldChange.classList.remove("negative");
    el.transcriptInput.value = "";
    updateDetectedLanguageBadge("");
    if (clearAlert) hideAlert();
  }

  function startEditTransaction(id) {
    const tx = transactions.find((t) => t.id === id);
    if (!tx) return;

    el.editId.value = tx.id;
    el.entryCardTitle.textContent = "Edit Transaction";
    el.saveBtn.textContent = "✔ Update Transaction";
    el.fieldProduct.value = tx.product;
    el.fieldBill.value = tx.bill;
    el.fieldReceived.value = tx.received;
    recalculateChangeAndValidate();
    el.fieldProduct.scrollIntoView({ behavior: "smooth", block: "center" });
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
    const selectedDate = el.dateFilter.value;
    const query = el.searchInput.value.trim().toLowerCase();

    return transactions.filter((tx) => {
      const matchesDate = !selectedDate || tx.date === selectedDate;
      const matchesProduct = !query || tx.product.toLowerCase().includes(query);
      return matchesDate && matchesProduct;
    });
  }

  function formatCurrency(amount) {
    return "₹" + Number(amount || 0).toLocaleString("en-IN", {
      maximumFractionDigits: 2
    });
  }

  function renderLedgerAndDashboard() {
    const filtered = getFilteredTransactions();

    const totalCount = filtered.length;
    const totalSales = filtered.reduce((sum, t) => sum + Number(t.bill), 0);
    const totalReceived = filtered.reduce((sum, t) => sum + Number(t.received), 0);
    const totalChange = filtered.reduce((sum, t) => sum + Number(t.change), 0);

    el.statCount.textContent = totalCount;
    el.
