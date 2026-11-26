import { STRATEGY_CONFIG, RISK_PROFILES } from "../config/strategyConfig.js";

/**
 * Resolve the default Take Profit % for NEW entries (fallback to STRATEGY_CONFIG.exit.mainTpPct).
 *
 * Open positions must never call this again: the target is snapshotted on the
 * position at entry (see buildExitSnapshot) so TP/SL cannot drift when the
 * market regime or account margin changes mid-trade.
 */
export function resolveTargetTpPct(profileKey = null, cfg = STRATEGY_CONFIG) {
  if (profileKey && RISK_PROFILES[profileKey]?.takeProfitPct != null) {
    return RISK_PROFILES[profileKey].takeProfitPct;
  }
  return cfg.exit?.mainTpPct ?? 60;
}

/**
 * Snapshot the exit plan for a new position. Store the returned object on the
 * trade/position so every path (browser, cron, paper, backtest) exits on the
 * same rules no matter how the market moves after entry.
 */
export function buildExitSnapshot({ strategy = "SHORT_PUT", premium = 0, maxRisk = 0, equity = 0, cfg = STRATEGY_CONFIG } = {}) {
  const credit = Number(premium) || 0;
  const stopMultiple = cfg.exit?.stopLossMultipleByStrategy?.[strategy] ?? cfg.exit?.hardStopLossMultiplier ?? 1.0;
  let stopLossUsd = credit * stopMultiple;
  if (strategy === "IRON_CONDOR" && Number(maxRisk) > 0) {
    stopLossUsd = Math.min(stopLossUsd, Number(maxRisk) * ((cfg.exit?.condorMaxRiskStopPct ?? 50) / 100));
  }
  const riskBudgetUsd = Number(equity) > 0 ? (Number(equity) * (cfg.sizing?.riskBudgetPctPerTrade ?? 0.75)) / 100 : 0;
  if (riskBudgetUsd > 0 && riskBudgetUsd < stopLossUsd) stopLossUsd = riskBudgetUsd;
  return {
    targetTpPct: resolveTargetTpPct(null, cfg),
    tp1Pct: cfg.exit?.tp1Pct ?? 50,
    stopMultiple,
    stopLossUsd: Math.round(stopLossUsd * 100) / 100,
    riskBudgetUsd: Math.round(riskBudgetUsd * 100) / 100,
  };
}

/** Break-even win rate implied by a TP/SL pair, as a 0-1 ratio. */
export function breakevenWinRate(tpPct, stopPctOfCredit) {
  const tp = Number(tpPct);
  const sl = Number(stopPctOfCredit);
  if (!Number.isFinite(tp) || !Number.isFinite(sl) || tp <= 0 || sl <= 0) return null;
  return Math.round((sl / (sl + tp)) * 1000) / 1000;
}

/**
 * Resolve effective Stop Loss multiplier for a position, accounting for
 * strategy type and late-DTE Gamma tightening.
 */
export function resolveStopMultiplier(dte, cfg = STRATEGY_CONFIG, strategyType = null) {
  const byStrategy = cfg.exit?.stopLossMultipleByStrategy;
  const strategyBase = (strategyType && byStrategy?.[strategyType] != null)
    ? byStrategy[strategyType]
    : (cfg.exit?.hardStopLossMultiplier ?? 2.0);

  const threshold = cfg.exit?.tightStopDteThreshold ?? 5;
  const tight = cfg.exit?.tightStopLossMultiplier ?? 1.5;
  if (Number.isFinite(dte) && dte > 0 && dte <= threshold) {
    return Math.min(strategyBase, tight);
  }
  return strategyBase;
}

/**
 * Compute comprehensive TP/SL/execution metrics for a single option position.
 * Handles both Short and Long options cleanly, plus Bid/Ask executable P&L.
 */
