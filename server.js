require("dotenv").config();

const express = require("express");
const cors = require("cors");

const app = express();

app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.TWELVE_DATA_API_KEY;

const PAIRS = [
  "EUR/USD",
  "GBP/USD",
  "USD/JPY",
  "AUD/USD",
  "USD/CAD",
  "EUR/GBP"
];

const INTERVAL = "1min";
const OUTPUT_SIZE = 250;
const CACHE_TTL = 45000;
const REQUEST_GAP = Number(process.env.REQUEST_GAP_MS || 8000);


let lastScan = null;
let scanInProgress = false;
let lastRequestAt = 0;
let requestQueue = Promise.resolve();

const cache = new Map();

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}



// -----------------------------
// TWELVE DATA REQUEST
// -----------------------------

function queuedFetch(url) {
  const task = requestQueue.then(async () => {
    const wait = REQUEST_GAP - (Date.now() - lastRequestAt);

    if (wait > 0) await sleep(wait);

    lastRequestAt = Date.now();

    let response = await fetch(url);

    if (response.status === 429) {
      await sleep(15000);
      lastRequestAt = Date.now();
      response = await fetch(url);
    }

    const data = await response.json();

    if (!response.ok || data.status === "error" || data.code) {
      const error = new Error(
        data.message || `Twelve Data Error: ${response.status}`
      );

      error.status = data.code === 429 || response.status === 429
        ? 429
        : response.status;

      throw error;
    }

    return data;
  });

  requestQueue = task.catch(() => {});
  return task;
}


// -----------------------------
// MARKET DATA
// -----------------------------

async function getMarketData(pair, force = false) {
  if (!API_KEY) {
    throw new Error("Twelve Data API Key সেট করা নেই।");
  }

  const cached = cache.get(pair);

  if (
    !force &&
    cached &&
    Date.now() - cached.time < CACHE_TTL
  ) {
    return cached.candles;
  }

  const url =
    "https://api.twelvedata.com/time_series" +
    `?symbol=${encodeURIComponent(pair)}` +
    `&interval=${INTERVAL}` +
    `&outputsize=${OUTPUT_SIZE}` +
    `&timezone=UTC` +
    `&apikey=${encodeURIComponent(API_KEY)}`;

  const data = await queuedFetch(url);

  if (!Array.isArray(data.values)) {
    throw new Error("Twelve Data থেকে ক্যান্ডেল পাওয়া যায়নি।");
  }

  const now = Date.now();

  const candles = data.values
    .map(item => ({
      time: Date.parse(item.datetime + " UTC"),
      open: Number(item.open),
      high: Number(item.high),
      low: Number(item.low),
      close: Number(item.close)
    }))
    .filter(c =>
      Number.isFinite(c.time) &&
      Number.isFinite(c.open) &&
      Number.isFinite(c.high) &&
      Number.isFinite(c.low) &&
      Number.isFinite(c.close) &&
      c.time + 60000 <= now
    )
    .sort((a, b) => a.time - b.time);

  if (candles.length < 60) {
    throw new Error("পর্যাপ্ত বন্ধ ক্যান্ডেল পাওয়া যায়নি।");
  }

  const latest = candles[candles.length - 1];

  if (now - (latest.time + 60000) > 5 * 60000) {
    throw new Error("মার্কেট ডাটা পুরোনো।");
  }

  cache.set(pair, {
    time: Date.now(),
    candles
  });

  return candles;
}


// -----------------------------
// INDICATORS
// -----------------------------

function calculateEMA(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);

  let ema = values
    .slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    ema = (values[i] - ema) * multiplier + ema;
  }

  return ema;
}

function calculateRSI(candles, period = 14) {
  if (candles.length < period + 1) return null;

  let gains = 0;
  let losses = 0;

  for (let i = candles.length - period; i < candles.length; i++) {
    const change = candles[i].close - candles[i - 1].close;

    if (change > 0) gains += change;
    else losses += Math.abs(change);
  }

  if (losses === 0) return 100;

  const rs = (gains / period) / (losses / period);

  return 100 - 100 / (1 + rs);
}

function calculateMACD(values) {
  if (values.length < 35) return null;

  const macdValues = [];

  for (let i = 25; i < values.length; i++) {
    const slice = values.slice(0, i + 1);

    const shortEMA = calculateEMA(slice, 12);
    const longEMA = calculateEMA(slice, 26);

    macdValues.push(shortEMA - longEMA);
  }

  if (macdValues.length < 9) return null;

  const value = macdValues[macdValues.length - 1];
  const signal = calculateEMA(macdValues, 9);

  return {
    value,
    signal,
    histogram: value - signal
  };
}

