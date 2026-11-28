const $ = id => document.getElementById(id);

let running = false;
let selectedPair = null;
let countdownTimer = null;
let nextCheckTimer = null;
let requestController = null;
let currentAnalysis = null;

let weakCount = 0;
let errorCount = 0;
let scanBusy = false;


const PAIRS = [
  "EUR/USD",
  "GBP/USD",
  "USD/JPY",
  "AUD/USD",
  "USD/CAD",
  "EUR/GBP"
];

function setStatus(text, color = "yellow") {
  $("statusText").textContent = text;

  const dot = document.querySelector(".status-dot");

  if (dot) {
    dot.style.background =
      color === "green" ? "#20d99a" :
      color === "red" ? "#ff6178" :
      "#ffbd59";
  }
}

function setSignal(signal, subtitle = "") {
  const el = $("signal");

  el.textContent = signal || "WAIT";

  el.className = "signal-value " +
    (signal === "BUY" ? "call" :
     signal === "SELL" ? "put" : "wait");

  $("signalSubtitle").textContent = subtitle;
}

function formatPrice(value, pair) {
  if (value == null || !Number.isFinite(Number(value))) {
    return "--";
  }

  const digits = pair && pair.includes("JPY") ? 3 : 6;

  return Number(value).toFixed(digits);
}

function formatTime(date) {
  return new Date(date).toLocaleTimeString();
}


// -----------------------------
// LOCAL SIGNAL RESULT TRACKER
// -----------------------------

const HISTORY_KEY = "personalBotSignalHistoryV1";

function loadTradeStore() {
  try {
    const parsed = JSON.parse(localStorage.getItem(HISTORY_KEY) || "{}");
    return {
      trades: Array.isArray(parsed.trades) ? parsed.trades : [],
      seen: Array.isArray(parsed.seen) ? parsed.seen : []
    };
  } catch (_) {
    return { trades: [], seen: [] };
  }
}

function saveTradeStore(store) {
  try {
    store.trades = store.trades.slice(-500);
    store.seen = store.seen.slice(-700);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(store));
  } catch (_) {
    $("performanceNote").textContent = "ব্রাউজারে History সংরক্ষণ করা যায়নি। Browser storage পরীক্ষা করুন।";
  }
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

function renderPerformance() {
  const store = loadTradeStore();
  const trades = store.trades;
  const wins = trades.filter(x => x.result === "WIN").length;
  const losses = trades.filter(x => x.result === "LOSS").length;
  const draws = trades.filter(x => x.result === "DRAW").length;
  const pending = trades.filter(x => x.result === "PENDING").length;
  const decided = wins + losses;
  const total = trades.length;

  $("totalSignals").textContent = total;
  $("winSignals").textContent = wins;
  $("lossSignals").textContent = losses;
  $("drawSignals").textContent = draws;
  $("pendingSignals").textContent = pending;
  $("winRate").textContent = decided ? (wins / decided * 100).toFixed(1) + "%" : "--";

  const recent = [...trades].reverse().slice(0, 8);
  $("signalHistory").innerHTML = recent.length ? recent.map(trade => {
    const when = trade.entryTime ? new Date(trade.entryTime).toLocaleString() : new Date(trade.createdAt).toLocaleString();
    const entry = trade.entryPrice == null ? "Entry অপেক্ষমাণ" : "Entry " + escapeHtml(trade.entryPrice);
    return `<div class="history-row"><div class="history-main"><strong>${escapeHtml(trade.pair)} · ${escapeHtml(trade.side)}</strong><span>${escapeHtml(when)} · ${entry}</span></div><span class="history-result ${escapeHtml(trade.result)}">${escapeHtml(trade.result)}</span></div>`;
  }).join("") : '<div class="history-empty">এখনো কোনো সিগন্যালের ফলাফল নেই।</div>';

  const byStrategy = new Map();
  for (const trade of trades) {
    if (!["WIN", "LOSS", "DRAW"].includes(trade.result)) continue;
    for (const name of new Set(trade.strategies || [])) {
      if (!byStrategy.has(name)) byStrategy.set(name, { win: 0, loss: 0, draw: 0 });
      const row = byStrategy.get(name);
      if (trade.result === "WIN") row.win++;
      else if (trade.result === "LOSS") row.loss++;
      else row.draw++;
    }
  }
  const strategyRows = [...byStrategy.entries()].sort((a,b) => (b[1].win+b[1].loss+b[1].draw) - (a[1].win+a[1].loss+a[1].draw)).slice(0, 10);
  $("strategyHistory").innerHTML = strategyRows.length ? strategyRows.map(([name, row]) => {
    const count = row.win + row.loss + row.draw;
    const rate = row.win + row.loss ? (row.win / (row.win + row.loss) * 100).toFixed(0) + "%" : "--";
    return `<div class="history-row"><div class="history-main"><strong>${escapeHtml(name)}</strong><span>WIN ${row.win} · LOSS ${row.loss} · DRAW ${row.draw}</span></div><span class="history-result">${rate}<small> / ${count}</small></span></div>`;
  }).join("") : '<div class="history-empty">Strategy ফলাফল জমা হলে এখানে দেখা যাবে।</div>';
}