export function calculatePositionMetrics(pos, btcPrice = 0, options = {}) {
  const cfg = options.config || STRATEGY_CONFIG;
  const profileKey = options.profileKey || null;

  const typeText = String(pos?.type || "").toLowerCase();
  const directionText = String(pos?.direction || pos?.side || "").toLowerCase();
  const isShort = directionText
    ? directionText.includes("short") || directionText === "sell"
    : !typeText.includes("long");
  const isCall = typeText.includes("call");
  const size = Math.max(0.0001, Number(pos?.size) || 1);
  const premium = Number(pos?.premium) || 0;
  const currentValue = Number(pos?.currentPrice) || 0;
  const entryUnit = pos?.entryPrice != null && Number(pos.entryPrice) > 0
    ? Number(pos.entryPrice)
    : (premium / size);
  const markUnit = pos?.markPrice != null && Number(pos.markPrice) >= 0
    ? Number(pos.markPrice)
    : (currentValue / size);

  // Authoritative PnL if available; fallback to side-aware mark diff
  const markPnl = pos?.pnl != null && Number.isFinite(Number(pos.pnl))
    ? Number(pos.pnl)
    : (isShort ? (premium - currentValue) : (currentValue - premium));

  const profitPct = premium > 0 ? (markPnl / premium) * 100 : 0;

  // Executable close cost using real order book Bid/Ask when present
  const askUnit = pos?.askPrice != null && Number(pos.askPrice) > 0 ? Number(pos.askPrice) : null;
  const bidUnit = pos?.bidPrice != null && Number(pos.bidPrice) > 0 ? Number(pos.bidPrice) : null;

  let executableCloseUnit = null;
  let executablePnl = null;
  let executablePct = null;
  let closeSpreadPct = null;

  if (isShort && askUnit != null) {
    executableCloseUnit = askUnit;
    executablePnl = Math.round((premium - askUnit * size) * 100) / 100;
    executablePct = premium > 0 ? (executablePnl / premium) * 100 : 0;
    if (markUnit > 0) {
      closeSpreadPct = Math.max(0, ((askUnit - markUnit) / markUnit) * 100);
    }
  } else if (!isShort && bidUnit != null) {
    executableCloseUnit = bidUnit;
    executablePnl = Math.round((bidUnit * size - premium) * 100) / 100;
    executablePct = premium > 0 ? (executablePnl / premium) * 100 : 0;
    if (markUnit > 0) {
      closeSpreadPct = Math.max(0, ((markUnit - bidUnit) / markUnit) * 100);
    }
  }

  // Target TP & SL calculations.
  // Open positions use the snapshot taken at entry, never a live regime lookup.
  const snapshotTpPct = Number(pos?.targetTpPct);
  const baseTpPct = snapshotTpPct > 0 ? snapshotTpPct : resolveTargetTpPct(null, cfg);
  const snapshotTp1Pct = Number(pos?.tp1Pct);
  const tp1Pct = snapshotTp1Pct > 0 ? snapshotTp1Pct : (cfg.exit?.tp1Pct ?? 50);
  const tp1ClosePct = cfg.exit?.tp1ClosePct ?? 50;
  const daysHeld = options.daysHeld ?? pos?.daysHeld ?? null;
  const activeTpPct = baseTpPct;

  const inferredStrategy = pos?.strategy || (isShort ? (isCall ? "SHORT_CALL" : "SHORT_PUT") : "SINGLE");
  const slMultiplier = resolveStopMultiplier(pos?.dte, cfg, inferredStrategy);
  const maxRisk = Math.abs(Number(pos?.maxRisk ?? pos?.maxLoss) || 0);

  // Dollar loss allowed before the stop fires. Short premium is measured
  // against credit received; defined-risk spreads are capped by max risk.
  const snapshotStopUsd = Number(pos?.stopLossUsd);
  let slLossUsd = snapshotStopUsd > 0
    ? snapshotStopUsd
    : (isShort
        ? premium * slMultiplier
        : premium * ((cfg.exit?.longStopLossPct ?? 50) / 100));

  if (isShort && inferredStrategy === "IRON_CONDOR" && maxRisk > 0 && premium > 0) {
    const riskStopUsd = maxRisk * ((cfg.exit?.condorMaxRiskStopPct ?? 50) / 100);
    if (riskStopUsd < slLossUsd) slLossUsd = riskStopUsd;
  }

  // Hard per-trade risk budget: no single trade may lose more than
  // riskBudgetPctPerTrade% of equity, whatever the credit multiple says.
  const equity = Number(options.equity ?? pos?.equity ?? 0);
  const riskBudgetUsd = equity > 0 ? (equity * (cfg.sizing?.riskBudgetPctPerTrade ?? 0.75)) / 100 : 0;
  let riskCapped = false;
  if (riskBudgetUsd > 0 && riskBudgetUsd < slLossUsd) {
    slLossUsd = riskBudgetUsd;
    riskCapped = true;
  }
  let slLossLimitPct = premium > 0
    ? (slLossUsd / premium) * 100
    : (isShort ? slMultiplier * 100 : (cfg.exit?.longStopLossPct ?? 50));

  // Per-contract Limit Prices for placing orders on Binance Options
  let tpLimitPrice = null;
  let tp1LimitPrice = null;
  let slLimitPrice = null;
  let breakevenMarkPerUnit = null;

  if (entryUnit > 0) {
    if (isShort) {
      tpLimitPrice = Math.max(0.5, Math.round(entryUnit * (1 - activeTpPct / 100) * 10) / 10);
      tp1LimitPrice = Math.max(0.5, Math.round(entryUnit * (1 - tp1Pct / 100) * 10) / 10);
      slLimitPrice = Math.round((entryUnit + slLossUsd / size) * 10) / 10;
      breakevenMarkPerUnit = Math.round(entryUnit * 10) / 10;
    } else {
      const longStopPct = cfg.exit?.longStopLossPct ?? 50;
      tpLimitPrice = Math.round(entryUnit * (1 + activeTpPct / 100) * 10) / 10;
      tp1LimitPrice = Math.round(entryUnit * (1 + tp1Pct / 100) * 10) / 10;
      slLimitPrice = Math.max(0.5, Math.round(entryUnit * (1 - longStopPct / 100) * 10) / 10);
      breakevenMarkPerUnit = Math.round(entryUnit * 10) / 10;
    }
  }

  // Progress towards TP (0..100%) or SL (0..100% into loss)
  const tpProgressPct = activeTpPct > 0 ? Math.max(0, Math.min(100, (profitPct / activeTpPct) * 100)) : 0;
  const slProgressPct = profitPct < 0 && slLossLimitPct > 0
    ? Math.min(100, (Math.abs(profitPct) / slLossLimitPct) * 100)
    : 0;

  // Slippage trap check: Mark hits TP, but real Ask/Bid executable close does not
  const isSlippageTrap = executablePct != null && profitPct >= activeTpPct && executablePct < activeTpPct * 0.75;

  // Spot distance to strike
  const strike = Number(pos?.strike) || 0;
  let strikeDistancePct = null;
  let isStrikeBreached = false;
  let isNearStrike = false;
  if (btcPrice > 0 && strike > 0) {
    if (isCall) {
      strikeDistancePct = ((strike - btcPrice) / btcPrice) * 100;
    } else {
      strikeDistancePct = ((btcPrice - strike) / btcPrice) * 100;
    }
    isStrikeBreached = strikeDistancePct <= 0;
    isNearStrike = strikeDistancePct > 0 && strikeDistancePct <= (cfg.exit?.nearStrikeBufferPct ?? 2.0);
  }

  return {
    isShort,
    isCall,
    size,
    premium,
    entryUnit: Math.round(entryUnit * 100) / 100,
    markUnit: Math.round(markUnit * 100) / 100,
    markPnl: Math.round(markPnl * 100) / 100,
    profitPct: Math.round(profitPct * 10) / 10,
    executableCloseUnit,
    executablePnl,
    executablePct: executablePct != null ? Math.round(executablePct * 10) / 10 : null,
    closeSpreadPct: closeSpreadPct != null ? Math.round(closeSpreadPct * 10) / 10 : null,
    isSlippageTrap,
    activeTpPct,
    baseTpPct,
    tp1Pct,
    tp1ClosePct,
    slMultiplier,
    riskBudgetUsd: Math.round(riskBudgetUsd * 100) / 100,
    riskCapped,
    daysHeld,
    slLossUsd: Math.round(slLossUsd * 100) / 100,
    slLossLimitPct: Math.round(slLossLimitPct * 10) / 10,
    maxRisk,
    tpLimitPrice,
    tp1LimitPrice,
    slLimitPrice,
    breakevenMarkPerUnit,
    tpProgressPct: Math.round(tpProgressPct),
    slProgressPct: Math.round(slProgressPct),
    strikeDistancePct: strikeDistancePct != null ? Math.round(strikeDistancePct * 10) / 10 : null,
    isStrikeBreached,
    isNearStrike,
  };
}

