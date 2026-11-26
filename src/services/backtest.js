// ─── Backtest Engine v3.0 (real klines, deterministic option model) ──────────
// The old engine generated a random BTC walk and a random option chain, which
// made its win rate meaningless. This version uses Binance daily klines for the
// price path and real indicators (EMA/ADX/realised vol/IV Rank) per day, and
// prices each day's chain with Black-Scholes so every number is reproducible.
//
// The chain is still a model (Binance does not publish historical option marks),
// so results are a rule-set verification, not a promise of future returns.
import { STRATEGY_CONFIG } from "../config/strategyConfig.js";
import { evaluateEntryRules } from "./rulesEngine.js";
import { scanEntryOpportunities } from "./scanner.js";
import { classifyMarketRegime } from "./marketRegime.js";
import { buildExitSnapshot, resolveStopMultiplier } from "./exitEngine.js";
import {
  calculateADX,
  calculateEMA,
  calculateHistoricalVolRank,
  calculateRealizedVol,
} from "../../lib/marketIndicators.js";

const DAY_MS = 86400000;

function normCdf(x) {
  // Abramowitz & Stegun 7.1.26
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp((-x * x) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x >= 0 ? 1 - p : p;
}

function bsPrice({ spot, strike, years, vol, isCall }) {
  if (!(spot > 0) || !(strike > 0) || !(years > 0) || !(vol > 0)) return Math.max(0, (isCall ? spot - strike : strike - spot));
  const sqrtT = Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + 0.5 * vol * vol * years) / (vol * sqrtT);
  const d2 = d1 - vol * sqrtT;
  return isCall
    ? spot * normCdf(d1) - strike * normCdf(d2)
    : strike * normCdf(-d2) - spot * normCdf(-d1);
}

function bsDelta({ spot, strike, years, vol, isCall }) {
  if (!(years > 0) || !(vol > 0)) return isCall ? (spot > strike ? 1 : 0) : (spot < strike ? -1 : 0);
  const d1 = (Math.log(spot / strike) + 0.5 * vol * vol * years) / (vol * Math.sqrt(years));
  return isCall ? normCdf(d1) : normCdf(d1) - 1;
}

/** Build one expiry's chain around spot. Deterministic: same inputs, same prices. */
export function buildOptionChain({ dayMs, spot, ivPct, dte }) {
  const vol = Math.max(0.2, ivPct / 100);
  const years = Math.max(1, dte) / 365;
  // The scanner parses YYMMDD from the symbol and compares it with today, so a
  // historical expiry would always read as 0 DTE and filter every contract out.
  // Anchoring the symbol to (today + dte) keeps the DTE window realistic while
  // prices still come from the historical spot/vol of that day.
  const expiry = new Date(Date.now() + Math.max(1, dte) * DAY_MS).toISOString().slice(2, 10).replace(/-/g, "");
  const marks = [];
  for (let step = -12; step <= 12; step++) {
    if (step === 0) continue;
    const strike = Math.round((spot * (1 + step * 0.015)) / 100) * 100;
    if (strike <= 0) continue;
    const isCall = strike > spot;
    const price = bsPrice({ spot, strike, years, vol, isCall });
    const theta = price - bsPrice({ spot, strike, years: Math.max(0, years - 1 / 365), vol, isCall });
    const mark = Math.round(price * 100) / 100;
    if (mark <= 0) continue;
    marks.push({
      symbol: `BTC-${expiry}-${strike}-${isCall ? "C" : "P"}`,
      strikePrice: strike,
      markPrice: mark,
      markIV: vol,
      delta: Math.round(bsDelta({ spot, strike, years, vol, isCall }) * 1000) / 1000,
      theta: Math.round(theta * 100) / 100,
      gamma: 0.00001,
      vega: Math.round((mark * 0.1) * 100) / 100,
      bidPrice: Math.round(mark * 0.9975 * 100) / 100,
      askPrice: Math.round(mark * 1.0025 * 100) / 100,
      volume: 100,
    });
  }
  return marks;
}

