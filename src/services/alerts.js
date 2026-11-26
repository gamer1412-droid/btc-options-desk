import { STRATEGY_CONFIG } from "../config/strategyConfig.js";
import { evaluateEntryRules } from "./rulesEngine.js";
import {
  evaluateExit,
  evaluateStrategyGroups,
  findBestRollTarget,
} from "./exitEngine.js";

const ALERT_STORAGE_KEY = "btc_options_desk_alerted_positions_v2";
const ENTRY_STORAGE_KEY = "btc_options_desk_alerted_entries_v2";
const ALERT_PREFS_KEY   = "btc_options_desk_alert_preferences_v1";
const POS_TRACKER_KEY   = "btc_options_desk_position_tracker_v1";
const ALERT_COOLDOWN_MS = 8 * 60 * 60 * 1000; // 8 hours cooldown per alert state level

export const DEFAULT_ALERT_PREFERENCES = {
  enabled: true,
  criticalDefense: true,     // Stop Loss, Delta >= 0.65, DTE <= 2, Strike Breach
  warningDefense: true,      // Delta >= 0.38, Delta >= 0.52, Near Strike, DTE <= 4
  takeProfit: true,          // Quick TP, TP1 partial (25%), TP2 full (35%/profile)
  trailingTp: true,          // Trailing Profit Lock & Breakeven Stop
  strategyGroupAlerts: true, // Combined Strangle / Iron Condor package TP & SL
  entrySignals: true,        // High quality entry scanner signals
  dailyBriefing: true,       // Daily portfolio briefing digest
};

// ─── Preferences Helpers ──────────────────────────────────────────────────────
export function getAlertPreferences() {
  try {
    const raw = localStorage.getItem(ALERT_PREFS_KEY);
    if (!raw) return { ...DEFAULT_ALERT_PREFERENCES };
    return { ...DEFAULT_ALERT_PREFERENCES, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_ALERT_PREFERENCES };
  }
}

export function saveAlertPreferences(prefs) {
  try {
    localStorage.setItem(ALERT_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore
  }
}

// ─── LocalStorage Persistent Alert History Helpers ───────────────────────────
export function getPersistedAlerts(key = ALERT_STORAGE_KEY) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return new Set();
    const data = JSON.parse(raw);
    const now = Date.now();
    const validIds = new Set();
    const cleaned = {};

    for (const [id, timestamp] of Object.entries(data)) {
      if (now - Number(timestamp) < ALERT_COOLDOWN_MS) {
        validIds.add(id);
        cleaned[id] = timestamp;
      }
    }
    localStorage.setItem(key, JSON.stringify(cleaned));
    return validIds;
  } catch {
    return new Set();
  }
}

export function savePersistedAlert(id, key = ALERT_STORAGE_KEY) {
  try {
    const raw = localStorage.getItem(key);
    const data = raw ? JSON.parse(raw) : {};
    data[id] = Date.now();
    localStorage.setItem(key, JSON.stringify(data));
  } catch {
    // ignore
  }
}

