// lib/kv.js — minimal Redis REST client shared by alert cooldowns and the
// server-side peak-profit tracker.
//
// Works with Vercel KV or Upstash Redis (both expose a REST endpoint):
//   KV_REST_API_URL / KV_REST_API_TOKEN
//   UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN
//
// When no credentials are configured every helper degrades to instance memory,
// which keeps local dev working but is NOT durable across serverless invocations.

const memory = new Map();

function credentials() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url, token } : null;
}

export function kvConfigured() {
  return Boolean(credentials());
}

function memoryGet(key) {
  const entry = memory.get(key);
  if (!entry) return null;
  if (entry.expiresAt && entry.expiresAt <= Date.now()) {
    memory.delete(key);
    return null;
  }
  return entry.value;
}

function memorySet(key, value, ttlSeconds) {
  memory.set(key, {
    value,
    expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : 0,
  });
}

async function command(args) {
  const creds = credentials();
  if (!creds) throw new Error("KV not configured");
  const response = await fetch(creds.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${creds.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  });
  if (!response.ok) throw new Error(`KV HTTP ${response.status}`);
  const payload = await response.json();
  if (payload?.error) throw new Error(String(payload.error));
  return payload?.result;
}

const fullKey = (key) => `btc-desk:${key}`;

export async function kvGetJSON(key) {
  const name = fullKey(key);
  if (!kvConfigured()) {
    const raw = memoryGet(name);
    return raw ? JSON.parse(raw) : null;
  }
  try {
    const raw = await command(["GET", name]);
    if (typeof raw !== "string" || raw.length === 0) return null;
    return JSON.parse(raw);
  } catch (error) {
    console.error("KV read failed; using instance memory:", error.message);
    const raw = memoryGet(name);
    return raw ? JSON.parse(raw) : null;
  }
}

export async function kvSetJSON(key, value, ttlSeconds = 0) {
  const name = fullKey(key);
  const raw = JSON.stringify(value);
  if (!kvConfigured()) {
    memorySet(name, raw, ttlSeconds);
    return false;
  }
  try {
    const args = ttlSeconds
      ? ["SET", name, raw, "EX", ttlSeconds]
      : ["SET", name, raw];
    await command(args);
    return true;
  } catch (error) {
    console.error("KV write failed; using instance memory:", error.message);
    memorySet(name, raw, ttlSeconds);
    return false;
  }
}

/**
 * Atomically claims a key (SET NX EX). Returns true only for the caller that won
 * the claim, which is what keeps Telegram alerts from repeating every run.
 */
export async function kvClaim(key, ttlSeconds = 28_800) {
  const name = fullKey(key);
  if (!kvConfigured()) {
    const expiresAt = Number(memoryGet(`${name}:claim`)) || 0;
    if (expiresAt > Date.now()) return false;
    memorySet(`${name}:claim`, Date.now() + ttlSeconds * 1000, ttlSeconds);
    return true;
  }
  try {
    const result = await command(["SET", name, "1", "EX", ttlSeconds, "NX"]);
    return result === "OK";
  } catch (error) {
    console.error("KV claim failed; using instance memory:", error.message);
    const expiresAt = Number(memoryGet(`${name}:claim`)) || 0;
    if (expiresAt > Date.now()) return false;
    memorySet(`${name}:claim`, Date.now() + ttlSeconds * 1000, ttlSeconds);
    return true;
  }
}