function calculateATR(candles, period = 14) {
  if (candles.length < period + 1) return null;

  const trs = [];

  for (let i = candles.length - period; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    trs.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    ));
  }

  return trs.reduce((a, b) => a + b, 0) / period;
}

function calculateADX(candles, period = 14) {
  if (candles.length < period * 2 + 1) return null;

  const trs = [];
  const plusDM = [];
  const minusDM = [];

  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];

    const up = c.high - p.high;
    const down = p.low - c.low;

    plusDM.push(up > down && up > 0 ? up : 0);
    minusDM.push(down > up && down > 0 ? down : 0);

    trs.push(Math.max(
      c.high - c.low,
      Math.abs(c.high - p.close),
      Math.abs(c.low - p.close)
    ));
  }

  const dx = [];

  for (let i = period - 1; i < trs.length; i++) {
    const start = i - period + 1;

    const tr = trs.slice(start, i + 1).reduce((a, b) => a + b, 0);
    const plus = plusDM.slice(start, i + 1).reduce((a, b) => a + b, 0);
    const minus = minusDM.slice(start, i + 1).reduce((a, b) => a + b, 0);

    if (tr === 0) continue;

    const plusDI = 100 * plus / tr;
    const minusDI = 100 * minus / tr;
    const denominator = plusDI + minusDI;

    if (denominator === 0) continue;

    dx.push(100 * Math.abs(plusDI - minusDI) / denominator);
  }

  if (dx.length < period) return null;

  return dx.slice(-period).reduce((a, b) => a + b, 0) / period;
}


// -----------------------------
// FIVE MINUTE TREND
// -----------------------------

function buildFiveMinuteCandles(candles) {
  const groups = new Map();

  for (const candle of candles) {
    const bucket = Math.floor(candle.time / 300000) * 300000;

    if (!groups.has(bucket)) groups.set(bucket, []);

    groups.get(bucket).push(candle);
  }

  const result = [];

  for (const [time, group] of groups) {
    group.sort((a, b) => a.time - b.time);

    if (group.length !== 5) continue;

    let consecutive = true;

    for (let i = 1; i < group.length; i++) {
      if (group[i].time - group[i - 1].time !== 60000) {
        consecutive = false;
        break;
      }
    }

    if (!consecutive) continue;

    result.push({
      time,
      open: group[0].open,
      high: Math.max(...group.map(c => c.high)),
      low: Math.min(...group.map(c => c.low)),
      close: group[4].close
    });
  }

  return result.sort((a, b) => a.time - b.time);
}


// -----------------------------
// MARKET ANALYSIS
// -----------------------------

function resampleCandles(candles, minutes) {
  const span = minutes * 60000;
  const groups = new Map();
  for (const c of candles) {
    const bucket = Math.floor(c.time / span) * span;
    if (!groups.has(bucket)) groups.set(bucket, []);
    groups.get(bucket).push(c);
  }
  const out = [];
  for (const [time, group] of groups) {
    group.sort((a,b) => a.time-b.time);
    if (group.length !== minutes) continue;
    let complete = true;
    for (let i=1;i<group.length;i++) if (group[i].time-group[i-1].time !== 60000) complete=false;
    if (!complete) continue;
    out.push({time,open:group[0].open,high:Math.max(...group.map(x=>x.high)),low:Math.min(...group.map(x=>x.low)),close:group[group.length-1].close});
  }
  return out;
}

