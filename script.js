const $ = id => document.getElementById(id);

let running = false;
let selectedPair = null;
let countdownTimer = null;
let nextCheckTimer = null;
let requestController = null;
let currentAnalysis = null;
let scanBusy = false;
let lastDisplayedSignalKey = "";
let signalFlashTimer = null;

const HISTORY_KEY = "personalBotSignalHistoryV1";
const PAIRS = ["EUR/USD", "GBP/USD", "USD/JPY", "AUD/USD", "USD/CAD", "EUR/GBP"];

// -----------------------------
// NAVIGATION
// -----------------------------
function showPage(pageName) {
  document.querySelectorAll(".page-view").forEach(view => {
    const active = view.dataset.view === pageName;
    view.classList.toggle("active", active);
    view.hidden = !active;
  });
  document.querySelectorAll(".nav-item").forEach(button => {
    button.classList.toggle("active", button.dataset.page === pageName);
  });
}

document.querySelectorAll(".nav-item").forEach(button => {
  button.addEventListener("click", () => showPage(button.dataset.page));
});

// -----------------------------
// COMMON UI
// -----------------------------
function setStatus(text, color = "yellow") {
  $("statusText").textContent = text;
  const dot = document.querySelector(".status-dot");
  if (dot) {
    dot.style.background = color === "green" ? "#20d99a" : color === "red" ? "#ff6178" : "#ffbd59";
  }
}

function setSignal(signal, subtitle = "", isNew = false) {
  const el = $("signal");
  el.textContent = signal || "WAIT";
  el.className = "signal-value " + (signal === "BUY" ? "call" : signal === "SELL" ? "put" : "wait");
  $("signalSubtitle").textContent = subtitle;

  const badge = $("signalNewBadge");
  clearTimeout(signalFlashTimer);
  badge.hidden = true;
  if (isNew && (signal === "BUY" || signal === "SELL")) {
    badge.hidden = false;
    signalFlashTimer = setTimeout(() => { badge.hidden = true; }, 5000);
  }
}

function formatPrice(value, pair) {
  if (value == null || !Number.isFinite(Number(value))) return "--";
  return Number(value).toFixed(pair && pair.includes("JPY") ? 3 : 6);
}