/** Derive a per-day market context from real klines (no hard-coded IV Rank). */
export function buildDayContext(klines, index, ivPct, vrp) {
  const slice = klines.slice(0, index + 1);
  const closes = slice.map(row => Number(row[4])).filter(Number.isFinite);
  const price = closes[closes.length - 1];
  const prev = closes.length > 1 ? closes[closes.length - 2] : price;
  const ema20 = calculateEMA(closes, 20);
  const ema50 = calculateEMA(closes, 50);
  const realizedVol7 = calculateRealizedVol(closes, 7);
  const realizedVol30 = calculateRealizedVol(closes, 30);
  const adx14 = calculateADX(slice, 14);
  const rank = calculateHistoricalVolRank(ivPct, slice, 90);
  const dist = ema => (Number.isFinite(ema) && ema > 0 ? ((price - ema) / ema) * 100 : null);
  const context = {
    price,
    change24h: prev ? Math.round(((price - prev) / prev) * 10000) / 100 : 0,
    ma20: ema20,
    ema20,
    ema50,
    distFromEMA20: dist(ema20),
    distFromEMA50: dist(ema50),
    distFromMA20: dist(ema20),
    adx14,
    realizedVol7,
    realizedVol30,
    marketIv: ivPct,
    ivRank: rank?.ivRank ?? null,
    ivPercentile: rank?.ivPercentile ?? null,
    ivHistoryCount: rank?.count ?? null,
    vrp,
    regime: null,
  };
  // The scanner gates strategies by regime, so every historical day must carry
  // one — otherwise the backtest would silently find zero opportunities.
  context.regime = classifyMarketRegime(context);
  return context;
}

/**
 * Build a deterministic dataset from real klines.
 * @returns {{ btcPrices:number[], historicalMarks:Array, marketContexts:Array, startIndex:number }}
 */
export function buildBacktestDataset({ klines = [], config = STRATEGY_CONFIG } = {}) {
  const bt = config.backtest || {};
  const clen = klines.length;
  const startIndex = Math.min(clen - 2, Math.max(65, clen - (bt.days ?? 180)));
  const btcPrices = [];
  const historicalMarks = [];
  const marketContexts = [];

  for (let i = startIndex; i < clen; i++) {
    const closes = klines.slice(0, i + 1).map(row => Number(row[4])).filter(Number.isFinite);
    const spot = closes[closes.length - 1];
    const rv30 = calculateRealizedVol(closes, 30) ?? 45;
    const ivPct = Math.min(140, Math.max(20, rv30 + (bt.assumedVrpVolPoints ?? 6)));
    const dayMs = Number(klines[i]?.[0]) || Date.now() - (clen - i) * DAY_MS;
    btcPrices.push(spot);
    historicalMarks.push(buildOptionChain({ dayMs, spot, ivPct, dte: bt.dte ?? 14 }));
    marketContexts.push(buildDayContext(klines, i, ivPct, bt.assumedVrpVolPoints ?? 6));
  }
  return { btcPrices, historicalMarks, marketContexts, startIndex };
}

/** Mark an open trade from the option marks that actually traded that day. */
function markTradeFromMarks(openTrade, marks) {
  if (!Array.isArray(openTrade?.legs) || openTrade.legs.length === 0) return null;
  let currentValue = 0;
  for (const leg of openTrade.legs) {
    const row = marks.find(m => m?.symbol === leg.symbol);
    const mark = Number(row?.markPrice);
    if (!Number.isFinite(mark) || mark < 0) return null;
    currentValue += leg.side === "short" ? mark : -mark;
  }
  return (Number(openTrade.entryMarkValue) || 0) - currentValue;
}

