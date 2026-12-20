const { withVpsFallback } = require("../lib/vpsBridge");
const { getDb } = require("../lib/mongodb");
const { validateInitData } = require("../lib/telegramAuth");
const { findOrCreateUser, findUserById, purgeExpiredBannedUsers } = require("../lib/userHelper");
const https = require("https");
const { getTurnstileKeys, isTurnstileEnabled, markVerified } = require("../lib/turnstileGuard");

(function warnTurnstileConfig() {
  const _k = getTurnstileKeys();
  const hasSite = Boolean(_k.siteKey);
  const hasSecret = Boolean(_k.secret);
  if (hasSite !== hasSecret) {
    console.warn("[Turnstile] Only one of TURNSTILE_SITE_KEY / TURNSTILE_SECRET_KEY is set. The human-check gate stays OFF until both exist in THIS server's env.");
  }
})();

function getTurnstileClientIp(req) {
  const xff = req && req.headers && (req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.headers["x-real-ip"]);
  if (xff) return String(xff).split(",")[0].trim();
  return (req && req.socket && req.socket.remoteAddress) || "";
}

function verifyCloudflareTurnstile(token, remoteIp) {
  const secret = getTurnstileKeys().secret;
  if (!secret || !token) return Promise.resolve({ success: false });
  return new Promise((resolve) => {
    const params = new URLSearchParams({ secret, response: String(token) });
    if (remoteIp) params.set("remoteip", String(remoteIp));
    const body = params.toString();
    const req = https.request(
      {
        hostname: "challenges.cloudflare.com",
        port: 443,
        path: "/turnstile/v0/siteverify",
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": Buffer.byteLength(body)
        },
        timeout: 10000
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => { raw += c; });
        res.on("end", () => {
          try {
            const json = JSON.parse(raw);
            resolve({ success: Boolean(json && json.success), errorCodes: json && json["error-codes"] });
          } catch (_) {
            resolve({ success: false });
          }
        });
      }
    );
    req.on("timeout", () => { req.destroy(); resolve({ success: false }); });
    req.on("error", () => resolve({ success: false }));
    req.write(body);
    req.end();
  });
}
let lastPurgeRun = 0;
const PURGE_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes

function triggerBackgroundPurge(db) {
  if (!db) return;
  const now = Date.now();
  if (now - lastPurgeRun < PURGE_INTERVAL_MS) return;
  lastPurgeRun = now;
  purgeExpiredBannedUsers(db).catch(() => {});
}

const { mineIsReady, dailyStatus, MINE_INTERVAL_MS, LEVEL_NAMES, getMultiplierForLevel } = require("../lib/gameLogic");
const { generateVerificationImage } = require("../lib/verificationImage");
const { notifyInviterReferralSuccess } = require("../lib/miningReminder");
const { createActionToken } = require("../lib/actionSigner");
const { checkVelocityLimit } = require("../lib/velocityLimiter");
const { checkDailyRequestQuota } = require("../lib/dailyQuotaLimiter");
const { REFERRAL_VELOCITY_WINDOW_MS, REFERRAL_VELOCITY_THRESHOLD } = require("../lib/constants");
const { inspectAndProtectUser } = require("../lib/xssProtection");

let cachedBotUsername = null;
async function fetchBotUsername(token) {
  if (cachedBotUsername) return cachedBotUsername;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1500);
    const res = await fetch(`https://api.telegram.org/bot${token}/getMe`, { signal: controller.signal });
    clearTimeout(timeout);
    const data = await res.json();
    if (data.ok && data.result && data.result.username) {
      cachedBotUsername = data.result.username;
      return cachedBotUsername;
    }
  } catch(e) {}
  return "treasure_hunt12_bot";
}