/**
 * Group single-leg positions with the same expiry into strategy packages
 * (Iron Condor, Short Strangle, Put/Call Credit Spread) so TP & SL can be
 * managed coherently without accidentally leaving naked directional exposure.
 */
export function groupStrategyPackages(positions = [], btcPrice = 0, options = {}) {
  if (!Array.isArray(positions) || positions.length === 0) return [];

  const byExpiry = new Map();
  for (const pos of positions) {
    const exp = pos.expiry || `DTE-${pos.dte ?? 0}`;
    if (!byExpiry.has(exp)) byExpiry.set(exp, []);
    byExpiry.get(exp).push(pos);
  }

  const packages = [];
  for (const [expiry, legs] of byExpiry.entries()) {
    const shortPuts = legs.filter(l => l.type === "Short Put");
    const longPuts = legs.filter(l => l.type === "Long Put");
    const shortCalls = legs.filter(l => l.type === "Short Call");
    const longCalls = legs.filter(l => l.type === "Long Call");

    let strategy = null;
    if (shortPuts.length > 0 && shortCalls.length > 0 && longPuts.length > 0 && longCalls.length > 0) {
      strategy = "IRON_CONDOR";
    } else if (shortPuts.length > 0 && longPuts.length > 0 && shortCalls.length === 0) {
      strategy = "PUT_CREDIT_SPREAD";
    } else if (shortCalls.length > 0 && longCalls.length > 0 && shortPuts.length === 0) {
      strategy = "CALL_CREDIT_SPREAD";
    } else if (shortPuts.length > 0 && shortCalls.length > 0) {
      strategy = "STRANGLE";
    } else {
      continue;
    }

    const netCredit = legs.reduce((s, l) => {
      const isShort = !String(l.type || "").toLowerCase().includes("long");
      return s + (isShort ? (Number(l.premium) || 0) : -(Number(l.premium) || 0));
    }, 0);

    const netPnl = legs.reduce((s, l) => s + (Number(l.pnl) || 0), 0);
    const netDelta = legs.reduce((s, l) => {
      const positionDelta = Number(l.positionDelta);
      if (Number.isFinite(positionDelta)) return s + positionDelta;
      return s + (Number(l.delta) || 0) * (Number(l.size) || 1);
    }, 0);
    const netTheta = legs.reduce((s, l) => {
      const isShort = !String(l.type || "").toLowerCase().includes("long");
      return s + (Math.abs(Number(l.theta) || 0) * (Number(l.size) || 1) * (isShort ? 1 : -1));
    }, 0);
    const dte = Math.min(...legs.map(l => Number(l.dte) || 0));

    let definedMaxRisk = null;
    if (strategy === "IRON_CONDOR" || strategy === "PUT_CREDIT_SPREAD" || strategy === "CALL_CREDIT_SPREAD") {
      let maxWidthDollar = 0;
      if (shortPuts.length > 0 && longPuts.length > 0) {
        const sp = Math.max(...shortPuts.map(l => l.strike));
        const lp = Math.min(...longPuts.map(l => l.strike));
        const sz = Math.min(shortPuts[0].size || 1, longPuts[0].size || 1);
        maxWidthDollar = Math.max(maxWidthDollar, Math.max(0, sp - lp) * sz);
      }
      if (shortCalls.length > 0 && longCalls.length > 0) {
        const sc = Math.min(...shortCalls.map(l => l.strike));
        const lc = Math.max(...longCalls.map(l => l.strike));
        const sz = Math.min(shortCalls[0].size || 1, longCalls[0].size || 1);
        maxWidthDollar = Math.max(maxWidthDollar, Math.max(0, lc - sc) * sz);
      }
      if (maxWidthDollar > 0) {
        definedMaxRisk = Math.round(Math.max(0, maxWidthDollar - Math.max(0, netCredit)) * 100) / 100;
      }
    }

    const netProfitPct = netCredit > 0 ? (netPnl / netCredit) * 100 : 0;
    // Package target follows the legs' entry snapshot when one exists.
    const legTpPct = legs.map(l => Number(l.targetTpPct)).find(v => v > 0);
    const tpTargetPct = legTpPct > 0 ? legTpPct : resolveTargetTpPct(null, options.config || STRATEGY_CONFIG);
    const lossVsMaxRiskPct = definedMaxRisk && definedMaxRisk > 0 && netPnl < 0
      ? (Math.abs(netPnl) / definedMaxRisk) * 100
      : null;

    packages.push({
      id: `PKG::${expiry}::${strategy}`,
      expiry,
      dte,
      strategy,
      legs,
      legIds: new Set(legs.map(l => l.id)),
      longWingIds: new Set([...longPuts, ...longCalls].map(l => l.id)),
      netCredit: Math.round(netCredit * 100) / 100,
      netPnl: Math.round(netPnl * 100) / 100,
      netProfitPct: Math.round(netProfitPct * 10) / 10,
      netDelta: Math.round(netDelta * 1000) / 1000,
      netTheta: Math.round(netTheta * 100) / 100,
      definedMaxRisk,
      lossVsMaxRiskPct: lossVsMaxRiskPct != null ? Math.round(lossVsMaxRiskPct * 10) / 10 : null,
      tpTargetPct,
      btcPrice,
    });
  }

  return packages;
}