function formatTime(date) {
  return new Date(date).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function directionLabel(value) {
  if (value === "UP" || value === "BUY") return "BULLISH";
  if (value === "DOWN" || value === "SELL") return "BEARISH";
  if (value === "SIDEWAYS") return "SIDEWAYS";
  return value || "--";
}

// -----------------------------
// LOCAL SIGNAL RESULT TRACKER
// -----------------------------
function bangladeshDayKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function loadTradeStore() {
  const today = bangladeshDayKey();
  try {
    const parsed = JSON.parse(localStorage.getItem(HISTORY_KEY) || "{}");
    // Daily board: discard previous Bangladesh day's signals and de-duplication keys.
    if (parsed.dayKey !== today) return { dayKey: today, trades: [], seen: [] };
    return {
      dayKey: today,
      trades: Array.isArray(parsed.trades) ? parsed.trades : [],
      seen: Array.isArray(parsed.seen) ? parsed.seen : []
    };
  } catch (_) {
    return { dayKey: today, trades: [], seen: [] };
  }
}

function saveTradeStore(store) {
  try {
    store.dayKey = bangladeshDayKey();
    store.trades = store.trades.slice(-500);
    store.seen = store.seen.slice(-700);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(store));
  } catch (_) {
    $("performanceNote").textContent = "ব্রাউজারে History সংরক্ষণ করা যায়নি। Browser storage পরীক্ষা করুন।";
  }
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function renderPerformance() {
  const store = loadTradeStore();
  const trades = store.trades;
  const wins = trades.filter(x => x.result === "WIN").length;
  const losses = trades.filter(x => x.result === "LOSS").length;
  const draws = trades.filter(x => x.result === "DRAW").length;
  const pending = trades.filter(x => x.result === "PENDING").length;
  const decided = wins + losses;

  $("totalSignals").textContent = trades.length;
  $("winSignals").textContent = wins;
  $("lossSignals").textContent = losses;
  $("drawSignals").textContent = draws;
  $("pendingSignals").textContent = pending;
  $("winRate").textContent = decided ? (wins / decided * 100).toFixed(1) + "%" : "--";

  const recent = [...trades].reverse().slice(0, 20);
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
  const strategyRows = [...byStrategy.entries()].sort((a, b) => (b[1].win + b[1].loss + b[1].draw) - (a[1].win + a[1].loss + a[1].draw));
  $("strategyHistory").innerHTML = strategyRows.length ? strategyRows.map(([name, row]) => {
    const count = row.win + row.loss + row.draw;
    const rate = row.win + row.loss ? (row.win / (row.win + row.loss) * 100).toFixed(0) + "%" : "--";
    return `<div class="history-row"><div class="history-main"><strong>${escapeHtml(name)}</strong><span>WIN ${row.win} · LOSS ${row.loss} · DRAW ${row.draw}</span></div><span class="history-result">${rate}<small> / ${count}</small></span></div>`;
  }).join("") : '<div class="history-empty">Strategy ফলাফল জমা হলে এখানে দেখা যাবে।</div>';
}

function updateTradeResults(result) {
  if (!result || result.dataStatus !== "VALID" || !Array.isArray(result.recentCandles)) return;
  const store = loadTradeStore();

  // Settle each pending result only from the exact next 1-minute candle.
  for (const trade of store.trades) {
    if (trade.result !== "PENDING" || trade.pair !== result.pair) continue;
    const candle = result.recentCandles.find(c => Number(c.time) === Number(trade.entryTime));
    if (!candle) continue;
    trade.entryPrice = Number(candle.open);
    trade.exitPrice = Number(candle.close);
    if (Number(candle.close) === Number(candle.open)) trade.result = "DRAW";
    else if (trade.side === "BUY") trade.result = candle.close > candle.open ? "WIN" : "LOSS";
    else trade.result = candle.close < candle.open ? "WIN" : "LOSS";
    trade.completedAt = new Date().toISOString();
  }

  if (result.signal === "BUY" || result.signal === "SELL") {
    const signalCandleTime = Number(result.signalCandleTime || result.lastClosedCandle?.time || 0);
    const key = `${result.pair}|${result.signal}|${signalCandleTime}`;
    if (signalCandleTime && !store.seen.includes(key)) {
      // The entry candle starts exactly when the signal candle ends.
      const entryTime = signalCandleTime + 60000;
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
// ANALYSIS DETAIL PAGES
// -----------------------------
function renderAnalysisDetails(result) {
  const tf = result.timeframeAnalysis || {};
  $("analysisPairLabel").textContent = result.pair || "No market";
  $("tf1m").textContent = directionLabel(tf["1M"]);
  $("tf5m").textContent = directionLabel(tf["5M"]);
  $("tf10m").textContent = directionLabel(tf["10M"]);
  ["tf1m", "tf5m", "tf10m"].forEach(id => {
    const el = $(id);
    el.className = el.textContent === "BULLISH" ? "UP" : el.textContent === "BEARISH" ? "DOWN" : "SIDEWAYS";
  });

  const indicators = result.indicators || {};
  const items = [
    ["RSI (14)", indicators.rsi], ["EMA 9", indicators.ema9], ["EMA 21", indicators.ema21],
    ["MACD", indicators.macd], ["MACD Histogram", indicators.macdHistogram], ["ADX (14)", indicators.adx],
    ["ATR (14)", indicators.atr], ["Stochastic", indicators.stochastic], ["CCI", indicators.cci]
  ];
  $("indicatorGrid").innerHTML = items.map(([label, value]) =>
    `<div class="indicator-cell"><span>${escapeHtml(label)}</span><strong>${value == null || !Number.isFinite(Number(value)) ? "--" : escapeHtml(Number(value).toFixed(4))}</strong></div>`
  ).join("");
  $("supportLevel").textContent = formatPrice(indicators.support, result.pair);
  $("resistanceLevel").textContent = formatPrice(indicators.resistance, result.pair);
  $("analysisLastClose").textContent = formatPrice(result.lastClosedCandle?.close ?? result.price, result.pair);
}

function renderStrategyDetails(result) {
  const details = result.strategyDetails || {};
  const buy = Array.isArray(details.buy) ? details.buy : [];
  const sell = Array.isArray(details.sell) ? details.sell : [];
  const familyCount = result.signal === "BUY" ? result.buyFamilyCount : result.signal === "SELL" ? result.sellFamilyCount : Math.max(result.buyFamilyCount || 0, result.sellFamilyCount || 0);
  $("strategyPairLabel").textContent = result.pair || "No market";
  $("buyStrategyCount").textContent = buy.length;
  $("sellStrategyCount").textContent = sell.length;
  $("matchedFamilyCount").textContent = familyCount || 0;

  const makeList = (items, empty) => items.length ? items.map(item =>
    `<div class="strategy-item"><i></i><strong>${escapeHtml(item.name)} <span style="color:#8292a9;font-weight:500">· ${escapeHtml(item.timeframe || "1M")}</span></strong></div>`
  ).join("") : `<div class="empty-state">${empty}</div>`;
  $("buyStrategyList").innerHTML = makeList(buy, "এই ক্যান্ডেলে কোনো BUY Strategy trigger করেনি।");
  $("sellStrategyList").innerHTML = makeList(sell, "এই ক্যান্ডেলে কোনো SELL Strategy trigger করেনি।");
}

// -----------------------------
// API REQUEST
// -----------------------------
async function apiRequest(url) {
  const controller = new AbortController();
  requestController = controller;
  const timeout = setTimeout(() => controller.abort(), 180000);
  try {
    const response = await fetch(url, { method: "GET", headers: { "Content-Type": "application/json" }, signal: controller.signal });
    const data = await response.json();
    if (!response.ok || data.success === false) {
      const error = new Error(data.message || "সার্ভারের সঙ্গে যোগাযোগ করা যায়নি।");
      error.status = response.status;
      throw error;
    }
    return data;
  } finally {
    clearTimeout(timeout);
    if (requestController === controller) requestController = null;
  }
}

// -----------------------------
// SHOW ANALYSIS
// -----------------------------
function showAnalysis(result) {
  if (!result || result.dataStatus !== "VALID") {
    setSignal("WAIT", result?.reason || "যাচাইকৃত বাজারের তথ্য পাওয়া যায়নি");
    $("marketPrice").textContent = "--";
    $("confidence").textContent = "--";
    $("priceStatus").textContent = "সঠিক তথ্যের অপেক্ষায়";
    $("analysisReason").textContent = result?.reason || "বাজারের তথ্য পাওয়া যায়নি।";
    return;
  }

  selectedPair = result.pair;
  currentAnalysis = result;
  $("selectedMarket").textContent = result.pair;
  $("marketPrice").textContent = formatPrice(result.price, result.pair);
  $("priceStatus").textContent = "শেষ সম্পন্ন ক্যান্ডেলের Close Price";
  $("confidence").textContent = result.technicalScore == null ? "--" : result.technicalScore + "/100";

  const subtitle = result.signal === "BUY" ? "দাম বাড়ার পক্ষে সংকেত" : result.signal === "SELL" ? "দাম কমার পক্ষে সংকেত" : "এখন গ্রহণযোগ্য সেটআপ নেই";
  const signalKey = `${result.pair}|${result.signal}|${result.signalCandleTime || ""}`;
  const isNewSignal = (result.signal === "BUY" || result.signal === "SELL") && signalKey !== lastDisplayedSignalKey;
  if (result.signal === "BUY" || result.signal === "SELL") lastDisplayedSignalKey = signalKey;
  setSignal(result.signal, subtitle, isNewSignal);

  $("analysisReason").textContent = result.reason || "বিশ্লেষণ সম্পন্ন হয়েছে।";
  $("analysisStatus").textContent = "শেষ সম্পন্ন ক্যান্ডেল বিশ্লেষণ সম্পন্ন";
  $("lastAnalysisTime").textContent = formatTime(new Date());
  $("marketSelectionStatus").textContent = "লক করা মার্কেট: " + result.pair;
  renderAnalysisDetails(result);
  renderStrategyDetails(result);
}

function showError(message) {
  setSignal("WAIT", "নতুন সম্পন্ন ক্যান্ডেলের তথ্যের অপেক্ষা");
  $("analysisReason").textContent = message;
  $("analysisStatus").textContent = "বিশ্লেষণ করা যায়নি";
  $("marketPrice").textContent = "--";
  $("confidence").textContent = "--";
  $("priceStatus").textContent = "সঠিক তথ্যের অপেক্ষায়";
}

// -----------------------------
// POST-CLOSE ANALYSIS
// -----------------------------
async function recheckSelectedMarket() {
  if (!running || !selectedPair || scanBusy) return;
  scanBusy = true;
  const pairToCheck = selectedPair;
  $("analysisStatus").textContent = pairToCheck + " — ক্যান্ডেল বন্ধ হওয়ার পর বিশ্লেষণ চলছে...";
  try {
    const data = await apiRequest("/api/analyze?pair=" + encodeURIComponent(pairToCheck));
    if (!running || selectedPair !== pairToCheck) return;
    const result = data.result;
    if (!result || result.dataStatus !== "VALID") throw new Error(result?.reason || "যাচাইকৃত সম্পূর্ণ ক্যান্ডেল পাওয়া যায়নি।");
    updateTradeResults(result);
    showAnalysis(result);
    setStatus("Closed candle verified", "green");
    $("analysisStatus").textContent = pairToCheck + " — সম্পূর্ণ ক্যান্ডেল বিশ্লেষণ সম্পন্ন";
  } catch (error) {
    if (!running) return;
    showError(error.message || "Market data পাওয়া যায়নি।");
    setStatus("Market data unavailable", "red");
  } finally {
    scanBusy = false;
  }
  if (running) scheduleNextCheck();
}

// -----------------------------
// CANDLE-CLOSE TIMER
// -----------------------------
function nextClosedCandleCheckAt() {
  // Start immediately after the minute boundary. Twelve Data publication latency
  // is unavoidable; do not add another fixed 3-second delay in the browser.
  return Math.floor(Date.now() / 60000) * 60000 + 60000 + 250;
}

function getSecondsUntilCheck() {
  return Math.max(0, nextClosedCandleCheckAt() - Date.now());
}

function updateCountdown() {
  if (!running) return;
  const totalSeconds = Math.ceil(getSecondsUntilCheck() / 1000);
  $("nextSignalCheck").textContent = String(Math.floor(totalSeconds / 60)).padStart(2, "0") + ":" + String(totalSeconds % 60).padStart(2, "0");
}

function scheduleNextCheck() {
  clearInterval(countdownTimer);
  clearTimeout(nextCheckTimer);
  if (!running) return;
  updateCountdown();
  countdownTimer = setInterval(updateCountdown, 250);
  nextCheckTimer = setTimeout(async () => {
    if (!running) return;
    clearInterval(countdownTimer);
    await recheckSelectedMarket();
  }, getSecondsUntilCheck());
}

// -----------------------------
// START / STOP
// -----------------------------
function startAnalysis() {
  if (running) return;
  const chosenPair = $("marketSelect").value;
  if (!chosenPair) {
    $("analysisReason").textContent = "বিশ্লেষণ শুরু করার আগে একটি মার্কেট নির্বাচন করুন।";
    $("analysisStatus").textContent = "মার্কেট নির্বাচন প্রয়োজন";
    $("marketSelect").focus();
    return;
  }
  running = true;
  selectedPair = chosenPair;
  currentAnalysis = null;
  lastDisplayedSignalKey = "";
  $("startAnalysis").disabled = true;
  $("stopAnalysis").disabled = false;
  $("marketSelect").disabled = true;
  $("selectedMarket").textContent = selectedPair;
  $("marketPrice").textContent = "--";
  $("confidence").textContent = "--";
  $("marketSelectionStatus").textContent = "লক করা মার্কেট: " + selectedPair + " — অন্য মার্কেটে স্বয়ংক্রিয়ভাবে যাবে না।";
  setSignal("WAIT", "পরবর্তী ১ মিনিটের ক্যান্ডেল সম্পূর্ণ বন্ধ হওয়ার অপেক্ষা");
  $("analysisReason").textContent = "প্রথম সম্পূর্ণ ক্যান্ডেল বন্ধ হওয়ার পরই বিশ্লেষণ ও সিগন্যাল তৈরি হবে।";
  $("analysisStatus").textContent = "ক্যান্ডেল বন্ধ হওয়ার অপেক্ষা চলছে";
  $("priceStatus").textContent = "Closed candle data অপেক্ষমাণ";
  setStatus("Waiting for candle close", "yellow");
  scheduleNextCheck();
}

function stopAnalysis() {
  running = false;
  clearInterval(countdownTimer);
  clearTimeout(nextCheckTimer);
  clearTimeout(signalFlashTimer);
  if (requestController) requestController.abort();
  $("startAnalysis").disabled = false;
  $("stopAnalysis").disabled = true;
  $("marketSelect").disabled = false;
  $("analysisStatus").textContent = "বিশ্লেষণ বন্ধ করা হয়েছে";
  $("nextSignalCheck").textContent = "--";
  $("signalNewBadge").hidden = true;
  setStatus("Stopped");
}

async function checkHealth() {
  try {
    const data = await apiRequest("/api/health");
    setStatus(data.twelveDataConfigured ? "Backend connected" : "API key missing", data.twelveDataConfigured ? "green" : "red");
  } catch (_) {
    setStatus("Backend disconnected", "red");
  }
}

$("startAnalysis").addEventListener("click", startAnalysis);
$("stopAnalysis").addEventListener("click", stopAnalysis);
$("marketSelect").addEventListener("change", event => {
  if (running) return;
  selectedPair = event.target.value || null;
  currentAnalysis = null;
  $("selectedMarket").textContent = selectedPair || "Waiting...";
  $("marketPrice").textContent = "--";
  $("confidence").textContent = "--";
  setSignal("WAIT", "বিশ্লেষণ শুরুর অপেক্ষায়");
  $("marketSelectionStatus").textContent = selectedPair ? "নির্বাচিত মার্কেট: " + selectedPair + "। START ANALYSIS চাপলে শুধু এই মার্কেট বিশ্লেষণ হবে।" : "এখনো কোনো মার্কেট নির্বাচন করা হয়নি।";
});

window.addEventListener("beforeunload", () => {
  running = false;
  clearInterval(countdownTimer);
  clearTimeout(nextCheckTimer);
  clearTimeout(signalFlashTimer);
  if (requestController) requestController.abort();
});

renderPerformance();
// Keep the daily WIN/LOSS board aligned with Bangladesh midnight even when the tab stays open.
let lastHistoryDay = bangladeshDayKey();
setInterval(() => {
  const today = bangladeshDayKey();
  if (today !== lastHistoryDay) {
    lastHistoryDay = today;
    renderPerformance();
  }
}, 15000);
checkHealth();
showPage("dashboard");
