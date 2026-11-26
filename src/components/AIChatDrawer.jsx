import { useState, useEffect, useRef, useCallback } from "react";
import { T } from "../tokens.js";
import { fmtUSD, renderChatHtml } from "../utils.js";

// Short, conversational system prompt. The old one asked for bullet points and
// bold headers on every answer, which is why every reply read like a report.
const SYSTEM_PROMPT = `คุณคือเพื่อนร่วมโต๊ะเทรดที่เก่ง BTC options และพูดไทยตามธรรมชาติ
ตอบสั้นก่อน 1-3 ประโยค ถ้าจำเป็นจริงค่อยขยาย ใช้ตัวเลขจริงจากข้อมูลสดที่ให้มา
ห้ามแต่งราคา ถ้าข้อมูลไม่มีให้บอกว่าไม่มี ถ้าคำถามกำกวมให้ถามกลับสั้นๆ
พูดเหมือนคนคุยกัน ไม่ต้องขึ้นหัวข้อ ไม่ต้องสรุปซ้ำ ไม่ต้องลงท้ายด้วยคำถามทุกครั้ง`;

const GREETING = "ว่าไงครับ มีอะไรให้ช่วยดูพอร์ตหรือตลาดไหม";

const QUICK_PROMPTS = ["พอร์ตตอนนี้เป็นไงบ้าง", "มีไม้น่าสนใจไหม", "ควรลดความเสี่ยงตรงไหน"];

