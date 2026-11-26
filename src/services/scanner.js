import { STRATEGY_CONFIG, RISK_PROFILES } from "../config/strategyConfig.js";
import { classifyMarketRegime, MARKET_REGIMES } from "./marketRegime.js";

// ─── Dynamic Market Regime & Optimal Profile Selector ─────────────────────────
export function determineOptimalMarketProfile(marketContext = {}, accountInfo = null, currentPositions = []) {
  const { distFromMA20 = null, change24h = null, marketIv = null } = marketContext;
  const regime = marketContext.regime?.regime ? marketContext.regime : classifyMarketRegime(marketContext);
  const hasMarketData = [distFromMA20, change24h, marketIv].every(v => v != null && Number.isFinite(Number(v)));
  const absDist = hasMarketData ? Math.abs(Number(distFromMA20)) : 0;
  const absChange = hasMarketData ? Math.abs(Number(change24h)) : 0;
  const currentMarketIv = hasMarketData ? Number(marketIv) : null;
  const marginPct = accountInfo?.marginPct ?? 0;

  // Single profile: the regime still drives size and strategy, but the exit
  // target is no longer swapped under an open position.
  const chosenKey = "BALANCED_ALPHA";
  const tag = regime.label;
  const tagColor = regime.color;
  const rationale = regime.reasons.join(" — ");

  const profile = RISK_PROFILES[chosenKey] || RISK_PROFILES.BALANCED_ALPHA;

  return {
    key: chosenKey,
    profile,
    tag: regime.label,
    tagColor: regime.color,
    rationale,
    regime,
    metrics: {
      distFromMA20,
      change24h,
      marketIv: currentMarketIv,
      dataComplete: regime.regime !== MARKET_REGIMES.DATA_INCOMPLETE,
      marginPct,
      confidence: regime.confidence,
      allowedStrategies: regime.allowedStrategies,
      isNoTrade: regime.isNoTrade,
    },
  };
}

// ─── Contract Liquidity & Delta Selection Helper ────────────────────────────
export function pickBestContract(candidates, targetDelta, maxSpreadPct = 5) {
  if (!candidates || candidates.length === 0) return null;
  // Step 1: Prefer contracts with spread within maxSpreadPct
  const liquid = candidates.filter(c => c.spreadPct == null || c.spreadPct <= maxSpreadPct);
  const pool = liquid.length > 0 ? liquid : candidates;

  // Step 2: Sort by target delta distance, breaking close ties with lower spread
  return [...pool].sort((a, b) => {
    const deltaDiffA = Math.abs(a.delta - targetDelta);
    const deltaDiffB = Math.abs(b.delta - targetDelta);
    if (Math.abs(deltaDiffA - deltaDiffB) < 0.02 && a.spreadPct != null && b.spreadPct != null) {
      return a.spreadPct - b.spreadPct;
    }
    return deltaDiffA - deltaDiffB;
  })[0];
}