export function clearPersistedAlerts() {
  try {
    localStorage.removeItem(ALERT_STORAGE_KEY);
    localStorage.removeItem(ENTRY_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

// ─── Position Peak Profit & Age Tracker ──────────────────────────────────────
// Tracks peakProfitPct (for Trailing TP / Breakeven Stop) and firstSeenAt
// (for Quick TP <= 4 days when Binance position payload omits openTime).
export function syncPositionTracker(positions = []) {
  const result = new Map();
  if (!Array.isArray(positions) || positions.length === 0) return result;

  let stored = {};
  const hasStorage = typeof localStorage !== "undefined";
  if (hasStorage) {
    try {
      stored = JSON.parse(localStorage.getItem(POS_TRACKER_KEY) || "{}") || {};
    } catch {
      stored = {};
    }
  }

  const now = Date.now();
  const activeIds = new Set(positions.map(p => p.id).filter(Boolean));
  const nextStored = {};

  for (const pos of positions) {
    if (!pos?.id) continue;
    const prev = stored[pos.id] || {};
    const hasExplicitOpenTime = pos.openTime != null && Number.isFinite(Number(pos.openTime));
    const hasPriorSeen = prev.firstSeenAt != null && Number.isFinite(Number(prev.firstSeenAt));
    const firstSeenAt = hasExplicitOpenTime ? pos.openTime : (prev.firstSeenAt || now);
    const profitPct = pos.premium > 0
      ? ((Number(pos.pnl) || 0) / pos.premium) * 100
      : 0;
    const prevPeak = Number.isFinite(Number(prev.peakProfitPct)) ? Number(prev.peakProfitPct) : profitPct;
    const peakProfitPct = Math.max(prevPeak, profitPct);
    const daysHeld = pos.daysHeld != null
      ? pos.daysHeld
      : (hasExplicitOpenTime || (hasStorage && hasPriorSeen))
        ? Math.max(0, (now - firstSeenAt) / 86400000)
        : null;

    const entry = {
      firstSeenAt,
      peakProfitPct: Math.round(peakProfitPct * 10) / 10,
      daysHeld: daysHeld != null ? Math.round(daysHeld * 10) / 10 : null,
    };
    nextStored[pos.id] = entry;
    result.set(pos.id, entry);
  }

  // Keep only active positions (plus retain recent entries for 12h in case of brief API glitch)
  for (const [id, val] of Object.entries(stored)) {
    if (!activeIds.has(id) && val?.firstSeenAt && (now - val.firstSeenAt) < 12 * 3600 * 1000) {
      nextStored[id] = val;
    }
  }

  if (hasStorage) {
    try {
      localStorage.setItem(POS_TRACKER_KEY, JSON.stringify(nextStored));
    } catch {
      // ignore
    }
  }

  return result;
}

export { ALERT_STORAGE_KEY, ENTRY_STORAGE_KEY, ALERT_PREFS_KEY, POS_TRACKER_KEY };

// ─── Telegram sender ──────────────────────────────────────────────────────────
export async function sendTelegram(type, data = {}) {
  try {
    const res = await fetch("/api/telegram", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type, data }),
    });
    const jsonResult = await res.json().catch(() => ({}));
    if (!res.ok || jsonResult?.error) throw new Error(jsonResult?.error || `Telegram HTTP ${res.status}`);
    return jsonResult;
  } catch (e) {
    console.error("Telegram error:", e.message);
    return { error: e.message };
  }
}

