// lib/alertState.js — persistent alert cooldowns.
//
// Backed by Vercel KV / Upstash Redis when credentials exist, otherwise by
// instance memory (local dev only). Shared implementation lives in lib/kv.js so
// the peak-profit tracker uses the same connection.

import { kvClaim } from "./kv.js";

/**
 * Atomically claims an alert key. Returns true only for the invocation that won,
 * which prevents the same Telegram alert from firing on every cron run.
 */
export async function claimAlert(key, ttlSeconds = 28_800) {
  return kvClaim(key, ttlSeconds);
}
