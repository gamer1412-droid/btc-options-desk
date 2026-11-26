// ─── Backtest Engine v2.0 ────────────────────────────────────────────────
// Simulates scanning entry opportunities day-by-day, applying evaluateEntryRules,
// modeling realistic square-root Theta decay + Delta/Gamma adverse move + slippage,
// and executing Quick TP, Main TP, Trailing Profit Lock, Breakeven Stop, and Dynamic Stop Loss.
// Exports: runBacktest, generateMockBtData
import { STRATEGY_CONFIG } from "../config/strategyConfig.js";
import { evaluateEntryRules } from "./rulesEngine.js";
import { scanEntryOpportunities } from "./scanner.js";
import { resolveStopMultiplier, resolveTargetTpPct } from "./exitEngine.js";

const DEFAULT_CFG = STRATEGY_CONFIG;

// Mark an open spread from the option marks that actually traded that day.
// Returns null when any leg is missing, so the caller can fall back to the
// delta/theta approximation instead of inventing a price.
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

// ─── Core backtest ──────────────────────────────────────────────────────
/**
 * @param {object} params
 * @param {Array<Array>} params.historicalMarks - Array of daily marksData arrays (each element is Array of mark objects)
 * @param {Array<number|object>} params.btcPrices - Array of daily BTC closes (number or {price, date})
 * @param {object} params.config - override config (optional, falls back to STRATEGY_CONFIG)
 * @param {Array<object>} params.marketContexts - optional per-day marketContext (distFromMA20, change24h, ivRank...)
 * @returns {object} backtest result
 */
