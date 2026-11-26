import { T } from "./tokens.js";
import { evaluateExit } from "./services/exitEngine.js";

// ─── Formatters ───────────────────────────────────────────────────────────────
export const fmt = (n, dec = 2) => {
  if (n == null || isNaN(n)) return "-";
  const num = Number(n);
  return num.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec });
};

export const fmtUSD = (n, dec = null) => {
  if (n == null || isNaN(n)) return "$-";
  const num = Number(n);
  // Auto-detect decimals: >= 1000 with no cents -> 0 decimals, else 2 decimals for precision
  const d = dec !== null ? dec : (Math.abs(num) >= 1000 && num % 1 === 0 ? 0 : 2);
  const formatted = fmt(Math.abs(num), d);
  return num < 0 ? `-$${formatted}` : `$${formatted}`;
};

// ─── Color helpers ────────────────────────────────────────────────────────────
export const pnlColor = (v) => (v > 0 ? T.green : v < 0 ? T.red : T.textSecondary);
export const deltaColor = (d) => {
  const a = Math.abs(d);
  if (a >= 0.52) return T.red;
  if (a >= 0.38) return T.amber;
  return T.green;
};
export const statusColor = (s) => ({ healthy: T.green, warning: T.amber, danger: T.red, defensive: T.red }[s] ?? T.textSecondary);

// ─── Position health classifier v3.1 ──────────────────────────────────────────
// Delegates to the exit engine so the row colour, alert severity and
// TP/SL levels can never drift apart.
export function classify(pos) {
  const exit = evaluateExit(pos);
  if (exit.level === "danger") return "danger";
  if (exit.level === "warning") return "warning";
  return "healthy";
}

// ─── Safe HTML escape ─────────────────────────────────────────────────────────
// Prevents XSS by escaping raw text before we inject our own safe HTML tags.
export function escapeHtml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// ─── Chat renderer ───────────────────────────────────────────────────────────
// Chat answers are plain conversation: keep the line breaks and bold, but do
// not turn words into badge/pill HTML (that made every reply look templated).
export function renderChatHtml(rawText) {
  if (!rawText) return "";
  return escapeHtml(rawText)
    .replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>")
    .replace(/`([^`]+)`/g, "<code style=\"background:" + T.bg3 + ";padding:1px 5px;border-radius:4px;font-size:12px\">$1</code>")
    .replace(/\n/g, "<br/>");
}

// ─── Markdown-lite renderer (safe subset only) ───────────────────────────────
// Used in AnalysisPanel to render AI text without XSS risk.
// Only injects HTML for patterns WE define — not from raw AI output.
export function renderAnalysisHtml(rawText) {
  if (!rawText) return "";
  const escaped = escapeHtml(rawText);

  return escaped
    // Headers ### Title
    .replace(/^### (.*?)$/gm, `<div style="color:${T.green};font-family:${T.font};font-size:13px;font-weight:800;margin:10px 0 4px;letter-spacing:1px">$1</div>`)
    .replace(/^## (.*?)$/gm, `<div style="color:${T.textPrimary};font-family:${T.font};font-size:14px;font-weight:900;margin:12px 0 6px;letter-spacing:1px">$1</div>`)
    // **bold** → styled strong
    .replace(/\*\*(.*?)\*\*/g, `<strong style="color:${T.green};font-family:${T.font};letter-spacing:0.5px">$1</strong>`)
    // `code` → styled inline code
    .replace(/`([^`]+)`/g, `<code style="background:${T.bg3};color:${T.blue};padding:1px 5px;border-radius:4px;font-family:${T.font};font-size:12px">$1</code>`)
    // Action keywords
    .replace(/(HOLD|CLOSE NOW|ROLL OUT|ADJUST|OPEN SHORT PUT|OPEN STRANGLE|OPEN IRON CONDOR)/g, (m) => {
      const c = m === "HOLD" || m.includes("OPEN") ? T.green : m === "CLOSE NOW" ? T.red : T.amber;
      return `<span style="background:${c}22;color:${c};border:1px solid ${c}44;border-radius:4px;padding:2px 8px;font-family:${T.font};font-weight:700;font-size:11px;letter-spacing:1px">${m}</span>`;
    })
    // Status keywords
    .replace(/(HEALTHY|WARNING|DANGER|NEUTRAL|CAUTION|HEDGE_REQUIRED)/g, (m) => {
      const c = m === "HEALTHY" || m === "NEUTRAL" ? T.green : m === "WARNING" || m === "CAUTION" ? T.amber : T.red;
      return `<span style="background:${c}22;color:${c};border:1px solid ${c}44;border-radius:4px;padding:2px 8px;font-family:${T.font};font-weight:700;font-size:11px;letter-spacing:1px">${m}</span>`;
    });
}
