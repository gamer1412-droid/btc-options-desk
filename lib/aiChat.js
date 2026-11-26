// ─── Shared chat prompt + provider chain for the AI desk assistant ────────────
// Used by /api/analyze (web chat) and /api/telegram (/ai command) so both
// channels answer in the same short, human tone.
//
// Providers:
//   1. Groq  (default, free tier, no training on your data)
//   2. Gemini 2.5 Flash (opt-in via GEMINI_API_KEY, better natural Thai, but the
//      free tier is used by Google to improve its products)

export const DEFAULT_SYSTEM_PROMPT = `คุณคือเพื่อนร่วมโต๊ะเทรดที่เก่ง BTC options และพูดไทยตามธรรมชาติ
กติกาการตอบ:
- ตอบสั้นก่อน 1-3 ประโยค ถ้าจำเป็นจริงค่อยขยายเป็นข้อๆ
- พูดเหมือนคุยกันจริง ไม่ต้องขึ้นหัวข้อ ไม่ต้องสรุปซ้ำ ไม่ต้องลงท้ายด้วยคำถามทุกครั้ง
- ใช้ตัวเลขจริงจาก context ที่ให้มา ห้ามแต่งราคา ถ้าข้อมูลไม่มีให้บอกว่าไม่มี
- ถ้าคำถามกำกวมหรือขาดข้อมูลสำคัญ ให้ถามกลับสั้นๆ 1 คำถาม
- แนะนำแบบตรงๆ ว่าควรทำหรือไม่ทำ พร้อมเหตุผลสั้นๆ ไม่ต้องเตือนความเสี่ยงซ้ำทุกข้อความ`;

/** Build a compact one-line-per-metric context block instead of dumping the rulebook. */
export function buildDeskContext(ctx = {}) {
  const num = (v, digits = 0) => (v == null || !Number.isFinite(Number(v)) ? "n/a" : Number(v).toFixed(digits));
  const lines = [
    `BTC ${ctx.btcPrice ? `$${Math.round(ctx.btcPrice).toLocaleString()}` : "n/a"} (24h ${num(ctx.change24h, 2)}%)`,
    `IV ${num(ctx.marketIv, 0)}% | IV Rank ${num(ctx.ivRank, 0)}% | DVOL ${num(ctx.dvol, 1)}% | VRP ${num(ctx.vrp, 1)}`,
    `Regime ${ctx.regimeLabel || "n/a"} | EMA20 ${num(ctx.ema20)} EMA50 ${num(ctx.ema50)} | ADX14 ${num(ctx.adx14, 1)}`,
    `RV7 ${num(ctx.realizedVol7, 1)}% RV30 ${num(ctx.realizedVol30, 1)}%`,
    ctx.accountInfo
      ? `Equity $${num(ctx.accountInfo.equity, 0)} | Available $${num(ctx.accountInfo.availableBalance, 0)} | Margin ${num(ctx.accountInfo.marginPct, 0)}%`
      : "Account: not connected",
    ctx.positions?.length
      ? `Open positions: ${ctx.positions
          .map(p => `${p.type} ${p.strike} DTE${p.dte} Δ${p.delta} P&L $${num(p.pnl, 0)}`)
          .join("; ")}`
      : "Open positions: none",
    ctx.opportunities?.length
      ? `Top setups: ${ctx.opportunities
          .slice(0, 2)
          .map(o => `${o.strategy} ${o.putStrike ? `P${o.putStrike}` : ""}${o.callStrike ? `/C${o.callStrike}` : ""} DTE${o.dte} prem $${num(o.totalPremium, 0)}`)
          .join("; ")}`
      : "Top setups: none passing the rules right now",
  ];
  return `ข้อมูลสด:\n${lines.join("\n")}`;
}

const GROQ_BASE = (process.env.GROQ_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/$/, "");

const GROQ_MODELS = [
  process.env.GROQ_MODEL,
  "openai/gpt-oss-120b",
  "llama-3.3-70b-versatile",
  "openai/gpt-oss-20b",
  "llama-3.1-8b-instant",
].filter(Boolean);

const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";

/** Trim a long chat into the last N turns, dropping empty/system noise. */
export function trimHistory(messages, maxTurns = 12) {
  if (!Array.isArray(messages)) return [];
  return messages
    .filter(m => m && typeof m.content === "string" && m.content.trim())
    .slice(-maxTurns)
    .map(m => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.content.slice(0, 4000) }));
}

const CHAT_PARAMS = { temperature: 0.85, maxTokens: 400 };

function geminiBody(system, messages) {
  return {
    systemInstruction: { parts: [{ text: system }] },
    contents: messages.map(m => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    })),
    generationConfig: {
      temperature: CHAT_PARAMS.temperature,
      maxOutputTokens: CHAT_PARAMS.maxTokens,
    },
  };
}