// ─── Alert criteria v3.2 (Layered + Strategy-Grouped + Trailing TP/SL) ───────
// Evaluates active positions against Hard/Tight Stop Loss, TP1/TP2/Quick TP,
// Trailing Profit Lock, Breakeven Stop, Strike Breach, DTE, and Delta Defense.
export function checkAlerts(positions, alertedIds, prefs = DEFAULT_ALERT_PREFERENCES, context = {}) {
  const newAlerts = [];
  if (!prefs.enabled || !Array.isArray(positions) || positions.length === 0) return newAlerts;

  const trackerMap = context.trackerMap || syncPositionTracker(positions);
  const { packages, groupAlerts } = evaluateStrategyGroups(positions, context);
  const protectedWingIds = new Set();
  for (const pkg of packages) {
    for (const wid of pkg.longWingIds) protectedWingIds.add(wid);
  }

  // Emit package-level alerts first (Iron Condor / Strangle / Credit Spread)
  const packageAlertedLegIds = new Set();
  if (prefs.strategyGroupAlerts !== false) {
    for (const gAlert of groupAlerts) {
      if (gAlert.alertLevel === "TAKE_PROFIT" && !prefs.takeProfit) continue;
      if (gAlert.alertLevel === "CRITICAL" && !prefs.criticalDefense) continue;
      if (alertedIds.has(gAlert.alertKey)) continue;

      const pkg = gAlert.pkg;
      for (const legId of pkg.legIds) packageAlertedLegIds.add(legId);
      newAlerts.push({
        pos: {
          id: `${pkg.strategy} (${pkg.expiry})`,
          type: pkg.strategy,
          strike: pkg.legs.map(l => l.strike).join("/"),
          delta: pkg.netDelta,
          pnl: pkg.netPnl,
          premium: pkg.netCredit,
          currentPrice: Math.max(0, pkg.netCredit - pkg.netPnl),
          dte: pkg.dte,
        },
        alertKey: gAlert.alertKey,
        alertLevel: gAlert.alertLevel,
        tacticalAction: gAlert.tacticalAction,
        reason: gAlert.reason,
        pctProfit: pkg.netProfitPct,
        isPackageAlert: true,
        packageInfo: pkg,
      });
    }
  }

  for (const pos of positions) {
    // A package alert already covers every leg in that spread this cycle.
    if (packageAlertedLegIds.has(pos.id)) continue;
    const tracked = trackerMap.get(pos.id) || {};
    const absDelta = Math.abs(pos.delta || 0);
    const rollTarget = absDelta >= STRATEGY_CONFIG.defense.warningDelta && Array.isArray(context.optionMarks)
      ? findBestRollTarget(pos, context.optionMarks, context.btcPrice || 0)
      : null;

    const exit = evaluateExit(pos, {
      ...context,
      peakProfitPct: context.peakProfitPct ?? tracked.peakProfitPct ?? null,
      daysHeld: context.daysHeld ?? pos.daysHeld ?? tracked.daysHeld ?? null,
      isProtectedWing: protectedWingIds.has(pos.id),
      rollTarget,
    });

    const key = (suffix) => `${pos.id}::${suffix}`;
    const tpLimitNote = exit.tpLimitPrice != null ? ` (Buyback Limit ~$${exit.tpLimitPrice})` : "";
    const slLimitNote = exit.slLimitPrice != null ? ` (Stop Price ~$${exit.slLimitPrice})` : "";
    // Match the stop wording used by the exit engine so a condor risk stop or
    // a long-option premium stop never gets labeled as "× Credit".
    const isCondorRiskStop = exit.metrics?.isShort && exit.metrics?.maxRisk > 0
      && exit.stopLossUsd < exit.metrics.premium * exit.stopMultiple;
    const stopText = isCondorRiskStop
      ? `${STRATEGY_CONFIG.exit?.condorMaxRiskStopPct ?? 50}% of Max Risk`
      : exit.metrics?.isShort
        ? `${exit.stopMultiple}× Credit`
        : `${exit.stopLossPct}% of Premium`;
    const rollNote = rollTarget
      ? ` → แนะนำ Roll ไป ${rollTarget.symbol} (${rollTarget.dte}d, ${rollTarget.isNetCredit ? `Net Credit +$${rollTarget.netCreditDollar}` : `Debit $${rollTarget.netCreditDollar}`})`
      : "";

    const emit = (alertKey, alertLevel, tacticalAction, reason) => {
      if (alertedIds.has(alertKey)) return true;
      newAlerts.push({
        pos,
        alertKey,
        alertLevel,
        tacticalAction,
        reason,
        exitPlan: exit,
        pctProfit: exit.profitPct,
      });
      return true;
    };

    // 1. Hard stop loss — exact strategy / late-DTE tightened multiple
    if (prefs.criticalDefense && exit.state === "HARD_STOP") {
      emit(
        key(`STOP_LOSS_${isCondorRiskStop ? "MAX_RISK" : `${exit.stopMultiple}x`}`),
        "CRITICAL",
        `ปิดสถานะทันทีเพื่อตัดขาดทุนตามวินัย ${stopText}${slLimitNote}`,
        `🚨 HARD STOP LOSS: ขาดทุน ${exit.pnlUsd.toFixed(2)} USD (${exit.profitPct.toFixed(1)}%) แตะ Stop ${stopText} — ปิดตำแหน่งทันที!`,
      );
      continue;
    }

    // 2. Full take profit / Quick TP
    if (prefs.takeProfit && (exit.state === "TP2" || exit.state === "QUICK_TP")) {
      const target = exit.state === "QUICK_TP" ? exit.quickTpPct : exit.tp2Pct;
      emit(
        key(`${exit.state}_${target}`),
        "TAKE_PROFIT",
        `ปิดทำกำไรทั้งหมดที่ ${target}% ตามระบบเพื่อเคลียร์ Margin ไปเปิดรอบใหม่${tpLimitNote}`,
        `🎯 TAKE PROFIT: กำไร ${exit.profitPct.toFixed(1)}% (>= ${target}%) — ปิดทำกำไรตามแผน`,
      );
      continue;
    }

    // 3. Mandatory DTE exit
    if (prefs.criticalDefense && exit.state === "DTE_EXIT") {
      emit(
        key(`DTE_EXIT_${exit.dteStop}`),
        "CRITICAL",
        `ปิดทำกำไร/ตัดความเสี่ยงก่อนวันหมดอายุ หลีกเลี่ยง Gamma Risk${tpLimitNote}`,
        `⏰ DTE EXIT: เหลือ ${exit.dte} วัน (<= ${exit.dteStop}) — ห้ามถือข้าม Expiry (Gamma Risk สูง)`,
      );
      continue;
    }

    // 4. Trailing Profit Lock / Breakeven Stop
    if (prefs.trailingTp !== false && exit.state === "TRAILING_TP") {
      emit(
        key("TRAILING_TP"),
        "TAKE_PROFIT",
        `${exit.tacticalAction}${tpLimitNote}`,
        exit.reason,
      );
      continue;
    }

    if (prefs.trailingTp !== false && exit.state === "BREAKEVEN_STOP") {
      emit(
        key("BREAKEVEN_STOP"),
        "WARNING",
        `${exit.tacticalAction}`,
        exit.reason,
      );
      continue;
    }

    // 5. Partial take profit + move stop to breakeven
    if (prefs.takeProfit && exit.state === "TP1") {
      emit(
        key(`TP1_${exit.tp1Pct}`),
        "TAKE_PROFIT_PARTIAL",
        `ปิด ${exit.tp1ClosePct}% ของสถานะ และเลื่อน Stop ไป Breakeven (Mark ${exit.breakevenMarkPerUnit != null ? exit.breakevenMarkPerUnit.toFixed(1) : "-"})`,
        `🎯 TAKE PROFIT 1: กำไร ${exit.profitPct.toFixed(1)}% (>= ${exit.tp1Pct}%) — ปิด ${exit.tp1ClosePct}% แล้วเลื่อน Stop ไป Breakeven`,
      );
      continue;
    }

    // 6. Delta action level (roll or close)
    if (prefs.criticalDefense && (exit.state === "ROLL_PENDING" || exit.state === "DELTA_EXIT")) {
      const action = exit.state === "ROLL_PENDING"
        ? `ปิดทำกำไรขาที่ปลอดภัย และ Roll ขาที่ถูกทดสอบออกไป หรือปิดทั้งคู่${rollNote}`
        : "ใช้สิทธิ์ Roll แล้ว — ปิดสถานะทันที";
      emit(
        key(`DELTA_ACTION_${STRATEGY_CONFIG.defense.actionDelta}`),
        "CRITICAL",
        action,
        `🚨 ACTION REQUIRED: Delta ${exit.delta.toFixed(2)} >= ${STRATEGY_CONFIG.defense.actionDelta} — ${exit.state === "ROLL_PENDING" ? "Close หรือ Roll 1 ครั้ง" : "ต้องปิดสถานะ"}${rollNote}`,
      );
      continue;
    }

    // 7. Spot Strike Breach (ITM)
    if (prefs.criticalDefense && exit.state === "STRIKE_BREACH") {
      emit(
        key("STRIKE_BREACH"),
        "CRITICAL",
        `${exit.tacticalAction}${rollNote}`,
        `${exit.reason}${rollNote}`,
      );
      continue;
    }

    // 8. Defensive mode
    if (prefs.warningDefense && exit.state === "DEFENSIVE") {
      emit(
        key(`DELTA_${STRATEGY_CONFIG.defense.strongWarningDelta}`),
        "WARNING",
        `เตรียมตั้ง Limit Order ปิด หรือเตรียม Roll ขาตรงข้ามเข้ามาชดเชย${rollNote}`,
        `⚠️ DEFENSIVE MODE: Delta ${exit.delta.toFixed(2)} >= ${STRATEGY_CONFIG.defense.strongWarningDelta} — เตรียม Close / Roll${rollNote}`,
      );
      continue;
    }

    // 9. Early delta warning or Near Strike Buffer
    if (prefs.warningDefense && exit.state === "WARNING") {
      emit(
        key(`DELTA_${STRATEGY_CONFIG.defense.warningDelta}`),
        "REVIEW",
        `เฝ้าระวังและติดตามระดับราคา BTC ต่อเนื่อง${rollNote}`,
        `⚠️ DEFENSIVE REVIEW: Delta ${exit.delta.toFixed(2)} >= ${STRATEGY_CONFIG.defense.warningDelta} — เริ่มเฝ้าระวัง`,
      );
      continue;
    }

    if (prefs.warningDefense && exit.state === "NEAR_STRIKE") {
      emit(
        key("NEAR_STRIKE"),
        "WARNING",
        `${exit.tacticalAction}${rollNote}`,
        exit.reason,
      );
      continue;
    }

    // 10. DTE review
    if (prefs.warningDefense && exit.state === "DTE_REVIEW") {
      emit(
        key(`DTE_REVIEW_${exit.dteReview}`),
        "REVIEW",
        "เตรียมแผนปิดสถานะหรือ Roll ก่อนวันหมดอายุ",
        `⏰ DTE REVIEW: เหลือ ${exit.dte} วัน (<= ${exit.dteReview}) — เตรียมปิดสถานะ`,
      );
    }
  }

  return newAlerts;
}

