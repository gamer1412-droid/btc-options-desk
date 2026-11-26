// ─── Paper Trading & Strategy Simulator Engine v2.0 ────────────────────────
import { STRATEGY_CONFIG } from "../config/strategyConfig.js";
import { buildExitSnapshot, resolveStopMultiplier, resolveTargetTpPct } from "./exitEngine.js";

const STORAGE_KEY = "btc_desk_paper_trades_v1";

export function loadPaperTrades() {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function savePaperTrades(trades) {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(trades));
  } catch {}
}

export function openPaperTrade(opp, size = 1) {
  const trades = loadPaperTrades();
  const normalizedSize = Number(size) > 0 ? Number(size) : 0.01;
  const putLeg = opp.putLeg || opp.put || null;
  const callLeg = opp.callLeg || opp.call || null;
  const premiumPerBtc = Number(
    opp.premiumPerBtc ??
    opp.totalPremium ??
    opp.totalPremiumUSD ??
    opp.premiumUSD ??
    opp.markPrice ??
    0
  );
  const snapshot = buildExitSnapshot({
    strategy: opp.strategy || "SHORT_PUT",
    premium: premiumPerBtc * normalizedSize,
    maxRisk: Number(opp.maxRisk ?? opp.maxLoss ?? 0) || 0,
  });

  const newTrade = {
    id: "PT-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6),
    openedAt: new Date().toISOString(),
    status: "OPEN", // "OPEN" | "CLOSED"
    strategy: opp.strategy || "SHORT_PUT",
    strategyTitle: opp.strategyTitle || opp.strategy,
    dte: opp.dte,
    expiryDate: opp.expiryDate || opp.expiry || null,
    size: normalizedSize,
    entryBtcPrice: opp.btcPrice,
    premiumPerBtc,
    initialPremiumTotal: premiumPerBtc * normalizedSize,
    maxRisk: Number(opp.maxRisk ?? opp.maxLoss ?? opp.maxLossPerBtc ?? 0) || 0,
    // Frozen exit plan: TP/SL never drift after the trade is opened.
    targetTpPct: snapshot.targetTpPct,
    tp1Pct: snapshot.tp1Pct,
    stopLossUsd: snapshot.stopLossUsd,
    stopMultiple: snapshot.stopMultiple,
    currentPnl: 0,
    peakPnlPct: 0,
    maxDrawdownPct: 0,
    legs: [
      putLeg && {
        type: "PUT",
        symbol: putLeg.symbol,
        strike: Number(putLeg.strike),
        delta: Number(putLeg.delta || 0),
        entryPrice: Number(putLeg.markPrice || opp.putMark || 0),
        markPrice: Number(putLeg.markPrice || opp.putMark || 0),
      },
      callLeg && {
        type: "CALL",
        symbol: callLeg.symbol,
        strike: Number(callLeg.strike),
        delta: Number(callLeg.delta || 0),
        entryPrice: Number(callLeg.markPrice || opp.callMark || 0),
        markPrice: Number(callLeg.markPrice || opp.callMark || 0),
      },
    ].filter(Boolean),
  };

  trades.unshift(newTrade);
  savePaperTrades(trades);
  return newTrade;
}

/**
 * Mark an open short-premium paper trade to current option prices & evaluate TP/SL.
 * P&L per leg = (entry mark - current mark) * BTC quantity.
 * Supports optional `autoManage: true` to automatically close when TP/SL/DTE rules fire.
 */