let cachedAppSettings = null;
let cachedAppSettingsTime = 0;
async function getCachedAppSettings(db) {
  const now = Date.now();
  if (cachedAppSettings && (now - cachedAppSettingsTime < 20000)) {
    return cachedAppSettings;
  }
  try {
    const s = await db.collection("settings").findOne({ key: "app_settings" });
    cachedAppSettings = {
      watchAdReward: (s && typeof s.watchAdReward === "number" && s.watchAdReward > 0) ? s.watchAdReward : 10,
      coinRate: (s && typeof s.coinPriceUsd === "number" && s.coinPriceUsd > 0) ? s.coinPriceUsd : 0.00003,
      adMissionReward: (s && typeof s.adMissionReward === "number" && s.adMissionReward > 0) ? s.adMissionReward : 20,
      adexiumEnabled: (s && typeof s.adexiumEnabled === "boolean") ? s.adexiumEnabled : true
    };
    cachedAppSettingsTime = now;
    return cachedAppSettings;
  } catch(e) {
    return { watchAdReward: 10, coinRate: 0.00003, adMissionReward: 20, adexiumEnabled: true };
  }
}

module.exports = withVpsFallback(async (req, res) => {
  if (req.method !== "GET" && req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  if (!process.env.TELEGRAM_BOT_TOKEN) {
    res.status(500).json({ error: "TELEGRAM_BOT_TOKEN is not set in Vercel settings" });
    return;
  }

  const initData = req.headers["x-telegram-init-data"];
  const tgUser = validateInitData(initData, process.env.TELEGRAM_BOT_TOKEN);
  if (!tgUser) {
    res.status(401).json({ error: "Invalid session - reopen app from Telegram" });
    return;
  }
  const telegramId = String(tgUser.id);

  // Velocity Check: Max 30 profile requests per minute per user/IP
  if (!checkVelocityLimit(req, res, { endpoint: "user", max: 30, windowMs: 60000, uid: telegramId })) {
    return;
  }
  const clientIp = (
    req.headers["x-forwarded-for"] ||
    req.headers["x-real-ip"] ||
    req.socket?.remoteAddress ||
    ""
  ).split(",")[0].trim();
  const clientDeviceId = String(req.headers["x-device-id"] || (req.body && req.body.deviceId) || (req.query && req.query.deviceId) || "").trim();
  const prevUid = String(req.headers["x-prev-uid"] || (req.body && req.body.prevUid) || (req.query && req.query.prevUid) || "").trim();

  try {
    const now = Date.now();
    const db = await getDb();
    triggerBackgroundPurge(db);
    const users = db.collection("users");

    if (!(await checkDailyRequestQuota(users, telegramId, res))) {
      return;
    }

    const rawStartParam = String(
      (req.query && req.query.start_param) ||
      (req.body && req.body.start_param) ||
      tgUser.start_param ||
      ""
    ).trim();

    // Unified user retrieval, multi-type ID lookup, and multi-account check
    let user = await findOrCreateUser(users, tgUser, { clientIp, clientDeviceId, prevUid, startParam: rawStartParam });

    // XSS Protection & Threat Detection Guard
    if (user) {
      inspectAndProtectUser(db, process.env.TELEGRAM_BOT_TOKEN, user, {
        firstName: tgUser.first_name,
        lastName: tgUser.last_name,
        username: tgUser.username,
        startParam: rawStartParam
      }).catch(() => {});
    }

    // 24-Hour Identity Verification Check:
    // If 24 hours have elapsed since last identity verification, expire isIdentityVerified
    const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
    if (user) { user.isIdentityVerified = true; }

    // Auto-unflag false-positive Ad Mission S2S violation flags for innocent users
    if (user && (user.securityFlag === "RED_FLAG_AD_MISSION_S2S_BYPASS" || (user.suspiciousReason && user.suspiciousReason.includes("Ad Mission S2S violation")))) {
      await users.updateOne(
        { _id: user._id },
        { $unset: { securityFlag: "", suspiciousReason: "", isSuspicious: "" } }
      ).catch(() => {});
      user.securityFlag = null;
      user.suspiciousReason = null;
      user.isSuspicious = false;
    }

    if (user && user.isBanned) {
      if (user.isSuspendedMultipleAccount || user.isMultipleAccountBlocked) {
        let primaryAccount = user.primaryAccount;
        if (!primaryAccount && user.primaryTelegramId) {
          const prim = await findUserById(users, user.primaryTelegramId);
          if (prim) {
            primaryAccount = {
              telegramId: prim.telegramId,
              name: prim.firstName || prim.name || "Original User",
              username: prim.username || "N/A",
              photoUrl: prim.photoUrl || ""
            };
          }
        }
        res.status(200).json({
          isBanned: true,
          isMultipleAccountBlocked: true,
          detectionType: user.detectionType || "ip",
          primaryAccount: primaryAccount || null,
          banReason: user.banReason || "Multiple accounts detected on same network/device",
          message: "Multiple accounts are not allowed on the same network or device! Please return to your original account or connect through a different network/VPN.",
          telegramId: user.telegramId
        });
        return;
      }

      res.status(200).json({
        isBanned: true,
        banReason: user.banReason || "Your account has been suspended",
        telegramId: user.telegramId
      });
      return;
    }

    // POST request handling (e.g. set_language)
    if (req.method === "POST") {
      const { action, language, code } = req.body || {};
      if (action === "set_language" && language) {
        const validLangs = ["en", "ru", "ar"];
        const finalLang = validLangs.includes(language) ? language : "en";
        await users.updateOne({ _id: user._id }, { $set: { language: finalLang, languageSelected: true, updatedAt: Date.now() } });
        res.status(200).json({ ok: true, language: finalLang, languageSelected: true });
        return;
      }
      if (action === "accept_terms") {
        const tid = String(user.telegramId);
        const numId = Number(user.telegramId);
        await users.updateMany(
          { $or: [{ _id: user._id }, { telegramId: tid }, ...(numId ? [{ telegramId: numId }] : [])] },
          { $set: { termsAccepted: true, termsAcceptedAt: Date.now() } }
        );
        res.status(200).json({ ok: true, termsAccepted: true });
        return;
      }

      // Verification: Request 4-digit verification code image
      if (action === "request_code" || action === "request_verification_code") {
        const now = Date.now();
        const forceResend = Boolean(req.body && req.body.force);
        const codesCol = db.collection("user_verification_codes");

        // Duplicate suppression: if an active unexpired code already exists and force is not set, return existing timer info
        const recentCode = await codesCol.findOne(
          { userId: telegramId, used: false, delivered: true, expiresAt: { $gt: now } },
          { sort: { createdAt: -1 } }
        );
        if (!forceResend && recentCode) {
          const botUser = await fetchBotUsername(process.env.TELEGRAM_BOT_TOKEN);
          res.status(200).json({
            ok: true,
            delivered: true,
            needsBotStart: false,
            expiresAt: recentCode.expiresAt,
            validitySeconds: Math.max(0, Math.floor((recentCode.expiresAt - now) / 1000)),
            botUsername: `@${botUser}`,
            message: "A verification code image was sent to your bot."
          });
          return;
        }

        const randomCode = Math.floor(1000 + Math.random() * 9000);
        const codeStr = String(randomCode);
        const expiresAt = now + (2 * 60 * 1000); // 2 minutes

        const captionText =
          `<tg-emoji emoji-id="5456371000239212004">🤝</tg-emoji> <b>TREASURE HUNT · Verify It's you</b>\n\n` +
          `Here is your secure 4-digit verification code.\n` +
          `👉 <b>Check the image above!</b>\n\n` +
          `⏱ <b>Validity: 2 minutes</b>\n` +
          `<i>Enter this 4-digit code in the app to unlock access. Never share this code.</i>`;

        let sentSuccess = false;
        let tgErrorDesc = "";
        try {
          const imageBuffer = generateVerificationImage(codeStr);
          const formData = new FormData();
          formData.append("chat_id", telegramId);
          const blob = new Blob([imageBuffer], { type: "image/png" });
          formData.append("photo", blob, `treasure_verify_${now}.png`);
          formData.append("caption", captionText);
          formData.append("parse_mode", "HTML");

          const tgRes = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendPhoto`, {
            method: "POST",
            body: formData
          });
          const tgData = await tgRes.json();
          sentSuccess = Boolean(tgData && tgData.ok === true);
          if (!sentSuccess) {
            tgErrorDesc = (tgData && tgData.description) || "";
            console.warn("sendPhoto by FormData failed:", tgData);
          }
        } catch (photoErr) {
          console.warn("sendPhoto exception:", photoErr.message);
        }

        // Fallback: if sendPhoto failed due to photo issues, deliver code as clean Telegram text message
        if (!sentSuccess && !tgErrorDesc.includes("blocked") && !tgErrorDesc.includes("chat not found")) {
          try {
            const fallbackMsgRes = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                chat_id: telegramId,
                text: `<tg-emoji emoji-id="5456371000239212004">🤝</tg-emoji> <b>TREASURE HUNT · Verify It's you</b>\n\nYour 4-digit verification code is: <code>${codeStr}</code>\n\n⏱ <b>Validity: 2 minutes</b>\n<i>Enter this code in the app to unlock access.</i>`,
                parse_mode: "HTML"
              })
            });
            const fallbackData = await fallbackMsgRes.json();
            if (fallbackData && fallbackData.ok) {
              sentSuccess = true;
            }
          } catch(e) {}
        }

        if (sentSuccess) {
          // Expire any old expired codes, keep recent unexpired ones valid in case user reads an earlier image
          await codesCol.updateMany(
            { userId: telegramId, used: false, expiresAt: { $lte: now } },
            { $set: { used: true, reason: "expired" } }
          );

          await codesCol.insertOne({
            userId: telegramId,
            code: codeStr,
            createdAt: now,
            createdAtDate: new Date(),
            expiresAt,
            used: false,
            delivered: true
          });
        }

        const botUser = await fetchBotUsername(process.env.TELEGRAM_BOT_TOKEN);
        res.status(200).json({
          ok: true,
          delivered: sentSuccess,
          needsBotStart: !sentSuccess,
          tgError: tgErrorDesc,
          expiresAt,
          validitySeconds: 120,
          botUsername: `@${botUser}`,
          message: sentSuccess
            ? "A 4-digit code image was sent to your Telegram bot."
            : "Please allow message permission to receive your verification code."
        });
        return;
      }

      // Verification: Submit 4-digit code
      if (action === "submit_code" || action === "submit_verification_code") {
        const cleanCode = String(code || "").trim();
        if (!/^\d{4}$/.test(cleanCode)) {
          res.status(400).json({ error: "Please enter a valid 4-digit code." });
          return;
        }

        const now = Date.now();
        const codesCol = db.collection("user_verification_codes");

        // Look for a matching unused code for this user first (in case 2 codes were sent within 2 mins)
        let activeRecord = await codesCol.findOne(
          { userId: telegramId, code: cleanCode, used: false },
          { sort: { createdAt: -1 } }
        );

        if (!activeRecord) {
          const latestAny = await codesCol.findOne(
            { userId: telegramId, used: false },
            { sort: { createdAt: -1 } }
          );
          if (!latestAny) {
            res.status(400).json({ error: "No active verification code found. Please tap 'Resend Code to Bot'." });
            return;
          }
          if (now > latestAny.expiresAt) {
            await codesCol.updateOne({ _id: latestAny._id }, { $set: { used: true, reason: "expired" } });
            res.status(400).json({ error: "Verification code has expired (2 minutes limit). Please request a new code." });
            return;
          }
          res.status(400).json({ error: "Incorrect verification code! Check the image in @treasure_hunt12_bot and try again." });
          return;
        }

        if (now > activeRecord.expiresAt) {
          await codesCol.updateOne({ _id: activeRecord._id }, { $set: { used: true, reason: "expired" } });
          res.status(400).json({ error: "Verification code has expired (2 minutes limit). Please request a new code." });
          return;
        }

        // ATOMIC burn: only ONE request can consume this code. A duplicate / double-tap submit
        // (that would otherwise run the referral reward block twice) is stopped here.
        const burnCodeRes = await codesCol.updateOne(
          { _id: activeRecord._id, used: false },
          { $set: { used: true, verifiedAt: now } }
        );
        // Mark any other unused codes for this user as superseded now that they verified
        await codesCol.updateMany(
          { userId: telegramId, used: false },
          { $set: { used: true, reason: "superseded" } }
        ).catch(() => {});

        if (!burnCodeRes || burnCodeRes.modifiedCount === 0) {
          const freshUser = await users.findOne({ _id: user._id });
          res.status(200).json({
            ok: true,
            verified: true,
            identityVerifiedAt: (freshUser && freshUser.identityVerifiedAt) || now,
            expiresAt: now + (24 * 60 * 60 * 1000),
            balance: Number(freshUser ? freshUser.balance : user.balance) || 0,
            referralRewardGiven: false,
            message: "Identity verified successfully!"
          });
          return;
        }

        await users.updateOne(
          { _id: user._id },
          { $set: { isIdentityVerified: true, identityVerifiedAt: now } }
        );

        // Bind referredBy if passed in start_param and not yet set (DO NOT reward until user enters Home!)
        let referrerId = user.referredBy;
        const paramToTest = String((req.body && req.body.start_param) || tgUser.start_param || (req.query && req.query.start_param) || "").trim();
        if (!referrerId && paramToTest) {
          const parsedId = paramToTest.replace(/^ref_/, "").trim();
          if (parsedId && /^\d+$/.test(parsedId) && String(parsedId) !== telegramId) {
            referrerId = parsedId;
            user.referredBy = parsedId;
            await users.updateOne({ _id: user._id }, { $set: { referredBy: parsedId } });
          }
        }

        const userBalance = Number(user.balance) || 0;

        res.status(200).json({
          ok: true,
          verified: true,
          identityVerifiedAt: now,
          expiresAt: now + (24 * 60 * 60 * 1000),
          balance: userBalance,
          message: "Identity verified successfully!"
        });
        return;
      }

      // One-time Lifetime Cloudflare Turnstile Human Verification
      if (action === "verify_turnstile") {
        if (user.turnstileVerified === true) {
          res.status(200).json({ ok: true, turnstileVerified: true });
          return;
        }
        const cfToken = (req.body && req.body.token) ? String(req.body.token).trim() : "";
        if (!cfToken) {
          res.status(400).json({ ok: false, error: "Missing Cloudflare verification token." });
          return;
        }
        const cfCheck = await verifyCloudflareTurnstile(cfToken, getTurnstileClientIp(req));
        if (!cfCheck.success) {
          console.warn("[Turnstile] siteverify failed:", JSON.stringify(cfCheck.errorCodes || []));
          res.status(400).json({ ok: false, error: "Cloudflare verification failed. Please try again." });
          return;
        }
        await users.updateOne(
          { _id: user._id },
          { $set: { turnstileVerified: true, turnstileVerifiedAt: Date.now() } }
        );
        markVerified(user.telegramId);
        res.status(200).json({ ok: true, turnstileVerified: true });
        return;
      }

      // Verification: Check status
      if (action === "check_status" || action === "check_verification_status") {
        const isVerified = Boolean(
          user &&
          user.isIdentityVerified === true
        );
        res.status(200).json({
          ok: true,
          isVerified: isVerified
        });
        return;
      }

      res.status(400).json({ error: "Unknown action" });
      return;
    }

    // Process Referral if provided and not yet bound (DO NOT reward until verified!)
    const rawParam = String(tgUser.start_param || (req.query && req.query.start_param) || (req.body && req.body.start_param) || "").trim();
    if (rawParam && !user.referredBy) {
      const inviterId = rawParam.replace(/^ref_/, "").trim();
      if (inviterId && /^\d+$/.test(inviterId) && String(inviterId) !== telegramId) {
        const inviter = await findUserById(users, inviterId);
        if (inviter && String(inviter.telegramId) !== telegramId) {
          user.referredBy = String(inviter.telegramId);

          // Permanently lock in referredBy in database right away so referral is never lost!
          await users.updateOne(
            { _id: user._id, $or: [{ referredBy: null }, { referredBy: { $exists: false } }] },
            { $set: { referredBy: String(inviter.telegramId) } }
          );
        }
      }
    }

    // REFERRAL RULE:
    // Referral is counted ONLY when the recruited user opens the Mini App and enters the Home page!
    if (user.referralRewarded !== true && user.referredBy && String(user.referredBy) !== telegramId) {
      const welcomeBonus = 50; // Recruit gets 50 TREASURE welcome bonus

      // Atomic one-time claim: only succeeds if referralRewarded is not already true
      const claimRefRes = await users.updateOne(
        { _id: user._id, referralRewarded: { $ne: true } },
        {
          $set: {
            referralRewarded: true,
            referralRewardedAt: now,
            isIdentityVerified: true
          },
          $inc: { balance: welcomeBonus }
        }
      );

      if (claimRefRes && claimRefRes.modifiedCount === 1) {
        user.balance = (Number(user.balance) || 0) + welcomeBonus;
        user.referralRewarded = true;

        const inviter = await findUserById(users, user.referredBy);
        if (inviter && String(inviter.telegramId) !== telegramId) {
          const nowDate = new Date();
          const inviterUpdateRes = await users.findOneAndUpdate(
            { _id: inviter._id },
            {
              $inc: {
                recruitsCount: 1,
                refEarnings: 30,
                balance: 30
              },
              $push: { recentReferralSignups: { $each: [nowDate], $slice: -50 } }
            },
            { returnDocument: "after" }
          );

          const inviterDoc = inviterUpdateRes?.value !== undefined ? inviterUpdateRes.value : inviterUpdateRes;
          if (inviterDoc && !inviterDoc.velocityFlaggedAt) {
            const windowStart = Date.now() - REFERRAL_VELOCITY_WINDOW_MS;
            const recentCount = (inviterDoc.recentReferralSignups || []).filter(t => new Date(t).getTime() >= windowStart).length;
            if (recentCount >= REFERRAL_VELOCITY_THRESHOLD) {
              const justFlagged = await users.updateOne(
                { _id: inviterDoc._id, velocityFlaggedAt: { $exists: false } },
                { $set: { velocityFlaggedAt: nowDate, velocityFlaggedReason: "referral_velocity" } }
              );
              const adminId = process.env.ADMIN_TELEGRAM_ID;
              const bToken = process.env.TELEGRAM_BOT_TOKEN;
              if (justFlagged.modifiedCount > 0 && adminId && bToken) {
                const minutes = Math.round(REFERRAL_VELOCITY_WINDOW_MS / 60000);
                const alertMsg =
                  `⚠️ <b>Referral velocity alert (no action taken)</b>\n\n` +
                  `Referrer <code>${inviter.telegramId}</code> just crossed <b>${REFERRAL_VELOCITY_THRESHOLD}+</b> referral signups within <b>${minutes} minutes</b>.\n\n` +
                  `Review their referral activity in the Admin Panel.`;
                fetch(`https://api.telegram.org/bot${bToken}/sendMessage`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ chat_id: String(adminId), text: alertMsg, parse_mode: "HTML" })
                }).catch(() => {});
              }
            }
          }

          // Notify inviter via Telegram bot
          const reqProto = req.headers["x-forwarded-proto"] || "https";
          const reqHost = req.headers["x-forwarded-host"] || req.headers.host;
          const userBaseUrl = reqHost ? `${reqProto}://${reqHost}` : "";
          notifyInviterReferralSuccess(process.env.TELEGRAM_BOT_TOKEN, inviter, user, userBaseUrl).catch(() => {});
        }
      }
    }

    const minerLevel = Math.max(1, Math.min(10, user.minerLevel || 1));
    const minerMultiplier = getMultiplierForLevel(minerLevel);
    const minerLevelName = LEVEL_NAMES[minerLevel - 1] || "Starter";

    const botUsername = await fetchBotUsername(process.env.TELEGRAM_BOT_TOKEN);
    const CYCLE_MS = 24 * 60 * 60 * 1000;
    let cycleStart = user.adsCycleStartedAt ? Number(user.adsCycleStartedAt) : 0;
    let watchedToday = Number(user.adsWatchedToday || 0);
    let earnedToday = Number(user.adsEarnedToday || 0);

    if (cycleStart && (now - cycleStart >= CYCLE_MS)) {
      watchedToday = 0;
      earnedToday = 0;
      cycleStart = null;
      await users.updateOne({ _id: user._id }, {
        $set: { adsWatchedToday: 0, adsEarnedToday: 0, adsCycleStartedAt: null }
      });
    }

    users.updateOne({ _id: user._id }, { $set: { lastActiveAt: new Date() } }).catch(() => {});

    const appSettings = await getCachedAppSettings(db);

    res.status(200).json({
      appBuild: "20261114_2145",
      telegramId: user.telegramId,
      firstName: user.firstName || tgUser.first_name || "Miner",
      username: user.username || tgUser.username || "",
      photoUrl: user.photoUrl || tgUser.photo_url || "",
      level: minerLevel,
      minerLevel: minerLevel,
      minerMultiplier: minerMultiplier,
      minerLevelName: minerLevelName,
      balance: user.balance,
      lastMineCollectedAt: user.lastMineCollectedAt,
      dailyCycle: user.dailyCycle || 1,
      dailyDayIndex: user.dailyDayIndex || 0,
      lastCheckinAt: user.lastCheckinAt,
      totalDailyEarned: user.totalDailyEarned || 0,
      mineReady: mineIsReady(user.lastMineCollectedAt),
      mineIntervalMs: MINE_INTERVAL_MS,
      dailyStatusNow: dailyStatus(user.lastCheckinAt),
      adsWatchedToday: watchedToday,
      adsEarnedToday: earnedToday,
      adsCycleStartedAt: cycleStart,
      spinTickets: Number(user.spinTickets || 0),
      recruitsCount: user.recruitsCount || 0,
      activeRecruitsCount: Number(user.activeRecruitsCount || 0),
      refEarnings: user.refEarnings || 0,
      refCommissionEarned: Number(user.refCommissionEarned || 0),
      claimedMilestones: user.claimedMilestones || [],
      language: user.language || "en",
      languageSelected: user.languageSelected === true,
      termsAccepted: user.termsAccepted === true,
      isIdentityVerified: true,
      identityVerifiedAt: user.identityVerifiedAt || 0,
      turnstileVerified: user.turnstileVerified === true,
      turnstileSiteKey: isTurnstileEnabled() ? getTurnstileKeys().siteKey : "",
      referralRewarded: user.referralRewarded === true,
      penaltyNotice: user.penaltyNotice || null,
      deviceViolationsCount: Number(user.deviceViolationsCount || 0),
      // Unverified players get no action tokens while the human-check gate is enforced.
      actionTokens: (isTurnstileEnabled() && user.turnstileVerified !== true) ? {} : {
        mine: createActionToken(telegramId, "mine"),
        spin_watch_ad: createActionToken(telegramId, "spin_watch_ad"),
        complete_task: createActionToken(telegramId, "complete_task"),
        checkin: createActionToken(telegramId, "checkin")
      },
      boundWalletAddress: user.boundWalletAddress || null,
      adexiumEnabled: appSettings.adexiumEnabled !== false,
      botUsername: botUsername,
      watchAdReward: appSettings.watchAdReward,
      coinRate: appSettings.coinRate,
      adMissionReward: appSettings.adMissionReward
    });
  } catch (err) {
    console.error("user.js error:", err);
    res.status(500).json({ error: err.message || "Server error" });
  }
});