/**
 * Find the best Roll target from live optionMarks when a short leg is under pressure.
 */
export function findBestRollTarget(pos, optionMarks = [], btcPrice = 0) {
  if (!pos || !Array.isArray(optionMarks) || optionMarks.length === 0) return null;
  const isShort = !String(pos.type || "").toLowerCase().includes("long");
  if (!isShort) return null;

  const optChar = String(pos.type || "").toLowerCase().includes("call") ? "C" : "P";
  const currentDte = Number(pos.dte) || 0;
  const currentMark = optionMarks.find(m => m.symbol === pos.id);
  const buybackPrice = Number(pos.askPrice ?? currentMark?.askPrice ?? pos.markPrice ?? (pos.currentPrice / Math.max(0.0001, pos.size || 1)) ?? 0);
  const targetAbsDelta = 0.20;
  const now = Date.now();

  const candidates = [];
  for (const m of optionMarks) {
    if (!m?.symbol || !m.symbol.startsWith("BTC-")) continue;
    const parts = m.symbol.split("-");
    if (parts.length < 4 || parts[3] !== optChar) continue;

    const expiryRaw = parts[1];
    if (expiryRaw.length !== 6) continue;
    const y = 2000 + Number(expiryRaw.slice(0, 2));
    const mo = Number(expiryRaw.slice(2, 4));
    const d = Number(expiryRaw.slice(4, 6));
    const expMs = Date.UTC(y, mo - 1, d, 8, 0, 0);
    const dte = Math.max(0, Math.ceil((expMs - now) / 86400000));

    if (dte < Math.max(7, currentDte + 5) || dte > 45) continue;

    const strike = Number(parts[2]);
    const absDelta = Math.abs(Number(m.delta) || 0);
    if (absDelta < 0.12 || absDelta > 0.28) continue;

    if (optChar === "P" && btcPrice > 0 && strike >= btcPrice) continue;
    if (optChar === "C" && btcPrice > 0 && strike <= btcPrice) continue;

    const newSellPrice = Number(m.bidPrice) > 0 ? Number(m.bidPrice) : Number(m.markPrice) || 0;
    if (newSellPrice <= 0) continue;

    const netCreditPerBtc = newSellPrice - buybackPrice;
    const size = Number(pos.size) || 1;
    const netCreditDollar = netCreditPerBtc * size;
    const bufferPct = btcPrice > 0 ? (Math.abs(strike - btcPrice) / btcPrice) * 100 : null;

    candidates.push({
      symbol: m.symbol,
      expiry: new Date(expMs).toISOString().slice(0, 10),
      dte,
      strike,
      delta: Number(m.delta) || 0,
      newSellPrice: Math.round(newSellPrice * 10) / 10,
      buybackPrice: Math.round(buybackPrice * 10) / 10,
      netCreditPerBtc: Math.round(netCreditPerBtc * 10) / 10,
      netCreditDollar: Math.round(netCreditDollar * 100) / 100,
      isNetCredit: netCreditPerBtc > 0,
      bufferPct: bufferPct != null ? Math.round(bufferPct * 10) / 10 : null,
      deltaDiff: Math.abs(absDelta - targetAbsDelta),
    });
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (a.isNetCredit !== b.isNetCredit) return a.isNetCredit ? -1 : 1;
    if (Math.abs(a.deltaDiff - b.deltaDiff) > 0.03) return a.deltaDiff - b.deltaDiff;
    return b.netCreditPerBtc - a.netCreditPerBtc;
  });

  return candidates[0];
}