export function runBacktest({ historicalMarks = [], btcPrices = [], config = null, marketContexts = [] } = {}) {
  const cfg = config || DEFAULT_CFG;
  const tpPct = resolveTargetTpPct(cfg.activeProfile, cfg);
  const quickTpPct = cfg.exit?.quickTpPct ?? 30;
  const quickTpDays = cfg.exit?.quickTpDays ?? 4;
  const trailingArmPct = cfg.exit?.trailingArmPct ?? 25;
  const trailingPullbackPct = cfg.exit?.trailingPullbackPct ?? 12;
  const breakevenArmPct = cfg.exit?.breakevenArmPct ?? 20;
  const breakevenFloorPct = cfg.exit?.breakevenFloorPct ?? 3;
  const dteStop = cfg.exit?.dteStop ?? 2;
  const slippagePct = cfg.exit?.backtestSlippagePct ?? 2.0; // 2% spread/fee drag on premium

  const days = Math.min(historicalMarks.length, btcPrices.length);
  if (days === 0) {
    return emptyResult("No historical data");
  }

  const getPrice = (i) => {
    const v = btcPrices[i];
    if (v == null) return null;
    if (typeof v === "number") return v;
    return Number(v.price ?? v.close ?? v.btcPrice ?? 0) || null;
  };

  const trades = [];
  let equity = 0;
  const equityCurve = [];
  let openTrade = null;

  for (let day = 0; day < days; day++) {
    const btcPrice = getPrice(day);
    const marks = historicalMarks[day];
    if (!btcPrice || !Array.isArray(marks)) {
      equityCurve.push(Math.round(equity));
      continue;
    }

    // ── manage open trade ──────────────────────────────────────────────
    if (openTrade) {
      openTrade.daysHeld += 1;
      openTrade.currentDte = Math.max(0, openTrade.entryDte - openTrade.daysHeld);

      const btcMove = btcPrice - openTrade.entryBtcPrice;
      const premium = openTrade.premium;
      const markedPnl = markTradeFromMarks(openTrade, marks);

      let pnl;
      if (markedPnl != null) {
        // Actual option marks: captures IV crush, skew and gamma, not just delta.
        pnl = markedPnl;
      } else {
        // Fallback only when the historical chain is incomplete.
        const entryDte = Math.max(1, openTrade.entryDte);
        const decayFraction = 1 - Math.sqrt(Math.max(0, openTrade.currentDte) / entryDte);
        const thetaEarned = premium * decayFraction;
        const gamma = Number(openTrade.gamma) || 0.00001;
        let loss = 0;
        if (openTrade.putDelta != null) {
          const d = Number(openTrade.putDelta);
          const adversePut = Math.max(0, d * btcMove);
          const convexPut = btcMove < 0 ? 0.5 * gamma * btcMove * btcMove : 0;
          loss += adversePut + convexPut;
        }
        if (openTrade.callDelta != null) {
          const d = Number(openTrade.callDelta);
          const adverseCall = Math.max(0, d * btcMove);
          const convexCall = btcMove > 0 ? 0.5 * gamma * btcMove * btcMove : 0;
          loss += adverseCall + convexCall;
        }
        if (openTrade.putDelta == null && openTrade.callDelta == null && openTrade.netDelta != null) {
          loss = Math.max(0, Number(openTrade.netDelta) * btcMove);
        }
        const slippageDrag = premium * (slippagePct / 100);
        pnl = Math.min(premium, thetaEarned - loss - slippageDrag);
      }

      const profitPct = premium > 0 ? (pnl / premium) * 100 : 0;
      openTrade.peakProfitPct = Math.max(openTrade.peakProfitPct ?? 0, profitPct);

      const stopMult = resolveStopMultiplier(openTrade.currentDte, cfg, openTrade.strategy);
      const condorRisk = Number(openTrade.maxRisk) || 0;
      const stopLossUsd = openTrade.strategy === "IRON_CONDOR" && condorRisk > 0
        ? Math.min(premium * stopMult, condorRisk * ((cfg.exit?.condorMaxRiskStopPct ?? 50) / 100))
        : premium * stopMult;

      let exitReason = null;
      if (stopLossUsd > 0 && pnl <= -stopLossUsd) {
        exitReason = `STOP ${openTrade.strategy === "IRON_CONDOR" && condorRisk > 0 ? "50% MAX RISK" : `${stopMult}x`}`;
      } else if (openTrade.daysHeld <= quickTpDays && profitPct >= quickTpPct) {
        exitReason = `QUICK TP ${quickTpPct}%`;
      } else if (profitPct >= tpPct) {
        exitReason = `TP ${tpPct}%`;
      } else if (openTrade.peakProfitPct >= trailingArmPct && profitPct > breakevenFloorPct && (openTrade.peakProfitPct - profitPct) >= trailingPullbackPct) {
        exitReason = "TRAIL TP";
      } else if (openTrade.peakProfitPct >= breakevenArmPct && profitPct <= breakevenFloorPct) {
        exitReason = "BE STOP";
      } else if (openTrade.currentDte <= dteStop) {
        exitReason = `DTE ≤${dteStop}`;
      } else if (openTrade.daysHeld >= 28) {
        exitReason = "MAX_HOLD";
      }
      if (!exitReason && day === days - 1) exitReason = "END";

      if (exitReason) {
        if (exitReason.startsWith("STOP")) pnl = -stopLossUsd;
        openTrade.exitDay = day;
        openTrade.exitBtcPrice = btcPrice;
        openTrade.exitReason = exitReason;
        openTrade.pnl = Math.round(pnl);
        openTrade.pnlPct = premium > 0 ? Math.round((pnl / premium) * 1000) / 10 : 0;
        openTrade.win = pnl > 0;
        equity += pnl;
        trades.push({ ...openTrade });
        openTrade = null;
      }
    }

    // ── scan new entry if flat (skip on final day so we don't open a 0-day phantom trade) ──
    if (!openTrade && day < days - 1) {
      const marketCtx = marketContexts[day] || buildSyntheticContext(btcPrices, day, marks);
      let opps = [];
      try {
        opps = scanEntryOpportunities(marks, btcPrice, marketCtx.marketIv ?? 55, [], marketCtx);
      } catch {
        opps = [];
      }
      const viable = opps.filter((o) => {
        try {
          const ev = evaluateEntryRules(o, marketCtx, null, []);
          return !ev.isBlocked;
        } catch {
          return false;
        }
      });
      if (viable.length > 0) {
        const best = viable.sort((a, b) => (b.score || 0) - (a.score || 0))[0];
        const legs = [
          best.putLeg && { symbol: best.putLeg.symbol, side: "short", entry: Number(best.putLeg.markPrice || best.putMark || 0) },
          best.callLeg && { symbol: best.callLeg.symbol, side: "short", entry: Number(best.callLeg.markPrice || best.callMark || 0) },
          best.longPutLeg && { symbol: best.longPutLeg.symbol, side: "long", entry: Number(best.longPutLeg.markPrice || best.longPutMark || 0) },
          best.longCallLeg && { symbol: best.longCallLeg.symbol, side: "long", entry: Number(best.longCallLeg.markPrice || best.longCallMark || 0) },
        ].filter(leg => leg?.symbol && leg.entry > 0);
        const entryMarkValue = legs.reduce((sum, leg) => sum + (leg.side === "short" ? leg.entry : -leg.entry), 0);
        openTrade = {
          id: `${best.id}#d${day}`,
          strategy: best.strategy,
          entryDay: day,
          entryDate: `D${day}`,
          expiry: best.expiry,
          dte: best.dte,
          entryDte: best.dte,
          currentDte: best.dte,
          entryBtcPrice: btcPrice,
          premium: best.totalPremium || entryMarkValue || 0,
          entryMarkValue,
          legs,
          maxRisk: Number(best.maxRisk) || 0,
          putStrike: best.putStrike ?? null,
          callStrike: best.callStrike ?? null,
          putDelta: best.putDelta != null ? Number(best.putDelta) : (best.put?.delta ?? null),
          callDelta: best.callDelta != null ? Number(best.callDelta) : (best.call?.delta ?? null),
          gamma: Number(best.putLeg?.gamma || best.callLeg?.gamma || 0.00001),
          netDelta: (Number(best.putDelta || best.put?.delta || 0) + Number(best.callDelta || best.call?.delta || 0)) || 0,
          daysHeld: 0,
          peakProfitPct: 0,
          exitDay: null,
          exitReason: null,
          pnl: 0,
        };
      }
    }

    equityCurve.push(Math.round(equity));
  }

  // if still open at end, force close using the final day's option marks
  if (openTrade) {
    const btcPrice = getPrice(days - 1);
    const btcMove = btcPrice - openTrade.entryBtcPrice;
    const finalMarks = Array.isArray(historicalMarks[days - 1]) ? historicalMarks[days - 1] : [];
    const markedPnl = markTradeFromMarks(openTrade, finalMarks);
    let pnl;
    if (markedPnl != null) {
      pnl = Math.round(Math.min(openTrade.premium, markedPnl));
    } else {
      const entryDte = Math.max(1, openTrade.entryDte);
      const decayFraction = 1 - Math.sqrt(Math.max(0, openTrade.currentDte) / entryDte);
      const thetaEarned = openTrade.premium * decayFraction;
      let loss = 0;
      if (openTrade.putDelta != null) loss += Math.max(0, Number(openTrade.putDelta) * btcMove);
      if (openTrade.callDelta != null) loss += Math.max(0, Number(openTrade.callDelta) * btcMove);
      pnl = Math.round(Math.min(openTrade.premium, thetaEarned - loss));
    }
    openTrade.exitDay = days - 1;
    openTrade.exitBtcPrice = btcPrice;
    openTrade.exitReason = "END";
    openTrade.pnl = pnl;
    openTrade.pnlPct = openTrade.premium ? Math.round((pnl / openTrade.premium) * 1000) / 10 : 0;
    openTrade.win = pnl > 0;
    equity += pnl;
    trades.push({ ...openTrade });
    equityCurve[equityCurve.length - 1] = Math.round(equity);
  }

  if (trades.length === 0) {
    return {
      trades: [],
      equityCurve,
      totalPnl: 0,
      winRate: 0,
      avgReturn: 0,
      avgPremium: 0,
      maxDrawdown: 0,
      maxDrawdownPct: 0,
      sharpe: 0,
      numTrades: 0,
      wins: 0,
      losses: 0,
      days,
    };
  }

  const wins = trades.filter((t) => t.win).length;
  const losses = trades.length - wins;
  const winRate = Math.round((wins / trades.length) * 1000) / 10;
  const totalPnl = trades.reduce((s, t) => s + t.pnl, 0);
  const avgReturn = Math.round((totalPnl / trades.length) * 10) / 10;
  const avgPremium = Math.round(trades.reduce((s, t) => s + t.premium, 0) / trades.length);

  let peak = -Infinity;
  let maxDD = 0;
  for (const eq of equityCurve) {
    if (eq > peak) peak = eq;
    const dd = peak - eq;
    if (dd > maxDD) maxDD = dd;
  }
  const notional = Math.max(5000, trades.reduce((s, t) => s + t.premium, 0));
  const maxDrawdownPct = notional ? Math.round((maxDD / notional) * 1000) / 10 : 0;

  const dailyPnls = [];
  for (let i = 1; i < equityCurve.length; i++) dailyPnls.push(equityCurve[i] - equityCurve[i - 1]);
  const mean = dailyPnls.length ? dailyPnls.reduce((a, b) => a + b, 0) / dailyPnls.length : 0;
  const variance = dailyPnls.length > 1 ? dailyPnls.reduce((s, v) => s + (v - mean) ** 2, 0) / (dailyPnls.length - 1) : 0;
  const std = Math.sqrt(variance);
  const sharpe = std > 0 ? Math.round((mean / std) * Math.sqrt(252) * 100) / 100 : 0;

  return {
    trades,
    equityCurve,
    totalPnl: Math.round(totalPnl),
    winRate,
    avgReturn,
    avgPremium,
    maxDrawdown: Math.round(maxDD),
    maxDrawdownPct,
    sharpe,
    numTrades: trades.length,
    wins,
    losses,
    days,
  };
}