function updateTradeResults(result) {
  if (!result || result.dataStatus !== "VALID" || !Array.isArray(result.recentCandles)) return;
  const store = loadTradeStore();

  // Resolve any pending trade only when its exact entry candle is available.
  for (const trade of store.trades) {
    if (trade.result !== "PENDING" || trade.pair !== result.pair) continue;
    const candle = result.recentCandles.find(c => Number(c.time) === Number(trade.entryTime));
    if (!candle) continue;
    trade.entryPrice = Number(candle.open);
    trade.exitPrice = Number(candle.close);
    if (candle.close === candle.open) trade.result = "DRAW";
    else if (trade.side === "BUY") trade.result = candle.close > candle.open ? "WIN" : "LOSS";
    else trade.result = candle.close < candle.open ? "WIN" : "LOSS";
    trade.completedAt = new Date().toISOString();
  }

  // One result record per market, direction and evaluated signal candle.
  if (result.signal === "BUY" || result.signal === "SELL") {
    const signalCandleTime = Number(result.signalCandleTime || result.lastClosedCandle?.time || 0);
    const key = `${result.pair}|${result.signal}|${signalCandleTime}`;
    if (signalCandleTime && !store.seen.includes(key)) {
      const analysisMs = Date.parse(result.analysisTime || new Date().toISOString());
      const entryTime = Math.floor(analysisMs / 60000) * 60000 + 60000;
      store.seen.push(key);
      store.trades.push({
        id: key,
        pair: result.pair,
        side: result.signal,
        result: "PENDING",
        signalCandleTime,
        entryTime,
        createdAt: new Date().toISOString(),
        entryPrice: null,
        exitPrice: null,
        technicalScore: result.technicalScore,
        strategies: result.matchedStrategies || []
      });
    }
  }

  saveTradeStore(store);
  renderPerformance();
}


// -----------------------------
// API REQUEST
// -----------------------------

async function apiRequest(url, body = null) {
  const controller = new AbortController();
  requestController = controller;

  const timeout = setTimeout(
    () => controller.abort(),
    180000
  );

  try {
    const response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: {
        "Content-Type": "application/json"
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });

    const data = await response.json();

    if (!response.ok || data.success === false) {
      const error = new Error(
        data.message || "সার্ভারের সঙ্গে যোগাযোগ করা যায়নি।"
      );

      error.status = response.status;
      error.data = data;

      throw error;
    }

    return data;

  } finally {
    clearTimeout(timeout);

    if (requestController === controller) {
      requestController = null;
    }
  }
}



// -----------------------------
// SHOW ANALYSIS
// -----------------------------

function showAnalysis(result) {
  if (!result || result.dataStatus !== "VALID") {
    setSignal("WAIT", "যাচাইকৃত বাজারের তথ্য পাওয়া যায়নি");

    $("marketPrice").textContent = "--";
    $("confidence").textContent = "--%";

    $("analysisReason").textContent =
      result?.reason || "বাজারের তথ্য পাওয়া যায়নি।";

    $("priceStatus").textContent =
      "সঠিক তথ্যের অপেক্ষায়";

    return;
  }

  selectedPair = result.pair;
  currentAnalysis = result;

  $("selectedMarket").textContent = result.pair;

  $("marketPrice").textContent =
    formatPrice(result.price, result.pair);

  $("priceStatus").textContent =
    "শেষ সম্পন্ন ক্যান্ডেলের দাম";

  let subtitle = "বাজার বিশ্লেষণ সম্পন্ন";

  if (result.signal === "BUY") {
    subtitle = "দাম বাড়ার পক্ষে সংকেত";
  } else if (result.signal === "SELL") {
    subtitle = "দাম কমার পক্ষে সংকেত";
  } else {
    subtitle = "এখন ভালো সুযোগ নেই";
  }

  setSignal(result.signal, subtitle);

  $("confidence").textContent =
    result.technicalScore + "%";

  $("analysisReason").textContent =
    result.reason || "বিশ্লেষণ সম্পন্ন হয়েছে।";

  $("analysisStatus").textContent =
    "বিশ্লেষণ সফলভাবে সম্পন্ন হয়েছে";

  $("lastAnalysisTime").textContent =
    formatTime(new Date());

  $("marketSelectionStatus").textContent =
    "আপনার নির্বাচিত মার্কেট: " + result.pair;

}