/**
 * Unified Exit Evaluator (used by utils.js, alerts.js, rulesEngine.js, cron.js, UI).
 * Produces backward-compatible fields (`state`, `level`, `stopMultiple`, `pnlUsd`, `profitPct`,
 * `tp1Pct`, `tp2Pct`, `breakevenMarkPerUnit`, `dteStop`, `dteReview`, `delta`)
 * plus rich metrics (`metrics`, `rollTarget`, `tacticalAction`, `reason`).
 */
export function evaluateExit(pos, context = {}) {
  const cfg = context.config || STRATEGY_CONFIG;
  const metrics = calculatePositionMetrics(pos, context.btcPrice || 0, {
    config: cfg,
    profileKey: context.profileKey || null,
    daysHeld: context.daysHeld ?? pos.daysHeld ?? null,
    equity: context.equity ?? pos.equity ?? null,
  });

  const absDelta = Math.abs(Number(pos?.delta) || 0);
  const dte = pos?.dte ?? 999;
  const rollCount = pos?.rollCount || 0;
  const dteStop = cfg.exit?.dteStop ?? 2;
  const dteReview = cfg.exit?.dteReview ?? 4;
  const peakProfitPct = context.peakProfitPct ?? pos.peakProfitPct ?? null;
  const isProtectedWing = Boolean(context.isProtectedWing);
  const rollTarget = context.rollTarget || null;

  const effectivePct = metrics.executablePct != null && metrics.isSlippageTrap
    ? metrics.executablePct
    : metrics.profitPct;

  const trailingArm = cfg.exit?.trailingArmPct ?? 25;
  const trailingPullback = cfg.exit?.trailingPullbackPct ?? 12;
  const breakevenArm = cfg.exit?.breakevenArmPct ?? 20;
  const breakevenFloor = cfg.exit?.breakevenFloorPct ?? 3;

  const base = {
    metrics,
    stopMultiple: metrics.slMultiplier,
    stopLossUsd: metrics.slLossUsd,
    stopLossPct: metrics.slLossLimitPct,
    pnlUsd: metrics.markPnl,
    profitPct: metrics.profitPct,
    effectivePct,
    tp2Pct: metrics.baseTpPct,
    tp1Pct: metrics.tp1Pct,
    tp1ClosePct: metrics.tp1ClosePct,
    breakevenMarkPerUnit: metrics.breakevenMarkPerUnit,
    entryPerUnit: metrics.entryUnit,
    stopMarkPerUnit: metrics.slLimitPrice,
    tp1MarkPerUnit: metrics.tp1LimitPrice,
    tp2MarkPerUnit: metrics.tpLimitPrice,
    tpLimitPrice: metrics.tpLimitPrice,
    tp1LimitPrice: metrics.tp1LimitPrice,
    slLimitPrice: metrics.slLimitPrice,
    dte,
    dteStop,
    dteReview,
    delta: absDelta,
    rollTarget,
  };

  // Long protective wings (e.g. Iron Condor wings) only flag expiry pin risk
  if (!metrics.isShort && isProtectedWing) {
    if (dte <= dteStop) {
      return {
        ...base,
        state: "DTE_EXIT",
        level: "danger",
        label: `⏰ DTE EXIT (เหลือ ${dte} วัน — ปิดพร้อมชุด Spread)`,
        tacticalAction: "ปิดทั้งชุด Spread/Iron Condor ก่อนวันหมดอายุเพื่อป้องกัน Pin/Settlement Risk",
        reason: `⏰ DTE EXIT: ขาป้องกัน ${pos.id} เหลือ ${dte} วัน — ปิดพร้อมชุด Spread`,
      };
    }
    return { ...base, state: "NORMAL", level: "healthy", label: "🛡️ PROTECTIVE WING", tacticalAction: null, reason: null };
  }

  // 1. Hard / Tightened Stop Loss
  const lossLimitPct = metrics.slLossLimitPct;
  const isCondorRiskStop = metrics.isShort && metrics.maxRisk > 0
    && metrics.slLossUsd < metrics.premium * metrics.slMultiplier;
  if (metrics.premium > 0 && metrics.markPnl < 0 && Math.abs(metrics.profitPct) >= lossLimitPct) {
    const stopText = isCondorRiskStop
      ? `${cfg.exit?.condorMaxRiskStopPct ?? 50}% of Max Risk`
      : metrics.isShort
        ? `${metrics.slMultiplier}× Credit`
        : `${lossLimitPct}% of Premium`;
    return {
      ...base,
      state: "HARD_STOP",
      level: "danger",
      label: `🚨 HARD STOP LOSS (Loss >= ${stopText})`,
      tacticalAction: `ปิดสถานะทันทีเพื่อตัดขาดทุนตามวินัย (${stopText})`,
      reason: `🚨 HARD STOP LOSS: ขาดทุน ${metrics.markPnl.toFixed(2)} USD (${metrics.profitPct.toFixed(1)}%) แตะ Stop ${stopText} — ปิดตำแหน่งทันที!`,
    };
  }

  // 2. Full TP2 (60% of credit)
  if (effectivePct >= metrics.baseTpPct) {
    return {
      ...base,
      state: "TP2",
      level: "healthy",
      label: `🎯 TAKE PROFIT (${effectivePct.toFixed(0)}% >= ${metrics.baseTpPct}%)`,
      tacticalAction: `ปิดทำกำไรทั้งหมดที่ ${metrics.baseTpPct}% ตามระบบเพื่อเคลียร์ Margin ไปเปิดรอบใหม่`,
      reason: `🎯 TAKE PROFIT: กำไร ${effectivePct.toFixed(1)}% (>= ${metrics.baseTpPct}%) — ปิดทำกำไรตามแผน`,
    };
  }

  // 3. Mandatory DTE exit
  if (dte <= dteStop) {
    return {
      ...base,
      state: "DTE_EXIT",
      level: "danger",
      label: `⏰ DTE EXIT (เหลือ ${dte} วัน ห้ามถือข้าม Expiry)`,
      tacticalAction: "ปิดทำกำไร/ตัดความเสี่ยงก่อนวันหมดอายุ หลีกเลี่ยง Gamma Risk",
      reason: `⏰ DTE EXIT: เหลือ ${dte} วัน (<= ${dteStop}) — ห้ามถือข้าม Expiry (Gamma Risk สูง)`,
    };
  }

  // 4. Trailing Profit Lock & Breakeven Stop (protect earned profits)
  if (peakProfitPct != null && peakProfitPct >= trailingArm && metrics.profitPct > breakevenFloor && (peakProfitPct - metrics.profitPct) >= trailingPullback) {
    return {
      ...base,
      state: "TRAILING_TP",
      level: "warning",
      label: `🔒 TRAILING TP (Peak +${peakProfitPct.toFixed(0)}% → +${metrics.profitPct.toFixed(0)}%)`,
      tacticalAction: `ล็อกกำไรที่เหลือ (${metrics.profitPct.toFixed(1)}%) หลังเคยขึ้นไปสูงสุด ${peakProfitPct.toFixed(1)}%`,
      reason: `🔒 TRAILING PROFIT LOCK: กำไรถอยจากจุดสูงสุด ${peakProfitPct.toFixed(0)}% ลงมาเหลือ ${metrics.profitPct.toFixed(0)}% — แนะนำปิดล็อกกำไร`,
    };
  }

  if (peakProfitPct != null && peakProfitPct >= breakevenArm && metrics.profitPct <= breakevenFloor) {
    return {
      ...base,
      state: "BREAKEVEN_STOP",
      level: "warning",
      label: `🛡️ BREAKEVEN STOP (Peak +${peakProfitPct.toFixed(0)}% → +${metrics.profitPct.toFixed(0)}%)`,
      tacticalAction: `กันทุนทันที! เคยกำไร +${peakProfitPct.toFixed(0)}% แต่ตอนนี้ไหลลงมาที่ ${metrics.profitPct.toFixed(1)}%`,
      reason: `🛡️ BREAKEVEN STOP: เคยกำไรสูงสุด +${peakProfitPct.toFixed(0)}% แล้วไหลลงมาที่ ${metrics.profitPct.toFixed(1)}% — ปิดกันทุนก่อนพลิกขาดทุน`,
    };
  }

  // 5. Partial TP1 (25% -> close 50% & move stop to breakeven)
  if (effectivePct >= metrics.tp1Pct) {
    return {
      ...base,
      state: "TP1",
      level: "healthy",
      label: `🎯 TP1 (${effectivePct.toFixed(0)}% >= ${metrics.tp1Pct}% — ปิด ${metrics.tp1ClosePct}% + Move Stop BE)`,
      tacticalAction: `ปิด ${metrics.tp1ClosePct}% ของสถานะ และเลื่อน Stop ไป Breakeven (Mark ${metrics.breakevenMarkPerUnit != null ? metrics.breakevenMarkPerUnit.toFixed(1) : "-"})`,
      reason: `🎯 TAKE PROFIT 1: กำไร ${effectivePct.toFixed(1)}% (>= ${metrics.tp1Pct}%) — ปิด ${metrics.tp1ClosePct}% แล้วเลื่อน Stop ไป Breakeven`,
    };
  }

  // 6. Delta >= actionDelta (0.65)
  if (metrics.isShort && absDelta >= cfg.defense.actionDelta) {
    const canRoll = rollCount < cfg.roll.maxRollsPerPosition;
    return {
      ...base,
      state: canRoll ? "ROLL_PENDING" : "DELTA_EXIT",
      level: "danger",
      label: canRoll
        ? `🚨 ACTION REQUIRED (Delta ${absDelta.toFixed(2)} >= ${cfg.defense.actionDelta} — Close / Roll 1 ครั้ง)`
        : `🚨 HARD CLOSE (Delta ${absDelta.toFixed(2)} >= ${cfg.defense.actionDelta} — ใช้สิทธิ์ Roll ไปแล้ว)`,
      tacticalAction: canRoll
        ? "ปิดทำกำไรขาที่ปลอดภัย และ Roll ขาที่ถูกทดสอบออกไป หรือปิดทั้งคู่"
        : "ใช้สิทธิ์ Roll แล้ว — ปิดสถานะทันที",
      reason: `🚨 ACTION REQUIRED: Delta ${absDelta.toFixed(2)} >= ${cfg.defense.actionDelta} — ${canRoll ? "Close หรือ Roll 1 ครั้ง" : "ต้องปิดสถานะ"}`,
    };
  }

  // 7. Spot Strike Breach (ITM)
  if (metrics.isShort && metrics.isStrikeBreached) {
    return {
      ...base,
      state: "STRIKE_BREACH",
      level: "danger",
      label: `🚨 STRIKE BREACHED (ITM ${metrics.strikeDistancePct}%)`,
      tacticalAction: `ราคา Spot ทะลุ Strike $${Number(pos.strike).toLocaleString()} แล้ว — เตรียม Roll Out หรือ Hedge Delta ทันที`,
      reason: `🚨 STRIKE BREACHED (ITM): Spot ทะลุ Strike $${Number(pos.strike).toLocaleString()} (${metrics.strikeDistancePct}%)`,
    };
  }

  // 8. Defensive Mode (Delta >= 0.52)
  if (metrics.isShort && absDelta >= cfg.defense.strongWarningDelta) {
    return {
      ...base,
      state: "DEFENSIVE",
      level: "danger",
      label: `⚠️ DEFENSIVE MODE (Delta ${absDelta.toFixed(2)} >= ${cfg.defense.strongWarningDelta} — เตรียม Close / Roll)`,
      tacticalAction: "เตรียมตั้ง Limit Order ปิด หรือเตรียม Roll ขาตรงข้ามเข้ามาชดเชย",
      reason: `⚠️ DEFENSIVE MODE: Delta ${absDelta.toFixed(2)} >= ${cfg.defense.strongWarningDelta} — เตรียม Close / Roll`,
    };
  }

  // 9. Early Delta Warning (>= 0.38) or Near Strike Buffer (< 2%)
  if (metrics.isShort && absDelta >= cfg.defense.warningDelta) {
    return {
      ...base,
      state: "WARNING",
      level: "warning",
      label: `⚠️ WARNING (Delta ${absDelta.toFixed(2)} >= ${cfg.defense.warningDelta} — เฝ้าระวัง)`,
      tacticalAction: "เฝ้าระวังและติดตามระดับราคา BTC ต่อเนื่อง",
      reason: `⚠️ DEFENSIVE REVIEW: Delta ${absDelta.toFixed(2)} >= ${cfg.defense.warningDelta} — เริ่มเฝ้าระวัง`,
    };
  }

  if (metrics.isShort && metrics.isNearStrike) {
    return {
      ...base,
      state: "NEAR_STRIKE",
      level: "warning",
      label: `⚠️ NEAR STRIKE (${metrics.strikeDistancePct}% buffer)`,
      tacticalAction: `ราคา Spot เข้าใกล้ Strike เหลือระยะห่าง ${metrics.strikeDistancePct}% — เตรียมแผน Roll หรือตั้ง Stop Order`,
      reason: `⚠️ NEAR STRIKE BUFFER: BTC เหลือระยะห่างจาก Strike $${Number(pos.strike).toLocaleString()} เพียง ${metrics.strikeDistancePct}%`,
    };
  }

  // 10. DTE Review (<= 4 days)
  if (dte <= dteReview) {
    return {
      ...base,
      state: "DTE_REVIEW",
      level: "warning",
      label: `⏰ DTE REVIEW (เหลือ ${dte} วัน <= ${dteReview})`,
      tacticalAction: "เตรียมแผนปิดสถานะหรือ Roll ก่อนวันหมดอายุ",
      reason: `⏰ DTE REVIEW: เหลือ ${dte} วัน (<= ${dteReview}) — เตรียมปิดสถานะ`,
    };
  }

  return {
    ...base,
    state: "NORMAL",
    level: "healthy",
    label: "✅ NORMAL (อยู่ในเกณฑ์ปกติ)",
    tacticalAction: null,
    reason: null,
  };
}

