/**
 * MedVoice POS — Continuous Hands-Free Voice Cash Register
 * - Keeps recording continuously until the user taps "Stop Recording"
 * - Automatically extracts Product, Bill, Received & Change on each spoken phrase
 * - Automatically saves valid transactions directly to Google Drive Sheet (Zero localStorage)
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
    voiceLang: document.getElementById("voice-lang"),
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
  // 4. MULTILINGUAL NUMBER PARSER (ENGLISH + HINDI + MARATHI)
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
            current = current * 100 + val; // "one twenty" -> 120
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
  // 5. SMART SPEECH EXTRACTION ENGINE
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
  // 6. CONTINUOUS RECORDING & AUTO-SAVE TO GOOGLE SHEET
  // =========================================================================
  function initSpeechRecognition() {
    const SpeechRecognition =
      window.SpeechRecognition || window.webkitSpeechRecognition;

    if (!SpeechRecognition) {
      el.micLabel.textContent = "Tap to Dictate (Keyboard Mic)";
      el.micHint.innerHTML =
        "Your mobile browser uses keyboard voice typing: tap above, then tap the <strong>🎤 mic icon</strong> on your phone keyboard.";
      el.micBtn.addEventListener("click", () => {
        el.transcriptInput.focus();
      });
      return;
    }

    recognition = new SpeechRecognition();
    // Continuous mode: keeps listening until the user explicitly taps Stop
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      isRecording = true;
      el.micBtn.classList.add("recording");
      el.micLabel.textContent = "🛑 Stop Recording (Auto-Saving...)";
      el.micHint.innerHTML =
        "Listening continuously — speak each sale clearly. Tap <strong>Stop Recording</strong> when finished.";
    };

    recognition.onresult = (event) => {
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
        // Preview extracted numbers live while speaking
        applyParsedSpeechToForm(interim, false);
      }

      if (finalChunk.trim()) {
        const cleanSpeech = finalChunk.trim();
        el.transcriptInput.value = cleanSpeech;
        // Automatically recognize amounts and save directly to Google Sheet
        applyParsedSpeechToForm(cleanSpeech, true);
      }
    };

    recognition.onerror = (event) => {
      if (event.error === "no-speech" || event.error === "aborted") {
        // Ignore silence timeouts; onend will automatically keep recording active
        return;
      }
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        userRequestedStop = true;
        stopRecordingUI();
        showAlert(
          "error",
          "Mic permission denied. Allow microphone access in browser settings or use your keyboard mic."
        );
      } else {
        showAlert("warning", `Voice notice (${event.error}) — still listening...`);
      }
    };

    recognition.onend = () => {
      // Mobile browsers often end continuous sessions after ~10-30s of silence.
      // Automatically restart unless the user explicitly clicked Stop Recording.
      if (!userRequestedStop) {
        try {
          recognition.lang = el.voiceLang.value;
          recognition.start();
        } catch (err) {
          setTimeout(() => {
            if (!userRequestedStop) {
              try {
                recognition.start();
              } catch (_) {}
            }
          }, 250);
        }
      } else {
        stopRecordingUI();
      }
    };

    el.micBtn.addEventListener("click", () => {
      if (isRecording) {
        // User explicitly stopped recording
        userRequestedStop = true;
        recognition.stop();
        stopRecordingUI();
      } else {
        // Start continuous recording session
        userRequestedStop = false;
        hideAlert();
        recognition.lang = el.voiceLang.value;
        try {
          recognition.start();
        } catch (err) {
          recognition.stop();
        }
      }
    });
  }

  function stopRecordingUI() {
    isRecording = false;
    el.micBtn.classList.remove("recording");
    el.micLabel.textContent = "🎤 Start Recording";
    el.micHint.innerHTML =
      'Speak: <em>"Paracetamol 500, bill one hundred forty five, customer gave two hundred"</em>';
  }

  /**
   * Populates form fields from parsed speech, and when autoSave = true,
   * automatically posts valid transactions to Google Drive Sheet.
   */
  async function applyParsedSpeechToForm(text, autoSave = false) {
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

      // Guard against duplicate triggers for the exact same utterance within 4 seconds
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

        // Reset fields shortly after saving so the cashier is ready for the next customer
        setTimeout(() => {
          if (!el.editId.value) {
            clearEntryForm(false);
          }
        }, 1200);
      }
    }
  }

  // =========================================================================
  // 7. VALIDATION & CHANGE CALCULATION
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
  // 8. GOOGLE DRIVE SHEET CLOUD API (ZERO LOCALSTORAGE)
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
  // 9. MANUAL FORM SUBMIT, EDIT, DELETE & RENDERING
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
    el.statSales.textContent = formatCurrency(totalSales);
    el.statReceived.textContent = formatCurrency(totalReceived);
    el.statChange.textContent = formatCurrency(totalChange);
    el.runningTotalPill.textContent = `Running Total: ${formatCurrency(totalSales)}`;

    el.txTbody.innerHTML = "";
    if (filtered.length === 0) {
      el.emptyState.classList.remove("hidden");
      return;
    }

    el.emptyState.classList.add("hidden");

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
  // 10. EXCEL EXPORT USING SHEETJS (XLSX)
  // =========================================================================
  function exportToExcel() {
    if (typeof XLSX === "undefined") {
      showAlert("error", "SheetJS library failed to load.");
      return;
    }

    const targetDate = el.dateFilter.value || getTodayISO();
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
  // 11. EVENT LISTENERS & BOOTSTRAP
  // =========================================================================
  function bindEvents() {
    el.voiceLang.addEventListener("change", () => {
      if (recognition) {
        recognition.lang = el.voiceLang.value;
        // Restart active session cleanly with the newly selected language
        if (isRecording) {
          recognition.stop();
        }
      }
    });

    // Live parsing when typing manually; "Extract Values" triggers auto-save
    el.transcriptInput.addEventListener("input", () => {
      applyParsedSpeechToForm(el.transcriptInput.value, false);
    });

    el.reparseBtn.addEventListener("click", () => {
      applyParsedSpeechToForm(el.transcriptInput.value, true);
    });

    [el.fieldBill, el.fieldReceived].forEach((input) => {
      input.addEventListener("input", recalculateChangeAndValidate);
    });

    el.form.addEventListener("submit", handleFormSubmit);
    el.clearFormBtn.addEventListener("click", () => clearEntryForm(true));

    el.txTbody.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-action]");
      if (!btn) return;
      const { action, id } = btn.dataset;
      if (action === "edit") startEditTransaction(id);
      if (action === "delete") deleteTransaction(id);
    });

    el.searchInput.addEventListener("input", renderLedgerAndDashboard);
    el.dateFilter.addEventListener("change", renderLedgerAndDashboard);
    el.todayBtn.addEventListener("click", () => {
      el.dateFilter.value = getTodayISO();
      renderLedgerAndDashboard();
    });

    el.exportExcelBtn.addEventListener("click", exportToExcel);
    el.refreshBtn.addEventListener("click", fetchSheetTransactions);

    // Dark Mode Toggle (in-memory only, no localStorage)
    el.themeToggle.addEventListener("click", () => {
      const isDark = document.body.classList.toggle("dark-mode");
      el.themeToggle.textContent = isDark ? "☀️" : "🌙";
    });

    // Clear All Confirmation Modal
    el.clearAllBtn.addEventListener("click", () => {
      el.confirmModal.classList.remove("hidden");
    });

    el.cancelClearBtn.addEventListener("click", () => {
      el.confirmModal.classList.add("hidden");
    });

    el.confirmClearBtn.addEventListener("click", async () => {
      el.confirmModal.classList.add("hidden");
      const ok = await sendSheetMutation({ action: "clearAll" });
      if (ok) {
        transactions = [];
        renderLedgerAndDashboard();
        showAlert("success", "All rows cleared from Google Drive Sheet.");
      }
    });

    // Google Sheet URL Configuration Modal
    el.sheetConfigBtn.addEventListener("click", () => {
      el.scriptUrlInput.value = appsScriptUrl;
      el.sheetModal.classList.remove("hidden");
    });

    el.closeSheetModal.addEventListener("click", () => {
      el.sheetModal.classList.add("hidden");
    });

    el.connectSheetBtn.addEventListener("click", () => {
      const url = el.scriptUrlInput.value.trim();
      if (!url.startsWith("https://script.google.com/")) {
        alert("Please enter a valid Google Apps Script Web App URL (https://script.google.com/...).");
        return;
      }
      appsScriptUrl = url;

      // Update URL query string so user can bookmark without localStorage
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.set("api", url);
      window.history.replaceState({}, "", nextUrl.toString());

      el.bookmarkTip.classList.remove("hidden");
      el.sheetModal.classList.add("hidden");
      fetchSheetTransactions();
    });
  }

  function init() {
    startClock();
    el.dateFilter.value = getTodayISO();
    initSpeechRecognition();
    bindEvents();

    if (appsScriptUrl) {
      fetchSheetTransactions();
    } else {
      renderLedgerAndDashboard();
    }
  }

  init();
})();
