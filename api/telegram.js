// api/telegram.js — ส่ง alert ไปยัง Telegram Bot พร้อม Interactive Inline Keyboard
//
// SETUP:
// 1. เปิด Telegram → ค้นหา @BotFather → /newbot → ตั้งชื่อ → รับ BOT_TOKEN
// 2. ส่งข้อความหาบอทที่สร้าง แล้วเปิด:
//    https://api.telegram.org/bot<BOT_TOKEN>/getUpdates
//    ดู "chat":{"id": XXXX} — นั่นคือ CHAT_ID ของคุณ
// 3. ใส่ใน Vercel Environment Variables:
//    TELEGRAM_BOT_TOKEN = 123456:ABC-your-token
//    TELEGRAM_CHAT_ID   = 123456789
//    APP_URL            = https://your-desk-url.vercel.app (Optional)

import { enforceRateLimit } from "../lib/security.js";
import { fetchBinanceSnapshot } from "../lib/binancePrivate.js";
import { calculateDeltaHedge } from "../src/services/sizing.js";
import { evaluateExit } from "../src/services/exitEngine.js";

const fmtUsd = (value, digits = 0) => {
  const n = Number(value) || 0;
  return `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
};

export default async function handler(req, res) {
  const allowedOrigin = process.env.ALLOWED_ORIGIN ?? "*";
  res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST" });
  if (!enforceRateLimit(req, res, { key: "telegram", limit: 12, windowMs: 60_000 })) return;

  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = String(process.env.TELEGRAM_CHAT_ID || "");

  if (!botToken || !chatId) {
    return res.status(500).json({ error: "Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID" });
  }

  const appUrl = process.env.APP_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "https://btc-options-desk.vercel.app");
  const binanceUrl = "https://www.binance.com/en/options";

  // ─── 1. Handle Incoming Telegram Interactive Webhook ────────────────────────
  if (req.body?.message?.text) {
    const incomingChatId = String(req.body.message.chat?.id || "");
    if (incomingChatId !== chatId) {
      // Ignore unauthorized chats silently
      return res.status(200).json({ ok: true, ignored: "unauthorized" });
    }

    const rawText = (req.body.message.text || "").trim();
    const cmd = rawText.split(" ")[0].toLowerCase().replace(/@.+$/, "");

    let replyText = "";
    const replyButtons = [
      [
        { text: "📊 เปิด Options Desk", url: appUrl },
        { text: "⚡ Binance Options", url: binanceUrl },
      ],
    ];

    if (cmd === "/start" || cmd === "/help") {
      replyText = `⚡ *BTC Options Desk Interactive Bot*
━━━━━━━━━━━━━━━━━━━━━
บอทพร้อมรับคำสั่งตรวจสอบพอร์ตและสนทนากับ AI นักวิเคราะห์ตลอด 24/7

คำสั่งที่สามารถใช้งานได้:
• \`/ai <คำถาม>\` หรือพิมพ์ถามภาษาไทยได้โดยตรง — สนทนากับ AI นักวิเคราะห์
• \`/status\` หรือ \`/pnl\` — สรุปราคา BTC, จำนวนสัญญา, PnL และ Margin
• \`/scan\` — สแกนหาออปชันที่น่าสนใจ (Strangle / Iron Condor)
• \`/risk\` หรือ \`/hedge\` — เช็กความเสี่ยงพอร์ตและคำแนะนำ Delta Hedge
• \`/dvol\` — เช็กดัชนี Deribit DVOL และ Variance Risk Premium (VRP)
• \`/help\` — แสดงคำแนะนำการใช้งาน
━━━━━━━━━━━━━━━━━━━━━
_พิมพ์คำถามหรือคำสั่งที่ต้องการคุยกับ AI ได้ทันทีครับ_`;
    } else if (cmd === "/status" || cmd === "/pnl") {
      try {
        const [spotRes, snapshot] = await Promise.all([
          fetch("https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT"),
          fetchBinanceSnapshot(),
        ]);
        const spotData = await spotRes.json();
        const btcPrice = parseFloat(spotData.price);

        if (!snapshot.available) {
          replyText = `📊 *PORTFOLIO STATUS SUMMARY*
━━━━━━━━━━━━━━━━━━━━━
₿ *BTC Spot:* ${fmtUsd(btcPrice)}
⚠️ *Binance:* ยังไม่เชื่อมต่อ
${snapshot.reason}

🔗 *Desk URL:* [คลิกเปิด Dashboard](${appUrl})`;
        } else {
          const { positions, account } = snapshot;
          const totalPnl = positions.reduce((s, p) => s + (Number(p.pnl) || 0), 0);
          const totalTheta = positions.reduce((s, p) => s + (Math.abs(Number(p.theta) || 0) * (Number(p.size) || 0)), 0);
          const minDte = positions.length ? Math.min(...positions.map(p => Number(p.dte) || 0)) : 0;
          const rows = positions.slice(0, 8).map(p => {
            const exit = evaluateExit(p, { btcPrice });
            return `• \`${p.type}\` $${Number(p.strike).toLocaleString()} (${p.dte}d) — ${Number(p.pnl) >= 0 ? "+" : ""}${fmtUsd(p.pnl, 2)} (${exit.profitPct >= 0 ? "+" : ""}${exit.profitPct.toFixed(1)}%)\n  ${exit.label}`;
          }).join("\n");

          replyText = `📊 *PORTFOLIO STATUS SUMMARY*
━━━━━━━━━━━━━━━━━━━━━
₿ *BTC Spot:* ${fmtUsd(btcPrice)}
💼 *Equity:* ${fmtUsd(account?.equity)} · *Available:* ${fmtUsd(account?.availableBalance)}
📉 *Margin Used:* ${fmtUsd(account?.marginUsed)} (${account?.marginPct ?? 0}%)
💰 *Unrealized P&L:* ${totalPnl >= 0 ? "+" : ""}${fmtUsd(totalPnl, 2)}
🌅 *Theta Income:* +${fmtUsd(totalTheta, 2)} / day
⏳ *Positions:* ${positions.length} · *Min DTE:* ${minDte}d

${rows || "_ไม่มีสถานะเปิดอยู่_"}

🔗 *Desk URL:* [คลิกเปิด Dashboard](${appUrl})`;
        }
      } catch (e) {
        replyText = `⚠️ เกิดข้อผิดพลาดในการดึงข้อมูลพอร์ต: ${e.message}`;
      }
    } else if (cmd === "/risk" || cmd === "/hedge") {
      try {
        const [spotRes, snapshot] = await Promise.all([
          fetch("https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT"),
          fetchBinanceSnapshot(),
        ]);
        const spotData = await spotRes.json();
        const btcPrice = parseFloat(spotData.price);

        if (!snapshot.available) {
          replyText = `🛡️ *RISK & DELTA HEDGING MONITOR*
━━━━━━━━━━━━━━━━━━━━━
₿ *BTC Spot:* ${fmtUsd(btcPrice)}
⚠️ *Binance:* ยังไม่เชื่อมต่อ
${snapshot.reason}

💡 ตั้งค่า API key ใน Vercel เพื่อให้บอทอ่าน Net Delta และ Stop Mark จริงได้`;
        } else {
          const { positions, account } = snapshot;
          const hedge = calculateDeltaHedge(positions, btcPrice);
          const critical = [];
          for (const p of positions) {
            const exit = evaluateExit(p, { btcPrice });
            if (["HARD_STOP", "DTE_EXIT", "STRIKE_BREACH", "ROLL_PENDING", "DELTA_EXIT", "DEFENSIVE"].includes(exit.state)) {
              critical.push(`• \`${p.type}\` $${Number(p.strike).toLocaleString()} (${p.dte}d)\n  ${exit.label}\n  🛑 Stop ${exit.stopMarkPerUnit != null ? fmtUsd(exit.stopMarkPerUnit, 1) : "-"} · 🎯 TP1 ${exit.tp1MarkPerUnit != null ? fmtUsd(exit.tp1MarkPerUnit, 1) : "-"} · 🏁 TP2 ${exit.tp2MarkPerUnit != null ? fmtUsd(exit.tp2MarkPerUnit, 1) : "-"}`);
            }
          }

          replyText = `🛡️ *RISK & DELTA HEDGING MONITOR*
━━━━━━━━━━━━━━━━━━━━━
₿ *BTC Spot:* ${fmtUsd(btcPrice)}
📐 *Net Delta:* \`${hedge.netDelta}\` (${hedge.urgency})
🧭 *Hedge:* ${["NEUTRAL", "NONE"].includes(hedge.hedgeAction) ? "ไม่ต้อง Hedge" : `${hedge.hedgeAction} ${hedge.hedgeQtyBtc} BTC Perp (${fmtUsd(hedge.hedgeNotionalUsd)})`}
📉 *Margin:* ${account?.marginPct ?? 0}% ของ Equity (${fmtUsd(account?.marginUsed)} / ${fmtUsd(account?.equity)})

${critical.length ? `🚨 *ต้องจัดการ:*\n${critical.join("\n")}` : "✅ ทุกสถานะอยู่ในกรอบ Stop / TP ตามแผน"}`;
        }
      } catch (e) {
        replyText = `⚠️ เกิดข้อผิดพลาด: ${e.message}`;
      }
    } else if (cmd === "/dvol") {
      try {
        const endTs = Date.now();
        const startTs = endTs - 86400000;
        const dvolRes = await fetch(`https://www.deribit.com/api/v2/public/get_volatility_index_data?currency=BTC&start_timestamp=${startTs}&end_timestamp=${endTs}&resolution=3600`);
        const dvolJson = await dvolRes.json();
        const candle = dvolJson.result?.data?.slice(-1)[0];
        const dvolVal = candle ? Number(candle[4]) : null;

        replyText = `📈 *DERIBIT DVOL & VOLATILITY BENCHMARK*
━━━━━━━━━━━━━━━━━━━━━
📊 *Deribit DVOL (30-day IV):* ${dvolVal ? dvolVal.toFixed(1) + "%" : "N/A"}
💡 *Variance Risk Premium (VRP):*
เมื่อ IV อยู่ในระดับสูงกว่า Realized Volatility จะเป็นโอกาสที่ดีในการขาย Option เพื่อเก็บค่าพรีเมียม (Theta Harvesting)`;
      } catch (e) {
        replyText = `⚠️ ไม่สามารถดึง Deribit DVOL ได้ในขณะนี้: ${e.message}`;
      }
    } else if (cmd === "/scan") {
      replyText = `🔍 *SCANNER OPPORTUNITIES*
━━━━━━━━━━━━━━━━━━━━━
ระบบคัดกรองสัญญาตามเงื่อนไข:
• DTE 10–16 วัน (Fast Theta Decay)
• Delta ~0.20 (Balanced Zone)
• สภาพคล่อง Bid/Ask Spread < 5%

✨ แนะนำเปิดแอปผ่าน Dashboard เพื่อดูตาราง Strangle และ Iron Condor ฉบับเต็มพร้อมกราฟ Payoff หรือพิมพ์คุยกับ AI ได้เลย`;
    } else {
      // ─── Free-Form AI Options Desk Analyst Chat ──────────────────────────
      const userQuery = rawText.startsWith("/ai") || rawText.startsWith("/ask")
        ? rawText.replace(/^\/(ai|ask)\s*/i, "").trim()
        : rawText;

      const groqKey = process.env.GROQ_API_KEY;
      if (groqKey && userQuery.length > 0) {
        try {
          const [spotRes, dvolRes] = await Promise.allSettled([
            fetch("https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT").then(r => r.json()),
            fetch("https://www.deribit.com/api/v2/public/get_volatility_index_data?currency=BTC&resolution=3600").then(r => r.json()),
          ]);

          const currentBtc = spotRes.status === "fulfilled" ? parseFloat(spotRes.value?.price) : null;
          let dvolVal = null;
          if (dvolRes.status === "fulfilled" && dvolRes.value?.result?.data?.length) {
            const lastCandle = dvolRes.value.result.data.slice(-1)[0];
            dvolVal = lastCandle ? Number(lastCandle[4]) : null;
          }

          const systemPrompt = `You are the Lead Institutional BTC Options Desk Analyst for a systematic trading team.
Desk Trading Rules v3.1:
- Primary strategies: Short Strangle (30-45 DTE, Delta 0.15-0.20), Iron Condor (defined-risk), Short Put (Delta 0.15-0.25).
- Profit Target: TP1 at 25% (close half, move stop to breakeven), TP2 at 35% of initial premium, or Quick TP 30% within the first 4 days.
- Stop-Loss: Strategy stop 1.5x credit for Short Put/Call, 2x credit for Strangle, 1x credit or 50% of max risk for Iron Condor. Tighten to 1.5x when DTE <= 5. Delta defensive levels: warning 0.38, defensive 0.52, action 0.65.
- Time Exit: Close position when DTE <= 2 days to avoid pin risk.
- Portfolio Capacity: 35% margin limit ceiling.
- Live Market Context: BTC Spot Price = ${currentBtc ? `$${currentBtc.toLocaleString()}` : "N/A"}, Deribit 30D DVOL = ${dvolVal ? `${dvolVal.toFixed(1)}%` : "N/A"}.

Answer the user's trading or risk inquiry directly, clearly, concisely, and practically in Thai. Use structured bullet points where helpful. Keep response within 180 words so it is easy to read on mobile Telegram.`;

          const groqRes = await fetch("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Authorization": `Bearer ${groqKey}`,
            },
            body: JSON.stringify({
              model: process.env.GROQ_MODEL || "llama-3.3-70b-versatile",
              messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: userQuery },
              ],
              max_tokens: 650,
              temperature: 0.65,
            }),
          });

          if (groqRes.ok) {
            const groqJson = await groqRes.json();
            const aiText = groqJson.choices?.[0]?.message?.content || "";
            replyText = `🧠 *AI OPTIONS DESK ANALYST*\n━━━━━━━━━━━━━━━━━━━━━\n${aiText}`;
          } else {
            replyText = `❓ ไม่รู้จักคำสั่ง \`${rawText}\` กรุณาพิมพ์ \`/help\` เพื่อดูคำสั่งทั้งหมด หรือพิมพ์ \`/ai <คำถาม>\` เพื่อคุยกับ AI`;
          }
        } catch (err) {
          replyText = `⚠️ AI Analyst ขัดข้องชั่วคราว: ${err.message}`;
        }
      } else {
        replyText = `❓ ไม่รู้จักคำสั่ง \`${rawText}\` กรุณาพิมพ์ \`/help\` เพื่อดูคำสั่งทั้งหมด หรือพิมพ์ \`/ai <คำถาม>\` เพื่อคุยกับ AI`;
      }
    }

    try {
      await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: replyText,
          parse_mode: "Markdown",
          disable_web_page_preview: true,
          reply_markup: { inline_keyboard: replyButtons },
        }),
      });
      return res.status(200).json({ ok: true });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // ─── 2. Handle Outgoing Alerts (Push Notifications) ──────────────────────────
  const { type, data } = req.body || {};
  let message = "";
  let buttons = [
    [
      { text: "📊 เปิด Options Desk", url: appUrl },
      { text: "⚡ เทรดบน Binance", url: binanceUrl },
    ],
  ];

  if (type === "test") {
    message = `⚡ *BTC OPTIONS DESK — Test Alert*
    
✅ ระบบเชื่อมต่อกับ Telegram Bot สำเร็จแล้วครับ!
🔔 การแจ้งเตือนความเสี่ยง (Defense / TP), สัญญาณ Entry และสรุปพอร์ตประจำวันพร้อมทำงาน 24/7`;
  }

  // ─── Daily Portfolio Briefing Digest ─────────────────────────────────────────
  else if (type === "daily_briefing") {
    const d = data || {};
    const pnlSign = (d.totalPnl || 0) >= 0 ? "+" : "";
    const pnlEmoji = (d.totalPnl || 0) >= 0 ? "🟢" : "🔴";
    const deltaPosture = Math.abs(d.netDelta || 0) <= 0.2
      ? "⚖️ Delta Neutral (ปลอดภัย)"
      : (d.netDelta > 0 ? "🐂 Bullish Skewed" : "🐻 Bearish Skewed");

    message = `📊 *DAILY PORTFOLIO BRIEFING — BTC Options Desk*
━━━━━━━━━━━━━━━━━━━━━
₿ *BTC Spot:* $${Number(d.btcPrice || 0).toLocaleString()} (${d.change24h >= 0 ? "+" : ""}${d.change24h}%)
📈 *Chain Avg IV:* ${d.marketIv ?? "N/A"}% | *Port Delta:* \`${d.netDelta || 0}\` (${deltaPosture})

💼 *Portfolio Health:*
  • สัญญาเปิดอยู่: *${d.positionCount || 0} Positions*
  • รวม P&L: ${pnlEmoji} *${pnlSign}$${Number(d.totalPnl || 0).toLocaleString()} USD*
  • Theta Income: *+$${Number(d.totalTheta || 0).toLocaleString()} / วัน*
  • DTE ต่ำสุด: *${d.minDte || 0} วัน* ${d.minDte && d.minDte <= 2 ? "⚠️ (ใกล้หมดอายุ!)" : ""}
  • Margin Ratio: *${d.marginRatio ? (d.marginRatio * 100).toFixed(1) + "%" : "Safe"}*

${d.criticalCount > 0 ? `🚨 *ต้องตรวจสอบ:* มี ${d.criticalCount} สัญญาที่ใกล้กรอบ Action Level!` : "✨ *สถานะพอร์ต:* ทุกสัญญายังอยู่ในกรอบความปลอดภัยตามแผน"}
━━━━━━━━━━━━━━━━━━━━━
_ระบบสรุปข้อมูลอัตโนมัติประจำวัน_`;
  }

  // ─── Position Defense & Risk Alert ───────────────────────────────────────────
  else if (type === "warning") {
    const d = data || {};
    const isPartialTp = d.alertLevel === "TAKE_PROFIT_PARTIAL";
    const isTP = !isPartialTp && (d.alertLevel === "TAKE_PROFIT" || d.warningReason?.includes("TAKE PROFIT"));
    const isStopLoss = d.alertLevel === "CRITICAL" && d.warningReason?.includes("STOP");
    const isDteExit = d.warningReason?.includes("DTE EXIT");
    const isCritical = d.alertLevel === "CRITICAL";
    const emoji = isPartialTp || isTP ? "🎯" : isDteExit ? "⏰" : (isStopLoss || isCritical) ? "🚨" : "⚠️";
    const headerTitle = isPartialTp ? "TAKE PARTIAL PROFIT" : isTP ? "TAKE PROFIT TARGET" : isDteExit ? "DTE EXPIRY EXIT" : (isStopLoss || isCritical) ? "CRITICAL RISK DEFENSE" : "DEFENSIVE REVIEW";
    const pnlLabel = Number(d.pnl) >= 0 ? "Profit" : "Loss";
    const exitLevels = [
      d.entryMark != null ? `📍 *Entry Mark:* $${Number(d.entryMark).toFixed(1)}` : null,
      d.stopMark != null ? `🛑 *Stop Mark:* $${Number(d.stopMark).toFixed(1)}` : null,
      d.tp1Mark != null ? `🎯 *TP1:* $${Number(d.tp1Mark).toFixed(1)}${d.tp1Pct != null ? ` (${d.tp1Pct}%)` : ""}` : null,
      d.tp2Mark != null ? `🏁 *TP2:* $${Number(d.tp2Mark).toFixed(1)}${d.tp2Pct != null ? ` (${d.tp2Pct}%)` : ""}` : null,
    ].filter(Boolean).join("\n");

    message = `${emoji} *${headerTitle} — ${d.posType || "OPTION"}*
━━━━━━━━━━━━━━━━━━━━━
📍 *Contract:* \`${d.posId || d.strike}\`
📐 *Current Delta:* \`${d.delta}\` ${Math.abs(d.delta || 0) >= 0.4 ? "🔴" : "🟡"}
💰 *Current P&L:* ${Number(d.pnl) >= 0 ? "+" : ""}$${d.pnl} (${d.pctProfit}% ${pnlLabel})
${exitLevels ? `\n${exitLevels}\n` : ""}
⚠️ *Status:*
${d.warningReason}

💡 *Tactical Action:*
${d.tacticalAction || (isTP ? "ปิดทำกำไรตามเป้าหมายของระบบเพื่อเคลียร์ Margin" : "ตรวจสอบกราฟและพิจารณา Roll หรือปิดสัญญาตามวินัย")}
━━━━━━━━━━━━━━━━━━━━━
⚡ _กดปุ่มด้านล่างเพื่อเปิดระบบหรือจัดการบน Binance ได้ทันที_`;
  }

  // ─── Entry Signals (Short Put, Skewed Strangle, Strangle) ───────────────────
  else if (type === "short_put_signal" || (type === "signal" && data?.strategy === "SHORT_PUT")) {
    const d = data || {};
    const markPrice = d.putMark || d.markPrice || d.totalPremium;

    message = `🟢 *ENTRY SIGNAL — BTC Bullish Short Put* ⭐
━━━━━━━━━━━━━━━━━━━━━
📅 *Expiry:* ${d.expiry} (${d.dte} วัน)
₿ *BTC Spot:* $${Number(d.btcPrice).toLocaleString()} | Chain Avg IV: ${d.marketIv ?? d.avgIV ?? "N/A"}%

📍 *Short Put Contract:*
  • Strike: *$${Number(d.putStrike || d.strike).toLocaleString()}*
  • Delta: \`${d.putDelta || d.delta}\` | IV: ${d.putIV || d.iv}%
  • Mark Price: $${markPrice}
  • Buffer ระยะปลอดภัย: *${d.putDistancePct}%* จากราคาปัจจุบัน

💰 *Yield Metrics:*
  • Premium รับ: *~$${d.totalPremium} USD* / 1 BTC
  • Theta Decay: *+$${d.totalTheta}/วัน*
  • Breakeven Price: *$${Number(d.breakevenLow).toLocaleString()}*

💡 *เหตุผล:* ตลาด Bullish + Chain IV ${d.marketIv ?? "N/A"}% ขาย Put โดยไม่มี Upside Call Risk (ยังมี Downside/Tail Risk)
━━━━━━━━━━━━━━━━━━━━━
⚡ _เปิดแอป Binance เพื่อพิจารณาเข้าตามวินัยครับ_`;
  }

  else if (type === "skewed_strangle_signal" || (type === "signal" && data?.strategy === "SKEWED_STRANGLE")) {
    const d = data || {};
    message = `⚡ *ENTRY SIGNAL — BTC Skewed Strangle (Bullish)*
━━━━━━━━━━━━━━━━━━━━━
📅 *Expiry:* ${d.expiry} (${d.dte} วัน)
₿ *BTC Spot:* $${Number(d.btcPrice).toLocaleString()} | Chain Avg IV: ${d.marketIv ?? d.avgIV ?? "N/A"}%

📍 *Short Put:*
  • Strike: *$${Number(d.putStrike).toLocaleString()}* | Delta: \`${d.putDelta}\`

📍 *Wide Short Call (OTM กว้างพิเศษ):*
  • Strike: *$${Number(d.callStrike).toLocaleString()}* (Buffer +${d.callDistancePct}%) | Delta: \`+${d.callDelta}\`

💰 *Yield Metrics:*
  • รวม Premium รับ: *~$${d.totalPremium} USD* / 1 BTC
  • Theta Decay: *+$${d.totalTheta}/วัน*
  • Safe Zone: *$${Number(d.breakevenLow).toLocaleString()} — $${Number(d.breakevenHigh).toLocaleString()}*

💡 *เหตุผล:* กลยุทธ์เอียงข้าง Bullish ขยายขอบเขต Short Call กว้างพิเศษเพื่อรับเทรนด์
━━━━━━━━━━━━━━━━━━━━━
⚡ _เปิดแอป Binance เพื่อพิจารณาเข้าตามวินัยครับ_`;
  }

  else if (type === "strangle_signal" || (type === "signal" && data?.strategy === "STRANGLE")) {
    const d = data || {};
    message = `🟢 *ENTRY SIGNAL — BTC Short Strangle*
━━━━━━━━━━━━━━━━━━━━━
📅 *Expiry:* ${d.expiry} (${d.dte} วัน)
₿ *BTC Spot:* $${Number(d.btcPrice).toLocaleString()} | Chain Avg IV: ${d.marketIv ?? d.avgIV ?? "N/A"}%

📍 *Short Put:* Strike *$${Number(d.putStrike).toLocaleString()}* (Delta \`${d.putDelta}\`)
📍 *Short Call:* Strike *$${Number(d.callStrike).toLocaleString()}* (Delta \`+${d.callDelta}\`)

💰 *Yield Metrics:*
  • รวม Premium รับ: *~$${d.totalPremium} USD* / 1 BTC
  • Theta Decay: *+$${d.totalTheta}/วัน*
  • Safe Zone: *$${Number(d.breakevenLow).toLocaleString()} — $${Number(d.breakevenHigh).toLocaleString()}*

💡 *เหตุผล:* เข้าเกณฑ์ Delta Neutral และ DTE Preferred (14–28 วัน)
━━━━━━━━━━━━━━━━━━━━━
⚡ _เปิดแอป Binance เพื่อพิจารณาเข้าตามวินัยครับ_`;
  }

  else if (type === "iron_condor_signal" || (type === "signal" && data?.strategy === "IRON_CONDOR")) {
    const d = data || {};
    message = `🦅 *ENTRY SIGNAL — Defined-Risk Iron Condor*
━━━━━━━━━━━━━━━━━━━━━
📅 *Expiry:* ${d.expiry} (${d.dte} วัน)
₿ *BTC Spot:* $${Number(d.btcPrice).toLocaleString()}

📍 *4 Legs (Capped Wing Protection):*
  • 🟢 *Short Put:* Strike *$${Number(d.putStrike).toLocaleString()}* (Delta \`${d.putDelta}\`)
  • 🛡️ *Long Put (Wing):* Strike *$${Number(d.longPutStrike).toLocaleString()}* (Delta \`${d.longPutDelta}\`)
  • 🟢 *Short Call:* Strike *$${Number(d.callStrike).toLocaleString()}* (Delta \`+${d.callDelta}\`)
  • 🛡️ *Long Call (Wing):* Strike *$${Number(d.longCallStrike).toLocaleString()}* (Delta \`+${d.longCallDelta}\`)

💰 *Defined-Risk Metrics:*
  • Net Credit รับ: *~$${d.totalPremium} USD* / 1 BTC
  • Max Risk: *$${d.maxRisk} USD* (ปีกดัก Tail Risk 100%)
  • Return on Risk: *${d.returnOnRiskPct || d.returnOnMarginPct}%*
  • Theta Gain: *+$${d.totalTheta}/วัน*
  • Safe Zone: *$${Number(d.breakevenLow).toLocaleString()} — $${Number(d.breakevenHigh).toLocaleString()}*

💡 *เหตุผล:* สัญญาปีกนอกช่วยจำกัดความเสี่ยง Drawdown และประหยัด Margin บน Binance
━━━━━━━━━━━━━━━━━━━━━
⚡ _เปิดแอป Binance เพื่อพิจารณาเข้าตามวินัยครับ_`;
  }

  if (!message) return res.status(400).json({ error: "Unknown alert type" });

  try {
    const payload = {
      chat_id: chatId,
      text: message,
      parse_mode: "Markdown",
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: buttons,
      },
    };

    let r = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    let result = await r.json();

    // Fallback: if markdown parsing fails, retry with clean plain text
    if (!result.ok && payload.parse_mode) {
      delete payload.parse_mode;
      r = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      result = await r.json();
    }

    if (!result.ok) throw new Error(result.description);
    return res.status(200).json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
