import { useState, useCallback } from "react";
import { T } from "../tokens.js";
import { runBacktest } from "../services/backtest.js";

function Stat({ label, value, sub, color }) {
  return (
    <div style={{ background: T.bg2, border: `1px solid ${T.border}`, borderRadius: 10, padding: "12px 14px", minWidth: 140 }}>
      <div style={{ color: T.textMuted, fontSize: 9, letterSpacing: 1, fontFamily: T.fontSans, fontWeight: 700 }}>{label}</div>
      <div style={{ color: color || T.textPrimary, fontFamily: T.font, fontSize: 18, fontWeight: 900, marginTop: 4 }}>{value}</div>
      {sub && <div style={{ color: T.textMuted, fontSize: 10, fontFamily: T.font, marginTop: 2 }}>{sub}</div>}
    </div>
  );
}

function Sparkline({ curve, color }) {
  if (!curve || curve.length < 2) {
    return <div style={{ color: T.textMuted, fontSize: 11, padding: 12 }}>ยังไม่มีข้อมูล</div>;
  }
  const w = 320, h = 72, pad = 6;
  const min = Math.min(...curve);
  const max = Math.max(...curve);
  const range = max - min || 1;
  const stepX = (w - pad * 2) / (curve.length - 1);
  const points = curve
    .map((v, i) => `${pad + i * stepX},${h - pad - ((v - min) / range) * (h - pad * 2)}`)
    .join(" ");
  const up = curve[curve.length - 1] >= curve[0];
  return (
    <svg width={w} height={h} style={{ display: "block", background: T.bg1, borderRadius: 8, border: `1px solid ${T.border}` }}>
      <polyline fill="none" stroke={color || (up ? T.green : T.red)} strokeWidth="1.8" points={points} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

export function BacktestPanel() {
  const [days, setDays] = useState(180);
  const [equity, setEquity] = useState(10000);
  const [result, setResult] = useState(null);
  const [status, setStatus] = useState("idle"); // idle | loading | ready | error
  const [error, setError] = useState(null);

  const handleRun = useCallback(async () => {
    setStatus("loading");
    setError(null);
    setResult(null);
    try {
      const res = await fetch(`/api/binance?action=btcKlines&limit=${Math.max(120, Number(days) + 70)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !Array.isArray(data.klines)) {
        throw new Error(data?.error?.message || data?.error || `โหลด klines ไม่ได้ (HTTP ${res.status})`);
      }
      const r = runBacktest({ klines: data.klines, equity: Number(equity) || 10000 });
      setResult(r);
      setStatus("ready");
    } catch (err) {
      setError(err.message || "Backtest ล้มเหลว");
      setStatus("error");
    }
  }, [days, equity]);

  return (
    <div style={{ padding: "0 16px 32px", display: "flex", flexDirection: "column", gap: 16, maxWidth: 1100 }}>
      <div style={{ background: `linear-gradient(135deg, ${T.bg2}, ${T.bg1})`, border: `1px solid ${T.border}`, borderLeft: `4px solid ${T.purple}`, borderRadius: 12, padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ fontSize: 16 }}>🧪</span>
            <span style={{ color: T.textPrimary, fontFamily: T.fontSans, fontWeight: 900, fontSize: 13, letterSpacing: 1.2 }}>
              BACKTEST — REAL BINANCE KLINES
            </span>
          </div>
          <div style={{ color: T.textMuted, fontSize: 11, fontFamily: T.fontSans }}>
            ราคาจริง · chain จำลองด้วย Black-Scholes (RV30 + VRP)
          </div>
        </div>

        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "end" }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ color: T.textMuted, fontSize: 10, fontFamily: T.fontSans }}>DAYS</span>
            <select value={days} onChange={e => setDays(Number(e.target.value))} style={{ background: T.bg0, border: `1px solid ${T.border}`, borderRadius: 8, padding: "8px 10px", color: T.textPrimary, fontFamily: T.font, width: 100 }}>
              <option value={90}>90</option>
              <option value={180}>180</option>
              <option value={270}>270</option>
            </select>
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ color: T.textMuted, fontSize: 10, fontFamily: T.fontSans }}>STARTING EQUITY</span>
            <input type="number" value={equity} step={500} onChange={e => setEquity(e.target.value)} style={{ background: T.bg0, border: `1px solid ${T.border}`, borderRadius: 8, padding: "8px 10px", color: T.textPrimary, fontFamily: T.font, width: 140 }} />
          </label>
          <button onClick={handleRun} disabled={status === "loading"} style={{ background: status === "loading" ? T.bg2 : `linear-gradient(135deg, ${T.purple}, #7c3aed)`, border: `1px solid ${T.purple}`, color: "#fff", borderRadius: 8, padding: "8px 18px", cursor: status === "loading" ? "not-allowed" : "pointer", fontFamily: T.fontSans, fontWeight: 800, fontSize: 12 }}>
            {status === "loading" ? "กำลังโหลด…" : "▶ Run Backtest"}
          </button>
        </div>

        <div style={{ color: T.textMuted, fontSize: 10, fontFamily: T.fontSans, lineHeight: 1.5 }}>
          ใช้ราคาปิดรายวันจริงของ BTCUSDT และ indicator จริง (EMA/ADX/RV/IV Rank) ต่อวัน — TP 60%, Stop 1.0× credit (cap ด้วย 0.75% equity), DTE ≤ 2 exit
        </div>
      </div>

      {error && (
        <div style={{ background: T.redDim, border: `1px solid ${T.red}44`, borderRadius: 10, padding: 14, color: T.red, fontSize: 12 }}>
          {error} — Backtest ต้องรันผ่าน `vercel dev` หรือ production (ต้องมี /api/binance)
        </div>
      )}

      {result?.reason && (
        <div style={{ background: T.bg1, border: `1px dashed ${T.border}`, borderRadius: 10, padding: 18, color: T.textSecondary, fontSize: 12, fontFamily: T.fontSans, lineHeight: 1.7 }}>
          <div style={{ color: T.amber, fontWeight: 800, marginBottom: 6 }}>ไม่มีไม้ที่ผ่านกฎในช่วง {result.days} วัน</div>
          {result.reason} — นี่คือผลลัพธ์จริงของระบบ: เมื่อ gate ไม่ผ่าน มันเลือกไม่เทรด
          (ต้องมี VRP ≥ 5 หรือ IV Rank ≥ 35, spread ≤ 3%, และ regime ที่อนุญาตกลยุทธ์)
        </div>
      )}

      {result && !result.reason && (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 12 }}>
            <Stat label="WIN RATE" value={`${result.winRate}%`} sub={`${result.wins}W / ${result.losses}L`} color={result.winRate >= 55 ? T.green : T.amber} />
            <Stat label="BREAK-EVEN WR" value={result.breakevenWinRatePct != null ? `${result.breakevenWinRatePct}%` : "—"} sub="ต้องชนะเกินนี้จึงกำไร" color={T.blue} />
            <Stat label="EDGE" value={result.edgePct != null ? `${result.edgePct > 0 ? "+" : ""}${result.edgePct} pts` : "—"} sub="win rate − break-even" color={result.edgePct > 0 ? T.green : T.red} />
            <Stat label="TOTAL PnL" value={`${result.totalPnl >= 0 ? "+" : ""}$${result.totalPnl}`} sub={`${result.numTrades} trades`} color={result.totalPnl >= 0 ? T.green : T.red} />
            <Stat label="PROFIT FACTOR" value={result.profitFactor ?? "∞"} sub={`avg +$${result.avgWin} / -$${result.avgLoss}`} color={result.profitFactor >= 1.2 ? T.green : T.red} />
            <Stat label="MAX DD" value={`-$${result.maxDrawdown}`} sub={`${result.maxDrawdownPct}% ของ equity`} color={T.red} />
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: 12 }}>
            <div style={{ background: T.bg1, border: `1px solid ${T.border}`, borderRadius: 10, padding: 14 }}>
              <div style={{ color: T.textPrimary, fontFamily: T.fontSans, fontWeight: 800, fontSize: 11, letterSpacing: 1, marginBottom: 8 }}>EQUITY CURVE (cumulative PnL)</div>
              <Sparkline curve={result.equityCurve} />
            </div>
            <div style={{ background: T.bg1, border: `1px solid ${T.border}`, borderRadius: 10, padding: 14 }}>
              <div style={{ color: T.textPrimary, fontFamily: T.fontSans, fontWeight: 800, fontSize: 11, letterSpacing: 1, marginBottom: 8 }}>CONFIG</div>
              <div style={{ color: T.textSecondary, fontFamily: T.font, fontSize: 11, lineHeight: 1.7 }}>
                <div>TP: {result.tpPct}% ของ credit</div>
                <div>Stop: 1.0× credit / 0.75% equity</div>
                <div>DTE exit: ≤ 2 วัน</div>
                <div>ข้อมูล: {result.meta?.source} ({result.days} วัน)</div>
                <div>IV model: {result.meta?.ivModel || "—"}</div>
              </div>
            </div>
          </div>

          <div style={{ background: T.bg1, border: `1px solid ${T.border}`, borderRadius: 10, overflow: "hidden" }}>
            <div style={{ padding: "12px 14px", borderBottom: `1px solid ${T.border}`, color: T.textPrimary, fontFamily: T.fontSans, fontWeight: 800, fontSize: 11, letterSpacing: 1 }}>
              TRADE LOG — {result.trades.length} trades
            </div>
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontFamily: T.font, fontSize: 11 }}>
                <thead>
                  <tr style={{ background: T.bg2, color: T.textMuted, textAlign: "left", fontSize: 9, letterSpacing: 0.8 }}>
                    <th style={{ padding: "8px 10px" }}>#</th>
                    <th style={{ padding: "8px 10px" }}>STRATEGY</th>
                    <th style={{ padding: "8px 10px" }}>ENTRY</th>
                    <th style={{ padding: "8px 10px" }}>STRIKES</th>
                    <th style={{ padding: "8px 10px" }}>PREM</th>
                    <th style={{ padding: "8px 10px" }}>EXIT</th>
                    <th style={{ padding: "8px 10px" }}>HOLD</th>
                    <th style={{ padding: "8px 10px" }}>PnL</th>
                  </tr>
                </thead>
                <tbody>
                  {result.trades.map((t, i) => (
                    <tr key={t.id} style={{ borderTop: `1px solid ${T.border}`, background: i % 2 === 0 ? "transparent" : T.bg2 }}>
                      <td style={{ padding: "7px 10px", color: T.textMuted }}>{i + 1}</td>
                      <td style={{ padding: "7px 10px", color: T.textPrimary, fontWeight: 700 }}>{t.strategy}</td>
                      <td style={{ padding: "7px 10px", color: T.textSecondary }}>D{t.entryDay} ${t.entryBtcPrice}</td>
                      <td style={{ padding: "7px 10px", color: T.textPrimary }}>{t.putStrike ?? "—"}{t.callStrike ? ` / ${t.callStrike}` : ""}</td>
                      <td style={{ padding: "7px 10px", color: T.green }}>+${t.premium}</td>
                      <td style={{ padding: "7px 10px", color: T.textSecondary }}>{t.exitReason}</td>
                      <td style={{ padding: "7px 10px", color: T.textMuted }}>{t.daysHeld}d</td>
                      <td style={{ padding: "7px 10px", color: t.pnl >= 0 ? T.green : T.red, fontWeight: 800 }}>
                        {t.pnl >= 0 ? "+" : ""}${t.pnl} <span style={{ color: T.textMuted, fontWeight: 400 }}>({t.pnlPct}%)</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {result.trades.length === 0 && (
                <div style={{ padding: 20, textAlign: "center", color: T.textMuted, fontSize: 12 }}>
                  ไม่มีไม้ที่ผ่านกฎในช่วงนี้ — นั่นก็เป็นผลลัพธ์ (ระบบเลือกไม่เทรด)
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {!result && status !== "error" && (
        <div style={{ background: T.bg1, border: `1px dashed ${T.border}`, borderRadius: 10, padding: 24, textAlign: "center", color: T.textMuted, fontSize: 12, fontFamily: T.fontSans }}>
          กด <strong style={{ color: T.purple }}>▶ Run Backtest</strong> เพื่อทดสอบกฎจริงบนราคา BTC ย้อนหลัง
        </div>
      )}
    </div>
  );
}