async function readSseDeltas(body, onDelta) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let json;
      try {
        json = JSON.parse(payload);
      } catch {
        continue;
      }
      const delta =
        json.choices?.[0]?.delta?.content ??
        json.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") ??
        "";
      if (delta) {
        full += delta;
        onDelta(delta);
      }
    }
  }
  return full;
}

/**
 * Run the provider chain.
 * @returns {{ text: string, model: string, provider: string, streamed: boolean }}
 */
export async function runChat({ messages = [], system = DEFAULT_SYSTEM_PROMPT, stream = false, onDelta = null } = {}) {
  const groqKey = process.env.GROQ_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY;
  const preferGemini = String(process.env.AI_PROVIDER || "").toLowerCase() === "gemini";

  const providers = [];
  if (preferGemini && geminiKey) providers.push("gemini");
  if (groqKey) providers.push("groq");
  if (geminiKey && !providers.includes("gemini")) providers.push("gemini");
  if (providers.length === 0) {
    const err = new Error("ยังไม่ได้ตั้งค่า GROQ_API_KEY (หรือ GEMINI_API_KEY) ใน environment variables");
    err.code = "NO_PROVIDER";
    throw err;
  }

  let lastError = null;
  for (const provider of providers) {
    try {
      if (provider === "groq") {
        const result = await chatGroq({ messages, system, stream, onDelta });
        if (result?.text) return result;
        lastError = new Error("Groq ตอบกลับว่างเปล่า");
        continue;
      }
      const result = await chatGemini({ messages, system, stream, onDelta });
      if (result?.text) return result;
      lastError = new Error("Gemini ตอบกลับว่างเปล่า");
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("ไม่สามารถเรียกผู้ให้บริการ AI ได้");
}

async function chatGroq({ messages, system, stream, onDelta }) {
  const key = process.env.GROQ_API_KEY;
  let models = GROQ_MODELS;
  try {
    const listRes = await fetch(`${GROQ_BASE}/models`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (listRes.ok) {
      const list = await listRes.json();
      const active = new Set((list.data || []).map(m => m.id));
      const known = GROQ_MODELS.filter(m => active.has(m));
      const chatModels = (list.data || [])
        .map(m => m.id)
        .filter(id => !/whisper|guard|embed|tts/i.test(id));
      models = known.length ? known : (chatModels.length ? chatModels : GROQ_MODELS);
    }
  } catch {
    // keep static list
  }

  let lastError = null;
  for (const model of models) {
    const payload = {
      model,
      temperature: CHAT_PARAMS.temperature,
      max_tokens: CHAT_PARAMS.maxTokens,
      messages: [{ role: "system", content: system }, ...messages],
      ...(stream ? { stream: true } : {}),
    };
    let res;
    try {
      res = await fetch(`${GROQ_BASE}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify(payload),
      });
    } catch (error) {
      lastError = error;
      continue;
    }

    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      lastError = new Error(body?.error?.message || `Groq HTTP ${res.status}`);
      if (res.status === 401) throw new Error(`Groq API key ไม่ถูกต้อง (401): ${lastError.message}`);
      continue;
    }

    if (stream && res.body) {
      const text = await readSseDeltas(res.body, onDelta || (() => {}));
      if (text) return { text, model, provider: "groq", streamed: true };
      continue;
    }

    const data = await res.json().catch(() => ({}));
    const text = data.choices?.[0]?.message?.content || "";
    if (text) return { text, model, provider: "groq", streamed: false };
  }
  throw lastError || new Error("Groq ไม่ตอบกลับ");
}

async function chatGemini({ messages, system, stream, onDelta }) {
  const key = process.env.GEMINI_API_KEY;
  const base = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}`;
  const url = stream ? `${base}:streamGenerateContent?alt=sse&key=${key}` : `${base}:generateContent?key=${key}`;

  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(geminiBody(system, messages)),
    });
  } catch (error) {
    throw new Error(`Gemini network error: ${error.message}`);
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const message = body?.error?.message || `Gemini HTTP ${res.status}`;
    if (res.status === 401 || res.status === 403) throw new Error(`Gemini API key ไม่ถูกต้อง: ${message}`);
    throw new Error(message);
  }

  if (stream && res.body) {
    const text = await readSseDeltas(res.body, onDelta || (() => {}));
    if (text) return { text, model: GEMINI_MODEL, provider: "gemini", streamed: true };
  }

  const data = await res.json();
  const text = data.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "";
  return { text, model: GEMINI_MODEL, provider: "gemini", streamed: false };
}