// -----------------------------
// SHOW ERROR
// -----------------------------

function showError(message) {
  setSignal("WAIT", "সংকেত যাচাই করা যায়নি");

  $("analysisReason").textContent = message;

  $("analysisStatus").textContent =
    "বিশ্লেষণ করা যায়নি";

  $("marketPrice").textContent = "--";
  $("confidence").textContent = "--%";

  $("priceStatus").textContent =
    "সঠিক তথ্যের অপেক্ষায়";
}



// -----------------------------
// ANALYZE ONLY USER-SELECTED MARKET
// -----------------------------

async function analyzeChosenMarket() {
  if (!running || !selectedPair || scanBusy) return;

  scanBusy = true;
  const pairToCheck = selectedPair;

  $("analysisStatus").textContent =
    pairToCheck + " মার্কেট বিশ্লেষণ করা হচ্ছে...";

  try {
    const data = await apiRequest(
      "/api/analyze?pair=" + encodeURIComponent(pairToCheck)
    );
    if (!running || selectedPair !== pairToCheck) return;

    const result = data.result;
    if (!result || result.dataStatus !== "VALID") {
      throw new Error(result?.reason || "নির্বাচিত মার্কেটের যাচাইকৃত তথ্য পাওয়া যায়নি।");
    }

    currentAnalysis = result;
    errorCount = 0;
    weakCount = 0;
    updateTradeResults(result);
    showAnalysis(result);

    setStatus("Selected market locked", "green");
    $("analysisStatus").textContent =
      pairToCheck + " বিশ্লেষণ সম্পন্ন। পরবর্তী চেকও শুধু এই মার্কেটে হবে।";
  } catch (error) {
    if (!running) return;
    showError(error.message);
    setStatus("Analysis error", "red");
  } finally {
    scanBusy = false;
  }
  if (running) scheduleNextCheck();
}


// -----------------------------
// RECHECK SELECTED MARKET
// -----------------------------

async function recheckSelectedMarket() {
  if (!running || !selectedPair) return;

  const pairToCheck = selectedPair;
  $("analysisStatus").textContent =
    pairToCheck + " মার্কেট আবার বিশ্লেষণ করা হচ্ছে...";

  try {
    const data = await apiRequest(
      "/api/analyze?pair=" + encodeURIComponent(pairToCheck)
    );
    if (!running || selectedPair !== pairToCheck) return;

    const result = data.result;
    if (!result || result.dataStatus !== "VALID") {
      throw new Error("নির্বাচিত মার্কেটের যাচাইকৃত তথ্য পাওয়া যায়নি।");
    }

    currentAnalysis = result;
    errorCount = 0;
    updateTradeResults(result);
    showAnalysis(result);

    if (result.signal === "BUY" || result.signal === "SELL") {
      setStatus("Selected market signal verified", "green");
      $("analysisStatus").textContent =
        pairToCheck + " — নির্বাচিত মার্কেটের সিগন্যাল আপডেট হয়েছে।";
    } else {
      setStatus("Waiting on selected market", "yellow");
      $("analysisStatus").textContent =
        pairToCheck + " — এখন শক্তিশালী সেটআপ নেই। এই মার্কেটেই অপেক্ষা চলছে।";
    }
  } catch (error) {
    if (!running) return;
    errorCount++;
    setSignal("WAIT", "নির্বাচিত মার্কেটের নতুন তথ্যের অপেক্ষা");
    $("analysisReason").textContent =
      pairToCheck + " মার্কেটের ডেটা এখন পাওয়া যাচ্ছে না। অন্য মার্কেটে যাওয়া হবে না। " +
      (error.message || "");
    $("analysisStatus").textContent = "নির্বাচিত মার্কেটেই পুনরায় চেষ্টা হবে";
    setStatus("Selected market data error", "red");
  }

  if (running) scheduleNextCheck();
}



// -----------------------------
// COUNTDOWN
// -----------------------------

function getSecondsUntilCheck() {
  const now = new Date();

  const target = new Date(now);

  target.setMinutes(now.getMinutes() + 1);
  target.setSeconds(50, 0);

  return Math.max(
    0,
    target.getTime() - now.getTime()
  );
}

