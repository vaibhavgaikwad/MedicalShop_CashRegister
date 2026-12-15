/**
 * MedVoice POS — Standalone Voice Cash Register (In-Memory Transactional History)
 * - Works immediately without connecting a Google Sheet (optional sync if connected later)
 * - Zero localStorage
 * - Processes multiple detected amounts one by one through Transaction Entry into the Ledger
 * - Supports Marathi, Hindi, and English numbers & keywords
 * - Instant Edit & Delete buttons on every ledger row + SheetJS (.xlsx) export
 */

(function () {
  "use strict";

  // =========================================================================
  // 1. CONFIGURATION (LEAVE BLANK TO RUN WITHOUT GOOGLE SHEET CONNECTION)
  // =========================================================================
  const DEFAULT_APPS_SCRIPT_URL = "";

  // In-memory state only (NO localStorage used anywhere)
  let appsScriptUrl = getInitialScriptUrl();
  let transactions = [];
  let entryQueue = [];
  let queueTotalCount = 0;
  let isProcessingQueue = false;
  let isRecording = false;
  let userRequestedStop = false;
  let recognition = null;
  let restartTimer = null;
  let lastFinalText = "";
  let lastFinalTime = 0;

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

    voiceLang: document.getElementById("voice-lang"),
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

  function getSelectedLocale() {
    return (el.voiceLang && el.voiceLang.value) || "mr-IN";
  }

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
  // 4. DEEP MARATHI + HINDI + ENGLISH NUMBER CONVERTER
  // =========================================================================
  const EXACT_NUMBERS = {
    "सव्वाशे": 125, savvashe: 125,
    "दीडशे": 150, didshe: 150, deedshe: 150,
    "पावणेदोनशे": 175, pavnedonshe: 175,
    "सव्वादोनशे": 225, savvadonshe: 225,
    "अडीचशे": 250, adichshe: 250,
    "पावणेतीनशे": 275, pavnetinshe: 275,
    "सव्वातीनशे": 325, savvatinshe: 325,
    "साडेतीनशे": 350, sadetinshe: 350,
    "पावणेचारशे": 375,
    "सव्वाचारशे": 425,
    "साडेचारशे": 450, sadecharshe: 450,
    "पावणेपाचशे": 475,
    "सव्वापाचशे": 525,
    "साडेपाचशे": 550, sadepanchashe: 550,
    "दीड": 1.5, "अडीच": 2.5, "सव्वा": 1.25,

    zero: 0, "शून्य": 0, shunya: 0,
    one: 1, "एक": 1, ek: 1,
    two: 2, "दोन": 2, "दो": 2, don: 2, do: 2,
    three: 3, "तीन": 3, teen: 3, tin: 3,
    four: 4, "चार": 4, char: 4, chaar: 4,
    five: 5, "पाच": 5, "पांच": 5, "पाँच": 5, pach: 5, panch: 5, paanch: 5,
    six: 6, "सहा": 6, "छह": 6, saha: 6, sahaa: 6, chhah: 6, che: 6,
    seven: 7, "सात": 7, sat: 7, saat: 7,
    eight: 8, "आठ": 8, ath: 8, aath: 8, aat: 8,
    nine: 9, "नऊ": 9, "नौ": 9, nau: 9, nou: 9,
    ten: 10, "दहा": 10, "दस": 10, daha: 10, das: 10,
    eleven: 11, "अकरा": 11, "ग्यारह": 11, akra: 11, akara: 11, gyarah: 11,
    twelve: 12, "बारा": 12, "बारह": 12, bara: 12, barah: 12,
    thirteen: 13, "तेरा": 13, "तेरह": 13, tera: 13, terah: 13,
    fourteen: 14, "चौदा": 14, "चौदह": 14, chauda: 14, chaudah: 14,
    fifteen: 15, "पंधरा": 15, "पंद्रह": 15, pandhra: 15, pandrah: 15,
    sixteen: 16, "सोळा": 16, "सोलह": 16, sola: 16, solah: 16,
    seventeen: 17, "सतरा": 17, "सत्रह": 17, satra: 17, satrah: 17,
    eighteen: 18, "अठरा": 18, "अठारह": 18, athra: 18, atharah: 18,
    nineteen: 19, "एकोणीस": 19, "उन्नीस": 19, ekonis: 19, ekoonis: 19, unnis: 19,

    twenty: 20, "वीस": 20, "बीस": 20, vis: 20, vees: 20, bees: 20,
    "एकवीस": 21, ekvis: 21,
    "बावीस": 22, bavis: 22,
    "तेवीस": 23, tevis: 23,
    "चोवीस": 24, chovis: 24,
    "पंचवीस": 25, "पच्चीस": 25, panchavis: 25, pachis: 25, panavis: 25,
    "सव्वीस": 26, savvis: 26,
    "सत्तावीस": 27, sattavis: 27,
    "अठ्ठावीस": 28, atthavis: 28,
    "एकोणतीस": 29, ekontis: 29,

    thirty: 30, "तीस": 30, tis: 30, tees: 30,
    "एकतीस": 31, ektis: 31,
    "बत्तीस": 32, battis: 32,
    "तेत्तीस": 33, tettis: 33,
    "चौतीस": 34, chautis: 34,
    "पस्तीस": 35, "पैंतीस": 35, pastis: 35, paintis: 35,
    "छत्तीस": 36, chhattis: 36,
    "सदतीस": 37, sadtis: 37,
    "अडतीस": 38, adtis: 38,
    "एकोणचाळीस": 39, ekonchalis: 39,

    forty: 40, fourty: 40, "चाळीस": 40, "चालीस": 40, chalis: 40, chaalis: 40,
    "एक्केचाळीस": 41, eakechalis: 41,
    "बेचाळीस": 42, bechalis: 42,
    "त्रेचाळीस": 43, trechalis: 43,
    "चव्वेचाळीस": 44, chavvechalis: 44,
    "पंचेचाळीस": 45, "पैंतालीस": 45, panchechalis: 45, paintalis: 45,
    "सेहेचाळीस": 46, "शेहेचाळीस": 46, shehechalis: 46,
    "सत्तेचाळीस": 47, sattechalis: 47,
    "अठ्ठेचाळीस": 48, aththechalis: 48,
    "एकोणपन्नास": 49, ekonpannas: 49,

    fifty: 50, "पन्नास": 50, "पचास": 50, pannas: 50, panchas: 50, pachas: 50,
    "एक्कावन्न": 51, ekkavanna: 51,
    "बावन्न": 52, bavanna: 52,
    "त्रेपन्न": 53, trepanna: 53,
    "चोपन्न": 54, chopanna: 54,
    "पंचावन्न": 55, panchavanna: 55,
    "छप्पन्न": 56, chhappanna: 56,
    "सत्तावन्न": 57, sattavanna: 57,
    "अठ्ठावन्न": 58, aththavanna: 58,
    "एकोणसाठ": 59, ekonsath: 59,

    sixty: 60, "साठ": 60, sath: 60, saath: 60,
    "एकसष्ट": 61, eksasht: 61,
    "बासष्ट": 62, basasht: 62,
    "त्रेसष्ट": 63, tresasht: 63,
    "चौसष्ट": 64, chausasht: 64,
    "पासष्ट": 65, pasasht: 65,
    "सहासष्ट": 66, sahasasht: 66,
    "सदुसष्ट": 67, sadusasht: 67,
    "अडुसष्ट": 68, adusasht: 68,
    "एकोणसत्तर": 69, ekonsattar: 69,

    seventy: 70, "सत्तर": 70, sattar: 70, satar: 70,
    "एक्काहत्तर": 71, ekkahattar: 71,
    "बहात्तर": 72, bahattar: 72,
    "त्र्याहत्तर": 73, tryahattar: 73,
    "चौर्‍याहत्तर": 74, "चोप्याहत्तर": 74, chauryahattar: 74,
    "पंच्याहत्तर": 75, panchyahattar: 75,
    "शहात्तर": 76, shahattar: 76,
    "सत्त्याहत्तर": 77, sattyahattar: 77,
    "अठ्ठ्याहत्तर": 78, aththyahattar: 78,
    "एकोणऐंशी": 79, ekonainshi: 79,

    eighty: 80, "ऐंशी": 80, "अस्सी": 80, ainshi: 80, aishi: 80, assi: 80,
    "एक्याऐंशी": 81, ekyaainshi: 81,
    "ब्याऐंशी": 82, byaainshi: 82,
    "त्र्याऐंशी": 83, tryaainshi: 83,
    "चौऱ्याऐंशी": 84, chauryaainshi: 84,
    "पंच्याऐंशी": 85, panchyaainshi: 85,
    "शहाऐंशी": 86, shahaainshi: 86,
    "सत्त्याऐंशी": 87, sattyaainshi: 87,
    "अठ्ठ्याऐंशी": 88, aththyaainshi: 88,
    "एकोणनव्वद": 89, ekonnavvad: 89,

    ninety: 90, "नव्वद": 90, "नब्बे": 90, navvad: 90, navad: 90, nabbe: 90,
    "एक्याण्णव": 91, ekyaannav: 91,
    "ब्याण्णव": 92, byaannav: 92,
    "त्र्याण्णव": 93, tryaannav: 93,
    "चौऱ्याण्णव": 94, chauryaannav: 94,
    "पंच्याण्णव": 95, panchyaannav: 95,
    "शहाण्णव": 96, shahaannav: 96,
    "सत्त्याण्णव": 97, sattyaannav: 97,
    "अठ्ठ्याण्णव": 98, aththyaannav: 98,
    "नव्याण्णव": 99, navyaannav: 99
  };

  const FIXED_HUNDREDS = {
    "एकशे": 100, ekashe: 100,
    "दोनशे": 200, donashe: 200,
    "तीनशे": 300, tinshe: 300, teenshe: 300,
    "चारशे": 400, charshe: 400, chaarshe: 400,
    "पाचशे": 500, "पाचसे": 500, "पाँचशे": 500, panchashe: 500, pachshe: 500,
    "सहाशे": 600, sahashe: 600,
    "सातशे": 700, satshe: 700, saatshe: 700,
    "आठशे": 800, athshes: 800, athsae: 800, aathshe: 800,
    "नऊशे": 900, naushe: 900
  };

  const HUNDRED_TOKENS = new Set(["hundred", "शंभर", "सौ", "शे", "sau", "she", "shambhar"]);
  const THOUSAND_TOKENS = new Set(["thousand", "हजार", "हज़ार", "hajar", "hazaar"]);

  function normalizeDevanagariDigits(str) {
    const devDigits = "०१२३४५६७८९";
    return str.replace(/[०-९]/g, (d) => String(devDigits.indexOf(d)));
  }

  function preprocessMarathiText(raw) {
    let text = normalizeDevanagariDigits(raw.toLowerCase());
    text = text.replace(/[।!?]+/g, " ");

    text = text.replace(/(\d+(?:\.\d+)?)([a-z\u0900-\u097F]+)/gi, "$1 $2");
    text = text.replace(/([a-z\u0900-\u097F]+)(\d+(?:\.\d+)?)/gi, "$1 $2");

    const hundredKeys = Object.keys(FIXED_HUNDREDS).sort((a, b) => b.length - a.length);
    const joinedHundredRegex = new RegExp(`(${hundredKeys.join("|")})([a-z\\u0900-\\u097F]+)`, "gi");
    text = text.replace(joinedHundredRegex, "$1 $2");

    const allNumKeys = [
      ...Object.keys(EXACT_NUMBERS),
      ...Object.keys(FIXED_HUNDREDS),
      ...HUNDRED_TOKENS,
      ...THOUSAND_TOKENS
    ].sort((a, b) => b.length - a.length);

    const suffixRegex = new RegExp(
      `(^|\\s)(${allNumKeys.join("|")})(?:ला|चे|चा|ची|ने|मध्ये|रुपये|रु)(?=\\s|$)`,
      "gi"
    );
    text = text.replace(suffixRegex, "$1$2");

    return text;
  }

  function isNumberToken(token) {
    return (
      Object.prototype.hasOwnProperty.call(EXACT_NUMBERS, token) ||
      Object.prototype.hasOwnProperty.call(FIXED_HUNDREDS, token) ||
      HUNDRED_TOKENS.has(token) ||
      THOUSAND_TOKENS.has(token)
    );
  }

  function normalizeSpokenNumbers(text) {
    const cleaned = preprocessMarathiText(text);
    const tokens = cleaned.split(/\s+/).filter(Boolean);
    const output = [];
    let i = 0;

    while (i < tokens.length) {
      if (!isNumberToken(tokens[i])) {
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
            isNumberToken(tokens[i + consumed + 1])
          ) {
            consumed++;
            continue;
          }
          break;
        }

        if (!isNumberToken(w)) break;

        if (Object.prototype.hasOwnProperty.call(FIXED_HUNDREDS, w)) {
          current += FIXED_HUNDREDS[w];
          lastWasUnitBelowTen = false;
        } else if (HUNDRED_TOKENS.has(w)) {
          current = (current === 0 ? 1 : current) * 100;
          lastWasUnitBelowTen = false;
        } else if (THOUSAND_TOKENS.has(w)) {
          total += (current === 0 ? 1 : current) * 1000;
          current = 0;
          lastWasUnitBelowTen = false;
        } else {
          const val = EXACT_NUMBERS[w];
          if (val >= 20 && val < 100 && lastWasUnitBelowTen && current >= 1 && current <= 9) {
            current = current * 100 + val;
          } else {
            current += val;
          }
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
  // 5. MULTI-ENTRY SPEECH EXTRACTION ENGINE
  // =========================================================================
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
    const cleaned = (raw || "")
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

    const clauseParts = normalized
      .split(/\s*(?:,|;|\bnext\b|\baur\b|\baani\b|\bआणि\b|\band then\b|\bthen\b)\s*/i)
      .map((s) => s.trim())
      .filter(Boolean);

    const entries = [];

    const billPattern = new RegExp(
      `(?:${BILL_KEYWORDS.join("|")})\\s*(?:is|of|rs|rupees|₹|:|-|का|के|चे|ला)?\\s*(\\d+(?:\\.\\d+)?)`,
      "i"
    );
    const receivedPattern = new RegExp(
      `(?:${RECEIVED_KEYWORDS.join("|")})\\s*(?:is|of|rs|rupees|₹|:|-|ने)?\\s*(\\d+(?:\\.\\d+)?)`,
      "i"
    );
    const allKeywordsRegex = new RegExp(
      `(?:${[...BILL_KEYWORDS, ...RECEIVED_KEYWORDS]
        .sort((a, b) => b.length - a.length)
        .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("|")})`,
      "i"
    );

    clauseParts.forEach((part) => {
      const billMatch = part.match(billPattern);
      const receivedMatch = part.match(receivedPattern);
      const numMatches = [...part.matchAll(/\b(\d+(?:\.\d+)?)\b/g)].map((m) =>
        parseFloat(m[1])
      );

      if (numMatches.length === 0) return;

      if (billMatch || receivedMatch) {
        const bill = billMatch
          ? parseFloat(billMatch[1])
          : receivedMatch
          ? parseFloat(receivedMatch[1])
          : numMatches[0];
        const received = receivedMatch ? parseFloat(receivedMatch[1]) : bill;
        const productPart = part.split(allKeywordsRegex)[0] || "";
        entries.push({
          product: formatProductName(productPart),
          bill,
          received,
          change: Number((received - bill).toFixed(2))
        });
        return;
      }

      if (numMatches.length > 1) {
        const beforeFirstNum = part.split(/\b\d+(?:\.\d+)?\b/)[0] || "";
        const cleanPrefix = formatProductName(beforeFirstNum);
        const tokensAfter = part.replace(beforeFirstNum, "").trim();
        const nonNumberWords = tokensAfter
          .replace(/\b\d+(?:\.\d+)?\b/g, " ")
          .replace(/[^a-zA-Z\u0900-\u097F]+/g, " ")
          .trim();

        if (numMatches.length === 2 && !nonNumberWords && cleanPrefix !== "General Medicine") {
          const bill = numMatches[0];
          const received = numMatches[1];
          entries.push({
            product: cleanPrefix,
            bill,
            received,
            change: Number((received - bill).toFixed(2))
          });
          return;
        }

        const chunks = part.split(/(\b\d+(?:\.\d+)?\b)/);
        let pendingLabel = "";
        for (let i = 0; i < chunks.length; i++) {
          const piece = chunks[i].trim();
          if (!piece) continue;
          const numericVal = parseFloat(piece);
          if (!Number.isNaN(numericVal) && /^\d+(?:\.\d+)?$/.test(piece)) {
            entries.push({
              product: formatProductName(pendingLabel),
              bill: numericVal,
              received: numericVal,
              change: 0
            });
            pendingLabel = "";
          } else {
            pendingLabel += " " + piece;
          }
        }
        return;
      }

      const singleAmount = numMatches[0];
      const productPart = part.split(/\b\d+(?:\.\d+)?\b/)[0] || "";
      entries.push({
        product: formatProductName(productPart),
        bill: singleAmount,
        received: singleAmount,
        change: 0
      });
    });

    return entries;
  }

  // =========================================================================
  // 6. ONE-BY-ONE ENTRY QUEUE & CONTINUOUS VOICE RECORDER
  // =========================================================================
  function populateEntryCard(item, stepIndex, totalSteps) {
    if (el.editId) el.editId.value = "";
    if (el.entryCardTitle) {
      el.entryCardTitle.textContent =
        totalSteps > 1
          ? `Transaction Entry (${stepIndex} of ${totalSteps})`
          : "Transaction Entry";
    }
    if (el.fieldProduct) el.fieldProduct.value = item.product;
    if (el.fieldBill) el.fieldBill.value = item.bill;
    if (el.fieldReceived) el.fieldReceived.value = item.received;
    recalculateChangeAndValidate(false);
  }

  function enqueueEntriesOneByOne(entries) {
    if (!entries || entries.length === 0) return;

    entryQueue = entryQueue.concat(entries);
    queueTotalCount = entryQueue.length;

    if (!isProcessingQueue) {
      processNextQueuedEntry();
    }
  }

  async function processNextQueuedEntry() {
    if (entryQueue.length === 0) {
      isProcessingQueue = false;
      queueTotalCount = 0;
      if (el.entryCardTitle) el.entryCardTitle.textContent = "Transaction Entry";
      return;
    }

    isProcessingQueue = true;
    const currentItem = entryQueue.shift();
    const currentStep = queueTotalCount - entryQueue.length;

    // 1. Show this entry inside the Transaction Entry card
    populateEntryCard(currentItem, currentStep, queueTotalCount);

    if (currentItem.received < currentItem.bill) {
      showAlert(
        "warning",
        `Entry ${currentStep}: Amount received is less than bill amount (${currentItem.product})`
      );
      setTimeout(processNextQueuedEntry, 900);
      return;
    }

    // 2. Add directly to Transactional History (in-memory ledger)
    const newTx = {
      id: "tx_" + Date.now() + "_" + currentStep + "_" + Math.random().toString(36).slice(2, 5),
      date: getTodayISO(),
      time: formatTime12Hour(),
      product: currentItem.product,
      bill: currentItem.bill,
      received: currentItem.received,
      change: Number((currentItem.received - currentItem.bill).toFixed(2))
    };

    transactions.unshift(newTx);
    renderLedgerAndDashboard();

    // Optional background sync only if user explicitly connected a Sheet URL
    if (appsScriptUrl) {
      sendSheetMutation({ action: "add", transaction: newTx });
    }

    showAlert(
      "success",
      `Added to History (${currentStep}): ${newTx.product} | Bill: ₹${newTx.bill} | Recv: ₹${newTx.received} | Change: ₹${newTx.change}`
    );

    // 3. Advance to next detected amount after brief visual confirmation
    setTimeout(() => {
      if (entryQueue.length > 0) {
        processNextQueuedEntry();
      } else {
        isProcessingQueue = false;
        queueTotalCount = 0;
        if (!el.editId || !el.editId.value) {
          clearEntryForm(false);
        }
      }
    }, 850);
  }

  function setRecordingUI(active) {
    if (!el.micBtn) return;
    if (active) {
      el.micBtn.classList.add("recording");
      if (el.micLabel) {
        el.micLabel.textContent = "🛑 Stop Recording (Listening...)";
      }
      if (el.micHint) {
        el.micHint.innerHTML =
          "Listening continuously — detected amounts enter Transaction Entry one by one and save to Transactional History. Tap <strong>Stop Recording</strong> when done.";
      }
    } else {
      el.micBtn.classList.remove("recording");
      if (el.micLabel) {
        el.micLabel.textContent = "🎤 Start Recording";
      }
      if (el.micHint) {
        el.micHint.innerHTML =
          'Speak naturally: <em>"Crocin bill eighty received hundred, Dolo bill sixty received hundred"</em>';
      }
    }
  }

  function createRecognitionInstance(localeOverride) {
    const SpeechRecognition =
      window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) return null;

    const rec = new SpeechRecognition();
    rec.continuous = false;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.lang = localeOverride || getSelectedLocale();

    let turnFinalTranscript = "";

    rec.onstart = () => {
      isRecording = true;
      turnFinalTranscript = "";
      setRecordingUI(true);
    };

    rec.onresult = (event) => {
      let interim = "";
      let finalPiece = "";

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const piece = event.results[i][0].transcript;
        if (event.results[i].isFinal) {
          finalPiece += piece;
        } else {
          interim += piece;
        }
      }

      if (finalPiece) {
        turnFinalTranscript += " " + finalPiece;
      }

      const displaySpeech = (turnFinalTranscript || interim).trim();
      if (displaySpeech && el.transcriptInput) {
        el.transcriptInput.value = displaySpeech;
        const liveEntries = extractMultipleTransactions(displaySpeech);
        if (liveEntries.length > 0 && !isProcessingQueue) {
          populateEntryCard(liveEntries[0], 1, liveEntries.length);
        }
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

      if (event.error === "language-not-supported" && rec.lang === "mr-IN") {
        if (el.voiceLang) el.voiceLang.value = "hi-IN";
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
      const cleanTurn = turnFinalTranscript.trim();
      if (cleanTurn) {
        const nowMs = Date.now();
        if (cleanTurn !== lastFinalText || nowMs - lastFinalTime > 3000) {
          lastFinalText = cleanTurn;
          lastFinalTime = nowMs;
          const detectedEntries = extractMultipleTransactions(cleanTurn);
          if (detectedEntries.length > 0) {
            enqueueEntriesOneByOne(detectedEntries);
          }
        }
      }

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
            }, 400);
          }
        }, 180);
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

  // =========================================================================
  // 7. VALIDATION & CHANGE CALCULATION
  // =========================================================================
  function recalculateChangeAndValidate(showErrors = true) {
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
  // 8. OPTIONAL GOOGLE SHEET SYNC (NON-BLOCKING)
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
      updateConnectionUI(false, "Sheet Sync: Optional");
      if (el.syncIndicator) {
        el.syncIndicator.textContent = "📋 Local Session Ledger Mode";
      }
      if (el.emptyState) {
        el.emptyState.textContent =
          "Speak or enter a transaction above to add it to Transactional History.";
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
        renderLedgerAndDashboard();
      } else {
        throw new Error(data.message || "Unexpected response from Google Sheet");
      }
    } catch (err) {
      console.error(err);
      updateConnectionUI(false, "Sheet Sync Error");
      showAlert("error", "Could not load Google Sheet. Continuing with local session history.");
    }
  }

  async function sendSheetMutation(payload) {
    if (!appsScriptUrl) return true;

    try {
      const res = await fetch(appsScriptUrl, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(payload)
      });
      const result = await res.json();
      return result.status === "ok";
    } catch (err) {
      console.warn("Google Sheet background sync skipped:", err);
      return false;
    }
  }

  // =========================================================================
  // 9. FORM SUBMIT, EDIT, DELETE & RENDERING
  // =========================================================================
  async function handleFormSubmit(e) {
    e.preventDefault();

    const multiFromText = extractMultipleTransactions(
      (el.transcriptInput && el.transcriptInput.value) || ""
    );
    const editingId = el.editId ? el.editId.value : "";

    if (!editingId && multiFromText.length > 1) {
      enqueueEntriesOneByOne(multiFromText);
      return;
    }

    if (!recalculateChangeAndValidate(true)) return;

    const product = (el.fieldProduct && el.fieldProduct.value.trim()) || "General Medicine";
    const bill = parseFloat(el.fieldBill.value);
    const received = parseFloat(el.fieldReceived.value);
    const change = Number((received - bill).toFixed(2));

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

      const idx = transactions.findIndex((t) => t.id === editingId);
      if (idx !== -1) transactions[idx] = updatedTx;
      clearEntryForm(false);
      renderLedgerAndDashboard();
      showAlert("success", "Transaction updated in Transactional History!");

      if (appsScriptUrl) {
        sendSheetMutation({ action: "update", transaction: updatedTx });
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

      transactions.unshift(newTx);
      clearEntryForm(false);
      renderLedgerAndDashboard();
      showAlert("success", `Added to History: ${product} (Change: ₹${change})`);

      if (appsScriptUrl) {
        sendSheetMutation({ action: "add", transaction: newTx });
      }
    }
  }

  function clearEntryForm(clearAlert = true) {
    entryQueue = [];
    queueTotalCount = 0;
    isProcessingQueue = false;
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
    recalculateChangeAndValidate(true);
    if (el.fieldProduct) {
      el.fieldProduct.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }

  async function deleteTransaction(id, btnEl) {
    if (btnEl) btnEl.disabled = true;

    transactions = transactions.filter((t) => t.id !== id);
    if (el.editId && el.editId.value === id) {
      clearEntryForm(false);
    }
    renderLedgerAndDashboard();
    showAlert("success", "Wrong entry deleted from Transactional History.");

    if (appsScriptUrl) {
      sendSheetMutation({ action: "delete", id });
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
          <button type="button" class="row-btn edit" data-action="edit" data-id="${tx.id}" title="Edit">✏️</button>
          <button type="button" class="row-btn delete" data-action="delete" data-id="${tx.id}" title="Delete Entry">🗑️ Delete</button>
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
  // 11. EVENT LISTENERS & INITIALIZATION
  // =========================================================================
  function bindEvents() {
    if (el.voiceLang) {
      el.voiceLang.addEventListener("change", () => {
        if (recognition && isRecording && !userRequestedStop) {
          try {
            recognition.stop();
          } catch (_) {}
        }
      });
    }

    if (el.transcriptInput) {
      el.transcriptInput.addEventListener("input", () => {
        const liveEntries = extractMultipleTransactions(el.transcriptInput.value);
        if (liveEntries.length > 0 && !isProcessingQueue) {
          populateEntryCard(liveEntries[0], 1, liveEntries.length);
        }
      });
    }

    if (el.reparseBtn) {
      el.reparseBtn.addEventListener("click", () => {
        const text = el.transcriptInput ? el.transcriptInput.value : "";
        const detected = extractMultipleTransactions(text);
        if (detected.length > 0) {
          enqueueEntriesOneByOne(detected);
        }
      });
    }

    [el.fieldBill, el.fieldReceived].forEach((input) => {
      if (input) {
        input.addEventListener("input", () => recalculateChangeAndValidate(true));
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
        if (action === "delete") deleteTransaction(id, btn);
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
        transactions = [];
        renderLedgerAndDashboard();
        showAlert("success", "All rows cleared from Transactional History.");
        if (appsScriptUrl) {
          sendSheetMutation({ action: "clearAll" });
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
    initSpeechRecognition();
    bindEvents();
    fetchSheetTransactions();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