// ─── Portfolio-Level Risk Alerts ─────────────────────────────────────────────
export function checkPortfolioAlerts(positions, accountInfo, alertedIds, prefs = DEFAULT_ALERT_PREFERENCES) {
  const cfg = STRATEGY_CONFIG;
  const portfolioAlerts = [];
  if (!prefs.enabled) return portfolioAlerts;

  // 1. Margin Risk Alerts
  if (accountInfo && prefs.criticalDefense) {
    const marginPct = Number(accountInfo.marginPct || 0);
    const hardMarginKey = `portfolio::MARGIN_HARD_MAX`;
    const cautionMarginKey = `portfolio::MARGIN_CAUTION`;

    if (marginPct >= cfg.sizing.maxTotalMarginPct) {
      if (!alertedIds.has(hardMarginKey)) {
        portfolioAlerts.push({
          alertKey: hardMarginKey,
          alertLevel: "CRITICAL",
          tacticalAction: "ห้ามเปิดสัญญาเพิ่มเด็ดขาด และพิจารณาปิดสัญญาที่ได้กำไรเพื่อลด Margin",
          reason: `🚨 MARGIN CEILING BREACH: Margin Used ${marginPct.toFixed(1)}% >= ${cfg.sizing.maxTotalMarginPct}% Hard Ceiling`,
          posType: "PORTFOLIO",
          posId: "MARGIN_MAX",
          delta: 0,
          pnl: 0,
          pctProfit: 0,
        });
      }
    } else if (marginPct >= cfg.sizing.cautionMarginPct && prefs.warningDefense) {
      if (!alertedIds.has(cautionMarginKey)) {
        portfolioAlerts.push({
          alertKey: cautionMarginKey,
          alertLevel: "WARNING",
          tacticalAction: "ลดขนาด Position ลง 50% สำหรับสัญญาถัดไป",
          reason: `⚠️ MARGIN CAUTION ZONE: Margin Used ${marginPct.toFixed(1)}% >= ${cfg.sizing.cautionMarginPct}% — เข้าสู่โซนเฝ้าระวัง`,
          posType: "PORTFOLIO",
          posId: "MARGIN_CAUTION",
          delta: 0,
          pnl: 0,
          pctProfit: 0,
        });
      }
    }
  }

  // 2. Daily Drawdown Circuit Breaker Alert
  if (accountInfo && Number(accountInfo.equity) > 0 && prefs.criticalDefense) {
    const equity = Number(accountInfo.equity);
    const totalPnl = Array.isArray(positions)
      ? positions.reduce((s, p) => s + (Number(p.pnl) || 0), 0)
      : 0;
    const dailyPnl = accountInfo.dailyPnl != null ? Number(accountInfo.dailyPnl) : totalPnl;
    const dailyLossPct = dailyPnl < 0 ? (-dailyPnl / equity) * 100 : 0;

    if (dailyLossPct >= cfg.drawdown.dailyLossLimitPct) {
      const ddKey = `portfolio::DAILY_LOSS_STOP`;
      if (!alertedIds.has(ddKey)) {
        portfolioAlerts.push({
          alertKey: ddKey,
          alertLevel: "CRITICAL",
          tacticalAction: `หยุดเปิด Position ใหม่ทันทีวันนี้ และทบทวนตัดขาดทุนสัญญาที่ถูกลาก (Circuit Breaker ${cfg.drawdown.dailyLossLimitPct}%)`,
          reason: `🚨 DAILY LOSS LIMIT HIT: ขาดทุน ${dailyLossPct.toFixed(2)}% ของพอร์ต ($${dailyPnl.toFixed(2)}) >= ลิมิต ${cfg.drawdown.dailyLossLimitPct}%`,
          posType: "PORTFOLIO",
          posId: "DAILY_STOP",
          delta: 0,
          pnl: Math.round(dailyPnl * 100) / 100,
          pctProfit: -Math.round(dailyLossPct * 10) / 10,
        });
      }
    }
  }

  // 3. Net Portfolio Delta Imbalance
  if (Array.isArray(positions) && positions.length > 0 && prefs.warningDefense) {
    const netDelta = positions.reduce((s, p) => s + (p.positionDelta ?? ((p.delta || 0) * (p.size || 1))), 0);
    const absNetDelta = Math.abs(netDelta);
    const deltaHardKey = `portfolio::NET_DELTA_HARD`;
    const deltaWarnKey = `portfolio::NET_DELTA_WARN`;

    if (absNetDelta >= cfg.portfolioDelta.hardLimit && prefs.criticalDefense) {
      if (!alertedIds.has(deltaHardKey)) {
        portfolioAlerts.push({
          alertKey: deltaHardKey,
          alertLevel: "CRITICAL",
          tacticalAction: "พอร์ตเอียงทิศทางมากเกินไป แนะนำ Roll ปรับ Strike ขาตรงข้าม หรือ Hedge ด้วย BTCUSDT Perp",
          reason: `🚨 NET DELTA IMBALANCE: Net Delta ${netDelta > 0 ? "+" : ""}${netDelta.toFixed(2)} เกินขีดจำกัด ${cfg.portfolioDelta.hardLimit}`,
          posType: "PORTFOLIO",
          posId: "NET_DELTA",
          delta: netDelta.toFixed(2),
          pnl: 0,
          pctProfit: 0,
        });
      }
    } else if (absNetDelta >= cfg.portfolioDelta.warningThreshold) {
      if (!alertedIds.has(deltaWarnKey)) {
        portfolioAlerts.push({
          alertKey: deltaWarnKey,
          alertLevel: "WARNING",
          tacticalAction: "จับตาดูทิศทางราคา BTC และพิจารณาปรับสมดุลพอร์ต",
          reason: `⚠️ NET DELTA WARNING: Net Delta ${netDelta > 0 ? "+" : ""}${netDelta.toFixed(2)} เริ่มเอียงทิศทาง (>= ${cfg.portfolioDelta.warningThreshold})`,
          posType: "PORTFOLIO",
          posId: "NET_DELTA",
          delta: netDelta.toFixed(2),
          pnl: 0,
          pctProfit: 0,
        });
      }
    }
  }

  return portfolioAlerts;
}

