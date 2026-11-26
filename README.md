# BTC Options Desk

Dashboard ติดตาม BTC Options positions บน Binance แบบ real-time พร้อม AI แชท (Groq เป็นค่าเริ่มต้น, เลือกใช้ Gemini 2.5 Flash ฟรีได้) และ Telegram alert อัตโนมัติ

## โครงสร้างโปรเจกต์

```
btc-options-desk/
├── api/
│   ├── binance.js          ← Vercel function: proxy Binance API (แก้ CORS + เซ็น request)
│   ├── analyze.js          ← Vercel function: proxy Groq API (ซ่อน API key)
│   └── telegram.js         ← Vercel function: ส่ง alert ไป Telegram Bot
├── src/
│   ├── App.jsx             ← หน้าหลักของแอป
│   ├── main.jsx
│   ├── tokens.js           ← Design tokens (สี, font)
│   ├── utils.js            ← Helper functions
│   ├── components/
│   │   ├── AnalysisPanel.jsx
│   │   ├── MetricCard.jsx
│   │   ├── Pill.jsx
│   │   └── PositionRow.jsx
│   └── services/
│       ├── alerts.js       ← Alert logic + Telegram sender
│       └── binance.js      ← Binance data mapper
├── index.html
├── package.json
├── vercel.json
├── .gitignore
└── .env.example
```

## ทำไมต้องมี backend (api/) ด้วย

1. **CORS**: Binance ไม่อนุญาตให้ browser เรียก API ตรงๆ ต้องมี server กลาง
2. **ความปลอดภัย**: API Key/Secret ของ Binance และ Groq ต้องไม่ถูกส่งไปที่ browser
   ต้องเก็บไว้ใน server-side environment variables เท่านั้น

Vercel Serverless Functions (โฟลเดอร์ `api/`) ทำหน้าที่นี้ — deploy ไปพร้อมกับ frontend ได้เลย ไม่ต้องมี server แยก

## ขั้นตอน Deploy

### 1. เตรียม Binance API Key (Read-Only)