function analyzeCandles(pair, candles) {
  const closes = candles.map(c => c.close);
  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  const ema9 = calculateEMA(closes, 9);
  const ema21 = calculateEMA(closes, 21);
  const ema50 = calculateEMA(closes, 50);
  const rsi = calculateRSI(candles);
  const macd = calculateMACD(closes);
  const atr = calculateATR(candles);
  const adx = calculateADX(candles);
  const fiveCandles = resampleCandles(candles, 5);
  const tenCandles = resampleCandles(candles, 10);
  const fiveCloses = fiveCandles.map(c=>c.close);
  const tenCloses = tenCandles.map(c=>c.close);
  const fiveEMA9 = calculateEMA(fiveCloses,9), fiveEMA21 = calculateEMA(fiveCloses,21);
  const tenEMA9 = calculateEMA(tenCloses,9), tenEMA21 = calculateEMA(tenCloses,21);
  if ([ema9,ema21,rsi,atr,adx].some(x=>x===null) || !macd || fiveCandles.length<25 || tenCandles.length<21) {
    throw new Error("১/৫/১০ মিনিটের বিশ্লেষণের জন্য পর্যাপ্ত সম্পূর্ণ ক্যান্ডেল নেই।");
  }

  // Build support/resistance from the 30 candles BEFORE the signal candle.
  // Including the signal candle itself makes its own high/low look like a level.
  const recent = candles.slice(-31, -1);
  const support = Math.min(...recent.map(c=>c.low));
  const resistance = Math.max(...recent.map(c=>c.high));
  const range = Math.max(last.high-last.low, atr*0.05);
  const body = Math.abs(last.close-last.open);
  const upperWick = last.high-Math.max(last.open,last.close);
  const lowerWick = Math.min(last.open,last.close)-last.low;
  const bullish = last.close>last.open, bearish = last.close<last.open;
  const near = (a,b,tol=atr*0.25)=>Math.abs(a-b)<=tol;
  const f5 = fiveCandles[fiveCandles.length-1], p5=fiveCandles[fiveCandles.length-2];
  const f10=tenCandles[tenCandles.length-1], p10=tenCandles[tenCandles.length-2];
  const trend5 = fiveEMA9>fiveEMA21 ? "UP" : fiveEMA9<fiveEMA21 ? "DOWN" : "SIDEWAYS";
  const trend10 = tenEMA9>tenEMA21 ? "UP" : tenEMA9<tenEMA21 ? "DOWN" : "SIDEWAYS";
  const priorHigh=Math.max(...candles.slice(-21,-1).map(c=>c.high));
  const priorLow=Math.min(...candles.slice(-21,-1).map(c=>c.low));
  const prevHigh=Math.max(...candles.slice(-11,-1).map(c=>c.high));
  const prevLow=Math.min(...candles.slice(-11,-1).map(c=>c.low));
  const closes20=closes.slice(-20);
  const mean=closes20.reduce((a,b)=>a+b,0)/closes20.length;
  const sd=Math.sqrt(closes20.reduce((a,b)=>a+(b-mean)**2,0)/closes20.length);
  const upperBand=mean+2*sd, lowerBand=mean-2*sd;
  const avgVolatility=recent.reduce((a,c)=>a+(c.high-c.low),0)/recent.length;
  const typical=c=> (c.high+c.low+c.close)/3;
  const vwapProxy=candles.slice(-20).reduce((a,c)=>a+typical(c),0)/20; // Twelve Data plan may not provide volume.
  const lowest=Math.min(...candles.slice(-50).map(c=>c.low));
  const highest=Math.max(...candles.slice(-50).map(c=>c.high));
  const fib382=highest-(highest-lowest)*0.382, fib618=highest-(highest-lowest)*0.618;
  const stochWindow=candles.slice(-14);
  const stochLow=Math.min(...stochWindow.map(c=>c.low)), stochHigh=Math.max(...stochWindow.map(c=>c.high));
  const stochastic=stochHigh===stochLow?50:100*(last.close-stochLow)/(stochHigh-stochLow);
  const tp=candles.slice(-20).map(typical);
  const tpMean=tp.reduce((a,b)=>a+b,0)/tp.length;
  const meanDev=tp.reduce((a,b)=>a+Math.abs(b-tpMean),0)/tp.length || 1e-12;
  const cci=(typical(last)-tpMean)/(0.015*meanDev);
  const roundStep = pair.includes("JPY") ? 0.5 : 0.005;
  const roundLevel=Math.round(last.close/roundStep)*roundStep;
  const nearRound=near(last.close,roundLevel,atr*0.12);
  const prev2=candles.slice(-3,-1);
  const bullishEngulf=prev.close<prev.open && bullish && last.open<=prev.close && last.close>=prev.open;
  const bearishEngulf=prev.close>prev.open && bearish && last.open>=prev.close && last.close<=prev.open;
  const doji=body/range<0.12;
  const bullishPin=lowerWick>body*2.2 && upperWick<body*0.8 && bullish;
  const bearishPin=upperWick>body*2.2 && lowerWick<body*0.8 && bearish;
  const higherHigh=last.high>prev.high && prev.high>candles[candles.length-3].high;
  const lowerLow=last.low<prev.low && prev.low<candles[candles.length-3].low;
  const recentBody=candles.slice(-5);
  const demand=Math.min(...recentBody.map(c=>c.low));
  const supply=Math.max(...recentBody.map(c=>c.high));
  const mid=(highest+lowest)/2;
  const buy=[], sell=[];
  const add=(name,side,weight=2,tf="1M",why="")=> (side==="BUY"?buy:sell).push({name,weight,timeframe:tf,reason:why});
  const supportBounce=near(last.low,support,atr*0.35)&&bullish&&last.close>last.low+range*0.55;
  const resistanceBounce=near(last.high,resistance,atr*0.35)&&bearish&&last.close<last.high-range*0.55;
  if(supportBounce)add("Support & Resistance Bounce","BUY",3,"1M");
  if(resistanceBounce)add("Support & Resistance Bounce","SELL",3,"1M");
  // True breakout -> retest -> rejection sequence (not a breakout candle alone).
  const retestWindow = candles.slice(-22, -2);
  const breakoutHigh = Math.max(...retestWindow.map(c => c.high));
  const breakoutLow = Math.min(...retestWindow.map(c => c.low));
  const breakoutCandle = candles[candles.length - 2];
  const bullishBreakoutRetest = breakoutCandle.close > breakoutHigh &&
    last.low <= breakoutHigh + atr * 0.18 && last.close > breakoutHigh && bullish;
  const bearishBreakoutRetest = breakoutCandle.close < breakoutLow &&
    last.high >= breakoutLow - atr * 0.18 && last.close < breakoutLow && bearish;
  if(bullishBreakoutRetest)add("Breakout & Retest","BUY",3,"1M");
  if(bearishBreakoutRetest)add("Breakout & Retest","SELL",3,"1M");
  if(ema9>ema21&&last.low<=ema9+atr*.15&&bullish)add("Trend Following Pullback","BUY",2.5,"1M/5M");
  if(ema9<ema21&&last.high>=ema9-atr*.15&&bearish)add("Trend Following Pullback","SELL",2.5,"1M/5M");
  if(bullishPin||bullishEngulf)add("Candlestick Rejection & Wick Reading","BUY",3,"1M");
  if(bearishPin||bearishEngulf)add("Candlestick Rejection & Wick Reading","SELL",3,"1M");
  if(last.close<lowerBand&&rsi<35&&bullish)add("Bollinger Bands + RSI Reversal","BUY",3,"1M");
  if(last.close>upperBand&&rsi>65&&bearish)add("Bollinger Bands + RSI Reversal","SELL",3,"1M");
  if(ema9>ema21&&prev.close<=ema21&&last.close>ema9)add("EMA Crossover Strategy","BUY",2.5,"1M");
  if(ema9<ema21&&prev.close>=ema21&&last.close<ema9)add("EMA Crossover Strategy","SELL",2.5,"1M");
  if(nearRound&&bullish&&lowerWick>body)add("Round Number / Psychological Level","BUY",2.5,"1M");
  if(nearRound&&bearish&&upperWick>body)add("Round Number / Psychological Level","SELL",2.5,"1M");
  if(ema9>ema21&&ema21>ema50&&last.close>ema9&&adx>=16)add("Moving Average Trend Alignment","BUY",2,"1M/5M");
  if(ema9<ema21&&ema21<ema50&&last.close<ema9&&adx>=16)add("Moving Average Trend Alignment","SELL",2,"1M/5M");
  // Twelve Data candle response used here has no dependable traded-volume field.
  // Keep this legacy strategy visible but give the price-mean proxy low influence.
  if(last.close>vwapProxy&&prev.close<=vwapProxy&&bullish)add("VWAP Strategy (Price-Mean Proxy)","BUY",0.75,"1M");
  if(last.close<vwapProxy&&prev.close>=vwapProxy&&bearish)add("VWAP Strategy (Price-Mean Proxy)","SELL",0.75,"1M");
  if(near(last.close,fib618,atr*.18)&&bullish&&ema9>ema21)add("Fibonacci Retracement","BUY",2.5,"1M/5M");
  if(near(last.close,fib382,atr*.18)&&bearish&&ema9<ema21)add("Fibonacci Retracement","SELL",2.5,"1M/5M");
  if(near(last.low,demand,atr*.2)&&bullish)add("Demand Zone Reaction","BUY",2.5,"1M/5M");
  if(near(last.high,supply,atr*.2)&&bearish)add("Supply Zone Reaction","SELL",2.5,"1M/5M");
  if(last.low<prevLow&&last.close>prevLow&&bullish)add("Liquidity Sweep / Stop Hunt","BUY",3,"1M");
  if(last.high>prevHigh&&last.close<prevHigh&&bearish)add("Liquidity Sweep / Stop Hunt","SELL",3,"1M");
  if(last.close>priorHigh&&prev.close<=priorHigh)add("Support / Resistance Flip","BUY",2,"1M");
  if(last.close<priorLow&&prev.close>=priorLow)add("Support / Resistance Flip","SELL",2,"1M");
  if(bullishEngulf&&rsi>45&&rsi<70)add("Engulfing Pattern","BUY",2.5,"1M");
  if(bearishEngulf&&rsi<55&&rsi>30)add("Engulfing Pattern","SELL",2.5,"1M");
  if(higherHigh&&ema9>ema21&&adx>18)add("Market Structure Trend","BUY",2,"1M/5M");
  if(lowerLow&&ema9<ema21&&adx>18)add("Market Structure Trend","SELL",2,"1M/5M");
  if(stochastic<18&&bullish)add("Stochastic Oscillator","BUY",2,"1M");
  if(stochastic>82&&bearish)add("Stochastic Oscillator","SELL",2,"1M");
  if(cci<-100&&bullish)add("CCI Reversal","BUY",2,"1M");
  if(cci>100&&bearish)add("CCI Reversal","SELL",2,"1M");
  if(adx>=22&&ema9>ema21&&macd.histogram>0)add("ADX + Directional Trend Strength","BUY",2.5,"1M/5M");
  if(adx>=22&&ema9<ema21&&macd.histogram<0)add("ADX + Directional Trend Strength","SELL",2.5,"1M/5M");
  if(range>atr*1.5&&bullish&&last.close>=last.high-range*.2)add("ATR Volatility Breakout","BUY",2.5,"1M");
  if(range>atr*1.5&&bearish&&last.close<=last.low+range*.2)add("ATR Volatility Breakout","SELL",2.5,"1M");
  if(fiveEMA9>fiveEMA21&&f5.close>f5.open&&p5.close<=p5.open)add("5M Trend Confirmation","BUY",2.5,"5M");
  if(fiveEMA9<fiveEMA21&&f5.close<f5.open&&p5.close>=p5.open)add("5M Trend Confirmation","SELL",2.5,"5M");
  if(tenEMA9>tenEMA21&&f10.close>f10.open)add("10M Higher-Timeframe Bias","BUY",3,"10M");
  if(tenEMA9<tenEMA21&&f10.close<f10.open)add("10M Higher-Timeframe Bias","SELL",3,"10M");
  if(near(last.close,mid,atr*.12)&&bullish&&ema9>ema21)add("Mid-Range Trend Continuation","BUY",1.5,"1M");
  if(near(last.close,mid,atr*.12)&&bearish&&ema9<ema21)add("Mid-Range Trend Continuation","SELL",1.5,"1M");
  if(last.close>upperBand&&adx>20&&ema9>ema21)add("Bollinger Band Trend Expansion","BUY",2,"1M");
  if(last.close<lowerBand&&adx>20&&ema9<ema21)add("Bollinger Band Trend Expansion","SELL",2,"1M");
  if(near(last.low,fib382,atr*.18)&&bullish&&trend5==="UP")add("Fibonacci Trend Pullback","BUY",2,"1M/5M");
  if(near(last.high,fib618,atr*.18)&&bearish&&trend5==="DOWN")add("Fibonacci Trend Pullback","SELL",2,"1M/5M");
  if(near(last.low,roundLevel,atr*.1)&&bullish&&trend5==="UP")add("Round Number / Psychological Level","BUY",2,"1M/5M");
  if(near(last.high,roundLevel,atr*.1)&&bearish&&trend5==="DOWN")add("Round Number / Psychological Level","SELL",2,"1M/5M");
  if(ema9>ema21&&ema21>ema50&&last.low<=ema21+atr*.12&&bullish)add("SMA / Moving Average Bounce","BUY",2,"1M/5M");
  if(ema9<ema21&&ema21<ema50&&last.high>=ema21-atr*.12&&bearish)add("SMA / Moving Average Bounce","SELL",2,"1M/5M");
  if(macd.histogram>0&&prev.close<=ema9&&last.close>ema9&&bullish)add("MACD Momentum Crossover","BUY",2.5,"1M");
  if(macd.histogram<0&&prev.close>=ema9&&last.close<ema9&&bearish)add("MACD Momentum Crossover","SELL",2.5,"1M");
  const obBase=candles.slice(-6,-2);
  const bullishOB=obBase.some(c=>c.close<c.open)&&last.close>Math.max(...obBase.map(c=>c.high))&&near(last.low,Math.min(...obBase.map(c=>c.low)),atr*.3);
  const bearishOB=obBase.some(c=>c.close>c.open)&&last.close<Math.min(...obBase.map(c=>c.low))&&near(last.high,Math.max(...obBase.map(c=>c.high)),atr*.3);
  if(bullishOB)add("Order Block Reaction","BUY",2.5,"1M/5M");
  if(bearishOB)add("Order Block Reaction","SELL",2.5,"1M/5M");
  const gapUp=candles.length>3&&candles[candles.length-1].low>candles[candles.length-3].high;
  const gapDown=candles.length>3&&candles[candles.length-1].high<candles[candles.length-3].low;
  if(gapUp&&last.close>last.open&&trend5==="UP")add("Fair Value Gap Continuation","BUY",2,"1M/5M");
  if(gapDown&&last.close<last.open&&trend5==="DOWN")add("Fair Value Gap Continuation","SELL",2,"1M/5M");
  const topTouches=candles.slice(-20).filter(c=>near(c.high,priorHigh,atr*.12)).length;
  const bottomTouches=candles.slice(-20).filter(c=>near(c.low,priorLow,atr*.12)).length;
  if(topTouches>=2&&last.close>priorHigh&&bullish)add("Chart Pattern Recognition","BUY",2.5,"1M/5M");
  if(bottomTouches>=2&&last.close<priorLow&&bearish)add("Chart Pattern Recognition","SELL",2.5,"1M/5M");

  // Group correlated strategies into independent evidence families.
  // Only the strongest trigger in each family contributes to the score.
  const familyOf = name => {
    if (/Support & Resistance|Demand Zone|Supply Zone|Fibonacci|Round Number|Mid-Range/.test(name)) return "Levels";
    if (/EMA|Moving Average|Trend Following|Market Structure|5M Trend|10M Higher|ADX \+ Directional|SMA \/ Moving/.test(name)) return "Trend";
    if (/Candlestick|Engulfing|Liquidity Sweep|Order Block|Fair Value Gap|Breakout & Retest|Support \/ Resistance Flip|Chart Pattern/.test(name)) return "Price Action";
    if (/Bollinger|Stochastic|CCI|MACD|VWAP/.test(name)) return "Momentum";
    if (/ATR Volatility/.test(name)) return "Volatility";
    return "Other";
  };
  const familyScores = arr => {
    const groups = new Map();
    for (const item of arr) {
      const family = familyOf(item.name);
      groups.set(family, Math.max(groups.get(family) || 0, item.weight));
    }
    return { score: [...groups.values()].reduce((a,b)=>a+b,0), count: groups.size, names: [...groups.keys()] };
  };
  const buyEvidence = familyScores(buy);
  const sellEvidence = familyScores(sell);
  const buyCount=buy.length, sellCount=sell.length;
  const alignedBuy=(trend5==="UP"?1:0)+(trend10==="UP"?1:0);
  const alignedSell=(trend5==="DOWN"?1:0)+(trend10==="DOWN"?1:0);
  const fiveMinuteOpposesBuy = trend5 === "DOWN";
  const fiveMinuteOpposesSell = trend5 === "UP";
  const tenMinuteOpposesBuy = trend10 === "DOWN";
  const tenMinuteOpposesSell = trend10 === "UP";
  const finalBuy = buyEvidence.score + alignedBuy*0.55 - (fiveMinuteOpposesBuy?1.35:0) - (tenMinuteOpposesBuy?0.45:0);
  const finalSell = sellEvidence.score + alignedSell*0.55 - (fiveMinuteOpposesSell?1.35:0) - (tenMinuteOpposesSell?0.45:0);
  const gap=Math.abs(finalBuy-finalSell);

  // Entry-quality guards: avoid doji/weak candles, extreme chase candles,
  // and entries immediately into nearby opposing levels.
  const bodyRatio = body / Math.max(range, 1e-12);
  const closePosition = (last.close - last.low) / Math.max(range, 1e-12);
  const candleTooExtended = range > atr * 1.85;
  const weakCandle = bodyRatio < 0.20 || doji;
  const buyCloseWeak = closePosition < 0.58 && !buy.some(x => /Liquidity Sweep|Support & Resistance Bounce|Demand Zone Reaction|Candlestick Rejection/.test(x.name));
  const sellCloseWeak = closePosition > 0.42 && !sell.some(x => /Liquidity Sweep|Support & Resistance Bounce|Supply Zone Reaction|Candlestick Rejection/.test(x.name));
  const buyMomentumOverheated = rsi >= 76;
  const sellMomentumOverheated = rsi <= 24;
  const buyRoom = resistance - last.close;
  const sellRoom = last.close - support;
  const buyBlockedByResistance = buyRoom < atr * 0.30 && !near(last.close, support, atr*0.25);
  const sellBlockedBySupport = sellRoom < atr * 0.30 && !near(last.close, resistance, atr*0.25);
  const buyReversalEvidence = buy.some(x => /Support & Resistance Bounce|Liquidity Sweep|Candlestick Rejection|Demand Zone/.test(x.name));
  const sellReversalEvidence = sell.some(x => /Support & Resistance Bounce|Liquidity Sweep|Candlestick Rejection|Supply Zone/.test(x.name));
  const buyTrendEvidence = trend5 === "UP" || trend5 === "SIDEWAYS" || buyReversalEvidence;
  const sellTrendEvidence = trend5 === "DOWN" || trend5 === "SIDEWAYS" || sellReversalEvidence;
  const buyQualityPass = !weakCandle && !candleTooExtended && !buyCloseWeak && !buyMomentumOverheated && !buyBlockedByResistance && buyTrendEvidence;
  const sellQualityPass = !weakCandle && !candleTooExtended && !sellCloseWeak && !sellMomentumOverheated && !sellBlockedBySupport && sellTrendEvidence;

  let signal="WAIT", reason="এখনো যথেষ্ট স্বাধীন Confirmation ও ভালো Entry পাওয়া যায়নি।";
  const minFamilyCount = 2;
  if(finalBuy>=5.0 && finalBuy-finalSell>=1.6 && buyEvidence.count>=minFamilyCount && buyQualityPass){
    signal="BUY";
    reason=`BUY সেটআপ পাস: ${buyCount}টি Strategy, ${buyEvidence.count}টি স্বাধীন ক্যাটাগরি; ৫M=${trend5}, ১০M=${trend10}।`;
  } else if(finalSell>=5.0 && finalSell-finalBuy>=1.6 && sellEvidence.count>=minFamilyCount && sellQualityPass){
    signal="SELL";
    reason=`SELL সেটআপ পাস: ${sellCount}টি Strategy, ${sellEvidence.count}টি স্বাধীন ক্যাটাগরি; ৫M=${trend5}, ১০M=${trend10}।`;
  } else if(buyCount&&sellCount){
    reason=`দুই দিকেই সংকেত আছে: BUY ${buyCount}টি / SELL ${sellCount}টি। স্বাধীন Confirmation বা Entry Quality যথেষ্ট নয়, তাই WAIT।`;
  } else if(weakCandle){
    reason="শেষ ক্যান্ডেল দুর্বল/Doji; পরিষ্কার Entry Confirmation-এর অপেক্ষা।";
  } else if(candleTooExtended){
    reason="শেষ ক্যান্ডেল ATR-এর তুলনায় অতিরিক্ত বড়; দেরিতে Entry এড়াতে WAIT।";
  } else if((buyCount && (buyCloseWeak || buyMomentumOverheated)) || (sellCount && (sellCloseWeak || sellMomentumOverheated))){
    reason="ক্যান্ডেলের Close দুর্বল অথবা Momentum অতিরিক্ত প্রসারিত; খারাপ Entry এড়াতে WAIT।";
  } else if((buyCount&&!buyQualityPass)||(sellCount&&!sellQualityPass)){
    reason="Strategy মিলেছে, কিন্তু Trend বা সামনে থাকা Support/Resistance-এর কারণে Entry ঝুঁকিপূর্ণ। WAIT।";
  }

  const matched=signal==="BUY"?buy:signal==="SELL"?sell:[];
  // This is a technical quality score, not a statistical win probability.
  const chosenScore = signal==="BUY"?finalBuy:signal==="SELL"?finalSell:Math.max(finalBuy,finalSell);
  const chosenFamilies = signal==="BUY"?buyEvidence.count:signal==="SELL"?sellEvidence.count:Math.max(buyEvidence.count,sellEvidence.count);
  const technicalScore = signal==="WAIT" ? 0 : Math.min(92,Math.round(52 + chosenScore*3 + chosenFamilies*2));
  const strategySummary=matched.length?matched.map(x=>x.name):[];
  return {
    pair,signal,reason,technicalScore,
    buyScore:Number(finalBuy.toFixed(2)),sellScore:Number(finalSell.toFixed(2)),
    buyStrategyCount:buyCount,sellStrategyCount:sellCount,
    buyFamilyCount:buyEvidence.count,sellFamilyCount:sellEvidence.count,
    buyFamilies:buyEvidence.names,sellFamilies:sellEvidence.names,
    entryQuality:{weakCandle,candleTooExtended,buyCloseWeak,sellCloseWeak,buyMomentumOverheated,sellMomentumOverheated,buyBlockedByResistance,sellBlockedBySupport,buyRoom:Number(buyRoom.toFixed(6)),sellRoom:Number(sellRoom.toFixed(6))},
    matchedStrategyCount:matched.length,matchedStrategies:strategySummary,
    buyStrategies:buy.map(x=>x.name),sellStrategies:sell.map(x=>x.name),
    strategyDetails:{buy,sell},
    timeframeAnalysis:{"1M":signal==="BUY"?"BUY":signal==="SELL"?"SELL":"MIXED","5M":trend5,"10M":trend10},
    dataStatus:"VALID",price:last.close,
    signalCandleTime:last.time,
    lastClosedCandle:{time:last.time,open:last.open,high:last.high,low:last.low,close:last.close},
    recentCandles:candles.slice(-5).map(c=>({time:c.time,open:c.open,high:c.high,low:c.low,close:c.close})),
    indicators:{rsi:Number(rsi.toFixed(2)),ema9:Number(ema9.toFixed(6)),ema21:Number(ema21.toFixed(6)),macd:Number(macd.value.toFixed(6)),macdSignal:Number(macd.signal.toFixed(6)),macdHistogram:Number(macd.histogram.toFixed(6)),adx:Number(adx.toFixed(2)),atr:Number(atr.toFixed(6)),support:Number(support.toFixed(6)),resistance:Number(resistance.toFixed(6)),fiveMinuteTrend:trend5,tenMinuteTrend:trend10,stochastic:Number(stochastic.toFixed(2)),cci:Number(cci.toFixed(2))},
    analysisTime:new Date().toISOString(),expiry:"1 Minute"
  };
}


