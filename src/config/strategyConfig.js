// ─── Central Strategy Configuration v4.0 (Risk-First, Defined-Risk Default) ──
// BTC Option Desk — Production Trading Rules Specification v4.0
//
// v4.0 change: the risk/reward asymmetry was inverted. Take profit is now 60%
// of the credit (was 35%) while the stop is 1.0x the credit (was 1.5-2.0x), and
// every stop is additionally capped by a fixed % of equity. Break-even win rate
// therefore drops from ~81-85% to ~62.5%, which is inside the realised hit rate
// of a 0.18-0.25 delta short in the 10-16 DTE zone.
//
// Only one risk profile is kept: the other two were never auto-selected and
// only made the exit target non-deterministic.

export const RISK_PROFILES = {
  BALANCED_ALPHA: {
    key: "BALANCED_ALPHA",
    label: "⚡ BALANCED ALPHA (Theta Fast)",
    desc: "Delta 0.18–0.25, DTE 10–16 วัน, TP 60% ของพรีเมียม, Stop 1.0× เครดิต",
    deltaMin: 0.18,
    deltaMax: 0.25,
    bullishPutMax: 0.27,
    dtePreferredMin: 10,
    dtePreferredMax: 16,
    dteMin: 8,
    dteMax: 28,
    takeProfitPct: 60,
    stopLossCreditMultiple: 1.0,
  },
};

export const STRATEGY_CONFIG = {
  version: "4.0",
  name: "BTC Option Desk Risk-First Production Rules",
  activeProfile: "BALANCED_ALPHA",

  // 1. Entry Delta Filters
  delta: {
    call: {
      preferredMin: 0.18,
      preferredMax: 0.24,
      maxEntry: 0.26,
    },
    put: {
      preferredMin: 0.18,
      preferredMax: 0.24,
      maxEntry: 0.26,
      bullishMax: 0.28,
    },
  },

  // 2. Implied Volatility Filter — the real edge test is VRP (IV − RV30).
  // IV Rank is measured from daily klines on the server, never from fabricated
  // browser history. Either condition is enough to sell premium.
  iv: {
    vrpMin: 5,              // DVOL − RV30 >= 5 vol points => premium is rich
    ivrMin: 35,             // or IV Rank >= 35% against the real 90d RV series
    ivpMin: 40,
    lowIvpSizeMultiplier: 0.50,
  },

  // 3. Days to Expiry (DTE) Entry (Fast Theta Zone)
  dte: {
    min: 8,
    max: 28,
    preferredMin: 10,
    preferredMax: 16,
    shortDteMin: 8,
    shortDteMax: 11,
    shortDteMultiplier: 0.80,
  },

  // 4. Market Regime (Distance from EMA20/50 for the UI summary only — the
  // regime classifier is the single source of trend truth, see marketRegime.js)
  regime: {
    normalMaxPct: 7.0,
    elevatedMaxPct: 10.0,
    extremeNoEntryPct: 12.0,
  },

  // 5. Daily Volatility Safety Filter
  volatilitySafety: {
    maxDailyMovePct: 6.0,
  },

  // 6. Position & Portfolio Sizing
  sizing: {
    maxCapitalPerTradePct: 3.5,
    cautionMarginPct: 30.0,
    maxTotalMarginPct: 35.0,
    maxTotalPortfolioRiskPct: 10.0,
    defaultLotSize: 0.01,
    // Hard cap on the money at risk in one trade, as % of account equity.
    // Applied on top of the credit-multiple stop and always wins when smaller.
    riskBudgetPctPerTrade: 0.75,
    // Defined-risk structures (credit spreads / iron condors) are the default.
    // Naked short premium is opt-in only, and then at half size.
    preferDefinedRisk: true,
    allowNakedPremium: false,
    nakedSizeMultiplier: 0.5,
  },

  // 7. Net Portfolio Delta
  portfolioDelta: {
    warningThreshold: 0.18,
    hardLimit: 0.25,
  },

  // 8. Exit Rules (TP1 part-booking -> TP2 full close, 1x credit stop)
  // Stop measured against the credit received, then capped by the risk budget.
  exit: {
    mainTpPct: 60,
    tp1Pct: 50,
    tp1ClosePct: 50,
    dteStop: 2,
    dteReview: 4,
    hardStopLossMultiplier: 1.0,
    stopLossMultipleByStrategy: {
      SHORT_PUT: 1.0,
      SHORT_CALL: 1.0,
      SKEWED_STRANGLE: 1.0,
      STRANGLE: 1.0,
      IRON_CONDOR: 1.0,
      PUT_CREDIT_SPREAD: 1.0,
      CALL_CREDIT_SPREAD: 1.0,
      SINGLE: 1.0,
    },
    condorMaxRiskStopPct: 50,   // defined-risk: never risk > 50% of max risk
    longStopLossPct: 50,
    minRemainingPremiumPct: 15,
    moveStopToBreakeven: true,
    // Arm the profit lock later so the 60% target has room to be reached.
    trailingArmPct: 40,
    trailingPullbackPct: 15,
    breakevenArmPct: 30,
    breakevenFloorPct: 5,
    tightStopDteThreshold: 5,   // Gamma zone: tighten stop when DTE <= 5
    tightStopLossMultiplier: 1.0,
    nearStrikeBufferPct: 2.0,
    backtestSlippagePct: 2.0,
  },

  // 9. Delta Defense & Strike Breach
  defense: {
    warningDelta: 0.38,
    strongWarningDelta: 0.52,
    actionDelta: 0.65,
  },

  // 10. Roll Rules
  roll: {
    maxRollsPerPosition: 1,
    requireNetCredit: true,
  },

  // 11. Drawdown Controls
  drawdown: {
    dailyLossLimitPct: 3.5,
    monthlyLossHalfSizePct: 10.0,
    monthlyLossStopPct: 15.0,
    consecutiveLossHalfSize: 3,
    consecutiveLossPause: 5,
  },

  // 12. Event Filter
  events: {
    blockBeforeCPI_FOMC_Days: 1,
  },

  // 13. Liquidity Filter — every leg must be executable, not just "not terrible"
  liquidity: {
    maxSpreadPct: 3,        // BLOCK when any leg spread > 3% of mark
    warnSpreadPct: 2,       // WARNING between 2-3%
    minVolume: 1,           // BLOCK when a leg reports zero 24h volume
  },

  // 14. Backtest / verification defaults (real klines path)
  backtest: {
    days: 180,
    startingEquity: 10000,
    dte: 14,
    assumedVrpVolPoints: 6,
  },
};