1. ไปที่ [Binance API Management](https://www.binance.com/en/my/settings/api-management)
2. สร้างหรือแก้ไข API Key
3. **การตั้งค่าความปลอดภัย (Permissions):**
   - ✅ เปิดเฉพาะ **"Enable Reading"** เท่านั้น (สำหรับอ่านข้อมูลพอร์ตและสแกนสัญญา)
   - ❌ **ห้ามเปิด "Enable Spot & Margin Trading"**
   - ❌ **ห้ามเปิด "Enable Futures" หรือ "Enable European Options"**
   - ❌ **ห้ามเปิด "Enable Withdrawals"** (เงินในบัญชีปลอดภัย 100%)
4. เปิด IP restriction หากแผน hosting รองรับ Static Egress IP หากจำเป็นต้องใช้ Dynamic IP ให้คงสิทธิ์ API เป็น Read-Only เท่านั้นและหมุนเวียน key เป็นระยะ

### 2. เตรียม Groq API Key (ฟรี)

ไปที่ [console.groq.com/keys](https://console.groq.com/keys)
- Sign up ฟรี (ไม่ต้อง credit card)
- ได้ API key ทันที
- Free tier ใช้ได้ดี rate limit 30 req/นาที
- โมเดลที่ใช้: `llama-3.3-70b-versatile` (เร็ว ฟรี)

### 3. Push โค้ดขึ้น GitHub

```bash
cd btc-options-desk
git init
git add .
git commit -m "Initial commit: BTC Options Desk"
git branch -M main
git remote add origin https://github.com/<your-username>/btc-options-desk.git
git push -u origin main
```

### 4. Deploy บน Vercel

1. ไปที่ [vercel.com/new](https://vercel.com/new)
2. Import repo `btc-options-desk`
3. Framework Preset: **Vite** (Vercel จะ detect ให้อัตโนมัติ)
4. ก่อนกด Deploy ให้ตั้งค่า **Environment Variables**:

   | Key | Value |
   |---|---|
   | `BINANCE_API_KEY` | API key ที่สร้างไว้ (Read-Only) |
   | `BINANCE_API_SECRET` | API secret คู่กัน |
   | `GROQ_API_KEY` | Groq key (ฟรี) |
   | `TELEGRAM_BOT_TOKEN` | Bot token จาก @BotFather |
   | `TELEGRAM_CHAT_ID` | Chat ID ของคุณ |
   | `ALLOWED_ORIGIN` | URL ของ Vercel app เช่น `https://btc-options-desk-xxxx.vercel.app` |
   | `APP_ACCESS_TOKEN` | Token แบบสุ่มยาวสำหรับปลดล็อก private dashboard APIs |
   | `CRON_SECRET` | Secret คนละค่ากับ APP_ACCESS_TOKEN สำหรับ Vercel Cron |
   | `APP_URL` | URL production ที่ใช้ในปุ่ม Telegram |

   แนะนำเพิ่มเติมสำหรับ Cron ที่ไม่ส่งซ้ำข้าม server instance:

   | Key | Value |
   |---|---|
   | `KV_REST_API_URL` | Vercel KV หรือ Upstash Redis REST URL |
   | `KV_REST_API_TOKEN` | Token ของ KV/Redis |
   | `CRON_ALERTS_ENABLED` | `true` หรือ `false` |
   | `CRON_DAILY_BRIEFING_ENABLED` | `true` หรือ `false` |

5. กด **Deploy**

หลัง deploy เสร็จ เปิด URL แล้วกด **ปลดล็อก Dashboard** และกรอก `APP_ACCESS_TOKEN` ค่า token จะอยู่ใน session ของ browser และหายเมื่อปิด session

> ตาราง Cron ทุก 10 นาทีใน `vercel.json` ต้องใช้แผน Vercel ที่รองรับความถี่ดังกล่าว หากใช้ Hobby ให้เปลี่ยนเป็นอย่างน้อยวันละครั้งหรือใช้ scheduler ภายนอกที่ส่ง `Authorization: Bearer <CRON_SECRET>`

### 5. ทดสอบ

- เปิด URL → ควรเห็นสถานะ "LIVE — BINANCE" มุมซ้ายบน (สีเขียว)
- ถ้าขึ้น "CONNECTION ERROR" สีแดง → ตรวจสอบ Environment Variables อีกครั้ง ใน Vercel Dashboard → Settings → Environment Variables แล้ว **Redeploy**

## รันทดสอบ Local (ก่อน deploy)

ต้องใช้ Vercel CLI เพื่อรัน serverless functions ด้วย (ปกติ `vite dev` เพียวๆ จะรันแค่ frontend ไม่มี `/api`):

```bash
npm install -g vercel
npm install
cp .env.example .env.local   # แล้วกรอกค่าจริงใน .env.local
vercel dev
```

จะรันที่ `http://localhost:3000` พร้อมทั้ง frontend และ `/api/*`

## Endpoints ที่มีให้

| Endpoint | Method | คำอธิบาย |
|---|---|---|
| `/api/binance?action=btcPrice` | GET | ราคา BTC ปัจจุบัน (public, ไม่ต้อง auth) |
| `/api/binance?action=optionPositions` | GET | Open options positions ของคุณ |
| `/api/binance?action=optionAccount` | GET | ข้อมูล margin/balance ของ options account |
| `/api/binance?action=optionMarks` | GET | Mark price + Greeks + Real Bid/Ask Liquidity ของทุก contract (public) |
| `/api/binance?action=btcMarketContext` | GET | EMA, 24h change, Realized Vol, Deribit 30D DVOL Index และ VRP |
| `/api/binance?action=optionOrders` | GET | ประวัติ order 50 รายการล่าสุด |
| `/api/telegram` | POST | Webhook สองทางสำหรับ Telegram Bot (รองรับคำสั่ง /status, /scan, /hedge ฯลฯ) |
| `/api/analyze` | POST | ส่ง `{ prompt }` → ได้ AI analysis กลับมา |

Endpoints ที่อ่านบัญชี, เรียก AI และส่ง Telegram ต้องมี `Authorization: Bearer <APP_ACCESS_TOKEN>` ส่วน market data สาธารณะยังเรียกได้โดยไม่ต้องปลดล็อก

## ฟีเจอร์หลักในแอป v4.0 (Risk-First)

- **Real Order Book Liquidity Integration** — ดึง Bid/Ask จริงและ Trade Volume จาก Binance `/eapi/v1/ticker` คำนวณ Spread % ป้องกัน Slippage
- **Deribit DVOL & Volatility Risk Premium (VRP)** — เชื่อมโยงดัชนี Deribit 30-Day DVOL เทียบกับ 30D Realized Volatility เพื่อจับจังหวะ Premium Rich/Cheap อย่างแม่นยำ
- **Defined-Risk First** — Put Credit Spread และ Iron Condor เป็นสินค้าเริ่มต้นของระบบ ส่วน Naked Short Put/Strangle ถูกปิดไว้ (override ได้ใน `strategyConfig`) และลดขนาดเหลือ 50%
- **Exit math ที่ไปรอด** — Take Profit 60% ของ credit (เดิม 35%), TP1 50% ปิดครึ่ง + Breakeven, Hard Stop 1.0× credit (เดิม 1.5–2.0×) และเพดานขาดทุนต่อไม้ 0.75% ของ equity — break-even win rate ลดจาก ~81% เหลือ ~62.5%
- **Premium Richness Gate** — เข้าไม้เฉพาะเมื่อ VRP (DVOL − RV30) ≥ 5 vol points หรือ IV Rank ≥ 35% จาก klines จริงรายวัน (ไม่ใช้ IV history สังเคราะห์ในเบราว์เซอร์อีกแล้ว)
- **Executability Gate** — Bid/Ask spread ทุกขา ≤ 3% และ volume > 0 ก่อนถือว่าเป็นโอกาส
- **Multi-Dimensional Stress Matrix** — จำลองพอร์ตภายใต้ Spot Shock (±5%, ±10%, ±20%) ผูกกับ IV Vol Shock (+25 Vol pts Crash Scenario)
- **Interactive AI Desk Analyst (War Room Chat)** — พูดคุยปรึกษากลยุทธ์กับ AI นักวิเคราะห์ประจำโต๊ะเทรดได้ตลอดเวลา:
  - **บน Web Dashboard:** กดปุ่ม **"🧠 AI COPILOT"** ที่ Header หรือปุ่ม Floating ด้านล่างขวา (หรือกด Hotkey `C`) เพื่อเปิดห้องแชทพร้อม Live Context (AI รู้ราคา BTC, Greeks, DVOL, VRP, Positions สดๆ ไม่ต้องพิมพ์บอก)
  - **บน Telegram Bot:** พิมพ์ `/ai <คำถาม>` หรือพิมพ์คุยภาษาไทยกับบอทในแชทได้โดยตรง AI จะวิเคราะห์และตอบกลับแบบเจาะจงกลยุทธ์ทันที
- **Two-Way Interactive Telegram Webhook** — พิมพ์สั่งบอทใน Telegram ได้โดยตรง:
  - `/ai <คำถาม>` — ปรึกษาคำถามการเทรดและความเสี่ยงกับ AI
  - `/status` — ตรวจสอบสถานะบัญชี Margin & Capacity
  - `/pnl` — สรุปกำไรขาดทุนและ Greeks พอร์ต
  - `/scan` — สแกนโอกาส Short Strangle, Iron Condor, Short Put ล่าสุด
  - `/risk` — รายงานความเสี่ยงและ Alert ที่ต้องระวัง
  - `/hedge` — รายงาน Net Delta และคำแนะนำ Rebalance ด้วย BTCUSDT Futures
  - `/dvol` — รายงานค่า Deribit DVOL และค่า VRP
- **AI Analysis & Audio FX** — วิเคราะห์เชิงลึกด้วย Groq (Llama 3.3) พร้อมเสียงเอฟเฟกต์บรรยากาศ Bloomberg War Room

## การตั้งค่า Telegram Interactive Webhook (Two-Way Bot)

หากต้องการให้บอทโต้ตอบคำสั่ง (`/status`, `/scan`, `/hedge`) ให้ลงทะเบียน Webhook กับ Telegram ดังนี้:

```bash
curl -F "url=https://<your-vercel-domain>.vercel.app/api/telegram" \
  https://api.telegram.org/bot<YOUR_TELEGRAM_BOT_TOKEN>/setWebhook
```

## ข้อจำกัดที่ควรรู้

- แอปนี้เป็น **read-only** สำหรับ Binance Options — ปลอดภัย 100% ต่อเงินในบัญชี การเปิด/ปิดคำสั่งทำผ่าน Binance UI
- Dashboard poll ทุก 15 วินาที **แต่ทำงานเฉพาะตอนเปิดหน้าเว็บ**
- Server cron มีสองทาง: `vercel.json` ยิง **วันละครั้ง (01:00 UTC)** ตามข้อจำกัด Vercel Hobby และ `.github/workflows/cron.yml` ยิง **ทุกชั่วโมง** (ต้องใส่ repo secret `CRON_SECRET` ตัวเดียวกับใน Vercel)
- Trailing TP / Breakeven Stop ทำงานฝั่ง server ได้แล้ว: peak profit ถูกเก็บใน KV (`btc-desk:pos-tracker`) ผ่าน `lib/peakState.js` และ cron ส่ง `trackerMap` + `equity` เข้า `checkAlerts` — แต่ **ต้องตั้ง `KV_REST_API_URL` / `KV_REST_API_TOKEN`** (Vercel KV หรือ Upstash) ไม่อย่างนั้นจะตกไปใช้ memory ของ instance ซึ่งไม่ข้ามรอบ
- ถ้า KV ยังไม่ตั้ง: Trailing TP / Breakeven Stop ยังทำงานในเบราว์เซอร์ (localStorage) แต่ปิดหน้าเว็บแล้วจะเหลือเฉพาะ Hard Stop, TP, DTE Exit และ Delta alerts
- ระบบ **read-only 100%** ไม่มีคำสั่งซื้อขายหรือ Futures อัตโนมัติ — ตัวเลข Hedge/Strike ใช้เพื่อการตัดสินใจเท่านั้น

## ตรวจสอบก่อนส่งขึ้น Production

```bash
npm test
npm run build
```