export function markPaperTrade(trade, marksBySymbol = new Map(), options = {}) {
  if (!trade || trade.status !== "OPEN" || !Array.isArray(trade.legs)) return trade;

  let hasLiveMark = false;
  const legs = trade.legs.map(leg => {
    const rawMark = marksBySymbol instanceof Map
      ? marksBySymbol.get(leg.symbol)
      : marksBySymbol?.[leg.symbol];
    const nextMark = Number(rawMark?.markPrice ?? rawMark);
    if (!Number.isFinite(nextMark) || nextMark < 0) return leg;
    hasLiveMark = true;
    const askPrice = Number(rawMark?.askPrice);
    const delta = Number(rawMark?.delta);
    return {
      ...leg,
      markPrice: nextMark,
      ...(Number.isFinite(askPrice) && askPrice > 0 ? { askPrice } : {}),
      ...(Number.isFinite(delta) ? { delta } : {}),
    };
  });

  if (!hasLiveMark || legs.length === 0) {
    return { ...trade, pricingStatus: "STALE" };
  }

  const size = Number(trade.size) || 0;
  const currentPnl = legs.reduce((sum, leg) => {
    const entry = Number(leg.entryPrice) || 0;
    const mark = Number(leg.markPrice) || 0;
    return sum + ((entry - mark) * size);
  }, 0);

  const hasAllAsks = legs.every(l => Number.isFinite(l.askPrice) && l.askPrice > 0);
  const executablePnl = hasAllAsks
    ? legs.reduce((sum, leg) => sum + (((Number(leg.entryPrice) || 0) - leg.askPrice) * size), 0)
    : null;

  const roundedPnl = Math.round(currentPnl * 100) / 100;
  const initPrem = Number(trade.initialPremiumTotal) || 0;
  const pnlPct = initPrem > 0 ? (roundedPnl / initPrem) * 100 : 0;
  const peakPnlPct = Math.max(Number(trade.peakPnlPct) || 0, pnlPct);
  const maxDrawdownPct = Math.min(Number(trade.maxDrawdownPct) || 0, pnlPct);

  // Remaining DTE calculation from expiryDate if available
  let currentDte = Number(trade.dte) || 0;
  if (trade.expiryDate) {
    const parsed = Date.parse(`${trade.expiryDate}T08:00:00Z`);
    if (Number.isFinite(parsed)) {
      currentDte = Math.max(0, Math.ceil((parsed - Date.now()) / 86400000));
    }
  }
  const daysHeld = trade.openedAt
    ? Math.max(0, (Date.now() - Date.parse(trade.openedAt)) / 86400000)
    : 0;

  const cfg = options.config || STRATEGY_CONFIG;
  // Use the entry snapshot when present so paper exits match live exits.
  const tpTargetPct = Number(trade.targetTpPct) > 0 ? Number(trade.targetTpPct) : resolveTargetTpPct(null, cfg);
  const slMult = resolveStopMultiplier(currentDte, cfg, trade.strategy);
  const trailingArm = cfg.exit?.trailingArmPct ?? 40;
  const trailingPullback = cfg.exit?.trailingPullbackPct ?? 15;
  const breakevenArm = cfg.exit?.breakevenArmPct ?? 30;
  const breakevenFloor = cfg.exit?.breakevenFloorPct ?? 5;
  const dteStop = cfg.exit?.dteStop ?? 2;

  // Same stop math as the live exit engine: short premium is stopped against
  // credit received, and an Iron Condor is capped by a % of defined max risk.
  let stopLossDollar = Number(trade.stopLossUsd) > 0 ? Number(trade.stopLossUsd) : initPrem * slMult;
  let stopLabel = `${slMult}X`;
  const maxRisk = Number(trade.maxRisk) || 0;
  if (trade.strategy === "IRON_CONDOR" && maxRisk > 0) {
    const riskStop = maxRisk * ((cfg.exit?.condorMaxRiskStopPct ?? 50) / 100);
    if (riskStop < stopLossDollar) {
      stopLossDollar = riskStop;
      stopLabel = "MAX_RISK";
    }
  }

  let exitTrigger = null;
  if (stopLossDollar > 0 && roundedPnl <= -stopLossDollar) {
    exitTrigger = `AUTO_STOP_LOSS_${stopLabel}`;
  } else if (pnlPct >= tpTargetPct) {
    exitTrigger = "AUTO_TP";
  } else if (currentDte <= dteStop) {
    exitTrigger = "AUTO_DTE_EXIT";
  } else if (peakPnlPct >= trailingArm && pnlPct > breakevenFloor && (peakPnlPct - pnlPct) >= trailingPullback) {
    exitTrigger = "AUTO_TRAILING_TP";
  } else if (peakPnlPct >= breakevenArm && pnlPct <= breakevenFloor) {
    exitTrigger = "AUTO_BREAKEVEN_STOP";
  }

  const nextTrade = {
    ...trade,
    dte: currentDte,
    legs,
    currentPnl: roundedPnl,
    executablePnl: executablePnl != null ? Math.round(executablePnl * 100) / 100 : null,
    peakPnlPct: Math.round(peakPnlPct * 10) / 10,
    maxDrawdownPct: Math.round(maxDrawdownPct * 10) / 10,
    targetTpPct: tpTargetPct,
    tpTargetDollar: Math.round(initPrem * (tpTargetPct / 100) * 100) / 100,
    tp1TargetDollar: Math.round(initPrem * ((Number(trade.tp1Pct) > 0 ? Number(trade.tp1Pct) : (cfg.exit?.tp1Pct ?? 50)) / 100) * 100) / 100,
    slLimitDollar: -Math.round(stopLossDollar * 100) / 100,
    recommendedExit: exitTrigger,
    lastMarkedAt: new Date().toISOString(),
    pricingStatus: "LIVE_MARK",
  };

  if (options.autoManage && exitTrigger) {
    return {
      ...nextTrade,
      status: "CLOSED",
      closedAt: new Date().toISOString(),
      closeReason: exitTrigger,
      finalPnl: executablePnl != null ? Math.round(executablePnl * 100) / 100 : roundedPnl,
    };
  }

  return nextTrade;
}