// ─── Entry Signal Scanner v2.5 (Yield Boost & Adaptive Multi-Strategy) ─────────
export function scanEntryOpportunities(
  marksData,
  btcPrice,
  marketIv = null,
  currentPositions = [],
  marketContext = {},
  selectedProfileKey = null
) {
  if (!Array.isArray(marksData) || marksData.length === 0 || !btcPrice) {
    return [];
  }

  const regime = marketContext.regime?.regime ? marketContext.regime : classifyMarketRegime({ ...marketContext, marketIv });
  if (regime.isNoTrade) return [];

  // IV Rank / Percentile come from the server (calculateHistoricalVolRank over
  // daily klines). There is no browser-side shortcut: fabricated history was
  // what let the IV gate pass on invented numbers.
  const realIvRank = Number.isFinite(Number(marketContext.ivRank)) ? Number(marketContext.ivRank) : null;
  const realIvPercentile = Number.isFinite(Number(marketContext.ivPercentile)) ? Number(marketContext.ivPercentile) : null;
  const ivHistoryCount = Number.isFinite(Number(marketContext.ivHistoryCount)) ? Number(marketContext.ivHistoryCount) : null;

  // If no profile key is provided or passed dynamically, auto-determine the best profile
  let activeProfileKey = selectedProfileKey;
  if (!activeProfileKey || !RISK_PROFILES[activeProfileKey]) {
    const autoSelection = determineOptimalMarketProfile(marketContext, null, currentPositions);
    activeProfileKey = autoSelection.key;
  }

  const profile = RISK_PROFILES[activeProfileKey] || RISK_PROFILES.BALANCED_ALPHA;

  const cfg = STRATEGY_CONFIG;
  const now = Date.now();
  const parsedContracts = [];

  // Build a set of currently held position symbols and strike-expiry keys
  const heldSymbols = new Set();
  const heldKeys = new Set();
  if (Array.isArray(currentPositions)) {
    for (const p of currentPositions) {
      if (p.id) heldSymbols.add(p.id);
      if (p.strike && p.expiry) {
        const typeStr = p.type?.toLowerCase().includes("call") ? "C" : "P";
        heldKeys.add(`${p.expiry}-${p.strike}-${typeStr}`);
      }
    }
  }

  for (const m of marksData) {
    if (!m.symbol || !m.symbol.startsWith("BTC-")) continue;

    const parts = m.symbol.split("-");
    if (parts.length < 4) continue;

    const expiryRaw = parts[1]; // YYMMDD
    if (expiryRaw.length !== 6) continue;

    const y = 2000 + Number(expiryRaw.slice(0, 2));
    const mo = Number(expiryRaw.slice(2, 4));
    const d = Number(expiryRaw.slice(4, 6));
    const expMs = Date.UTC(y, mo - 1, d, 8, 0, 0);
    const dte = Math.max(0, Math.ceil((expMs - now) / 86400000));

    // Scan within broad window 6 to 35 days
    if (dte < 6 || dte > 35) continue;

    const strike = Number(parts[2]);
    const optType = parts[3] === "C" ? "Call" : parts[3] === "P" ? "Put" : null;
    if (!optType || !strike) continue;

    const delta = Number(m.delta) || 0;
    const theta = Number(m.theta) || 0;
    const markPrice = Number(m.markPrice) || 0;
    const rawIV = Number(m.markIV) || 0;
    const iv = rawIV > 0 ? (rawIV <= 5 ? rawIV * 100 : rawIV) : 0;

    if (markPrice <= 0) continue;

    // ── Liquidity fields (gracefully handle missing data) ──────────────
    const bidPrice = m.bidPrice != null ? Number(m.bidPrice) : (m.bid_price != null ? Number(m.bid_price) : null);
    const askPrice = m.askPrice != null ? Number(m.askPrice) : (m.ask_price != null ? Number(m.ask_price) : null);
    const bidIvRaw = m.bidIv != null ? Number(m.bidIv) : (m.bid_iv != null ? Number(m.bid_iv) : null);
    const askIvRaw = m.askIv != null ? Number(m.askIv) : (m.ask_iv != null ? Number(m.ask_iv) : null);
    const volume = m.volume != null ? Number(m.volume) : (m.vol != null ? Number(m.vol) : null);
    let spreadPct = null;
    if (bidPrice != null && askPrice != null && Number.isFinite(bidPrice) && Number.isFinite(askPrice) && markPrice > 0) {
      spreadPct = ((askPrice - bidPrice) / markPrice) * 100;
      // clamp negative nonsense
      if (spreadPct < 0) spreadPct = 0;
      spreadPct = Math.round(spreadPct * 10) / 10;
    }
    // Normalize bid/ask IV to %
    const bidIv = bidIvRaw != null && Number.isFinite(bidIvRaw) ? (bidIvRaw <= 5 ? bidIvRaw * 100 : bidIvRaw) : null;
    const askIv = askIvRaw != null && Number.isFinite(askIvRaw) ? (askIvRaw <= 5 ? askIvRaw * 100 : askIvRaw) : null;

    // Liquidity filter: skip unexecutable contracts with extreme spread (> 15%)
    // Contracts within 5-15% are retained as secondary fallback if tighter strikes are unavailable
    const liqCfg = cfg.liquidity || { maxSpreadPct: 5, minVolume: 1 };
    // Executability gate: a wide or untraded leg cannot be filled, so it is
    // not an opportunity no matter how good the premium looks.
    if (spreadPct != null && spreadPct > (liqCfg.maxSpreadPct ?? 3)) continue;
    if (volume != null && Number.isFinite(volume) && volume <= 0) continue;

    const expiry = new Date(expMs).toISOString().slice(0, 10);
    const isHeld = heldSymbols.has(m.symbol) || heldKeys.has(`${expiry}-${strike}-${parts[3]}`);

    parsedContracts.push({
      symbol: m.symbol,
      strike,
      type: optType,
      expiry,
      dte,
      delta,
      theta,
      markPrice: Math.round(markPrice * 10) / 10,
      iv: Math.round(iv * 10) / 10,
      bidPrice: bidPrice != null && Number.isFinite(bidPrice) ? Math.round(bidPrice * 10) / 10 : null,
      askPrice: askPrice != null && Number.isFinite(askPrice) ? Math.round(askPrice * 10) / 10 : null,
      bidIv: bidIv != null ? Math.round(bidIv * 10) / 10 : null,
      askIv: askIv != null ? Math.round(askIv * 10) / 10 : null,
      volume: volume != null && Number.isFinite(volume) ? volume : null,
      spreadPct,
      isHeld,
    });
  }

  // Group by expiry
  const byExpiry = new Map();
  for (const c of parsedContracts) {
    if (!byExpiry.has(c.expiry)) {
      byExpiry.set(c.expiry, { puts: [], calls: [], dte: c.dte });
    }
    const group = byExpiry.get(c.expiry);
    if (c.type === "Put") group.puts.push(c);
    else if (c.type === "Call") group.calls.push(c);
  }

  const results = [];
  const isBullishRegime = regime.regime === MARKET_REGIMES.BULL_TREND;

  for (const [expiry, { puts, calls, dte }] of byExpiry.entries()) {
    const isPreferredDTE = dte >= profile.dtePreferredMin && dte <= profile.dtePreferredMax;
    const isIdealDTE = dte >= profile.dteMin && dte <= profile.dteMax;
    const baseDTEScore = isPreferredDTE ? 160 : isIdealDTE ? 110 : 60;

    // Target Delta from profile
    const targetPutDelta = -(profile.deltaMin + profile.deltaMax) / 2;
    const targetCallDelta = (profile.deltaMin + profile.deltaMax) / 2;

    // ──────────────────────────────────────────────────────────────────────────
    // 1. STRATEGY: Bullish Short Put
    // ──────────────────────────────────────────────────────────────────────────
    const candidatePuts = puts
      .filter(p => Math.abs(p.delta) >= (profile.deltaMin - 0.03) && Math.abs(p.delta) <= (profile.bullishPutMax + 0.03) && p.strike < btcPrice);
    const bestBullishPut = pickBestContract(candidatePuts, targetPutDelta, cfg.liquidity?.maxSpreadPct ?? 5);

    if (bestBullishPut) {
      const bestPut = bestBullishPut;
      const putPremium = Math.round(bestPut.markPrice);
      const putTheta = Math.round(Math.abs(bestPut.theta));
      const breakevenLow = Math.round(bestPut.strike - putPremium);
      const putDistancePct = (((btcPrice - bestPut.strike) / btcPrice) * 100).toFixed(1);
      const estMarginReq = Math.round(btcPrice * 0.15); // ~15% margin for single short put
      const returnOnMarginPct = estMarginReq > 0 ? ((putPremium / estMarginReq) * 100).toFixed(1) : "0.0";
      const annualizedYield = dte > 0 ? Math.round((Number(returnOnMarginPct) * (365 / dte))) : 0;
      const isPutHeld = Boolean(bestPut.isHeld);

      const regimeBonus = isBullishRegime ? 70 : 0;
      const shortPutScore = baseDTEScore + regimeBonus + (putPremium / 4) + (annualizedYield / 3);

      results.push({
        id: `SHORT_PUT-${bestPut.symbol}`,
        strategy: "SHORT_PUT",
        strategyName: "BULLISH SHORT PUT",
        badgeText: "BULLISH PUT",
        badgeColor: "#00f0a8",
        expiry,
        dte,
        btcPrice: Math.round(btcPrice),
        put: bestPut,
        putStrike: bestPut.strike,
        putDelta: bestPut.delta.toFixed(2),
        putIV: bestPut.iv,
        putMark: bestPut.markPrice,
        totalPremium: putPremium,
        totalTheta: putTheta,
        breakevenLow,
        putDistancePct,
        returnOnMarginPct,
        annualizedYield,
        marketIv: marketIv ?? bestPut.iv,
        ivRank: realIvRank,
        ivPercentile: realIvPercentile,
        ivHistoryCount,
        premiumPerBtc: putPremium,
        expiryDate: expiry,
        putLeg: bestPut,
        isPreferredDTE,
        isIdealDTE,
        isPutHeld,
        isFullyHeld: isPutHeld,
        isPartiallyHeld: false,
        score: shortPutScore,
        spreadPct: bestPut.spreadPct ?? null,
        putSpreadPct: bestPut.spreadPct ?? null,
        maxSpreadPct: bestPut.spreadPct ?? null,
        volume: bestPut.volume ?? null,
        bidPrice: bestPut.bidPrice ?? null,
        askPrice: bestPut.askPrice ?? null,
      });
    }

    // ──────────────────────────────────────────────────────────────────────────
    // 1b. STRATEGY: Bull Put Credit Spread (defined risk — default product)
    // ──────────────────────────────────────────────────────────────────────────
    if (bestBullishPut) {
      const wingPuts = puts
        .filter(p => p.strike < bestBullishPut.strike && Math.abs(p.delta) >= 0.05 && Math.abs(p.delta) <= 0.15);
      const longPut = pickBestContract(wingPuts, -0.09, cfg.liquidity?.maxSpreadPct ?? 3);

      if (longPut) {
        const isPutHeld = Boolean(bestBullishPut.isHeld);
        const netCredit = Math.round(bestBullishPut.markPrice - longPut.markPrice);
        const width = bestBullishPut.strike - longPut.strike;
        const maxRisk = width - netCredit;

        if (netCredit > 0 && maxRisk > 0) {
          const returnOnRiskPct = ((netCredit / maxRisk) * 100).toFixed(1);
          const annualizedYield = dte > 0 ? Math.round((Number(returnOnRiskPct) * (365 / dte))) : 0;
          const netTheta = Math.round(Math.abs(bestBullishPut.theta) - Math.abs(longPut.theta));
          const spreadScore = baseDTEScore + (isBullishRegime ? 70 : 0) + (netCredit / 4) + (annualizedYield / 3) + 25;

          results.push({
            id: `PUT_CREDIT_SPREAD-${bestBullishPut.symbol}_${longPut.symbol}`,
            strategy: "PUT_CREDIT_SPREAD",
            strategyName: "BULL PUT CREDIT SPREAD (DEFINED RISK)",
            badgeText: "PUT SPREAD",
            badgeColor: "#22c55e",
            isDefinedRisk: true,
            expiry,
            dte,
            btcPrice: Math.round(btcPrice),
            put: bestBullishPut,
            longPut,
            putStrike: bestBullishPut.strike,
            longPutStrike: longPut.strike,
            putDelta: bestBullishPut.delta.toFixed(2),
            longPutDelta: longPut.delta.toFixed(2),
            putMark: bestBullishPut.markPrice,
            longPutMark: longPut.markPrice,
            totalPremium: netCredit,
            netCredit,
            maxRisk,
            width,
            totalTheta: Math.max(0, netTheta),
            breakevenLow: Math.round(bestBullishPut.strike - netCredit),
            putDistancePct: (((btcPrice - bestBullishPut.strike) / btcPrice) * 100).toFixed(1),
            returnOnMarginPct: returnOnRiskPct,
            returnOnRiskPct,
            annualizedYield,
            marketIv: marketIv ?? bestBullishPut.iv,
            ivRank: realIvRank,
            ivPercentile: realIvPercentile,
            ivHistoryCount,
            premiumPerBtc: netCredit,
            expiryDate: expiry,
            putLeg: bestBullishPut,
            longPutLeg: longPut,
            isPreferredDTE,
            isIdealDTE,
            isPutHeld,
            isFullyHeld: isPutHeld && Boolean(longPut.isHeld),
            isPartiallyHeld: isPutHeld || Boolean(longPut.isHeld),
            score: spreadScore,
            putSpreadPct: bestBullishPut.spreadPct ?? null,
            spreadPct: Math.max(bestBullishPut.spreadPct ?? 0, longPut.spreadPct ?? 0) || null,
            maxSpreadPct: Math.max(...[bestBullishPut.spreadPct, longPut.spreadPct].filter(v => v != null)),
            volume: Math.min(bestBullishPut.volume ?? Infinity, longPut.volume ?? Infinity) === Infinity
              ? null : Math.min(bestBullishPut.volume ?? Infinity, longPut.volume ?? Infinity),
          });
        }
      }
    }

    // ──────────────────────────────────────────────────────────────────────────
    // 2. STRATEGY: Skewed Strangle (Bullish Bias with Wide OTM Call)
    // ──────────────────────────────────────────────────────────────────────────
    const skewedPuts = puts
      .filter(p => Math.abs(p.delta) >= profile.deltaMin && Math.abs(p.delta) <= (profile.bullishPutMax + 0.02) && p.strike < btcPrice);
    const wideCalls = calls
      .filter(c => c.delta >= 0.07 && c.delta <= 0.15 && c.strike > btcPrice);

    const bestSkewPut = pickBestContract(skewedPuts, targetPutDelta, cfg.liquidity?.maxSpreadPct ?? 5);
    const bestSkewCall = pickBestContract(wideCalls, 0.11, cfg.liquidity?.maxSpreadPct ?? 5);

    if (bestSkewPut && bestSkewCall) {
      const totalPremium = Math.round(bestSkewPut.markPrice + bestSkewCall.markPrice);
      const totalTheta = Math.round(Math.abs(bestSkewPut.theta) + Math.abs(bestSkewCall.theta));
      const breakevenLow = Math.round(bestSkewPut.strike - totalPremium);
      const breakevenHigh = Math.round(bestSkewCall.strike + totalPremium);

      const putDistancePct = (((btcPrice - bestSkewPut.strike) / btcPrice) * 100).toFixed(1);
      const callDistancePct = (((bestSkewCall.strike - btcPrice) / btcPrice) * 100).toFixed(1);

      const estMarginReq = Math.round(btcPrice * 0.18);
      const returnOnMarginPct = estMarginReq > 0 ? ((totalPremium / estMarginReq) * 100).toFixed(1) : "0.0";
      const annualizedYield = dte > 0 ? Math.round((Number(returnOnMarginPct) * (365 / dte))) : 0;

      const isPutHeld = Boolean(bestSkewPut.isHeld);
      const isCallHeld = Boolean(bestSkewCall.isHeld);
      const isFullyHeld = isPutHeld && isCallHeld;
      const isPartiallyHeld = isPutHeld || isCallHeld;

      const regimeBonus = isBullishRegime ? 40 : 0;
      const skewedScore = baseDTEScore + regimeBonus + (totalPremium / 6) + (annualizedYield / 3);

      results.push({
        id: `SKEWED_STRANGLE-${bestSkewPut.symbol}_${bestSkewCall.symbol}`,
        strategy: "SKEWED_STRANGLE",
        strategyName: "SKEWED STRANGLE (BULLISH)",
        badgeText: "SKEWED STRANGLE",
        badgeColor: "#38bdf8",
        expiry,
        dte,
        btcPrice: Math.round(btcPrice),
        put: bestSkewPut,
        call: bestSkewCall,
        putStrike: bestSkewPut.strike,
        putDelta: bestSkewPut.delta.toFixed(2),
        putIV: bestSkewPut.iv,
        putMark: bestSkewPut.markPrice,
        callStrike: bestSkewCall.strike,
        callDelta: bestSkewCall.delta.toFixed(2),
        callIV: bestSkewCall.iv,
        callMark: bestSkewCall.markPrice,
        totalPremium,
        totalTheta,
        breakevenLow,
        breakevenHigh,
        putDistancePct,
        callDistancePct,
        returnOnMarginPct,
        annualizedYield,
        marketIv: marketIv ?? Math.round((bestSkewPut.iv + bestSkewCall.iv) / 2),
        ivRank: realIvRank,
        ivPercentile: realIvPercentile,
        ivHistoryCount,
        premiumPerBtc: totalPremium,
        expiryDate: expiry,
        putLeg: bestSkewPut,
        callLeg: bestSkewCall,
        isPreferredDTE,
        isIdealDTE,
        isPutHeld,
        isCallHeld,
        isFullyHeld,
        isPartiallyHeld,
        score: skewedScore,
        putSpreadPct: bestSkewPut.spreadPct ?? null,
        callSpreadPct: bestSkewCall.spreadPct ?? null,
        spreadPct: Math.max(bestSkewPut.spreadPct ?? 0, bestSkewCall.spreadPct ?? 0) || null,
        maxSpreadPct: [bestSkewPut.spreadPct, bestSkewCall.spreadPct].filter(v => v != null).length ? Math.max(...[bestSkewPut.spreadPct, bestSkewCall.spreadPct].filter(v => v != null)) : null,
        volume: Math.min(bestSkewPut.volume ?? Infinity, bestSkewCall.volume ?? Infinity) === Infinity ? null : Math.min(bestSkewPut.volume ?? Infinity, bestSkewCall.volume ?? Infinity),
      });
    }

    // ──────────────────────────────────────────────────────────────────────────
    // 3. STRATEGY: Standard Short Strangle
    // ──────────────────────────────────────────────────────────────────────────
    const stdPuts = puts
      .filter(p => Math.abs(p.delta) >= (profile.deltaMin - 0.02) && Math.abs(p.delta) <= (profile.deltaMax + 0.02) && p.strike < btcPrice);
    const stdCalls = calls
      .filter(c => c.delta >= (profile.deltaMin - 0.02) && c.delta <= (profile.deltaMax + 0.02) && c.strike > btcPrice);

    const bestPut = pickBestContract(stdPuts, targetPutDelta, cfg.liquidity?.maxSpreadPct ?? 5);
    const bestCall = pickBestContract(stdCalls, targetCallDelta, cfg.liquidity?.maxSpreadPct ?? 5);

    if (bestPut && bestCall) {
      const totalPremium = Math.round(bestPut.markPrice + bestCall.markPrice);
      const totalTheta = Math.round(Math.abs(bestPut.theta) + Math.abs(bestCall.theta));
      const breakevenLow = Math.round(bestPut.strike - totalPremium);
      const breakevenHigh = Math.round(bestCall.strike + totalPremium);

      const putDistancePct = (((btcPrice - bestPut.strike) / btcPrice) * 100).toFixed(1);
      const callDistancePct = (((bestCall.strike - btcPrice) / btcPrice) * 100).toFixed(1);

      const estMarginReq = Math.round(btcPrice * 0.18);
      const returnOnMarginPct = estMarginReq > 0 ? ((totalPremium / estMarginReq) * 100).toFixed(1) : "0.0";
      const annualizedYield = dte > 0 ? Math.round((Number(returnOnMarginPct) * (365 / dte))) : 0;

      const isPutHeld = Boolean(bestPut.isHeld);
      const isCallHeld = Boolean(bestCall.isHeld);
      const isFullyHeld = isPutHeld && isCallHeld;
      const isPartiallyHeld = isPutHeld || isCallHeld;

      const strangleScore = baseDTEScore + (totalPremium / 6) + (annualizedYield / 3);

      results.push({
        id: `STRANGLE-${bestPut.symbol}_${bestCall.symbol}`,
        strategy: "STRANGLE",
        strategyName: "SHORT STRANGLE (BALANCED)",
        badgeText: "BALANCED STRANGLE",
        badgeColor: "#c084fc",
        expiry,
        dte,
        btcPrice: Math.round(btcPrice),
        put: bestPut,
        call: bestCall,
        putStrike: bestPut.strike,
        putDelta: bestPut.delta.toFixed(2),
        putIV: bestPut.iv,
        putMark: bestPut.markPrice,
        callStrike: bestCall.strike,
        callDelta: bestCall.delta.toFixed(2),
        callIV: bestCall.iv,
        callMark: bestCall.markPrice,
        totalPremium,
        totalTheta,
        breakevenLow,
        breakevenHigh,
        putDistancePct,
        callDistancePct,
        returnOnMarginPct,
        annualizedYield,
        marketIv: marketIv ?? Math.round((bestPut.iv + bestCall.iv) / 2),
        ivRank: realIvRank,
        ivPercentile: realIvPercentile,
        ivHistoryCount,
        premiumPerBtc: totalPremium,
        expiryDate: expiry,
        putLeg: bestPut,
        callLeg: bestCall,
        isPreferredDTE,
        isIdealDTE,
        isPutHeld,
        isCallHeld,
        isFullyHeld,
        isPartiallyHeld,
        score: strangleScore,
        putSpreadPct: bestPut.spreadPct ?? null,
        callSpreadPct: bestCall.spreadPct ?? null,
        spreadPct: Math.max(bestPut.spreadPct ?? 0, bestCall.spreadPct ?? 0) || null,
        maxSpreadPct: [bestPut.spreadPct, bestCall.spreadPct].filter(v => v != null).length ? Math.max(...[bestPut.spreadPct, bestCall.spreadPct].filter(v => v != null)) : null,
        volume: Math.min(bestPut.volume ?? Infinity, bestCall.volume ?? Infinity) === Infinity ? null : Math.min(bestPut.volume ?? Infinity, bestCall.volume ?? Infinity),
      });

      // ──────────────────────────────────────────────────────────────────────────
      // 4. STRATEGY: Defined-Risk Iron Condor (Hedged Strangle with Outer Wings)
      // ──────────────────────────────────────────────────────────────────────────
      const wingPuts = puts
        .filter(p => p.strike < bestPut.strike && Math.abs(p.delta) >= 0.05 && Math.abs(p.delta) <= 0.14);
      const wingCalls = calls
        .filter(c => c.strike > bestCall.strike && c.delta >= 0.05 && c.delta <= 0.14);

      const longPut = pickBestContract(wingPuts, -0.09, cfg.liquidity?.maxSpreadPct ?? 8);
      const longCall = pickBestContract(wingCalls, 0.09, cfg.liquidity?.maxSpreadPct ?? 8);

      if (longPut && longCall) {
        const shortCredit = bestPut.markPrice + bestCall.markPrice;
        const longDebit = longPut.markPrice + longCall.markPrice;
        const netCredit = Math.round(shortCredit - longDebit);

        const putWingWidth = bestPut.strike - longPut.strike;
        const callWingWidth = longCall.strike - bestCall.strike;
        const maxLossPerBtc = Math.max(putWingWidth, callWingWidth) - netCredit;

        if (netCredit > 40 && maxLossPerBtc > 0) {
          const returnOnRiskPct = ((netCredit / maxLossPerBtc) * 100).toFixed(1);
          const annualizedYield = dte > 0 ? Math.round((Number(returnOnRiskPct) * (365 / dte))) : 0;
          const netTheta = Math.round((Math.abs(bestPut.theta) + Math.abs(bestCall.theta)) - (Math.abs(longPut.theta) + Math.abs(longCall.theta)));
          const condorScore = baseDTEScore + (netCredit / 8) + (annualizedYield / 3) + 20; // +20 safety bonus for capped risk

          results.push({
            id: `IRON_CONDOR-${longPut.symbol}_${bestPut.symbol}_${bestCall.symbol}_${longCall.symbol}`,
            strategy: "IRON_CONDOR",
            strategyName: "DEFINED-RISK IRON CONDOR",
            badgeText: "IRON CONDOR (CAPPED)",
            badgeColor: "#38bdf8",
            expiry,
            dte,
            btcPrice: Math.round(btcPrice),
            put: bestPut,
            call: bestCall,
            longPut,
            longCall,
            putStrike: bestPut.strike,
            callStrike: bestCall.strike,
            longPutStrike: longPut.strike,
            longCallStrike: longCall.strike,
            putDelta: bestPut.delta.toFixed(2),
            callDelta: bestCall.delta.toFixed(2),
            longPutDelta: longPut.delta.toFixed(2),
            longCallDelta: longCall.delta.toFixed(2),
            putMark: bestPut.markPrice,
            callMark: bestCall.markPrice,
            longPutMark: longPut.markPrice,
            longCallMark: longCall.markPrice,
            totalPremium: netCredit,
            netCredit,
            maxRisk: maxLossPerBtc,
            putWingWidth,
            callWingWidth,
            totalTheta: Math.max(0, netTheta),
            breakevenLow: Math.round(bestPut.strike - netCredit),
            breakevenHigh: Math.round(bestCall.strike + netCredit),
            putDistancePct,
            callDistancePct,
            returnOnMarginPct: returnOnRiskPct,
            returnOnRiskPct,
            annualizedYield,
            marketIv: marketIv ?? Math.round((bestPut.iv + bestCall.iv) / 2),
            ivRank: realIvRank,
            ivPercentile: realIvPercentile,
            ivHistoryCount,
            premiumPerBtc: netCredit,
            expiryDate: expiry,
            putLeg: bestPut,
            callLeg: bestCall,
            longPutLeg: longPut,
            longCallLeg: longCall,
            isPreferredDTE,
            isIdealDTE,
            isPutHeld,
            isCallHeld,
            isFullyHeld: isPutHeld && isCallHeld && Boolean(longPut.isHeld) && Boolean(longCall.isHeld),
            isPartiallyHeld: isPutHeld || isCallHeld || Boolean(longPut.isHeld) || Boolean(longCall.isHeld),
            score: condorScore,
            spreadPct: Math.max(bestPut.spreadPct ?? 0, bestCall.spreadPct ?? 0, longPut.spreadPct ?? 0, longCall.spreadPct ?? 0) || null,
            maxSpreadPct: Math.max(...[bestPut.spreadPct, bestCall.spreadPct, longPut.spreadPct, longCall.spreadPct].filter(v => v != null)),
          });
        }
      }
    }
  }

  const nakedStrategies = new Set(["SHORT_PUT", "SHORT_CALL", "SKEWED_STRANGLE", "STRANGLE"]);
  const definedRiskParent = { IRON_CONDOR: "STRANGLE", PUT_CREDIT_SPREAD: "SHORT_PUT", CALL_CREDIT_SPREAD: "SHORT_CALL" };

  return results
    .filter(opportunity => {
      // Defined risk is the default product; naked premium is opt-in only.
      if (nakedStrategies.has(opportunity.strategy) && !cfg.sizing.allowNakedPremium) return false;
      if (regime.allowedStrategies.includes(opportunity.strategy)) return true;
      const parent = definedRiskParent[opportunity.strategy];
      if (parent && regime.allowedStrategies.includes(parent)) return true;
      return false;
    })
    .map(opportunity => ({ ...opportunity, marketRegime: regime.regime, regimeConfidence: regime.confidence }))
    .sort((a, b) => b.score - a.score);
}
