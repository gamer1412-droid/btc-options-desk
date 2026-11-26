// Vercel Serverless Function — proxies Binance API requests
//
// WHY THIS EXISTS:
// 1. Binance blocks direct browser calls (CORS) — this proxy runs server-side.
// 2. Your Binance API Secret must NEVER be exposed to the browser. It stays
//    here as a Vercel Environment Variable and signs requests server-side.
//
// SETUP:
// 1. In Vercel dashboard → Project Settings → Environment Variables, add:
//      BINANCE_API_KEY    = your read-only API key
//      BINANCE_API_SECRET = your read-only API secret
// 2. On Binance → API Management, create a key with ONLY "Enable Reading"
//    checked. Do NOT enable trading or withdrawals.
//
// ENDPOINTS THIS PROXIES:
//   GET /api/binance?action=optionPositions   -> open options positions
//   GET /api/binance?action=optionAccount     -> options account info
//   GET /api/binance?action=btcPrice          -> current BTC price (public, no auth)
//   GET /api/binance?action=optionMarks       -> mark price / greeks for BTC options

import crypto from "crypto";
import { requireAppAuth, enforceRateLimit } from "../lib/security.js";
import { buildMarketIndicators, calculateHistoricalVolRank } from "../lib/marketIndicators.js";

const BINANCE_OPTIONS_BASE = "https://eapi.binance.com";
const BINANCE_SPOT_BASE = "https://api.binance.com";

function sign(queryString, secret) {
  return crypto.createHmac("sha256", secret).update(queryString).digest("hex");
}

async function signedGet(base, path, params, apiKey, apiSecret) {
  const timestamp = Date.now();
  const query = new URLSearchParams({ ...params, timestamp, recvWindow: 60000 }).toString();
  const signature = sign(query, apiSecret);
  const url = `${base}${path}?${query}&signature=${signature}`;

  const res = await fetch(url, {
    headers: { "X-MBX-APIKEY": apiKey },
  });
  if (!res.ok) {
    const body = await res.text();
    console.error(`Binance API error ${res.status}:`, body.slice(0, 500));
    throw new Error(`Binance API request failed (${res.status})`);
  }
  return res.json();
}