export function runBacktest({
  klines = null,
  historicalMarks = [],
  btcPrices = [],
  marketContexts = [],
  config = null,
  equity = null,
} = {}) {
  const cfg = config || STRATEGY_CONFIG;
  const bt = cfg.backtest || {};
  let marksSeries = historicalMarks;
  let priceSeries = btcPrices;
  let ctxSeries = marketContexts;
  let datasetMeta = { source: "supplied" };

  if (Array.isArray(klines) && klines.length > 70) {
    const dataset = buildBacktestDataset({ klines, config: cfg });
    marksSeries = dataset.historicalMarks;
    priceSeries = dataset.btcPrices;
    ctxSeries = dataset.marketContexts;
    datasetMeta = {
      source: "binance-klines",
      startIndex: dataset.startIndex,
      ivModel: `RV30 + ${bt.assumedVrpVolPoints ?? 6} vol pts`,
      dte: bt.dte ?? 14,
    };
  }

  const startingEquity = Number(equity ?? bt.startingEquity ?? 10000);
  const tpPct = cfg.exit?.mainTpPct ?? 60;
  const trailingArm = cfg.exit?.trailingArmPct ?? 40;
  const trailingPullback = cfg.exit?.trailingPullbackPct ?? 15;
  const breakevenArm = cfg.exit?.breakevenArmPct ?? 30;
  const breakevenFloor = cfg.exit?.breakevenFloorPct ?? 5;
  const dteStop = cfg.exit?.dteStop ?? 2;
  const maxHold = 28;

  const days = Math.min(marksSeries.length, priceSeries.length);
  if (days === 0) {
    return { ...emptyResult("No data"), meta: datasetMeta };
  }

  const trades = [];
  let equityUsd = 0;
  const equityCurve = [];
  let openTrade = null;

  for (let day = 0; day < days; day++) {
    const btcPrice = Number(priceSeries[day]);
    const marks = marksSeries[day];
    if (!btcPrice || !Array.isArray(marks)) {
      equityCurve.push(Math.round(equityUsd));
      continue;
    }

    if (openTrade) {
      openTrade.daysHeld += 1;
      openTrade.currentDte = Math.max(0, openTrade.entryDte - openTrade.daysHeld);

      const markedPnl = markTradeFromMarks(openTrade, marks);
      let pnl;
      if (markedPnl != null) {
        pnl = markedPnl;
      } else {
        const entryDte = Math.max(1, openTrade.entryDte);
        const decayFraction = 1 - Math.sqrt(Math.max(0, openTrade.currentDte) / entryDte);
        const btcMove = btcPrice - openTrade.entryBtcPrice;
        let loss = 0;
        if (openTrade.putDelta != null) loss += Math.max(0, Number(openTrade.putDelta) * btcMove);
        if (openTrade.callDelta != null) loss += Math.max(0, Number(openTrade.callDelta) * btcMove);
        pnl = Math.min(openTrade.premium, openTrade.premium * decayFraction - loss);
      }

      const profitPct = openTrade.premium > 0 ? (pnl / openTrade.premium) * 100 : 0;
      openTrade.peakProfitPct = Math.max(openTrade.peakProfitPct ?? 0, profitPct);

      const stopLossUsd = openTrade.stopLossUsd > 0
        ? openTrade.stopLossUsd
        : openTrade.premium * resolveStopMultiplier(openTrade.currentDte, cfg, openTrade.strategy);

      let exitReason = null;
      if (stopLossUsd > 0 && pnl <= -stopLossUsd) {
        // The 0.75% equity cap usually bites first on small accounts; label it honestly.
        exitReason = stopLossUsd < openTrade.premium ? "STOP (RISK CAP)" : "STOP 1.0x CREDIT";
      }
      else if (profitPct >= openTrade.targetTpPct) exitReason = `TP ${openTrade.targetTpPct}%`;
      else if (openTrade.peakProfitPct >= trailingArm && profitPct > breakevenFloor && (openTrade.peakProfitPct - profitPct) >= trailingPullback) exitReason = "TRAIL TP";
      else if (openTrade.peakProfitPct >= breakevenArm && profitPct <= breakevenFloor) exitReason = "BE STOP";
      else if (openTrade.currentDte <= dteStop) exitReason = `DTE <=${dteStop}`;
      else if (openTrade.daysHeld >= maxHold) exitReason = "MAX_HOLD";
      if (!exitReason && day === days - 1) exitReason = "END";

      if (exitReason) {
        if (exitReason.startsWith("STOP")) pnl = -stopLossUsd;
        openTrade.exitDay = day;
        openTrade.exitBtcPrice = btcPrice;
        openTrade.exitReason = exitReason;
        openTrade.pnl = Math.round(pnl);
        openTrade.pnlPct = openTrade.premium > 0 ? Math.round((pnl / openTrade.premium) * 1000) / 10 : 0;
        openTrade.win = pnl > 0;
        equityUsd += pnl;
        trades.push({ ...openTrade });
        openTrade = null;
      }
    }

    if (!openTrade && day < days - 1) {
      const marketCtx = ctxSeries[day] || buildDayContext([], 0, 45, 6);
      const accountInfo = startingEquity > 0
        ? { equity: startingEquity, availableBalance: startingEquity, marginUsed: 0, marginPct: 0 }
        : null;
      let opps = [];
      try {
        opps = scanEntryOpportunities(marks, btcPrice, marketCtx.marketIv ?? 55, [], marketCtx);
      } catch {
        opps = [];
      }
      const viable = opps.filter(o => {
        try {
          return !evaluateEntryRules(o, marketCtx, accountInfo, []).isBlocked;
        } catch {
          return false;
        }
      });
      if (viable.length > 0) {
        const best = viable.sort((a, b) => (b.score || 0) - (a.score || 0))[0];
        const legs = [
          best.putLeg && { symbol: best.putLeg.symbol, side: "short", entry: Number(best.putLeg.markPrice || 0) },
          best.callLeg && { symbol: best.callLeg.symbol, side: "short", entry: Number(best.callLeg.markPrice || 0) },
          best.longPutLeg && { symbol: best.longPutLeg.symbol, side: "long", entry: Number(best.longPutLeg.markPrice || 0) },
          best.longCallLeg && { symbol: best.longCallLeg.symbol, side: "long", entry: Number(best.longCallLeg.markPrice || 0) },
        ].filter(leg => leg?.symbol && leg.entry > 0);
        const entryMarkValue = legs.reduce((sum, leg) => sum + (leg.side === "short" ? leg.entry : -leg.entry), 0);
        const premium = Number(best.totalPremium || entryMarkValue || 0);
        const snapshot = buildExitSnapshot({
          strategy: best.strategy,
          premium,
          maxRisk: Number(best.maxRisk) || 0,
          equity: startingEquity,
          cfg,
        });
        openTrade = {
          id: `${best.id}#d${day}`,
          strategy: best.strategy,
          entryDay: day,
          expiry: best.expiry,
          dte: best.dte,
          entryDte: best.dte,
          currentDte: best.dte,
          entryBtcPrice: btcPrice,
          premium,
          entryMarkValue,
          legs,
          maxRisk: Number(best.maxRisk) || 0,
          putStrike: best.putStrike ?? null,
          callStrike: best.callStrike ?? null,
          putDelta: best.putDelta != null ? Number(best.putDelta) : null,
          callDelta: best.callDelta != null ? Number(best.callDelta) : null,
          targetTpPct: snapshot.targetTpPct,
          stopLossUsd: snapshot.stopLossUsd,
          daysHeld: 0,
          peakProfitPct: 0,
          exitDay: null,
          exitReason: null,
          pnl: 0,
        };
      }
    }

    equityCurve.push(Math.round(equityUsd));
  }

  if (openTrade) {
    const finalMarks = marksSeries[days - 1] || [];
    const markedPnl = markTradeFromMarks(openTrade, finalMarks);
    const pnl = Math.round(markedPnl != null ? Math.min(openTrade.premium, markedPnl) : 0);
    openTrade.exitDay = days - 1;
    openTrade.exitReason = "END";
    openTrade.pnl = pnl;
    openTrade.pnlPct = openTrade.premium ? Math.round((pnl / openTrade.premium) * 1000) / 10 : 0;
    openTrade.win = pnl > 0;
    equityUsd += pnl;
    trades.push({ ...openTrade });
    equityCurve[equityCurve.length - 1] = Math.round(equityUsd);
  }

  if (trades.length === 0) {
    // No trades is a valid outcome (the rules said no); keep the window length
    // so the caller can still tell how much history was tested.
    return { ...emptyResult("No trades passed the rules"), days, tpPct, meta: { ...datasetMeta, startingEquity }, equityCurve };
  }

  const wins = trades.filter(t => t.win);
  const losses = trades.filter(t => !t.win);
  const winRate = Math.round((wins.length / trades.length) * 1000) / 10;
  const totalPnl = trades.reduce((s, t) => s + t.pnl, 0);
  const avgWin = wins.length ? wins.reduce((s, t) => s + t.pnl, 0) / wins.length : 0;
  const avgLoss = losses.length ? Math.abs(losses.reduce((s, t) => s + t.pnl, 0) / losses.length) : 0;
  const profitFactor = avgLoss > 0 ? Math.round(((wins.length * avgWin) / (losses.length * avgLoss)) * 100) / 100 : null;
  const expectancy = Math.round((totalPnl / trades.length) * 100) / 100;
  const breakevenWinRatePct = avgLoss + avgWin > 0 ? Math.round((avgLoss / (avgLoss + avgWin)) * 1000) / 10 : null;

  let peak = -Infinity;
  let maxDD = 0;
  for (const eq of equityCurve) {
    if (eq > peak) peak = eq;
    if (peak - eq > maxDD) maxDD = peak - eq;
  }

  const dailyPnls = [];
  for (let i = 1; i < equityCurve.length; i++) dailyPnls.push(equityCurve[i] - equityCurve[i - 1]);
  const mean = dailyPnls.length ? dailyPnls.reduce((a, b) => a + b, 0) / dailyPnls.length : 0;
  const variance = dailyPnls.length > 1
    ? dailyPnls.reduce((s, v) => s + (v - mean) ** 2, 0) / (dailyPnls.length - 1)
    : 0;
  const std = Math.sqrt(variance);
  const sharpe = std > 0 ? Math.round((mean / std) * Math.sqrt(252) * 100) / 100 : 0;

  return {
    trades,
    equityCurve,
    totalPnl: Math.round(totalPnl),
    winRate,
    avgReturn: expectancy,
    avgWin: Math.round(avgWin),
    avgLoss: Math.round(avgLoss),
    profitFactor,
    breakevenWinRatePct,
    edgePct: breakevenWinRatePct != null ? Math.round((winRate - breakevenWinRatePct) * 10) / 10 : null,
    avgPremium: Math.round(trades.reduce((s, t) => s + t.premium, 0) / trades.length),
    maxDrawdown: Math.round(maxDD),
    maxDrawdownPct: startingEquity > 0 ? Math.round((maxDD / startingEquity) * 1000) / 10 : 0,
    sharpe,
    numTrades: trades.length,
    wins: wins.length,
    losses: losses.length,
    days,
    tpPct,
    meta: { ...datasetMeta, startingEquity },
  };
}

function emptyResult(reason) {
  return {
    trades: [],
    equityCurve: [],
    totalPnl: 0,
    winRate: 0,
    avgReturn: 0,
    avgWin: 0,
    avgLoss: 0,
    profitFactor: null,
    breakevenWinRatePct: null,
    edgePct: null,
    avgPremium: 0,
    maxDrawdown: 0,
    maxDrawdownPct: 0,
    sharpe: 0,
    numTrades: 0,
    wins: 0,
    losses: 0,
    days: 0,
    reason,
  };
}