function updateCountdown() {
  if (!running) return;

  const remaining = getSecondsUntilCheck();

  const totalSeconds = Math.ceil(remaining / 1000);

  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;

  $("nextSignalCheck").textContent =
    String(minutes).padStart(2, "0") +
    ":" +
    String(seconds).padStart(2, "0");
}

function scheduleNextCheck() {
  clearInterval(countdownTimer);
  clearTimeout(nextCheckTimer);

  if (!running) return;

  updateCountdown();

  countdownTimer = setInterval(
    updateCountdown,
    250
  );

  const delay = getSecondsUntilCheck();

  nextCheckTimer = setTimeout(async () => {
    if (!running) return;

    clearInterval(countdownTimer);

    await recheckSelectedMarket();

  }, delay);
}


// -----------------------------
// START
// -----------------------------

async function startAnalysis() {
  if (running) return;

  const chosenPair = $("marketSelect").value;

  if (!chosenPair) {
    $("analysisReason").textContent =
      "বিশ্লেষণ শুরু করার আগে উপরের তালিকা থেকে একটি মার্কেট নির্বাচন করুন।";
    $("analysisStatus").textContent = "মার্কেট নির্বাচন প্রয়োজন";
    $("marketSelect").focus();
    return;
  }

  running = true;
  selectedPair = chosenPair;
  currentAnalysis = null;
  weakCount = 0;
  errorCount = 0;

  $("startAnalysis").disabled = true;
  $("stopAnalysis").disabled = false;
  $("marketSelect").disabled = true;

  $("selectedMarket").textContent = selectedPair;
  $("marketPrice").textContent = "--";
  $("confidence").textContent = "--%";
  $("marketSelectionStatus").textContent =
    "লক করা মার্কেট: " + selectedPair + " — অন্য মার্কেটে স্বয়ংক্রিয়ভাবে যাবে না।";

  setSignal("WAIT", "নির্বাচিত মার্কেট বিশ্লেষণ করা হচ্ছে");
  $("analysisReason").textContent =
    selectedPair + " মার্কেটের ডেটা ও Strategy বিশ্লেষণ করা হচ্ছে...";
  $("analysisStatus").textContent = "নির্বাচিত মার্কেট বিশ্লেষণ চলছে";
  setStatus("Analyzing selected market", "yellow");

  await analyzeChosenMarket();

  if (running) $("startAnalysis").disabled = false;
}


// -----------------------------
// STOP
// -----------------------------

function stopAnalysis() {
  running = false;

  clearInterval(countdownTimer);
  clearTimeout(nextCheckTimer);

  if (requestController) {
    requestController.abort();
  }

  $("startAnalysis").disabled = false;
  $("stopAnalysis").disabled = true;
  $("marketSelect").disabled = false;

  $("analysisStatus").textContent =
    "বিশ্লেষণ বন্ধ করা হয়েছে";

  $("nextSignalCheck").textContent = "--";

  setStatus("Stopped");
}


// -----------------------------
// BACKEND HEALTH
// -----------------------------

async function checkHealth() {
  try {
    const data = await apiRequest("/api/health");

    if (data.twelveDataConfigured) {
      setStatus("Backend connected", "green");
    } else {
      setStatus("API key missing", "red");
    }

  
  } catch (error) {
    setStatus("Backend disconnected", "red");
  }
}


// -----------------------------
// BUTTON EVENTS
// -----------------------------

$("startAnalysis").addEventListener(
  "click",
  startAnalysis
);

$("stopAnalysis").addEventListener(
  "click",
  stopAnalysis
);

$("marketSelect").addEventListener("change", event => {
  if (running) return;

  selectedPair = event.target.value || null;
  currentAnalysis = null;
  $("selectedMarket").textContent = selectedPair || "Waiting...";
  $("marketPrice").textContent = "--";
  $("confidence").textContent = "--%";
  setSignal("WAIT", "বিশ্লেষণ শুরুর অপেক্ষায়");

  $("marketSelectionStatus").textContent = selectedPair
    ? "নির্বাচিত মার্কেট: " + selectedPair + "। START ANALYSIS চাপলে শুধু এই মার্কেট বিশ্লেষণ হবে।"
    : "এখনো কোনো মার্কেট নির্বাচন করা হয়নি।";

});



window.addEventListener("beforeunload", () => {
  stopAnalysis();
});


// -----------------------------
// INITIAL CONNECTION
// -----------------------------

renderPerformance();
checkHealth();