export function closePaperTrade(tradeId, reason = null) {
  const trades = loadPaperTrades();
  const updated = trades.map(t => {
    if (t.id === tradeId && t.status === "OPEN") {
      const pnl = t.executablePnl != null ? Number(t.executablePnl) || 0 : Number(t.currentPnl) || 0;
      const resolvedReason = reason || (pnl >= 0 ? "MANUAL_PROFIT_TAKE" : "MANUAL_STOP_LOSS");
      return {
        ...t,
        status: "CLOSED",
        closedAt: new Date().toISOString(),
        closeReason: resolvedReason,
        finalPnl: pnl,
      };
    }
    return t;
  });
  savePaperTrades(updated);
  return updated;
}

export function clearAllPaperTrades() {
  savePaperTrades([]);
  return [];
}

export function calculatePaperTradeStats(trades = []) {
  const closed = trades.filter(t => t.status === "CLOSED");
  const open = trades.filter(t => t.status === "OPEN");

  const totalClosed = closed.length;
  const wins = closed.filter(t => (t.finalPnl || 0) > 0);
  const losses = closed.filter(t => (t.finalPnl || 0) < 0);

  const winRate = totalClosed > 0 ? (wins.length / totalClosed) * 100 : 0;
  const realizedPnl = closed.reduce((s, t) => s + (t.finalPnl || 0), 0);
  const unrealizedPnl = open.reduce((s, t) => s + (t.currentPnl || 0), 0);

  const totalGains = wins.reduce((s, t) => s + (t.finalPnl || 0), 0);
  const totalLosses = Math.abs(losses.reduce((s, t) => s + (t.finalPnl || 0), 0));
  const profitFactor = totalLosses > 0 ? (totalGains / totalLosses).toFixed(2) : totalGains > 0 ? "∞" : "0.00";

  return {
    totalTrades: trades.length,
    openTradesCount: open.length,
    closedTradesCount: totalClosed,
    winRate: winRate.toFixed(1),
    realizedPnl,
    unrealizedPnl,
    totalPnl: realizedPnl + unrealizedPnl,
    profitFactor,
  };
}
