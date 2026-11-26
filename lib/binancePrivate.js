// Server-only Binance Options private API helpers.
// Used by the 24/7 cron and the interactive Telegram bot so both read the
// same positions, marks and account snapshot.
import crypto from "crypto";
import { mapBinancePosition } from "../src/services/binance.js";
import { parseAccountInfo } from "../src/services/sizing.js";

export const BINANCE_OPTIONS_BASE = "https://eapi.binance.com";
export const BINANCE_SPOT_BASE = "https://api.binance.com";

function sign(queryString, secret) {
  return crypto.createHmac("sha256", secret).update(queryString).digest("hex");
}

export function hasBinanceCredentials() {
  return Boolean(process.env.BINANCE_API_KEY && process.env.BINANCE_API_SECRET);
}

export async function signedGet(base, path, params, apiKey, apiSecret) {
  const timestamp = Date.now();
  const query = new URLSearchParams({ ...params, timestamp, recvWindow: 60000 }).toString();
  const signature = sign(query, apiSecret);
  const url = `${base}${path}?${query}&signature=${signature}`;

  const res = await fetch(url, {
    headers: { "X-MBX-APIKEY": apiKey },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Binance API error ${res.status}: ${body}`);
  }
  return res.json();
}

/**
 * Read positions + marks + account in parallel and normalize them exactly like
 * the browser dashboard. Returns `{ available: false, reason }` when the
 * deployment has no Binance keys.
 */
export async function fetchBinanceSnapshot() {
  const apiKey = process.env.BINANCE_API_KEY;
  const apiSecret = process.env.BINANCE_API_SECRET;
  if (!apiKey || !apiSecret) {
    return { available: false, reason: "ยังไม่ได้ตั้งค่า BINANCE_API_KEY / BINANCE_API_SECRET" };
  }

  const [rawPositions, rawMarks, rawAccount] = await Promise.all([
    signedGet(BINANCE_OPTIONS_BASE, "/eapi/v1/position", {}, apiKey, apiSecret),
    signedGet(BINANCE_OPTIONS_BASE, "/eapi/v1/mark", {}, apiKey, apiSecret),
    signedGet(BINANCE_OPTIONS_BASE, "/eapi/v1/marginAccount", {}, apiKey, apiSecret),
  ]);

  const marks = Array.isArray(rawMarks) ? rawMarks : [];
  const marksMap = new Map(marks.filter(m => m?.symbol).map(m => [m.symbol, m]));
  const positions = (Array.isArray(rawPositions) ? rawPositions : [])
    .filter(p => Number(p.quantity || p.positionAmount) !== 0)
    .map(p => mapBinancePosition(p, marksMap.get(p.symbol) || {}));

  return {
    available: true,
    positions,
    marks,
    account: parseAccountInfo(rawAccount),
  };
}
