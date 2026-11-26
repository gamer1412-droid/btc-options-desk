import { classify } from "../utils.js";

// Map raw Binance /eapi/v1/position response into the shape our UI expects.
// Merges Greek values (delta, theta, vega, markIV, markPrice) from the /eapi/v1/mark endpoint.
export function mapBinancePosition(raw, mark = {}) {
  // symbol format example: BTC-260829-100000-C
  const parts = raw.symbol?.split("-") ?? [];
  const strike = Number(raw.strikePrice) || Number(parts[2]) || 0;
  const optType = parts[3] === "C" ? "Call" : parts[3] === "P" ? "Put" : (raw.side?.includes("CALL") ? "Call" : "Put");
  const rawSide = String(raw.side || raw.positionSide || "").toUpperCase();
  const side = (rawSide === "SELL" || rawSide === "SHORT" || Number(raw.quantity) < 0 || Number(raw.positionAmount) < 0)
    ? "Short"
    : "Long";
  const expiryRaw = parts[1]; // YYMMDD

  let expiry = "-";
  let dte = 0;
  let expMs = Number(raw.expiryDate) || 0;

  if (!expMs && expiryRaw?.length === 6) {
    const y = 2000 + Number(expiryRaw.slice(0, 2));
    const m = Number(expiryRaw.slice(2, 4));
    const d = Number(expiryRaw.slice(4, 6));
    expMs = Date.UTC(y, m - 1, d, 8, 0, 0); // Binance options expire 08:00 UTC
  }

  if (expMs > 0) {
    const expDate = new Date(expMs);
    expiry = expDate.toISOString().slice(0, 10);
    dte = Math.max(0, Math.ceil((expMs - Date.now()) / 86400000));
  }

  const qty = Math.abs(Number(raw.quantity) || Number(raw.positionAmount) || 0);
  const entryPrice = Math.abs(Number(raw.entryPrice) || 0);
  const markPrice = Math.abs(Number(raw.markPrice) || Number(mark.markPrice) || entryPrice);
  const bidPriceRaw = Number(raw.bidPrice ?? mark.bidPrice);
  const askPriceRaw = Number(raw.askPrice ?? mark.askPrice);
  const bidPrice = Number.isFinite(bidPriceRaw) && bidPriceRaw > 0 ? Math.round(bidPriceRaw * 100) / 100 : null;
  const askPrice = Number.isFinite(askPriceRaw) && askPriceRaw > 0 ? Math.round(askPriceRaw * 100) / 100 : null;

  // Binance options: 1 contract = 1 BTC (`unit: 1` in exchangeInfo).
  // Premium is quoted in USD per BTC, so total USD = price × quantity.
  const premium = Math.round(entryPrice * qty * 100) / 100;
  const currentPrice = Math.round(markPrice * qty * 100) / 100;


  // Greeks from mark endpoint (since /eapi/v1/position does not include Greeks)
  const delta = Number(raw.delta ?? mark.delta ?? 0);
  const theta = Number(raw.theta ?? mark.theta ?? 0);
  const gamma = Number(raw.gamma ?? mark.gamma ?? 0);
  const vega = Number(raw.vega ?? mark.vega ?? 0);
  const markIVRaw = Number(raw.markIV ?? mark.markIV ?? 0);
  // markIV is a decimal fraction (0.65 = 65%)
  const iv = markIVRaw > 0 ? (markIVRaw <= 5 ? markIVRaw * 100 : markIVRaw) : 0;

  const rawPnlVal = raw.unrealizedPNL ?? raw.unrealizedPnL ?? raw.unrealizedPnl;
  const rawPnl = rawPnlVal != null && rawPnlVal !== "" ? Number(rawPnlVal) : NaN;
  const calculatedPnl = side === "Short" ? (premium - currentPrice) : (currentPrice - premium);
  const pnl = !isNaN(rawPnl) ? Math.round(rawPnl * 100) / 100 : Math.round(calculatedPnl * 100) / 100;

  // Optional open timestamp from the Binance payload. `updateTime` is a
  // position update, not an entry time, so it must not be used here.
  const openTimeRaw = Number(raw.time ?? raw.createTime ?? raw.openTime ?? 0);
  const openTime = Number.isFinite(openTimeRaw) && openTimeRaw > 1e11 ? openTimeRaw : null;
  const daysHeld = openTime ? Math.max(0, (Date.now() - openTime) / 86400000) : null;

  // Realizable P&L using Ask (to buy back Short) or Bid (to sell Long)
  let executablePnl = null;
  let closeSpreadPct = null;
  if (side === "Short" && askPrice != null) {
    executablePnl = Math.round((premium - askPrice * qty) * 100) / 100;
    if (markPrice > 0) closeSpreadPct = Math.round(Math.max(0, ((askPrice - markPrice) / markPrice) * 100) * 10) / 10;
  } else if (side === "Long" && bidPrice != null) {
    executablePnl = Math.round((bidPrice * qty - premium) * 100) / 100;
    if (markPrice > 0) closeSpreadPct = Math.round(Math.max(0, ((markPrice - bidPrice) / markPrice) * 100) * 10) / 10;
  }

  const pos = {
    id: raw.symbol,
    type: `${side} ${optType}`,
    side: side === "Short" ? "SHORT" : "LONG",
    direction: side === "Short" ? "SHORT" : "LONG",
    strike,
    expiry,
    dte,
    delta,
    theta,
    gamma,
    vega,
    iv,
    entryPrice: Math.round(entryPrice * 100) / 100,
    entryMarkPrice: Math.round(entryPrice * 100) / 100,
    markPrice: Math.round(markPrice * 100) / 100,
    bidPrice,
    askPrice,
    premium,       // Number USD (2 decimal precision)
    currentPrice,  // Number USD (2 decimal precision)
    pnl,           // Real Unrealized P&L (supports positive and negative decimals)
    executablePnl, // Realizable P&L using real Bid/Ask order book
    closeSpreadPct,
    openTime,
    openedAt: openTime,
    daysHeld,
    maxRisk: raw.maxRisk ?? raw.maxLoss ?? null,
    size: qty,
    positionDelta: delta * qty * (side === "Short" ? -1 : 1),
    positionGamma: gamma * qty * (side === "Short" ? -1 : 1),
    positionVega: vega * qty * (side === "Short" ? -1 : 1),
  };

  pos.status = classify(pos);
  return pos;
}