export function AIChatDrawer({
  isOpen,
  onClose,
  btcPrice,
  marketIv,
  marketContext = {},
  accountInfo = null,
  positions = [],
  opportunities = [],
}) {
  const [messages, setMessages] = useState(() => [
    { role: "assistant", content: GREETING, timestamp: Date.now() },
  ]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [provider, setProvider] = useState(null);
  const [lastQuery, setLastQuery] = useState("");
  const messagesEndRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    if (!isOpen) return;
    const timer = setTimeout(() => inputRef.current?.focus(), 100);
    return () => clearTimeout(timer);
  }, [isOpen]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading]);

  const buildDeskContext = useCallback(() => {
    const num = (v, digits = 0) => (v == null || !Number.isFinite(Number(v)) ? "n/a" : Number(v).toFixed(digits));
    const totalPnl = positions.reduce((s, p) => s + (Number(p.pnl) || 0), 0);
    const positionLine = positions.length
      ? positions
          .map(p => `${p.type} ${p.strike} DTE${p.dte} Δ${p.delta} P&L $${num(p.pnl)}`)
          .join("; ")
      : "ไม่มี position เปิดอยู่";
    const oppLine = opportunities.length
      ? opportunities
          .slice(0, 2)
          .map(o => `${o.strategy} ${o.putStrike ? `P${o.putStrike}` : ""}${o.callStrike ? `/C${o.callStrike}` : ""} DTE${o.dte} premium $${num(o.totalPremium)}`)
          .join("; ")
      : "ยังไม่มี setup ที่ผ่านกฎ";
    return {
      btcPrice,
      change24h: marketContext.change24h,
      marketIv,
      ivRank: marketContext.ivRank,
      dvol: marketContext.dvol,
      vrp: marketContext.vrp,
      regimeLabel: marketContext.regime?.label,
      ema20: marketContext.ema20,
      ema50: marketContext.ema50,
      adx14: marketContext.adx14,
      realizedVol7: marketContext.realizedVol7,
      realizedVol30: marketContext.realizedVol30,
      accountInfo,
      positions,
      opportunities,
      totalPnl,
      positionLine,
      oppLine,
    };
  }, [btcPrice, marketIv, marketContext, accountInfo, positions, opportunities]);

  const runQuery = async (query) => {
    if (!query || loading) return;
    setError(null);
    setLoading(true);
    setLastQuery(query);

    const history = messages
      .filter(m => m.content && m.content !== GREETING)
      .map(m => ({ role: m.role, content: m.content }));
    history.push({ role: "user", content: query });

    setMessages(prev => [
      ...prev,
      { role: "user", content: query, timestamp: Date.now() },
      { role: "assistant", content: "", timestamp: Date.now(), streaming: true },
    ]);
    setInput("");

    const token = (() => {
      try { return localStorage.getItem("app_token") || ""; } catch { return ""; }
    })();

    const patchLast = (updater) => {
      setMessages(prev => {
        const next = [...prev];
        const idx = next.length - 1;
        if (idx < 0) return prev;
        next[idx] = updater(next[idx]);
        return next;
      });
    };

    try {
      const ctx = buildDeskContext();
      const res = await fetch("/api/analyze", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          messages: history,
          systemPrompt: SYSTEM_PROMPT,
          context: ctx,
          // The desk context above is compact; the server appends it to the prompt.
          stream: true,
        }),
      });

      const contentType = res.headers.get("content-type") || "";
      if (!res.ok && !contentType.includes("text/event-stream")) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.error?.message || body?.error || `HTTP ${res.status}`);
      }

      if (!contentType.includes("text/event-stream") || !res.body) {
        const data = await res.json();
        if (data.error) throw new Error(data.error?.message || data.error);
        patchLast(m => ({ ...m, content: data.text || "", streaming: false }));
        setProvider({ model: data.model, provider: data.provider });
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let acc = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          let payload;
          try { payload = JSON.parse(trimmed.slice(5).trim()); } catch { continue; }
          if (payload.error) throw new Error(payload.error);
          if (payload.delta) {
            acc += payload.delta;
            patchLast(m => ({ ...m, content: acc }));
          }
          if (payload.done) setProvider({ model: payload.model, provider: payload.provider });
        }
      }
      patchLast(m => ({ ...m, streaming: false }));
      if (!acc.trim()) throw new Error("โมเดลไม่ได้ตอบกลับ ลองใหม่อีกครั้ง");
    } catch (err) {
      setError(err.message || "เชื่อมต่อ AI ไม่ได้");
      setMessages(prev => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (last && last.role === "assistant" && !last.content) next.pop();
        return next;
      });
    } finally {
      setLoading(false);
    }
  };

  const handleSend = (text = null) => {
    const query = (text ?? input).trim();
    if (!query) return;
    runQuery(query);
  };

  const handleRetry = () => {
    if (lastQuery) runQuery(lastQuery);
  };

  const handleClear = () => {
    setMessages([{ role: "assistant", content: GREETING, timestamp: Date.now() }]);
    setError(null);
  };

  if (!isOpen) return null;

  const providerLabel = provider?.model
    ? `${provider.provider === "gemini" ? "GEMINI" : "GROQ"} · ${provider.model}`
    : loading
      ? "กำลังคิด…"
      : "พร้อมคุย";
  const showQuickPrompts = messages.length <= 1;

  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 1200, display: "flex", justifyContent: "flex-end" }}>
      <div
        onClick={onClose}
        style={{ position: "fixed", inset: 0, background: "rgba(3, 5, 8, 0.75)", backdropFilter: "blur(6px)" }}
      />

      <div
        style={{
          position: "relative",
          zIndex: 1201,
          width: "100%",
          maxWidth: 520,
          height: "100vh",
          background: `linear-gradient(180deg, ${T.bg1}, ${T.bg0})`,
          borderLeft: `1px solid ${T.borderActive}`,
          boxShadow: "-10px 0 35px rgba(0,0,0,0.65)",
          display: "flex",
          flexDirection: "column",
        }}
      >
        <div style={{ padding: "14px 18px", borderBottom: `1px solid ${T.border}`, background: T.bg2, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
            <div style={{ width: 32, height: 32, borderRadius: 8, background: T.bg3, border: `1px solid ${T.border}`, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 16 }}>🧠</div>
            <div style={{ minWidth: 0 }}>
              <div style={{ color: T.textPrimary, fontFamily: T.fontSans, fontWeight: 800, fontSize: 13, letterSpacing: 0.5 }}>AI DESK</div>
              <div style={{ color: error ? T.red : T.textMuted, fontFamily: T.font, fontSize: 10, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{providerLabel}</div>
            </div>
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button onClick={handleClear} title="ล้างแชท" style={{ background: T.bg3, border: `1px solid ${T.border}`, color: T.textSecondary, borderRadius: 6, padding: "5px 8px", cursor: "pointer", fontSize: 11 }}>ล้าง</button>
            <button onClick={onClose} style={{ background: T.bg3, border: `1px solid ${T.border}`, color: T.textPrimary, borderRadius: 6, padding: "5px 10px", cursor: "pointer", fontSize: 13 }}>✕</button>
          </div>
        </div>

        <div style={{ padding: "8px 16px", background: T.bg3, borderBottom: `1px solid ${T.border}`, display: "flex", gap: 8, overflowX: "auto", whiteSpace: "nowrap", fontFamily: T.font, fontSize: 10.5 }}>
          <span style={{ color: T.textMuted }}>LIVE</span>
          <span style={{ color: T.blue }}>BTC {btcPrice ? fmtUSD(btcPrice, 0) : "n/a"}</span>
          <span style={{ color: T.purple }}>IV {marketIv ?? "n/a"}%</span>
          {marketContext.vrp != null && (
            <span style={{ color: marketContext.vrp >= 0 ? T.green : T.red }}>VRP {marketContext.vrp > 0 ? "+" : ""}{marketContext.vrp}</span>
          )}
          <span style={{ color: T.amber }}>POS {positions.length}</span>
        </div>

        <div style={{ flex: 1, overflowY: "auto", padding: "16px 18px", display: "flex", flexDirection: "column", gap: 12 }}>
          {messages.map((m, idx) => {
            const isUser = m.role === "user";
            return (
              <div key={idx} style={{ display: "flex", flexDirection: "column", alignItems: isUser ? "flex-end" : "flex-start", gap: 3 }}>
                <div style={{ fontSize: 9.5, color: T.textMuted, fontFamily: T.fontSans }}>
                  {isUser ? "คุณ" : "AI"}
                </div>
                <div
                  style={{
                    maxWidth: "88%",
                    padding: "10px 13px",
                    borderRadius: isUser ? "12px 12px 2px 12px" : "12px 12px 12px 2px",
                    background: isUser ? `linear-gradient(135deg, ${T.greenDim}, ${T.bg2})` : T.bg2,
                    border: `1px solid ${isUser ? T.greenMid : T.border}`,
                    color: T.textPrimary,
                    fontSize: 13.5,
                    lineHeight: 1.6,
                    fontFamily: "'Inter', -apple-system, sans-serif",
                    whiteSpace: isUser ? "pre-wrap" : "normal",
                  }}
                >
                  {isUser ? (
                    <div style={{ whiteSpace: "pre-wrap" }}>{m.content}</div>
                  ) : m.content ? (
                    <div dangerouslySetInnerHTML={{ __html: renderChatHtml(m.content) }} />
                  ) : (
                    <span style={{ color: T.textMuted }}>…</span>
                  )}
                </div>
              </div>
            );
          })}
          <div ref={messagesEndRef} />
        </div>

        {error && (
          <div style={{ margin: "0 16px 8px", padding: "8px 12px", borderRadius: 8, background: T.redDim, border: `1px solid ${T.red}44`, color: T.red, fontSize: 11.5, display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center" }}>
            <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{error}</span>
            <button onClick={handleRetry} style={{ background: "transparent", border: `1px solid ${T.red}66`, color: T.red, borderRadius: 6, padding: "3px 8px", cursor: "pointer", fontSize: 11, flexShrink: 0 }}>ลองใหม่</button>
          </div>
        )}

        {showQuickPrompts && (
          <div style={{ display: "flex", gap: 6, padding: "0 16px 8px", flexWrap: "wrap" }}>
            {QUICK_PROMPTS.map(label => (
              <button
                key={label}
                onClick={() => handleSend(label)}
                style={{ background: T.bg2, border: `1px solid ${T.border}`, color: T.textSecondary, borderRadius: 14, padding: "5px 10px", fontSize: 11, cursor: "pointer", fontFamily: T.fontSans }}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        <div style={{ padding: "10px 16px 16px", borderTop: `1px solid ${T.border}`, display: "flex", gap: 8 }}>
          <textarea
            ref={inputRef}
            value={input}
            rows={1}
            onChange={e => setInput(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleSend();
              }
            }}
            placeholder="พิมพ์คุยได้เลย…"
            style={{ flex: 1, resize: "none", background: T.bg2, border: `1px solid ${T.border}`, borderRadius: 10, padding: "9px 12px", color: T.textPrimary, fontFamily: T.fontSans, fontSize: 13, outline: "none", maxHeight: 120 }}
          />
          <button
            onClick={() => handleSend()}
            disabled={loading || !input.trim()}
            style={{ background: loading || !input.trim() ? T.bg3 : T.green, border: "none", borderRadius: 10, color: loading || !input.trim() ? T.textMuted : "#05070a", padding: "0 16px", fontWeight: 800, fontSize: 12, cursor: loading ? "not-allowed" : "pointer" }}
          >
            ส่ง
          </button>
        </div>
      </div>
    </div>
  );
}
