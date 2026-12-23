/**
 * lib/turnstileGuard.js — Cloudflare Turnstile "one-time lifetime human check"
 * ====================================================================
 * Wired in ONE place (lib/vpsBridge.js -> withVpsFallback), right before the
 * real handler runs, so no existing endpoint needs to be edited.
 *
 * Rule (only active when BOTH a Turnstile site key and secret are configured
 * in the env of the server that executes the handler):
 *   - A player (request carrying a valid Telegram init-data header) whose user
 *     doc does not have turnstileVerified === true may ONLY call:
 *         GET  /api/user                         (to receive the site key)
 *         POST /api/user {action:"verify_turnstile"}
 *     Everything else answers 403 {code:"TURNSTILE_REQUIRED"}.
 *   - Once verified, the flag is stored in MongoDB forever (lifetime check).
 *   - Requests WITHOUT player init-data (Telegram bot webhook, ad-network S2S
 *     callbacks, admin panel with its own password/token, health) are not
 *     player sessions and are never touched here.
 *   - Admin Telegram IDs (ADMIN_TELEGRAM_ID) are never locked out.
 *   - Internal errors fail OPEN (the guard must never take the app down).
 * ====================================================================
 */
"use strict";

const SITE_KEY_NAMES = [
  "TURNSTILE_SITE_KEY", "TURNSTILE_SITEKEY", "CF_TURNSTILE_SITE_KEY",
  "CLOUDFLARE_TURNSTILE_SITE_KEY", "CF_SITE_KEY", "CLOUDFLARE_SITE_KEY",
  "NEXT_PUBLIC_TURNSTILE_SITE_KEY"
];
const SECRET_NAMES = [
  "TURNSTILE_SECRET_KEY", "TURNSTILE_SECRET", "CF_TURNSTILE_SECRET_KEY",
  "CLOUDFLARE_TURNSTILE_SECRET_KEY", "CF_SECRET_KEY", "CLOUDFLARE_SECRET_KEY"
];

function firstEnv(names) {
  for (const n of names) {
    const v = String(process.env[n] || "").trim().replace(/^["']|["']$/g, "");
    if (v) return v;
  }
  return "";
}

function getTurnstileKeys() {
  return { siteKey: firstEnv(SITE_KEY_NAMES), secret: firstEnv(SECRET_NAMES) };
}

// The check is hidden/off unless TURNSTILE_ENABLED=true is set in .env (keys and code stay in place).
function turnstileSwitchOn() {
  return String(process.env.TURNSTILE_ENABLED || "").trim().toLowerCase() === "true";
}

function isTurnstileEnabled() {
  const k = getTurnstileKeys();
  return turnstileSwitchOn() && Boolean(k.siteKey && k.secret);
}

function turnstileStatus() {
  const k = getTurnstileKeys();
  return { siteKeySet: Boolean(k.siteKey), secretSet: Boolean(k.secret), enforced: turnstileSwitchOn() && Boolean(k.siteKey && k.secret), switchOn: turnstileSwitchOn() };
}

// ---- verified-user cache (positive results only; flag is lifetime) ----
const verifiedCache = new Map(); // telegramId -> expiresAt
const VERIFIED_TTL_MS = 6 * 60 * 60 * 1000;
const VERIFIED_MAX = 200000;

function markVerified(uid) {
  if (verifiedCache.size >= VERIFIED_MAX) verifiedCache.clear();
  verifiedCache.set(String(uid), Date.now() + VERIFIED_TTL_MS);
}

function pathOf(req) {
  try {
    return new URL(req.url || "/", "http://x").pathname.replace(/\.js$/, "").replace(/\/+$/, "") || "/";
  } catch (e) {
    return "";
  }
}

function adminIds() {
  return String(process.env.ADMIN_TELEGRAM_ID || "").split(",").map((s) => s.trim()).filter(Boolean);
}

async function turnstileGuard(req, res) {
  try {
    if (!isTurnstileEnabled()) return true;
    if (req.method === "OPTIONS") return true;

    const initData = req.headers && req.headers["x-telegram-init-data"];
    if (!initData) return true; // not a player session

    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) return true;
    const { validateInitData } = require("./telegramAuth");
    const tgUser = validateInitData(initData, token);
    if (!tgUser) return true; // handlers answer 401 for invalid sessions themselves

    const uid = String(tgUser.id);
    if (adminIds().includes(uid)) return true;

    const exp = verifiedCache.get(uid);
    if (exp && exp > Date.now()) return true;

    const { getDb } = require("./mongodb");
    const { findUserById } = require("./userHelper");
    const db = await getDb();
    const user = await findUserById(db.collection("users"), uid);
    if (user && user.turnstileVerified === true) {
      markVerified(uid);
      return true;
    }

    // Unverified player: only the gate endpoints are allowed.
    const p = pathOf(req);
    if (p === "/api/user") {
      if (req.method === "GET") return true;
      if (req.method === "POST" && req.body && req.body.action === "verify_turnstile") return true;
    }

    res.status(403).json({
      ok: false,
      code: "TURNSTILE_REQUIRED",
      error: "Human verification required. Please reopen the app and complete the check."
    });
    return false;
  } catch (e) {
    return true; // fail-open on internal errors
  }
}

module.exports = { turnstileGuard, getTurnstileKeys, isTurnstileEnabled, turnstileStatus, markVerified };