/**
 * Compatibility wrapper for rulesEngine.js classifyPositionState(pos).
 */
export function classifyPositionState(pos, context = {}) {
  const exit = evaluateExit(pos, context);
  const stateMap = {
    HARD_STOP: "EXIT",
    DTE_EXIT: "EXIT",
    TP2: "EXIT",
    QUICK_TP: "EXIT",
    DELTA_EXIT: "EXIT",
    ROLL_PENDING: "ROLL_PENDING",
    STRIKE_BREACH: "DEFENSIVE",
    DEFENSIVE: "DEFENSIVE",
    TRAILING_TP: "WARNING",
    BREAKEVEN_STOP: "WARNING",
    NEAR_STRIKE: "WARNING",
    WARNING: "WARNING",
    DTE_REVIEW: "WARNING",
    TP1: "NORMAL",
    NORMAL: "NORMAL",
  };
  return {
    state: stateMap[exit.state] || "NORMAL",
    level: exit.level === "healthy" && (exit.state === "TP2" || exit.state === "QUICK_TP") ? "success" : exit.level,
    label: exit.label,
    exit,
  };
}

/**
 * Evaluate combined strategy packages (Iron Condor, Short Strangle, Credit Spread)
 * for package-level Take Profit and Defined-Risk Stop Loss.
 */
