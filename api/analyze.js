// Vercel Serverless Function — conversational desk assistant.
//
// Providers (first available wins, see lib/aiChat.js):
//   1. Groq  — GROQ_API_KEY   (default: free tier, no training on your data)
//   2. Gemini — GEMINI_API_KEY (optional; better natural Thai, free tier is
//              used by Google to improve its products)
//
// Set AI_PROVIDER=gemini to prefer Gemini when both keys exist.
import { enforceRateLimit } from "../lib/security.js";
import { buildDeskContext, DEFAULT_SYSTEM_PROMPT, runChat, trimHistory } from "../lib/aiChat.js";

export default async function handler(req, res) {
  const allowedOrigin = process.env.ALLOWED_ORIGIN ?? "*";
  res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST" });
  if (!enforceRateLimit(req, res, { key: "analyze", limit: 20, windowMs: 60_000 })) return;

  const { prompt, messages: rawMessages, systemPrompt, context, stream } = req.body || {};

  const history = Array.isArray(rawMessages) && rawMessages.length > 0
    ? trimHistory(rawMessages, 12)
    : (prompt && typeof prompt === "string" ? [{ role: "user", content: prompt.slice(0, 4000) }] : []);

  if (history.length === 0) {
    return res.status(400).json({ error: { message: "Missing 'prompt' or 'messages' in request body" } });
  }

  const baseSystem = (typeof systemPrompt === "string" && systemPrompt.trim()) || DEFAULT_SYSTEM_PROMPT;
  const system = context ? `${baseSystem}\n\n${buildDeskContext(context)}` : baseSystem;

  if (stream) {
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    if (typeof res.flushHeaders === "function") res.flushHeaders();

    try {
      const result = await runChat({
        messages: history,
        system,
        stream: true,
        onDelta: delta => res.write(`data: ${JSON.stringify({ delta })}\n\n`),
      });
      res.write(`data: ${JSON.stringify({ done: true, model: result.model, provider: result.provider })}\n\n`);
      return res.end();
    } catch (error) {
      const message = error?.code === "NO_PROVIDER"
        ? "ยังไม่ได้ตั้งค่า GROQ_API_KEY ใน Vercel Environment Variables"
        : error.message;
      res.write(`data: ${JSON.stringify({ error: message })}\n\n`);
      return res.end();
    }
  }

  try {
    const result = await runChat({ messages: history, system });
    return res.status(200).json({ text: result.text, model: result.model, provider: result.provider });
  } catch (error) {
    const status = error?.code === "NO_PROVIDER" ? 500 : 502;
    return res.status(status).json({ error: { message: error.message } });
  }
}