async function fetchDeribitDvol() {
  try {
    const endTs = Date.now();
    const startTs = endTs - 86400000;
    const res = await fetch(`https://www.deribit.com/api/v2/public/get_volatility_index_data?currency=BTC&start_timestamp=${startTs}&end_timestamp=${endTs}&resolution=3600`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return null;
    const json = await res.json();
    const data = json.result?.data;
    if (Array.isArray(data) && data.length > 0) {
      const latest = data[data.length - 1]; // [ts, open, high, low, close]
      const close = Number(latest[4]);
      return Number.isFinite(close) ? Math.round(close * 10) / 10 : null;
    }
  } catch {
    // Graceful fallback if Deribit API is temporarily unreachable
  }
  return null;
}

export default async function handler(req, res) {
  const allowedOrigin = process.env.ALLOWED_ORIGIN ?? "*";
  res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(200).end();

  const { action } = req.query;
  const apiKey = process.env.BINANCE_API_KEY;
  const apiSecret = process.env.BINANCE_API_SECRET;

  const privateActions = new Set(["optionPositions", "optionAccount", "optionOrders"]);
  if (privateActions.has(action) && !requireAppAuth(req, res)) return;
  if (!enforceRateLimit(req, res, { key: `binance:${action || "unknown"}`, limit: privateActions.has(action) ? 60 : 120 })) return;

  try {
    switch (action) {
      case "btcPrice": {
        // Public endpoint, no auth needed
        const r = await fetch(`${BINANCE_SPOT_BASE}/api/v3/ticker/price?symbol=BTCUSDT`);
        const data = await r.json();
        return res.status(200).json({ price: parseFloat(data.price) });
      }

      case "btcKlines": {
        // Public daily klines for the real-data backtest / verification tab.
        const limit = Math.min(400, Math.max(60, Number(req.query.limit) || 200));
        const klinesRes = await fetch(`${BINANCE_SPOT_BASE}/api/v3/klines?symbol=BTCUSDT&interval=1d&limit=${limit}`);
        if (!klinesRes.ok) throw new Error("Binance klines unavailable");
        const klines = await klinesRes.json();
        return res.status(200).json({ klines, limit });
      }

      case "btcMarketContext": {
        // Public endpoint — enough daily history for EMA50, ADX14, realized volatility, and Deribit DVOL benchmark
        const [tickerRes, klinesRes, deribitDvol, marksRes] = await Promise.all([
          fetch(`${BINANCE_SPOT_BASE}/api/v3/ticker/24hr?symbol=BTCUSDT`),
          fetch(`${BINANCE_SPOT_BASE}/api/v3/klines?symbol=BTCUSDT&interval=1d&limit=120`),
          fetchDeribitDvol(),
          fetch(`${BINANCE_OPTIONS_BASE}/eapi/v1/mark?underlying=BTCUSDT`).catch(() => null),
        ]);
        if (!tickerRes.ok || !klinesRes.ok) throw new Error("Binance market context unavailable");
        const ticker = await tickerRes.json();
        const klines = await klinesRes.json();
        const currentPrice = parseFloat(ticker.lastPrice);
        const change24h = parseFloat(ticker.priceChangePercent);
        const indicators = buildMarketIndicators(klines, currentPrice);
        const rounded = value => Number.isFinite(value) ? Math.round(value * 10) / 10 : null;

        const vrp = (deribitDvol != null && indicators.realizedVol30 != null)
          ? rounded(deribitDvol - indicators.realizedVol30)
          : null;

        // Market IV + real IV Rank from the current option chain and daily
        // klines. This is the single source of truth for the entry filter; the
        // browser no longer fabricates its own IV history.
        let marketIv = null;
        let ivRank = null;
        let ivPercentile = null;
        let ivHistoryCount = null;
        if (marksRes && marksRes.ok) {
          const marks = await marksRes.json().catch(() => []);
          const ivs = (Array.isArray(marks) ? marks : [])
            .map(m => Number(m.markIV))
            .filter(v => Number.isFinite(v) && v > 0)
            .map(v => (v <= 5 ? v * 100 : v));
          if (ivs.length) {
            marketIv = Math.round(ivs.reduce((s, v) => s + v, 0) / ivs.length);
            const rank = calculateHistoricalVolRank(marketIv, klines, 90);
            if (rank) {
              ivRank = rank.ivRank;
              ivPercentile = rank.ivPercentile;
              ivHistoryCount = rank.count;
            }
          }
        }

        return res.status(200).json({
          price: currentPrice,
          change24h: Math.round(change24h * 100) / 100,
          ma20: Number.isFinite(indicators.ema20) ? Math.round(indicators.ema20) : null,
          distFromMA20: rounded(indicators.distFromEMA20),
          ema20: Number.isFinite(indicators.ema20) ? Math.round(indicators.ema20) : null,
          ema50: Number.isFinite(indicators.ema50) ? Math.round(indicators.ema50) : null,
          distFromEMA20: rounded(indicators.distFromEMA20),
          distFromEMA50: rounded(indicators.distFromEMA50),
          adx14: rounded(indicators.adx14),
          realizedVol7: rounded(indicators.realizedVol7),
          realizedVol30: rounded(indicators.realizedVol30),
          marketIv,
          ivRank,
          ivPercentile,
          ivHistoryCount,
          dvol: deribitDvol,
          vrp,
        });
      }

      case "dvol": {
        const dvol = await fetchDeribitDvol();
        return res.status(200).json({ dvol });
      }

      case "optionPositions": {
        if (!apiKey || !apiSecret) {
          return res.status(500).json({ error: "Missing BINANCE_API_KEY / BINANCE_API_SECRET env vars" });
        }
        // GET /eapi/v1/position — current option positions
        const data = await signedGet(BINANCE_OPTIONS_BASE, "/eapi/v1/position", {}, apiKey, apiSecret);
        return res.status(200).json(data);
      }

      case "optionAccount": {
        if (!apiKey || !apiSecret) {
          return res.status(500).json({ error: "Missing BINANCE_API_KEY / BINANCE_API_SECRET env vars" });
        }
        // GET /eapi/v1/marginAccount — Binance European Options margin account info
        try {
          const data = await signedGet(BINANCE_OPTIONS_BASE, "/eapi/v1/marginAccount", {}, apiKey, apiSecret);
          return res.status(200).json(data);
        } catch (e1) {
          // Fallback to /eapi/v1/account if marginAccount is unavailable
          const fallback = await signedGet(BINANCE_OPTIONS_BASE, "/eapi/v1/account", {}, apiKey, apiSecret);
          return res.status(200).json(fallback);
        }
      }

      case "optionMarks": {
        // Public endpoint — mark price, Greeks, plus real bid/ask/volume merged from ticker
        const [marksRes, tickersRes] = await Promise.all([
          fetch(`${BINANCE_OPTIONS_BASE}/eapi/v1/mark?underlying=BTCUSDT`),
          fetch(`${BINANCE_OPTIONS_BASE}/eapi/v1/ticker`).catch(() => null),
        ]);
        if (!marksRes.ok) throw new Error("Binance option marks unavailable");
        const marks = await marksRes.json();

        if (tickersRes && tickersRes.ok) {
          const tickers = await tickersRes.json().catch(() => []);
          if (Array.isArray(tickers) && tickers.length > 0) {
            const tickerMap = new Map();
            for (const t of tickers) {
              if (t.symbol) tickerMap.set(t.symbol, t);
            }
            for (const m of marks) {
              const t = tickerMap.get(m.symbol);
              if (t) {
                m.bidPrice = t.bidPrice;
                m.askPrice = t.askPrice;
                m.volume = t.volume;
                m.amount = t.amount;
                m.lastPrice = t.lastPrice;
                m.priceChangePercent = t.priceChangePercent;
              }
            }
          }
        }
        return res.status(200).json(marks);
      }

      case "optionOrders": {
        if (!apiKey || !apiSecret) {
          return res.status(500).json({ error: "Missing BINANCE_API_KEY / BINANCE_API_SECRET env vars" });
        }
        // GET /eapi/v1/historyOrders — recent order history for trade log
        const data = await signedGet(BINANCE_OPTIONS_BASE, "/eapi/v1/historyOrders", { limit: 50 }, apiKey, apiSecret);
        return res.status(200).json(data);
      }

      default:
        return res.status(400).json({ error: `Unknown action: ${action}` });
    }
  } catch (err) {
    console.error("Binance proxy error:", err.message);
    return res.status(502).json({ error: "ไม่สามารถโหลดข้อมูลจาก Binance ได้ในขณะนี้" });
  }
}
