// lib/peakState.js — server-side peak-profit tracker.
//
// The browser keeps its own tracker in localStorage (syncPositionTracker), but
// /api/cron runs with no storage, so Trailing TP / Breakeven Stop could never
// arm there. This module mirrors the same bookkeeping on the server and persists
// it in KV so an hourly cron sees the real peak for each open position.
//
// Stored shape: { [positionId]: { firstSeenAt, peakProfitPct, daysHeld } }

import { kvGetJSON, kvSetJSON, kvConfigured } from "./kv.js";

const TRACKER_KEY = "pos-tracker";
const TRACKER_TTL_SECONDS = 14 * 24 * 60 * 60;
const GRACE_MS = 12 * 60 * 60 * 1000;
const MAX_ENTRIES = 200;

function profitPctOf(pos) {
  const premium = Number(pos?.premium) || 0;
  if (!(premium > 0)) return 0;
  return ((Number(pos?.pnl) || 0) / premium) * 100;
}

/**
 * Loads the stored tracker, folds in the current positions, saves it back and
 * returns a Map shaped exactly like syncPositionTracker()'s output so it can be
 * handed to checkAlerts({ trackerMap }).
 */
export async function buildServerTracker(positions = [], { now = Date.now() } = {}) {
  const stored = (await kvGetJSON(TRACKER_KEY)) || {};
  const trackerMap = new Map();
  const list = Array.isArray(positions) ? positions.filter((p) => p?.id) : [];
  if (list.length === 0) {
    return { trackerMap, persisted: kvConfigured(), tracked: 0 };
  }

  const activeIds = new Set(list.map((p) => p.id));
  const next = {};

  for (const pos of list) {
    const prev = stored[pos.id] || {};
    // Binance returns `time` as the position open time (ms), so daysHeld is real.
    const hasOpenTime = pos.openTime != null && Number.isFinite(Number(pos.openTime));
    const hasPriorSeen = Number.isFinite(Number(prev.firstSeenAt));
    const firstSeenAt = hasOpenTime ? Number(pos.openTime) : (hasPriorSeen ? Number(prev.firstSeenAt) : now);
    const profitPct = profitPctOf(pos);
    const prevPeak = Number.isFinite(Number(prev.peakProfitPct)) ? Number(prev.peakProfitPct) : profitPct;
    const peakProfitPct = Math.max(prevPeak, profitPct);
    const daysHeld = pos.daysHeld != null
      ? Number(pos.daysHeld)
      : (hasOpenTime || hasPriorSeen)
        ? Math.max(0, (now - firstSeenAt) / 86_400_000)
        : null;

    const entry = {
      firstSeenAt,
      peakProfitPct: Math.round(peakProfitPct * 10) / 10,
      daysHeld: daysHeld != null ? Math.round(daysHeld * 10) / 10 : null,
    };
    next[pos.id] = entry;
    trackerMap.set(pos.id, entry);
  }

  // Keep recently closed positions for 12h so a transient API glitch does not
  // wipe a real peak (same rule as the browser tracker).
  for (const [id, value] of Object.entries(stored)) {
    if (activeIds.has(id)) continue;
    if (value?.firstSeenAt && now - Number(value.firstSeenAt) < GRACE_MS) {
      next[id] = value;
    }
  }

  const trimmed = Object.fromEntries(
    Object.entries(next)
      .sort((a, b) => Number(b[1]?.firstSeenAt || 0) - Number(a[1]?.firstSeenAt || 0))
      .slice(0, MAX_ENTRIES),
  );

  const persisted = await kvSetJSON(TRACKER_KEY, trimmed, TRACKER_TTL_SECONDS);
  return { trackerMap, persisted, tracked: trackerMap.size, stored: trimmed };
}

export { TRACKER_KEY, TRACKER_TTL_SECONDS };