// ─── Entry Signal Criteria v2.5 ──────────────────────────────────────────────
// Evaluates opportunities through rulesEngine and only sends alerts for non-blocked setups.
export function checkEntryAlerts(opportunities, alertedEntryIds, marketContext = {}, accountInfo = null, currentPositions = [], prefs = DEFAULT_ALERT_PREFERENCES) {
  const newSignals = [];
  if (!prefs.enabled || !prefs.entrySignals) return newSignals;
  if (!Array.isArray(opportunities) || opportunities.length === 0) return newSignals;

  for (const opp of opportunities) {
    const oppKey = `${opp.id}::${opp.strategy || "STRANGLE"}`;
    if (alertedEntryIds.has(oppKey)) continue;

    // Evaluate full rules engine
    const evaluation = evaluateEntryRules(opp, marketContext, accountInfo, currentPositions);
    if (evaluation.isBlocked) continue;

    newSignals.push({
      ...opp,
      alertKey: oppKey,
      evaluation,
    });
    alertedEntryIds.add(oppKey);
    // Alert at most 1 best opportunity per scan cycle to prevent spam
    break;
  }

  return newSignals;
}

// ─── Daily Portfolio Briefing Generator ──────────────────────────────────────
export function buildDailyBriefingData(positions = [], marketContext = {}, accountInfo = null) {
  const totalPnl = positions.reduce((s, p) => s + (p.pnl || 0), 0);
  const totalTheta = positions.reduce((s, p) => s + (Math.abs(p.theta || 0) * (p.size || 1)), 0);
  const netDelta = positions.reduce((s, p) => s + (p.positionDelta ?? ((p.delta || 0) * (p.size || 1))), 0);
  const minDte = positions.length > 0 ? Math.min(...positions.map(p => p.dte || 999)) : 0;
  const criticalCount = positions.filter(p => Math.abs(p.delta) >= 0.50 || (p.dte && p.dte <= 2)).length;

  return {
    btcPrice: marketContext.price || 0,
    change24h: marketContext.change24h || 0,
    marketIv: marketContext.marketIv ?? null,
    ivRank: marketContext.ivRank ?? null,
    positionCount: positions.length,
    totalPnl: Math.round(totalPnl),
    totalTheta: Math.round(totalTheta),
    netDelta: Math.round(netDelta * 100) / 100,
    minDte: minDte === 999 ? 0 : minDte,
    criticalCount,
    marginRatio: accountInfo ? (accountInfo.marginRatio || 0) : 0,
    equity: accountInfo ? Math.round(accountInfo.equity || 0) : 0,
  };
}
