(() => {
  const APP_VERSION = "1.4.1";
  const STORAGE_KEY = "medical_shop_entries_v1";
  const VERSION_LOG_KEY = "medical_shop_version_history_v1";
  const THEME_KEY = "medical_shop_theme";
  const SCRIPT_URL_STORAGE_KEY = "medical_shop_apps_script_url";

  // DOM Elements
  const langSelect = document.getElementById("langSelect");
  const recordBtn = document.getElementById("recordBtn");
  const recordBtnText = document.getElementById("recordBtnText");
  const voiceStatus = document.getElementById("voiceStatus");
  const micMeter = document.getElementById("micMeter");
  const entryInput = document.getElementById("entryInput");
  const addEntryBtn = document.getElementById("addEntryBtn");
  const dateFilter = document.getElementById("dateFilter");
  const searchInput = document.getElementById("searchInput");
  const transactionsBody = document.getElementById("transactionsBody");
  const emptyState = document.getElementById("emptyState");
  const totalBillEl = document.getElementById("totalBill");
  const totalReceivedEl = document.getElementById("totalReceived");
  const totalChangeEl = document.getElementById("totalChange");
  const syncStatus = document.getElementById("syncStatus");
  const themeToggleBtn = document.getElementById("themeToggleBtn");

  // Buttons & Modals
  const loadSheetBtn = document.getElementById("loadSheetBtn");
  const exportExcelBtn = document.getElementById("exportExcelBtn");
  const backupJsonBtn = document.getElementById("backupJsonBtn");
  const restoreJsonInput = document.getElementById("restoreJsonInput");
  const clearAllBtn = document.getElementById("clearAllBtn");

  const editModal = document.getElementById("editModal");
  const editId = document.getElementById("editId");
  const editProduct = document.getElementById("editProduct");
  const editBill = document.getElementById("editBill");
  const editReceived = document.getElementById("editReceived");
  const cancelEditBtn = document.getElementById("cancelEditBtn");
  const saveEditBtn = document.getElementById("saveEditBtn");

  const clearModal = document.getElementById("clearModal");
  const cancelClearBtn = document.getElementById("cancelClearBtn");
  const confirmClearBtn = document.getElementById("confirmClearBtn");

  // State
  let entries = loadLocalEntries();
  let isRecording = false;
  let manualStop = false;
  let recognition = null;
  let audioContext = null;
  let mediaStream = null;
  let meterRAF = null;

  // Dynamic Configuration Resolver
  function isValidScriptUrl(url) {
    if (typeof url !== "string") return false;
    const trimmed = url.trim();
    if (!trimmed || trimmed.includes("__APPS_SCRIPT_URL__") || trimmed.includes("${{")) {
      return false;
    }
    return /^https:\/\/script\.google\.com\/macros\/s\/[^/]+\/exec(?:\?.*)?$/i.test(trimmed) ||
      /^https:\/\/script\.googleusercontent\.com\/macros\/s\/[^/]+\/exec(?:\?.*)?$/i.test(trimmed);
  }

  function getAppsScriptUrl() {
    const candidates = [
      window.APP_CONFIG && window.APP_CONFIG.APPS_SCRIPT_URL,
      window.APP_CONFIG && window.APP_CONFIG.appsScriptUrl,
      window.APPS_SCRIPT_URL,
      document.querySelector('meta[name="apps-script-url"]')?.getAttribute("content"),
      new URLSearchParams(window.location.search).get("scriptUrl"),
      localStorage.getItem(SCRIPT_URL_STORAGE_KEY)
    ];

    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim()) {
        const cleaned = candidate.trim();
        if (isValidScriptUrl(cleaned) || /^https?:\/\//i.test(cleaned)) {
          return cleaned;
        }
      }
    }
    return "";
  }

  function setAppsScriptUrl(url) {
    const cleaned = (url || "").trim();
    if (!cleaned) {
      localStorage.removeItem(SCRIPT_URL_STORAGE_KEY);
      return "";
    }
    localStorage.setItem(SCRIPT_URL_STORAGE_KEY, cleaned);
    window.APP_CONFIG = { ...(window.APP_CONFIG || {}), APPS_SCRIPT_URL: cleaned };
    return cleaned;
  }

  function promptForScriptUrlIfMissing() {
    const current = getAppsScriptUrl();
    if (current) return current;
    const entered = window.prompt(
      "Google Apps Script Web App URL is not configured.\nPaste your deployment URL (https://script.google.com/macros/s/.../exec):"
    );
    if (entered && entered.trim()) {
      return setAppsScriptUrl(entered.trim());
    }
    return "";
  }

  window.MedicalShopConfig = {
    getUrl: getAppsScriptUrl,
    setUrl: setAppsScriptUrl,
    clearUrl: () => setAppsScriptUrl("")
  };

  // Date & Time Helpers
  function getTodayISO() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function formatDisplayDate(isoDate) {
    const [y, m, d] = isoDate.split("-");
    return `${d}-${m}-${y}`;
  }

  function getCurrentTime() {
    return new Date().toLocaleTimeString("en-IN", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: true
    });
  }

  if (dateFilter) dateFilter.value = getTodayISO();

  // Version Tracking Helpers
  function recordVersionCheckpoint(reason = "boot") {
    try {
      const history = JSON.parse(localStorage.getItem(VERSION_LOG_KEY)) || [];
      const last = history[0];
      if (!last || last.version !== APP_VERSION) {
        history.unshift({
          version: APP_VERSION,
          reason,
          timestamp: new Date().toISOString(),
          entryCount: entries.length
        });
        localStorage.setItem(VERSION_LOG_KEY, JSON.stringify(history.slice(0, 20)));
      }
    } catch {
      // Ignore storage quota issues
    }
  }

  function renderVersionBadge() {
    const existing = document.getElementById("appVersionBadge");
    if (existing) {
      existing.textContent = `v${APP_VERSION}`;
      return;
    }
    const headerTitle = document.querySelector(".header-title");
    if (headerTitle) {
      const badge = document.createElement("span");
      badge.id = "appVersionBadge";
      badge.className = "sync-badge offline";
      badge.textContent = `v${APP_VERSION}`;
      badge.title = `MedicalShop_CashRegister v${APP_VERSION}`;
      headerTitle.appendChild(badge);
    }
  }

  window.MedicalShopVersion = {
    version: APP_VERSION,
    history: () => JSON.parse(localStorage.getItem(VERSION_LOG_KEY) || "[]")
  };

  // Theme Initialization
  if (localStorage.getItem(THEME_KEY) === "dark") {
    document.body.classList.add("dark-mode");
    if (themeToggleBtn) themeToggleBtn.textContent = "☀️";
  }

  if (themeToggleBtn) {
    themeToggleBtn.addEventListener("click", () => {
      const isDark = document.body.classList.toggle("dark-mode");
      themeToggleBtn.textContent = isDark ? "☀️" : "🌙";
      localStorage.setItem(THEME_KEY, isDark ? "dark" : "light");
    });
  }

  // Multilingual Spoken Number Parser
  const WORD_NUM_MAP = {
    "zero": 0, "झिरो": 0, "शून्य": 0,
    "one": 1, "वन": 1, "एक": 1,
    "two": 2, "टू": 2, "दोन": 2, "दो": 2,
    "three": 3, "थ्री": 3, "तीन": 3,
    "four": 4, "फोर": 4, "चार": 4,
    "five": 5, "फाइव्ह": 5, "पाच": 5, "पांच": 5,
    "six": 6, "सिक्स": 6, "सहा": 6, "छह": 6,
    "seven": 7, "सेव्हन": 7, "सात": 7,
    "eight": 8, "एट": 8, "आठ": 8,
    "nine": 9, "नाईन": 9, "नऊ": 9, "नौ": 9,
    "ten": 10, "टेन": 10, "दहा": 10, "दस": 10,
    "twenty": 20, "ट्वेंटी": 20, "वीस": 20, "बीस": 20,
    "thirty": 30, "थर्टी": 30, "तीस": 30,
    "forty": 40, "फोर्टी": 40, "चाळीस": 40, "चालीस": 40,
    "fifty": 50, "फिफ्टी": 50, "पन्नास": 50, "पचास": 50,
    "sixty": 60, "सिक्स्टी": 60, "साठ": 60,
    "seventy": 70, "सेव्हेंटी": 70, "सत्तर": 70,
    "eighty": 80, "एटी": 80, "ऐंशी": 80, "अस्सी": 80,
    "ninety": 90, "नाईंटी": 90, "नव्वद": 90, "नब्बे": 90,
    "hundred": 100, "हंड्रेड": 100, "शंभर": 100, "सौ": 100, "शे": 100,
    "two hundred": 200, "दोनशे": 200,
    "five hundred": 500, "पाचशे": 500,
    "thousand": 1000, "थाउजंड": 1000, "हजार": 1000
  };

  function normalizeSpokenNumbers(text) {
    let out = text.toLowerCase();
    out = out.replace(/वन\s+हंड्रेड/g, "100");
    out = out.replace(/टू\s+हंड्रेड/g, "200");
    out = out.replace(/फाईव्ह\s+हंड्रेड|फाइव्ह\s+हंड्रेड/g, "500");
    out = out.replace(/एक\s+शे|एक\s+शंभर/g, "100");

    const devDigits = "०१२३४५६७८९";
    out = out.replace(/[०-९]/g, (d) => devDigits.indexOf(d));

    Object.keys(WORD_NUM_MAP)
      .sort((a, b) => b.length - a.length)
      .forEach((word) => {
        const regex = new RegExp(`(^|\\s)${word}(?=\\s|$)`, "gi");
        out = out.replace(regex, `$1${WORD_NUM_MAP[word]}`);
      });

    return out;
  }

  function parseEntryText(rawText) {
    const normalized = normalizeSpokenNumbers(rawText.trim());
    const numbers = normalized.match(/\d+(?:\.\d+)?/g);
    if (!numbers || numbers.length === 0) return null;

    const billAmount = parseFloat(numbers[0]) || 0;
    const receivedAmount = numbers.length >= 2 ? parseFloat(numbers[1]) || 0 : billAmount;
    const change = receivedAmount > billAmount ? +(receivedAmount - billAmount).toFixed(2) : 0;

    let product = rawText
      .replace(/received|rec|given|paid|change|rs|rupees|रुपये|मिळाले|दिले|दिये|मिले/gi, "")
      .replace(/[०-९\d.,]+/g, "")
      .trim();

    if (!product) product = "General Item";
    return { product, billAmount, receivedAmount, change };
  }

  // Local Storage Helpers
  function loadLocalEntries() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY)) || [];
    } catch {
      return [];
    }
  }

  function saveLocalEntries() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
  }

  // Google Sheets Sync Helpers
  function setSyncBadge(state, label) {
    if (!syncStatus) return;
    syncStatus.className = `sync-badge ${state}`;
    syncStatus.textContent = label;
    syncStatus.title = getAppsScriptUrl() ? `Endpoint: ${getAppsScriptUrl()}` : "No Apps Script URL configured";
  }

  async function syncToSheetAsync(action, payload) {
    const scriptUrl = getAppsScriptUrl();
    if (!scriptUrl) {
      setSyncBadge("offline", "Local");
      return;
    }
    setSyncBadge("syncing", "Syncing...");
    try {
      await fetch(scriptUrl, {
        method: "POST",
        mode: "no-cors",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, version: APP_VERSION, ...payload })
      });
      setSyncBadge("online", "Synced");
    } catch (err) {
      console.error("Sheet sync error:", err);
      setSyncBadge("offline", "Offline");
    }
  }

  async function loadFromSheetByDate(isoDate, allowPrompt = true) {
    let scriptUrl = getAppsScriptUrl();
    if (!scriptUrl && allowPrompt) {
      scriptUrl = promptForScriptUrlIfMissing();
    }
    if (!scriptUrl) {
      setSyncBadge("offline", "No URL");
      alert("Google Apps Script URL is not configured. Set window.APP_CONFIG.APPS_SCRIPT_URL or save it via MedicalShopConfig.setUrl(url).");
      return;
    }

    setSyncBadge("syncing", "Loading...");
    try {
      const separator = scriptUrl.includes("?") ? "&" : "?";
      const res = await fetch(`${scriptUrl}${separator}date=${encodeURIComponent(isoDate)}`);
      const data = await res.json();
      if (Array.isArray(data)) {
        const otherDates = entries.filter((e) => e.date !== isoDate);
        entries = [...otherDates, ...data];
        saveLocalEntries();
        renderTable();
        setSyncBadge("online", "Synced");
      } else {
        throw new Error("Expected array response from Apps Script");
      }
    } catch (err) {
      console.error("Load error:", err);
      setSyncBadge("offline", "Sync Failed");
      alert("Could not load entries from Google Sheet. Check Web App deployment permissions and URL.");
    }
  }

  // Add Entry
  function handleAddEntry(rawText = null) {
    const text = (rawText !== null ? rawText : entryInput.value).trim();
    if (!text) return;

    const parsed = parseEntryText(text);
    if (!parsed || !(parsed.billAmount > 0)) {
      voiceStatus.textContent = "Please include a valid Bill Amount (> 0).";
      return;
    }

    const newEntry = {
      id: "TXN-" + Date.now(),
      date: (dateFilter && dateFilter.value) || getTodayISO(),
      time: getCurrentTime(),
      product: parsed.product,
      billAmount: parsed.billAmount,
      receivedAmount: parsed.receivedAmount,
      change: parsed.change
    };

    entries.unshift(newEntry);
    saveLocalEntries();
    renderTable();
    entryInput.value = "";
    voiceStatus.textContent = `Saved: ${newEntry.product} — ₹${newEntry.billAmount}`;

    syncToSheetAsync("add", { entry: newEntry });
  }

  if (addEntryBtn) addEntryBtn.addEventListener("click", () => handleAddEntry());
  if (entryInput) {
    entryInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        handleAddEntry();
      }
    });
  }

  // Render Table & Totals
  function renderTable() {
    const selectedDate = dateFilter ? dateFilter.value : "";
    const query = searchInput ? searchInput.value.trim().toLowerCase() : "";

    const filtered = entries.filter((item) => {
      const matchDate = !selectedDate || item.date === selectedDate;
      const matchSearch =
        !query ||
        item.product.toLowerCase().includes(query) ||
        String(item.billAmount).includes(query) ||
        String(item.receivedAmount).includes(query);
      return matchDate && matchSearch;
    });

    transactionsBody.innerHTML = "";
    let sumBill = 0;
    let sumRec = 0;
    let sumChange = 0;

    filtered.forEach((item) => {
      sumBill += Number(item.billAmount) || 0;
      sumRec += Number(item.receivedAmount) || 0;
      sumChange += Number(item.change) || 0;

      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${item.time}</td>
        <td>${escapeHtml(item.product)}</td>
        <td><strong>₹${item.billAmount}</strong></td>
        <td>₹${item.receivedAmount}</td>
        <td>₹${item.change}</td>
        <td>
          <div class="row-actions">
            <button type="button" class="btn-sm" data-edit="${item.id}">Edit</button>
            <button type="button" class="btn-sm del" data-del="${item.id}">Del</button>
          </div>
        </td>
      `;
      transactionsBody.appendChild(tr);
    });

    emptyState.style.display = filtered.length === 0 ? "block" : "none";
    totalBillEl.textContent = `₹${sumBill.toFixed(2).replace(/\.00$/, "")}`;
    totalReceivedEl.textContent = `₹${sumRec.toFixed(2).replace(/\.00$/, "")}`;
    totalChangeEl.textContent = `₹${sumChange.toFixed(2).replace(/\.00$/, "")}`;
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (m) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    })[m]);
  }

  // Row Actions (Edit / Delete)
  transactionsBody.addEventListener("click", (e) => {
    const editTarget = e.target.getAttribute("data-edit");
    const delTarget = e.target.getAttribute("data-del");

    if (editTarget) {
      const item = entries.find((x) => x.id === editTarget);
      if (!item) return;
      editId.value = item.id;
      editProduct.value = item.product;
      editBill.value = item.billAmount;
      editReceived.value = item.receivedAmount;
      editModal.classList.remove("hidden");
    }

    if (delTarget) {
      entries = entries.filter((x) => x.id !== delTarget);
      saveLocalEntries();
      renderTable();
      syncToSheetAsync("delete", { id: delTarget });
    }
  });

  cancelEditBtn.addEventListener("click", () => editModal.classList.add("hidden"));
  saveEditBtn.addEventListener("click", () => {
    const id = editId.value;
    const bill = parseFloat(editBill.value) || 0;
    const rec = parseFloat(editReceived.value) || 0;
    if (!(bill > 0)) {
      alert("Bill Amount must be greater than 0.");
      return;
    }
    const idx = entries.findIndex((x) => x.id === id);
    if (idx !== -1) {
      entries[idx] = {
        ...entries[idx],
        product: editProduct.value.trim() || "General Item",
        billAmount: bill,
        receivedAmount: rec,
        change: rec > bill ? +(rec - bill).toFixed(2) : 0
      };
      saveLocalEntries();
      renderTable();
      syncToSheetAsync("update", { entry: entries[idx] });
    }
    editModal.classList.add("hidden");
  });

  // Filters & Toolbar
  if (dateFilter) dateFilter.addEventListener("change", renderTable);
  if (searchInput) searchInput.addEventListener("input", renderTable);
  if (loadSheetBtn) {
    loadSheetBtn.addEventListener("click", () => {
      loadFromSheetByDate((dateFilter && dateFilter.value) || getTodayISO(), true);
    });
  }

  // Export Excel (SheetJS)
  if (exportExcelBtn) {
    exportExcelBtn.addEventListener("click", () => {
      const selectedDate = (dateFilter && dateFilter.value) || getTodayISO();
      const dayEntries = entries.filter((e) => e.date === selectedDate);
      if (dayEntries.length === 0) {
        alert("No entries to export for this date.");
        return;
      }
      const rows = dayEntries.map((e) => ({
        ID: e.id,
        Date: e.date,
        Time: e.time,
        Product: e.product,
        "Bill Amount": e.billAmount,
        "Received Amount": e.receivedAmount,
        Change: e.change
      }));
      const ws = XLSX.utils.json_to_sheet(rows);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Sales");
      XLSX.writeFile(wb, `MedicalShop_${formatDisplayDate(selectedDate)}.xlsx`);
    });
  }

  // Backup / Restore JSON
  if (backupJsonBtn) {
    backupJsonBtn.addEventListener("click", () => {
      const payload = {
        version: APP_VERSION,
        exportedAt: new Date().toISOString(),
        entries
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `MedicalShop_v${APP_VERSION}_${formatDisplayDate(getTodayISO())}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });
  }

  if (restoreJsonInput) {
    restoreJsonInput.addEventListener("change", (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(reader.result);
          const restored = Array.isArray(parsed)
            ? parsed
            : Array.isArray(parsed && parsed.entries)
              ? parsed.entries
              : null;
          if (restored) {
            entries = restored;
            saveLocalEntries();
            renderTable();
            alert(`Restored ${restored.length} entries.`);
          } else {
            alert("Unrecognized JSON backup structure.");
          }
        } catch {
          alert("Invalid JSON backup file.");
        }
      };
      reader.readAsText(file);
      e.target.value = "";
    });
  }

  // Clear All Confirmation Modal
  if (clearAllBtn) clearAllBtn.addEventListener("click", () => clearModal.classList.remove("hidden"));
  if (cancelClearBtn) cancelClearBtn.addEventListener("click", () => clearModal.classList.add("hidden"));
  if (confirmClearBtn) {
    confirmClearBtn.addEventListener("click", () => {
      const selectedDate = dateFilter ? dateFilter.value : "";
      entries = selectedDate ? entries.filter((e) => e.date !== selectedDate) : [];
      saveLocalEntries();
      renderTable();
      clearModal.classList.add("hidden");
    });
  }

  // Continuous Voice Recording + Mic Meter
  async function startMicMeter() {
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      audioContext = new (window.AudioContext || window.webkitAudioContext)();
      const source = audioContext.createMediaStreamSource(mediaStream);
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const dataArray = new Uint8Array(analyser.frequencyBinCount);

      function updateMeter() {
        if (!isRecording) return;
        analyser.getByteFrequencyData(dataArray);
        const avg = dataArray.reduce((a, b) => a + b, 0) / dataArray.length;
        micMeter.style.width = `${Math.min(100, avg * 1.8)}%`;
        meterRAF = requestAnimationFrame(updateMeter);
      }
      updateMeter();
    } catch {
      // Ignore meter failure if SpeechRecognition already has access
    }
  }

  function stopMicMeter() {
    if (meterRAF) cancelAnimationFrame(meterRAF);
    if (micMeter) micMeter.style.width = "0%";
    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => t.stop());
      mediaStream = null;
    }
    if (audioContext) {
      audioContext.close().catch(() => {});
      audioContext = null;
    }
  }

  function setupRecognition() {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      voiceStatus.textContent = "Speech recognition not supported in this browser.";
      return null;
    }
    const rec = new SpeechRecognition();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = langSelect.value;

    rec.onstart = () => {
      voiceStatus.textContent = "Listening continuously... speak entries one by one.";
    };

    rec.onresult = (event) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const transcript = event.results[i][0].transcript.trim();
        if (event.results[i].isFinal) {
          entryInput.value = transcript;
          handleAddEntry(transcript);
        } else {
          interim += transcript + " ";
        }
      }
      if (interim) {
        entryInput.value = interim.trim();
      }
    };

    rec.onerror = (event) => {
      if (event.error === "no-speech") return;
      voiceStatus.textContent = `Mic error: ${event.error}`;
    };

    rec.onend = () => {
      if (isRecording && !manualStop) {
        try {
          rec.start();
        } catch {
          setTimeout(() => {
            if (isRecording && !manualStop) {
              try { rec.start(); } catch {}
            }
          }, 250);
        }
      }
    };

    return rec;
  }

  if (recordBtn) {
    recordBtn.addEventListener("click", () => {
      if (!isRecording) {
        manualStop = false;
        isRecording = true;
        recordBtn.classList.add("recording");
        recordBtnText.textContent = "Stop Voice";
        recognition = setupRecognition();
        if (recognition) {
          try { recognition.start(); } catch {}
          startMicMeter();
        }
      } else {
        manualStop = true;
        isRecording = false;
        recordBtn.classList.remove("recording");
        recordBtnText.textContent = "Start Voice";
        if (recognition) {
          try { recognition.stop(); } catch {}
        }
        stopMicMeter();
        voiceStatus.textContent = "Stopped.";
      }
    });
  }

  if (langSelect) {
    langSelect.addEventListener("change", () => {
      if (recognition) recognition.lang = langSelect.value;
    });
  }

  // Initial Render
  renderVersionBadge();
  recordVersionCheckpoint("init");
  setSyncBadge(getAppsScriptUrl() ? "online" : "offline", getAppsScriptUrl() ? "Configured" : "Local");
  renderTable();
})();