export function evaluateStrategyGroups(positions = [], context = {}) {
  const cfg = context.config || STRATEGY_CONFIG;
  const packages = groupStrategyPackages(positions, context.btcPrice || 0, {
    config: cfg,
    profileKey: context.profileKey || null,
  });

  const groupAlerts = [];
  for (const pkg of packages) {
    if (pkg.netCredit > 0 && pkg.netProfitPct >= pkg.tpTargetPct) {
      groupAlerts.push({
        pkg,
        alertKey: `${pkg.id}::GROUP_TP_${pkg.tpTargetPct}`,
        alertLevel: "TAKE_PROFIT",
        trigger: "GROUP_TAKE_PROFIT",
        tacticalAction: `ปิดทุกขาของ ${pkg.strategy} (${pkg.expiry}) พร้อมกัน เพื่อล็อกกำไรรวม +$${pkg.netPnl} (+${pkg.netProfitPct}%) และไม่ทิ้งพอร์ตเป็น Naked ขาเดียว`,
        reason: `🎯 PACKAGE TAKE PROFIT (${pkg.strategy} ${pkg.expiry}): กำไรสุทธิรวม +${pkg.netProfitPct}% (+$${pkg.netPnl}) ถึงเป้า ${pkg.tpTargetPct}% แล้ว!`,
      });
      continue;
    }

    const spreadStopPct = cfg.exit?.condorMaxRiskStopPct ?? 50;
    if (pkg.lossVsMaxRiskPct != null && pkg.lossVsMaxRiskPct >= spreadStopPct) {
      groupAlerts.push({
        pkg,
        alertKey: `${pkg.id}::SPREAD_SL_${spreadStopPct}`,
        alertLevel: "CRITICAL",
        trigger: "GROUP_STOP_LOSS",
        tacticalAction: `ปิดทั้งชุด ${pkg.strategy} (${pkg.expiry}) พร้อมกันเพื่อจำกัดขาดทุนไม่ให้ชน Max Risk ($${pkg.definedMaxRisk})`,
        reason: `🚨 DEFINED-RISK SPREAD STOP (${pkg.strategy} ${pkg.expiry}): ขาดทุนรวม $${pkg.netPnl} (${pkg.lossVsMaxRiskPct}% ของ Max Risk $${pkg.definedMaxRisk}) — ตัดขาดทุนทั้งชุด`,
      });
    }
  }

  return { packages, groupAlerts };
}