function emptyResult(reason) {
  return {
    trades: [],
    equityCurve: [],
    totalPnl: 0,
    winRate: 0,
    avgReturn: 0,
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

function buildSyntheticContext(btcPrices, day, marks) {
  const getPrice = (i) => {
    const v = btcPrices[i];
    if (v == null) return null;
    if (typeof v === "number") return v;
    return Number(v.price ?? v.close ?? 0) || null;
  };
  const price = getPrice(day);
  const prev = day > 0 ? getPrice(day - 1) : price;
  const change24h = prev && price ? ((price - prev) / prev) * 100 : 0;
  let marketIv = 55;
  if (Array.isArray(marks) && marks.length) {
    const ivs = marks.map((m) => Number(m.markIV)).filter((v) => Number.isFinite(v) && v > 0).map((v) => (v <= 5 ? v * 100 : v));
    if (ivs.length) marketIv = Math.round(ivs.reduce((a, b) => a + b, 0) / ivs.length);
  }
  const window = btcPrices.slice(Math.max(0, day - 20), day + 1).map(getPrice).filter((v) => v != null);
  const ma20 = window.length ? window.reduce((a, b) => a + b, 0) / window.length : price;
  const distFromMA20 = ma20 ? ((price - ma20) / ma20) * 100 : 0;
  return {
    price,
    change24h: Math.round(change24h * 10) / 10,
    ma20,
    distFromMA20: Math.round(distFromMA20 * 10) / 10,
    marketIv,
    ivRank: 55,
    regime: null,
  };
}

// ─── Mock data generator (synthetic 90 days BTC walk + synthetic option chain) ─
export function generateMockBtData({ days = 90, startPrice = 65000, seed = 42 } = {}) {
  let s = seed;
  const rnd = () => {
    s |= 0; s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const btcPrices = [];
  let price = startPrice;
  for (let i = 0; i < days; i++) {
    const drift = (rnd() - 0.48) * 0.006;
    const shock = (rnd() - 0.5) * 0.025;
    price = Math.max(40000, price * (1 + drift + shock));
    btcPrices.push(Math.round(price));
  }

  const historicalMarks = [];
  const expiries = [7, 14, 21, 30];
  for (let d = 0; d < days; d++) {
    const btc = btcPrices[d];
    const marks = [];
    for (const dte of expiries) {
      const expiryDate = new Date(Date.now() + (dte + d) * 86400000);
      const yy = String(expiryDate.getUTCFullYear() % 100).padStart(2, "0");
      const mm = String(expiryDate.getUTCMonth() + 1).padStart(2, "0");
      const dd = String(expiryDate.getUTCDate()).padStart(2, "0");
      const expCode = `${yy}${mm}${dd}`;
      const strikes = [
        Math.round((btc * 0.88) / 500) * 500,
        Math.round((btc * 0.92) / 500) * 500,
        Math.round((btc * 0.95) / 500) * 500,
        Math.round((btc * 1.05) / 500) * 500,
        Math.round((btc * 1.08) / 500) * 500,
        Math.round((btc * 1.12) / 500) * 500,
      ];
      for (const strike of strikes) {
        const isPut = strike < btc;
        const moneyness = Math.abs(strike - btc) / btc;
        const baseDelta = 0.10 + moneyness * 0.7 + rnd() * 0.04;
        const delta = isPut ? -Math.min(0.45, baseDelta) : Math.min(0.45, baseDelta);
        const ivBase = 55 + (rnd() - 0.5) * 18 + (dte < 10 ? 8 : 0);
        const markPrice = Math.max(20, Math.round((btc * 0.002 + moneyness * btc * 0.015 + rnd() * 80) * 10) / 10);
        const theta = -Math.abs(markPrice * 0.015 + rnd() * 5);
        const type = isPut ? "P" : "C";
        marks.push({
          symbol: `BTC-${expCode}-${strike}-${type}`,
          markPrice,
          markIV: ivBase / 100,
          delta: Math.round(delta * 100) / 100,
          theta: Math.round(theta * 10) / 10,
          gamma: 0.00001,
          vega: 5,
        });
      }
    }
    historicalMarks.push(marks);
  }

  return { btcPrices, historicalMarks };
}