// -----------------------------
// SCAN ONE PAIR
// -----------------------------

async function scanPair(pair) {
  const candles = await getMarketData(pair);
  return analyzeCandles(pair, candles);
}


// -----------------------------
// HEALTH
// -----------------------------

app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    message: "Auto Best Market Signal Engine running",
    twelveDataConfigured: Boolean(API_KEY),
    analysisEngine: "30 Strategy Evaluators + Independent-Family Confluence + Entry Quality Guards",
    strategyCount: 30,
    analysisTimeframes: ["1min", "5min", "10min"],
    aiApiUsed: false,
    pairs: PAIRS,
    timeframe: "1M / 5M / 10M Multi-Timeframe",
    strategyEngine: "30 Strategy Evaluators / 5 Evidence Families",
    requestGapMs: REQUEST_GAP
  });
});



// -----------------------------
// SCAN ALL MARKETS
// -----------------------------

app.get("/api/scan", async (req, res) => {
  if (scanInProgress) {
    return res.status(429).json({
      success: false,
      message: "আগের স্ক্যান চলছে। একটু অপেক্ষা করুন।"
    });
  }

  if (!API_KEY) {
    return res.status(500).json({
      success: false,
      message: "Twelve Data API Key সেট করা নেই।"
    });
  }

  scanInProgress = true;

  try {
    const results = [];
    let rateLimited = false;

    for (const pair of PAIRS) {
      try {
        const result = await scanPair(pair);
        results.push(result);
      } catch (error) {
        if (error.status === 429) rateLimited = true;

        results.push({
          pair,
          signal: "WAIT",
          technicalScore: null,
          dataStatus: error.status === 429
            ? "RATE_LIMITED"
            : "ERROR",
          reason: error.message || "মার্কেট বিশ্লেষণ করা যায়নি।"
        });

        if (rateLimited) break;
      }
    }

    const checked = new Set(results.map(r => r.pair));

    for (const pair of PAIRS) {
      if (!checked.has(pair)) {
        results.push({
          pair,
          signal: "WAIT",
          technicalScore: null,
          dataStatus: "NOT_CHECKED",
          reason: "API সীমার কারণে পরীক্ষা করা যায়নি।"
        });
      }
    }

    const validMarkets = results.filter(
      r => r.dataStatus === "VALID"
    ).length;

    const candidates = results
      .filter(r =>
        r.dataStatus === "VALID" &&
        (r.signal === "BUY" || r.signal === "SELL")
      )
      .sort((a, b) =>
        b.technicalScore - a.technicalScore ||
        Math.abs(b.buyScore - b.sellScore) -
        Math.abs(a.buyScore - a.sellScore) ||
        b.indicators.adx - a.indicators.adx
      );

    const selected = candidates.length ? candidates[0] : null;

    lastScan = {
      success: true,
      selected,
      results,
      validMarkets,
      rateLimited,
      scanTime: new Date().toISOString(),

      message: selected
        ? "সেরা উপযুক্ত সিগন্যাল পাওয়া গেছে।"
        : "এখন উপযুক্ত সেটআপ নেই। WAIT করুন।"
    };

    res.json(lastScan);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || "স্ক্যান ব্যর্থ হয়েছে।"
    });
  } finally {
    scanInProgress = false;
  }
});


// -----------------------------
// ANALYZE SELECTED MARKET
// -----------------------------

app.get("/api/analyze", async (req, res) => {
  const pair = req.query.pair;

  if (!PAIRS.includes(pair)) {
    return res.status(400).json({
      success: false,
      message: "সঠিক Forex pair নির্বাচন করুন।"
    });
  }

  try {
    const candles = await getMarketData(pair, true);
    const result = analyzeCandles(pair, candles);

    res.json({
      success: true,
      result
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || "বিশ্লেষণ করা যায়নি।"
    });
  }
});


// -----------------------------
// LAST SCAN
// -----------------------------

app.get("/api/last-scan", (req, res) => {
  res.json(lastScan || {
    success: true,
    selected: null,
    results: [],
    message: "এখনো কোনো স্ক্যান করা হয়নি।"
  });
});


// -----------------------------
// START SERVER
// -----------------------------

app.listen(PORT, () => {
  console.log(`Auto Best Market Signal running on port ${PORT}`);
});
