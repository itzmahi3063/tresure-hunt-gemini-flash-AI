const { withVpsFallback } = require("../lib/vpsBridge");
const { getDb } = require("../lib/mongodb");
const { ObjectId } = require("mongodb");
const { validateInitData } = require("../lib/telegramAuth");
const { dispatchTonPayout, getTonAutoPayStatus, getTonAutoPayConfig, isPayoutLocked, unlockPayouts, lockPayouts, isPayoutPinEnabled } = require("../lib/tonAutoPay");
const { purgeExpiredBannedUsers, creditReferralWithdrawalCommission, purgeExpiredCompletedTasks, purgeAllExcessWithdrawals } = require("../lib/userHelper");
const { startOrContinueBroadcast, processBroadcastQueue } = require("../lib/broadcastQueue");

const crypto = require("crypto");

function getAuthorizedAdminTelegramIds() {
  const ids = new Set();
  const rawEnv = (process.env.ADMIN_TELEGRAM_ID || process.env.ADMIN_UID || process.env.ADMIN_ID || "").trim();
  if (rawEnv) {
    rawEnv.split(/[\s,]+/).forEach(id => {
      const clean = id.trim();
      if (clean) ids.add(clean);
    });
  }
  return ids;
}

function createAdminSessionToken(telegramId, botToken) {
  const now = Date.now();
  const payload = `${telegramId}:${now}`;
  const sig = crypto.createHmac("sha256", botToken).update(payload).digest("hex");
  return `${payload}:${sig}`;
}

function verifyAdminSessionToken(token, botToken, allowedIds, maxAgeMs = 12 * 60 * 60 * 1000) {
  if (!token || !botToken) return null;
  const parts = String(token).split(":");
  if (parts.length !== 3) return null;
  const [tgId, timestampStr, sig] = parts;
  const timestamp = parseInt(timestampStr, 10);
  if (!timestamp || isNaN(timestamp)) return null;
  if (Date.now() - timestamp > maxAgeMs || timestamp - Date.now() > 60000) return null;

  const expectedSig = crypto.createHmac("sha256", botToken).update(`${tgId}:${timestampStr}`).digest("hex");
  const a = Buffer.from(sig, "hex");
  const b = Buffer.from(expectedSig, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  if (!allowedIds.has(String(tgId))) return null;
  return { id: tgId };
}

function verifyAdminTelegramRequest(req, botToken, allowedIds) {
  if (!botToken) {
    return { ok: false, status: 500, error: "BOT_TOKEN_NOT_CONFIGURED", message: "TELEGRAM_BOT_TOKEN is not configured in Vercel environment variables." };
  }
  if (!allowedIds || allowedIds.size === 0) {
    return { ok: false, status: 403, error: "ADMIN_UID_NOT_CONFIGURED", message: "ADMIN_TELEGRAM_ID is not configured in Vercel environment variables. Access is strictly blocked." };
  }

  // Check 1: Session token (x-admin-token header or adminToken param/body)
  const sessionToken = req.headers["x-admin-token"] || (req.query && req.query.adminToken) || (req.body && req.body.adminToken);
  if (sessionToken) {
    const sessionUser = verifyAdminSessionToken(sessionToken, botToken, allowedIds);
    if (sessionUser) {
      return { ok: true, user: sessionUser };
    }
  }

  // Check 2: Direct Telegram initData (x-telegram-init-data header or initData param/body)
  const initData = req.headers["x-telegram-init-data"] || (req.body && req.body.initData) || (req.query && req.query.initData);
  if (initData) {
    const tgUser = validateInitData(initData, botToken);
    if (tgUser && tgUser.id) {
      const senderId = String(tgUser.id);
      if (allowedIds.has(senderId)) {
        return { ok: true, user: tgUser };
      }
      return { ok: false, status: 403, error: "ACCESS_DENIED_NOT_ADMIN", message: `Telegram ID ${senderId} is not authorized. Only the Admin UID configured in Vercel ENV can access.` };
    }
  }

  return { ok: false, status: 401, error: "UNAUTHORIZED_TELEGRAM_ONLY", message: "Admin Panel can only be accessed through Telegram from your verified Admin account. Passwords and external access are permanently disabled." };
}

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function normalizeChannelUsername(ch) {
  let s = String(ch || "").trim();
  if (!s) return "@hoocoohpaylogs";
  s = s.replace(/^@+/, "").trim();
  if (/^-?\d+$/.test(s)) return s;
  s = s.replace(/^(?:https?:\/\/)?(?:www\.)?t\.me\//i, "").trim();
  s = s.replace(/^@+/, "").trim();
  s = s.split(/[?#/]/)[0].trim();
  if (!s) return "@hoocoohpaylogs";
  return s.startsWith("-") ? s : ("@" + s);
}

async function sendTelegramMsg(botToken, chatId, text, options = {}) {
  const token = (botToken || process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || "").trim();
  if (!token || !chatId) {
    console.error("sendTelegramMsg: Missing bot token or chatId", { hasToken: !!token, chatId });
    return { ok: false, error: "Missing bot token or chatId" };
  }
  try {
    const payload = {
      chat_id: String(chatId),
      parse_mode: "HTML",
      disable_web_page_preview: false
    };

    let url = `https://api.telegram.org/bot${token}/sendMessage`;

    if (options.photoUrl) {
      url = `https://api.telegram.org/bot${token}/sendPhoto`;
      payload.photo = options.photoUrl;
      payload.caption = text;
    } else {
      payload.text = text;
    }

    if (options.reply_markup) {
      payload.reply_markup = options.reply_markup;
    } else if (options.buttonText && options.buttonUrl) {
      payload.reply_markup = {
        inline_keyboard: [
          [{ text: options.buttonText, url: options.buttonUrl }]
        ]
      };
    }

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (data.ok) {
      return { ok: true, result: data.result };
    }

    console.warn("sendTelegramMsg: Telegram API rejected request:", {
      chatId,
      description: data.description,
      error_code: data.error_code
    });

    // Fallback: If Telegram rejected due to custom_emoji / HTML parse / entity issue, retry cleanly!
    const descLower = String(data.description || "").toLowerCase();
    if (descLower.includes("emoji") || descLower.includes("parse") || descLower.includes("entity") || descLower.includes("tag")) {
      const hasTgEmoji = /<\/?tg-emoji\b/i.test(String(text));
      if (hasTgEmoji) {
        const cleanHtmlText = String(text).replace(/<\/?tg-emoji[^>]*>/gi, "");
        const htmlRetryPayload = Object.assign({}, payload);
        if (options.photoUrl) htmlRetryPayload.caption = cleanHtmlText;
        else htmlRetryPayload.text = cleanHtmlText;
        const htmlRetryRes = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(htmlRetryPayload)
        });
        const htmlRetryData = await htmlRetryRes.json();
        if (htmlRetryData.ok) {
          return { ok: true, result: htmlRetryData.result };
        }
      }

      console.log("sendTelegramMsg: Retrying with clean plain text fallback...");
      const plainPayload = Object.assign({}, payload);
      delete plainPayload.parse_mode;
      plainPayload.text = String(text).replace(/<[^>]+>/g, "");
      if (options.photoUrl) plainPayload.caption = plainPayload.text;

      const fallbackRes = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(plainPayload)
      });
      const fallbackData = await fallbackRes.json();
      if (fallbackData.ok) {
        return { ok: true, result: fallbackData.result };
      }
      return { ok: false, error: fallbackData.description || data.description, errorCode: fallbackData.error_code };
    }

    return { ok: false, error: data.description, errorCode: data.error_code };
  } catch (e) {
    console.error("sendTelegramMsg: Network exception:", e && e.message ? e.message : e);
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

function calculateFraudRiskScore(u) {
  if (!u) return 0;
  if (u.isBanned) return 100;

  let score = 0;

  // 1a. Ghost Claim / Fake Ad Bypass Exploit (Instant 90%-100% High Risk)
  if (u.isFakeAdBypasser || u.securityFlag === "RED_FLAG_FAKE_AD_BYPASS" || u.permanentWarning) {
    score += 90;
  }

  // 1b. Critical hacker / automated script tampering (Instantly high risk)
  if (u.isHighRiskHacker) {
    score += 85;
  }

  // 1c. Ad Mission Brute Force, Watch Ad over-claim, or Mining 24h cap exceeded
  const secFlagStr = String(u.securityFlag || "");
  if (
    secFlagStr === "RED_FLAG_AD_MISSION_BRUTE_FORCE" ||
    secFlagStr === "RED_FLAG_WATCH_AD_OVERCLAIM" ||
    secFlagStr === "RED_FLAG_EXCESSIVE_24H_MINING"
  ) {
    score += 85;
  }

  // 2. Severe security flag (e.g. ad skip exploit or headless tamper)
  const secFlag = String(u.securityFlag || "");
  if (secFlag.includes("RED_FLAG") || secFlag.includes("HIGH RISK") || secFlag.includes("EXPLOIT")) {
    score += 45;
  }

  // 3. Negative coin balance penalty (penalized exploit attempt)
  if (Number(u.balance || 0) < 0) {
    score += 50;
  }

  // 4. Multi-account detection
  if (u.isSuspendedMultipleAccount) {
    score += 45;
  }
  const devStrikes = Number(u.deviceViolationsCount || 0);
  if (devStrikes >= 2) {
    score += 40;
  } else if (devStrikes === 1) {
    score += 20;
  }

  // 5. Ad skip exploit strikes (< 9s video skip attempts)
  const adSkipStrikes = Number(u.adSkipUnder9sStrikes || 0);
  if (adSkipStrikes >= 2) {
    score += 35;
  } else if (adSkipStrikes === 1) {
    score += 20;
  }

  // 6. Rapid spin under 5s strikes
  const spinStrikes = Number(u.spinUnder5sStrikes || 0);
  if (spinStrikes >= 5) {
    score += 30;
  } else if (spinStrikes >= 3) {
    score += 15;
  }

  // 7. General suspicious flag or reason
  if (u.isSuspicious) {
    score += 25;
  }
  const susReason = String(u.suspiciousReason || "").toLowerCase();
  if (susReason.includes("tamper") || susReason.includes("bot") || susReason.includes("hack") || susReason.includes("exploit") || susReason.includes("script")) {
    score += 30;
  }

  return Math.min(100, Math.max(0, score));
}

module.exports = withVpsFallback(async (req, res) => {
  // CORS / Options preflight
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,x-admin-token,x-telegram-init-data");
  if (req.method === "OPTIONS") {
    res.status(200).end();
    return;
  }

  const botToken = (process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || "").trim();

  // ========================================================
  // Telegram WebApp Auto-Authentication (Via initData)
  // Allows the owner to open /admin.html inside Telegram without entering password!
  // Strictly rejects unauthorized Telegram users!
  // ========================================================
  if (req.method === "POST" && req.body && req.body.action === "auth_init_data") {
    const { initData } = req.body;
    if (!initData) {
      res.status(400).json({ ok: false, error: "Missing Telegram initData" });
      return;
    }
    if (!botToken) {
      res.status(500).json({ ok: false, error: "TELEGRAM_BOT_TOKEN is not configured in Vercel environment variables." });
      return;
    }

    const tgUser = validateInitData(initData, botToken);
    if (!tgUser || !tgUser.id) {
      res.status(401).json({ ok: false, error: "Invalid or expired Telegram authentication signature." });
      return;
    }

    const adminIds = getAuthorizedAdminTelegramIds();
    const senderId = String(tgUser.id);

    if (adminIds.size === 0) {
      res.status(403).json({
        ok: false,
        error: "ADMIN_UID_NOT_CONFIGURED",
        message: "ADMIN_TELEGRAM_ID is not configured in Vercel environment variables. Access blocked."
      });
      return;
    }

    if (!adminIds.has(senderId)) {
      res.status(403).json({
        ok: false,
        error: "ACCESS_DENIED_NOT_ADMIN",
        message: `Telegram ID ${senderId} is not authorized. Only the Admin UID configured in Vercel ENV can access.`
      });
      return;
    }

    // Verified Admin! Return secure session token (NO PASSWORDS, NO SECRETS EXPOSED!)
    const sessionToken = createAdminSessionToken(senderId, botToken);
    res.status(200).json({
      ok: true,
      authorized: true,
      token: sessionToken,
      user: {
        id: tgUser.id,
        username: tgUser.username || "",
        firstName: tgUser.first_name || ""
      }
    });
    return;
  }

  // Strict Telegram Admin verification for all other admin routes:
  const allowedAdminIds = getAuthorizedAdminTelegramIds();
  const authRes = verifyAdminTelegramRequest(req, botToken, allowedAdminIds);
  if (!authRes.ok) {
    res.status(authRes.status || 401).json({ error: authRes.error, message: authRes.message });
    return;
  }

  try {
    const db = await getDb();
    const usersCol = db.collection("users");
    const withdrawalsCol = db.collection("withdrawals");
    const tasksCol = db.collection("tasks");

    // Auto-clean any users falsely flagged with legacy Ad Mission S2S violation:
    usersCol.updateMany(
      {
        $or: [
          { securityFlag: "RED_FLAG_AD_MISSION_S2S_BYPASS" },
          { suspiciousReason: /Ad Mission S2S violation/i }
        ]
      },
      {
        $unset: {
          securityFlag: "",
          suspiciousReason: "",
          isSuspicious: ""
        }
      }
    ).catch(() => {});

    // ==========================================
    // GET Requests: Stats, Withdrawals, Users, Tasks
    // ==========================================
    if (req.method === "GET") {
      const action = req.query.action || "stats";
      const appSetting = await db.collection("settings").findOne({ key: "app_settings" }).catch(() => null);
      const TON_PER_USD = (appSetting && typeof appSetting.tonPerUsd === "number" && appSetting.tonPerUsd > 0) ? appSetting.tonPerUsd : 1.0;

      // 1. Stats
      if (action === "stats") {
        await purgeExpiredBannedUsers(db).catch(() => {});
        const totalUsers = await usersCol.countDocuments({});
        const bannedUsers = await usersCol.countDocuments({ isBanned: true });
        const bannedPurged = await usersCol.countDocuments({ isBanned: true, dataPurged: true });
        const bannedGrace = await usersCol.countDocuments({ isBanned: true, dataPurged: { $ne: true } });
        const pendingW = await withdrawalsCol.countDocuments({ status: "PENDING" });
        const approvedW = await withdrawalsCol.countDocuments({ status: "APPROVED" });

        const balAgg = await usersCol.aggregate([
          { $match: { isBanned: { $ne: true }, dataPurged: { $ne: true }, balance: { $gt: 0 } } },
          { $group: { _id: null, totalCoins: { $sum: "$balance" } } }
        ]).toArray();
        const totalCoins = balAgg[0] ? Math.max(0, balAgg[0].totalCoins) : 0;
const paidAgg = await withdrawalsCol.aggregate([
          { $match: { status: "APPROVED" } },
          { $group: { _id: null, totalUsdt: { $sum: "$usdtAmount" }, totalTon: { $sum: { $ifNull: ["$tonAmount", { $multiply: ["$usdtAmount", TON_PER_USD] }] } } } }
        ]).toArray();
        const totalPaidUsdt = paidAgg[0] ? paidAgg[0].totalUsdt : 0;
        const totalPaidTon = paidAgg[0] ? paidAgg[0].totalTon : (totalPaidUsdt * TON_PER_USD);

        const pendingUsdtAgg = await withdrawalsCol.aggregate([
          { $match: { status: "PENDING" } },
          { $group: { _id: null, totalUsdt: { $sum: "$usdtAmount" }, totalTon: { $sum: { $ifNull: ["$tonAmount", { $multiply: ["$usdtAmount", TON_PER_USD] }] } } } }
        ]).toArray();
        const totalPendingUsdt = pendingUsdtAgg[0] ? pendingUsdtAgg[0].totalUsdt : 0;
        const totalPendingTon = pendingUsdtAgg[0] ? pendingUsdtAgg[0].totalTon : (totalPendingUsdt * TON_PER_USD);

        const activeUsers60d = await usersCol.countDocuments({
          lastActiveAt: { $gte: new Date(Date.now() - 60 * 24 * 60 * 60 * 1000) }
        });

        // Count unbanned users matching High Fraud Risk criteria (80% - 100%)
        const highRiskUnbannedCount = await usersCol.countDocuments({
          isBanned: { $ne: true },
          $or: [
            { isHighRiskHacker: true },
            { balance: { $lt: 0 } },
            { isSuspendedMultipleAccount: true },
            { securityFlag: { $regex: "RED_FLAG|HIGH RISK|EXPLOIT", $options: "i" } },
            { deviceViolationsCount: { $gte: 2 } },
            { adSkipUnder9sStrikes: { $gte: 2 } }
          ]
        });

        const pendingSuspiciousCount = await withdrawalsCol.countDocuments({
          status: "PENDING",
          $or: [
            { isSuspicious: true },
            { isSuspiciousWithdrawalDistance: true },
            { securityFlag: { $exists: true, $ne: "" } }
          ]
        });
        const pendingCleanW = Math.max(0, pendingW - pendingSuspiciousCount);

        res.status(200).json({
          ok: true,
          totalUsers,
          activeUsers60d,
          ttlDays: 60,
          bannedUsers,
          bannedPurged,
          bannedGrace,
          highRiskUnbannedCount,
          pendingWithdrawals: pendingCleanW,
          totalPendingWithdrawals: pendingW,
          pendingSuspiciousCount,
          totalPendingUsdt: Number(totalPendingUsdt.toFixed(2)),
          totalPendingTon: Number(totalPendingTon.toFixed(4)),
          approvedWithdrawals: approvedW,
          totalCoinsInCirculation: Math.round(totalCoins),
          totalPaidUsdt: Number(totalPaidUsdt.toFixed(2)),
          totalPaidTon: Number(totalPaidTon.toFixed(4))
        });
        return;
      }

      // 2. Withdrawals List
      // Read-only: users who joined (or were last active) on one day, with their withdraw requests
      if (action === "users_by_date") {
        const from = Number(req.query.from);
        const to = from + 24 * 60 * 60 * 1000;
        if (!from) { res.status(400).json({ error: "Date is required" }); return; }
        const days = Math.max(1, Math.min(365, Number(req.query.days) || 7));
        const byActive = req.query.mode === "active";
        const filter = {
          dataPurged: { $ne: true },
          ttlExpireAt: { $exists: false },
          $and: [
            byActive ? { lastActiveAt: { $gte: new Date(from), $lt: new Date(to) } } : { createdAt: { $gte: from, $lt: to } },
            { lastActiveAt: { $gte: new Date(Date.now() - days * 86400000) } }
          ]
        };
        const total = await usersCol.countDocuments(filter);
        const page = Math.max(0, Number(req.query.page) || 0);
        const users = await usersCol.find(filter).sort({ createdAt: -1 }).skip(page * 50).limit(50).toArray();
        const ids = users.flatMap((u) => [String(u.telegramId), Number(u.telegramId)]);
        const list = await withdrawalsCol.find({ telegramId: { $in: ids } }).sort({ createdAt: -1 }).toArray();
        res.status(200).json({
          ok: true,
          total,
          page,
          users: users.map((u) => ({
            telegramId: u.telegramId, username: u.username || "", name: u.firstName || u.name || "",
            balance: u.balance || 0, level: u.minerLevel || 1, referrals: u.recruitsCount || 0,
            referredBy: u.referredBy || "", ads: u.totalAdsWatched || 0, missions: u.adMissionsCompleted || 0,
            wallet: u.boundWalletAddress || "", ip: u.lastIp || "", device: u.lastDeviceId || "",
            joined: u.createdAt || 0, lastActive: u.lastActiveAt || 0,
            banned: Boolean(u.isBanned), suspicious: Boolean(u.isSuspicious || u.isHighRiskHacker || u.isFakeAdBypasser),
            withdrawals: list.filter((w) => String(w.telegramId) === String(u.telegramId)).map((w) => ({
              amount: w.amount || w.coins || 0, ton: w.tonAmount || "", status: w.status || "",
              wallet: w.walletAddress || w.address || w.wallet || "", at: w.createdAt || 0
            }))
          }))
        });
        return;
      }

      if (action === "withdrawals") {
        // Auto-purge any excess withdrawal history older than the 5 latest per user
        purgeAllExcessWithdrawals(withdrawalsCol).catch(() => {});

        // Auto-recover any withdrawal stuck in PROCESSING (>60s) back to PENDING so they NEVER disappear!
        await withdrawalsCol.updateMany(
          {
            status: "PROCESSING",
            $or: [
              { processingAt: { $lt: Date.now() - 60 * 1000 } },
              { processingAt: { $exists: false } }
            ]
          },
          {
            $set: { status: "PENDING" },
            $unset: { processingAt: "" }
          }
        ).catch(() => {});

        const reqStatus = (req.query.status || "PENDING").toUpperCase();
        const filter = {};
        if (reqStatus === "PENDING") {
          filter.status = { $in: ["PENDING", "PROCESSING"] };
          filter.isSuspicious = { $ne: true };
          filter.isSuspiciousWithdrawalDistance = { $ne: true };
        } else if (reqStatus === "SUSPICIOUS") {
          filter.status = { $in: ["PENDING", "PROCESSING"] };
        } else if (reqStatus !== "ALL") {
          filter.status = reqStatus;
        }

        // Optional filter: only users whose lifetime Ad Missions count is exactly this number
        const missionsRaw = String(req.query.missions == null ? "" : req.query.missions).trim();
        const missionsFilter = /^\d{1,7}$/.test(missionsRaw) ? Number(missionsRaw) : null;
        const numQ = (v) => (/^\d{1,9}$/.test(String(v == null ? "" : v).trim()) ? Number(String(v).trim()) : null);
        const minesFilter = numQ(req.query.mines);
        const watchFilter = numQ(req.query.watch);
        const joinedFrom = /^\d{10,15}$/.test(String(req.query.joined || "").trim()) ? Number(String(req.query.joined).trim()) : null;
        const anyCountFilter = missionsFilter !== null || minesFilter !== null || watchFilter !== null || joinedFrom !== null;

        const rawList = await withdrawalsCol
          .find(filter)
          .sort({ createdAt: -1 })
          .limit(anyCountFilter ? 5000 : 500)
          .toArray();

        // Attach user info (with projection for minimal DB memory/CPU)
        const userIds = [...new Set(rawList.map(w => String(w.telegramId)))];
        const usersMap = {};
        if (userIds.length > 0) {
          const foundUsers = await usersCol.find({
            $or: [
              { telegramId: { $in: userIds } },
              { telegramId: { $in: userIds.map(Number).filter(Boolean) } }
            ]
          }, {
            projection: {
              telegramId: 1,
              firstName: 1,
              lastName: 1,
              username: 1,
              balance: 1,
              recruitsCount: 1,
              isBanned: 1,
              isSuspicious: 1,
              isHighRiskHacker: 1,
              isFakeAdBypasser: 1,
              permanentWarning: 1,
              isSuspendedMultipleAccount: 1,
              deviceViolationsCount: 1,
              adSkipUnder9sStrikes: 1,
              spinUnder5sStrikes: 1,
              securityFlag: 1,
              suspiciousReason: 1,
              penaltyNotice: 1,
              fraudScore: 1,
              adMissionsCompleted: 1,
              createdAt: 1,
              totalMinedClaims: 1,
              totalMinedCoins: 1,
              totalAdsWatched: 1,
              registeredIp: 1,
              lastIp: 1
            }
          }).toArray();
          foundUsers.forEach(u => {
            usersMap[String(u.telegramId)] = u;
          });
        }

        const dbPendingSuspiciousCount = await withdrawalsCol.countDocuments({
          status: "PENDING",
          $or: [
            { isSuspicious: true },
            { isSuspiciousWithdrawalDistance: true },
            { securityFlag: { $exists: true, $ne: "" } }
          ]
        });

        let localSuspiciousCount = 0;

        const list = rawList.map(w => {
          const u = usersMap[String(w.telegramId)] || {};
          const isSusp = Boolean(
            w.isSuspicious ||
            w.isSuspiciousWithdrawalDistance ||
            w.securityFlag ||
            w.suspiciousReason ||
            u.isSuspicious ||
            u.isHighRiskHacker ||
            u.isFakeAdBypasser ||
            u.permanentWarning ||
            u.isBanned ||
            (u.balance < 0) ||
            u.isSuspendedMultipleAccount ||
            (u.deviceViolationsCount > 0) ||
            (u.adSkipUnder9sStrikes > 0) ||
            (u.spinUnder5sStrikes >= 3) ||
            u.securityFlag ||
            u.suspiciousReason ||
            u.penaltyNotice ||
            calculateFraudRiskScore(u) >= 50
          );

          if (w.status === "PENDING" && isSusp) {
            localSuspiciousCount++;
          }

          return {
            id: String(w._id),
            telegramId: w.telegramId,
            username: u.username ? ("@" + u.username) : "N/A",
            name: (u.firstName || "") + (u.lastName ? " " + u.lastName : "") || "Miner",
            currentBalance: Number(u.balance || 0),
            recruitsCount: Number(u.recruitsCount || 0),
            adMissions: Number(u.adMissionsCompleted || 0),
            minesClaims: Number(u.totalMinedClaims || 0) || Math.floor(Number(u.totalMinedCoins || 0) / 10),
            watchAds: Number(u.totalAdsWatched || 0),
            joinedAt: Number(u.createdAt || 0),
            isBanned: !!u.isBanned,
            isSuspicious: isSusp,
            isSuspiciousWithdrawalDistance: !!w.isSuspiciousWithdrawalDistance,
            suspiciousReason: w.suspiciousReason || u.suspiciousReason || (isSusp ? "Security / risk policy flagged" : ""),
            isHighRiskHacker: !!u.isHighRiskHacker,
            securityFlag: w.securityFlag || u.securityFlag || "",
            isSuspendedMultipleAccount: !!u.isSuspendedMultipleAccount,
            deviceViolationsCount: Number(u.deviceViolationsCount || 0),
            registeredIp: u.registeredIp || u.lastIp || "",
            amount: w.amount,
            usdtAmount: w.usdtAmount,
            tonAmount: w.tonAmount !== undefined ? Number(w.tonAmount) : Number(((w.usdtAmount || 0) * TON_PER_USD).toFixed(4)),
            walletAddress: w.walletAddress,
            network: w.network || "TON",
            status: w.status || "PENDING",
            txHash: w.txHash || "",
            createdAt: w.createdAt,
            approvedAt: w.approvedAt,
            rejectedAt: w.rejectedAt,
            reason: w.reason || "",
            lastAutoPayError: w.lastAutoPayError || ""
          };
        });

        // Filter list based on selected view
        let filteredList = list;
        if (reqStatus === "SUSPICIOUS") {
          filteredList = list.filter(w => w.status === "PENDING" && w.isSuspicious);
        } else if (reqStatus === "PENDING") {
          filteredList = list.filter(w => w.status === "PENDING" && !w.isSuspicious);
        }

        if (missionsFilter !== null) {
          filteredList = filteredList.filter(w => w.adMissions === missionsFilter);
        }

        if (minesFilter !== null) filteredList = filteredList.filter(w => w.minesClaims === minesFilter);
        if (watchFilter !== null) filteredList = filteredList.filter(w => w.watchAds === watchFilter);
        if (joinedFrom !== null) filteredList = filteredList.filter(w => w.joinedAt >= joinedFrom && w.joinedAt < joinedFrom + 86400000);

        const isAll = (req.query.all === "true" || req.query.all === "1");
        const totalCount = filteredList.length;
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = isAll ? (totalCount || 1) : Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
        const totalPages = Math.max(1, Math.ceil(totalCount / limit));
        const paginatedList = isAll ? filteredList : filteredList.slice((page - 1) * limit, page * limit);

        res.status(200).json({
          ok: true,
          withdrawals: paginatedList,
          totalCount: totalCount,
          page: page,
          limit: limit,
          totalPages: totalPages,
          pendingSuspiciousCount: Math.max(dbPendingSuspiciousCount, localSuspiciousCount)
        });
        return;
      }

      // 3. Search User (UID or Username) or List Recent Miners
      if (action === "search_user" || action === "users" || action === "recent_users") {
        const q = String(req.query.q || "").trim();
        let query = {};
        if (q) {
          const cleanUsername = q.replace(/^@/, "");
          const numId = Number(q);
          const escapedQ = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const escapedUsername = cleanUsername.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

          query = {
            $or: [
              { telegramId: q },
              ...(numId ? [{ telegramId: numId }] : []),
              { username: { $regex: escapedUsername, $options: "i" } },
              { firstName: { $regex: escapedQ, $options: "i" } }
            ]
          };
        }

        const totalMiners = await usersCol.countDocuments({});
        const found = await usersCol.find(query).sort({ _id: -1 }).limit(25).toArray();
        const mapped = found.map(u => ({
          id: String(u._id),
          telegramId: String(u.telegramId),
          name: (u.firstName || "") + (u.lastName ? " " + u.lastName : "") || "Miner",
          username: u.username ? ("@" + u.username) : "N/A",
          photoUrl: u.photoUrl || "",
          balance: Number(u.balance || 0),
          minerLevel: u.minerLevel || u.level || 1,
          recruitsCount: Number(u.recruitsCount || 0),
          refEarnings: Number(u.refEarnings || 0),
          totalAdsWatched: Number(u.totalAdsWatched || 0),
          spinTickets: Number(u.spinTickets || 0),
          spinUnder5sStrikes: Number(u.spinUnder5sStrikes || 0),
          adSkipUnder9sStrikes: Number(u.adSkipUnder9sStrikes || 0),
          fraudRiskScore: calculateFraudRiskScore(u),
          isBanned: !!u.isBanned,
          banReason: u.banReason || "",
          isSuspicious: !!u.isSuspicious,
          suspiciousReason: u.suspiciousReason || "",
          isHighRiskHacker: !!u.isHighRiskHacker,
          isFakeAdBypasser: !!u.isFakeAdBypasser,
          permanentWarning: !!u.permanentWarning,
          securityFlag: u.securityFlag || "",
          isSuspendedMultipleAccount: !!u.isSuspendedMultipleAccount,
          deviceViolationsCount: Number(u.deviceViolationsCount || 0),
          penaltyNotice: u.penaltyNotice || "",
          registeredIp: u.registeredIp || u.lastIp || "N/A",
          boundWalletAddress: u.boundWalletAddress || null,
          walletUnlockedOnce: Boolean(u.walletUnlockedOnce),
          walletBoundAt: u.walletBoundAt || null,
          accountLocked: !!u.accountLocked,
          velocityFlaggedAt: u.velocityFlaggedAt || null,
          velocityFlaggedReason: u.velocityFlaggedReason || "",
          bannedAt: u.bannedAt || null,
          dataPurged: !!u.dataPurged,
          purgedAt: u.purgedAt || null,
          createdAt: u.createdAt || null,
          totalMinedClaims: Number(u.totalMinedClaims || 0) || Math.floor(Number(u.totalMinedCoins || 0) / 10),
          tasksCompletedCount: Array.isArray(u.completedTasks) ? u.completedTasks.length : 0,
          adMissionsCompleted: Number(u.adMissionsCompleted || 0),
          watchAdsCount: Number(u.totalAdsWatched || 0),
          watchAdsEarnedCoins: Number(u.totalAdsWatched || 0) * 10
        }));

        res.status(200).json({ ok: true, users: mapped, totalMiners, isSearch: !!q });
        return;
      }

      // 3a. Get Referrals of a Specific User
      if (action === "user_referrals") {
        const uid = String(req.query.userId || req.query.uid || req.query.telegramId || "").trim();
        if (!uid) {
          res.status(400).json({ error: "User ID required" });
          return;
        }

        const numId = Number(uid);
        const parentUser = await usersCol.findOne({
          $or: [{ telegramId: uid }, ...(numId ? [{ telegramId: numId }] : [])]
        });

        const referrals = await usersCol.find({
          $or: [
            { referredBy: uid },
            ...(numId ? [{ referredBy: String(numId) }, { referredBy: numId }] : [])
          ]
        }).sort({ createdAt: -1 }).toArray();

        const parentInfo = parentUser ? {
          telegramId: String(parentUser.telegramId),
          name: (parentUser.firstName || "") + (parentUser.lastName ? " " + parentUser.lastName : "") || "Miner",
          username: parentUser.username ? ("@" + parentUser.username) : "N/A",
          photoUrl: parentUser.photoUrl || "",
          balance: Number(parentUser.balance || 0),
          minerLevel: parentUser.minerLevel || 1,
          recruitsCount: Number(parentUser.recruitsCount || 0),
          refEarnings: Number(parentUser.refEarnings || 0),
          isBanned: !!parentUser.isBanned,
          createdAt: parentUser.createdAt || null,
          totalMinedClaims: Number(parentUser.totalMinedClaims || 0) || Math.floor(Number(parentUser.totalMinedCoins || 0) / 10),
          tasksCompletedCount: Array.isArray(parentUser.completedTasks) ? parentUser.completedTasks.length : 0,
          adMissionsCompleted: Number(parentUser.adMissionsCompleted || 0),
          watchAdsCount: Number(parentUser.totalAdsWatched || 0),
          watchAdsEarnedCoins: Number(parentUser.totalAdsWatched || 0) * 10
        } : null;

        const mappedRefs = referrals.map(u => ({
          id: String(u._id),
          telegramId: String(u.telegramId),
          name: (u.firstName || "") + (u.lastName ? " " + u.lastName : "") || "Miner",
          username: u.username ? ("@" + u.username) : "N/A",
          photoUrl: u.photoUrl || "",
          balance: Number(u.balance || 0),
          minerLevel: u.minerLevel || u.level || 1,
          totalAdsWatched: Number(u.totalAdsWatched || 0),
          isBanned: !!u.isBanned,
          isIdentityVerified: !!u.isIdentityVerified,
          referralRewarded: !!u.referralRewarded,
          createdAt: u.createdAt || null,
          totalMinedClaims: Number(u.totalMinedClaims || 0) || Math.floor(Number(u.totalMinedCoins || 0) / 10),
          tasksCompletedCount: Array.isArray(u.completedTasks) ? u.completedTasks.length : 0,
          adMissionsCompleted: Number(u.adMissionsCompleted || 0),
          watchAdsCount: Number(u.totalAdsWatched || 0),
          watchAdsEarnedCoins: Number(u.totalAdsWatched || 0) * 10
        }));

        res.status(200).json({
          ok: true,
          user: parentInfo,
          parentUser: parentInfo,
          totalReferrals: mappedRefs.length,
          referrals: mappedRefs
        });
        return;
      }

      // 3b. High Risk Users List (Fraud Risk Score 80% - 100%)
      if (action === "high_risk_users") {
        const candidates = await usersCol.find({
          $or: [
            { isFakeAdBypasser: true },
            { permanentWarning: true },
            { isHighRiskHacker: true },
            { balance: { $lt: 0 } },
            { isSuspendedMultipleAccount: true },
            { isSuspicious: true },
            { deviceViolationsCount: { $gt: 0 } },
            { adSkipUnder9sStrikes: { $gt: 0 } },
            { spinUnder5sStrikes: { $gte: 3 } },
            { securityFlag: { $exists: true, $ne: "" } },
            { suspiciousReason: { $regex: "tamper|bot|hack|exploit|script", $options: "i" } }
          ]
        }).sort({ balance: 1 }).limit(200).toArray();

        const mapped = candidates.map(u => ({
          id: String(u._id),
          telegramId: String(u.telegramId),
          name: (u.firstName || "") + (u.lastName ? " " + u.lastName : "") || "Miner",
          username: u.username ? ("@" + u.username) : "N/A",
          photoUrl: u.photoUrl || "",
          balance: Number(u.balance || 0),
          minerLevel: u.minerLevel || u.level || 1,
          recruitsCount: Number(u.recruitsCount || 0),
          refEarnings: Number(u.refEarnings || 0),
          totalAdsWatched: Number(u.totalAdsWatched || 0),
          spinTickets: Number(u.spinTickets || 0),
          spinUnder5sStrikes: Number(u.spinUnder5sStrikes || 0),
          adSkipUnder9sStrikes: Number(u.adSkipUnder9sStrikes || 0),
          fraudRiskScore: calculateFraudRiskScore(u),
          isBanned: !!u.isBanned,
          banReason: u.banReason || "",
          isSuspicious: !!u.isSuspicious,
          suspiciousReason: u.suspiciousReason || "",
          isHighRiskHacker: !!u.isHighRiskHacker,
          isFakeAdBypasser: !!u.isFakeAdBypasser,
          permanentWarning: !!u.permanentWarning,
          securityFlag: u.securityFlag || "",
          isSuspendedMultipleAccount: !!u.isSuspendedMultipleAccount,
          deviceViolationsCount: Number(u.deviceViolationsCount || 0),
          penaltyNotice: u.penaltyNotice || "",
          registeredIp: u.registeredIp || u.lastIp || "N/A",
          boundWalletAddress: u.boundWalletAddress || null,
          accountLocked: !!u.accountLocked,
          velocityFlaggedAt: u.velocityFlaggedAt || null,
          velocityFlaggedReason: u.velocityFlaggedReason || "",
          bannedAt: u.bannedAt || null,
          dataPurged: !!u.dataPurged,
          purgedAt: u.purgedAt || null,
          createdAt: u.createdAt || null
        })).filter(u => u.fraudRiskScore >= 80 && u.fraudRiskScore <= 100);

        const unbannedCount = mapped.filter(u => !u.isBanned).length;
        const bannedCount = mapped.filter(u => u.isBanned).length;

        res.status(200).json({
          ok: true,
          users: mapped,
          totalHighRisk: mapped.length,
          unbannedCount,
          bannedCount
        });
        return;
      }

      // 4. Tasks List (Strictly show active/paid tasks - exclude unpaid, cancelled, or pending payment tasks)
      if (action === "tasks") {
        // Auto-purge tasks that reached 100% completion 24 hours ago
        await purgeExpiredCompletedTasks(tasksCol);

        // Auto-cleanup any abandoned unpaid/cancelled task drafts created by non-admins
        tasksCol.deleteMany({
          paid: { $ne: true },
          creatorId: { $ne: "admin" },
          status: { $in: ["pending_payment", "declined", "cancelled"] }
        }).catch(() => {});

        const customTasks = await tasksCol
          .find({
            status: { $nin: ["pending_payment", "declined", "cancelled"] },
            $or: [
              { creatorId: "admin" },
              { paid: true }
            ]
          })
          .sort({ createdAt: -1 })
          .toArray();

        const mapped = customTasks.map(t => {
          const completedCount = (t.completedBy || []).length;
          const target = t.targetCount === 99999999 || !t.targetCount ? "Unlimited" : t.targetCount;
          const isCompleted = target !== "Unlimited" && completedCount >= target;
          let purgeRemainingHours = null;
          if (isCompleted && t.completedAt) {
            const passedMs = Date.now() - (typeof t.completedAt === "number" ? t.completedAt : new Date(t.completedAt).getTime());
            const leftMs = Math.max(0, require("../lib/constants").getTaskPurgeWindowMs(t) - passedMs);
            purgeRemainingHours = Math.max(1, Math.ceil(leftMs / (60 * 60 * 1000)));
          }

          return {
            id: String(t._id),
            title: t.title,
            link: t.link,
            type: t.type || "normal",
            reward: 10,
            targetCount: target,
            completedCount: completedCount,
            status: isCompleted ? "completed" : (t.status || "active"),
            isCompleted: isCompleted,
            purgeRemainingHours: purgeRemainingHours,
            creatorId: t.creatorId,
            createdAt: t.createdAt,
            completedAt: t.completedAt || null
          };
        });

        const appSetting = await db.collection("settings").findOne({ key: "app_settings" });
        const watchAdReward = (appSetting && typeof appSetting.watchAdReward === "number" && appSetting.watchAdReward > 0) ? appSetting.watchAdReward : 10;
        const coinPriceUsd = (appSetting && typeof appSetting.coinPriceUsd === "number" && appSetting.coinPriceUsd > 0) ? appSetting.coinPriceUsd : 0.00003;
        const adMissionReward = (appSetting && typeof appSetting.adMissionReward === "number" && appSetting.adMissionReward > 0) ? appSetting.adMissionReward : 20;
        const dailyRequestLimit = (appSetting && typeof appSetting.dailyRequestLimit === "number" && appSetting.dailyRequestLimit > 0) ? appSetting.dailyRequestLimit : 2500;

        res.status(200).json({ ok: true, tasks: mapped, watchAdReward, coinPriceUsd, adMissionReward, dailyRequestLimit });
        return;
      }

      // 5. App & Ad Reward Settings
      if (action === "app_settings" || action === "ad_settings") {
        const appSetting = await db.collection("settings").findOne({ key: "app_settings" });
        const watchAdReward = (appSetting && typeof appSetting.watchAdReward === "number" && appSetting.watchAdReward > 0) ? appSetting.watchAdReward : 10;
        const coinPriceUsd = (appSetting && typeof appSetting.coinPriceUsd === "number" && appSetting.coinPriceUsd > 0) ? appSetting.coinPriceUsd : 0.00003;
        const adMissionReward = (appSetting && typeof appSetting.adMissionReward === "number" && appSetting.adMissionReward > 0) ? appSetting.adMissionReward : 20;
        const dailyRequestLimit = (appSetting && typeof appSetting.dailyRequestLimit === "number" && appSetting.dailyRequestLimit > 0) ? appSetting.dailyRequestLimit : 2500;
        const rawPayoutChannelId = (appSetting && appSetting.payoutChannelId) || process.env.PAYOUT_CHANNEL_ID || "@hoocoohpaylogs";
        const payoutChannelId = normalizeChannelUsername(rawPayoutChannelId);
        if (appSetting && appSetting.payoutChannelId && appSetting.payoutChannelId !== payoutChannelId) {
          await db.collection("settings").updateOne({ key: "app_settings" }, { $set: { payoutChannelId } }).catch(() => {});
        }
        res.status(200).json({ ok: true, watchAdReward, coinPriceUsd, tonPerUsd: (appSetting && typeof appSetting.tonPerUsd === "number") ? appSetting.tonPerUsd : 1.0, adMissionReward, dailyRequestLimit, payoutChannelId, payoutCurrency: (appSetting && appSetting.payoutCurrency) || "USDT" });
        return;
      }

      // 5. Bot & Webhook Settings
      if (action === "bot_settings") {
        const rawHost = req.headers["x-forwarded-host"] || req.headers.host || "treasuremine.fun";
        const host = rawHost.split(",")[0].trim();
        const webhookUrl = `https://${host}/api/webhook`;
        const setting = await db.collection("settings").findOne({ key: "bot_settings" });
        const adminIds = await getAdminTelegramIds(db);

        let webhookInfo = null;
        if (botToken) {
          try {
            const whRes = await fetch(`https://api.telegram.org/bot${botToken}/getWebhookInfo`);
            webhookInfo = await whRes.json();
          } catch(e){}
        }

        res.status(200).json({
          ok: true,
          hasBotToken: !!botToken,
          webhookUrl,
          webhookInfo,
          envAdminId: process.env.ADMIN_TELEGRAM_ID || null,
          dbAdminId: setting ? setting.adminTelegramId : null,
          registeredAdmins: Array.from(adminIds)
        });
        return;
      }

      // 5b. Auto-Pay & Hot Wallet Status Diagnostics
      if (action === "autopay_status" || action === "hot_wallet_status") {
        const status = await getTonAutoPayStatus(db);
        res.status(200).json({ ok: true, status });
        return;
      }

      if (action === "setup_indexes") {
        const {
          USER_INACTIVITY_TTL_SECONDS,
          USER_BANNED_TTL_SECONDS,
          WITHDRAWAL_REJECTED_TTL_SECONDS,
          IP_REGISTRY_TTL_SECONDS,
          IP_VELOCITY_TTL_SECONDS,
          CAPTCHA_TTL_SECONDS,
          VERIFICATION_CODES_TTL_SECONDS,
          BROADCAST_DELIVERIES_TTL_SECONDS,
          ADMIN_STATE_TTL_SECONDS
        } = require("../lib/constants");

        async function safeIndex(colName, spec, options = {}) {
          const col = db.collection(colName);
          try {
            await col.createIndex(spec, options);
            return { index: `${colName}.${JSON.stringify(spec)}`, ok: true };
          } catch (err) {
            if (err.codeName === "IndexOptionsConflict" || (err.message && err.message.includes("already exists with different options"))) {
              try {
                if (options.name) await col.dropIndex(options.name);
                await col.createIndex(spec, options);
                return { index: `${colName}.${JSON.stringify(spec)}`, ok: true, note: "Recreated after dropping conflict" };
              } catch (dropErr) {
                return { index: `${colName}.${JSON.stringify(spec)}`, ok: false, error: dropErr.message };
              }
            }
            return { index: `${colName}.${JSON.stringify(spec)}`, ok: false, error: err.message };
          }
        }

        const steps = [
          ["users.telegramId", () => safeIndex("users", { telegramId: 1 })],
          ["users.totalMinedCoins+minerLevel", () => safeIndex("users", { totalMinedCoins: -1, minerLevel: -1 })],
          ["users.recruitsCount", () => safeIndex("users", { recruitsCount: -1 })],
          ["users.referredBy", () => safeIndex("users", { referredBy: 1 })],
          ["users.isBanned", () => safeIndex("users", { isBanned: 1 })],
          ["users safe TTL (ghost-only, legacy balance-deleting TTLs dropped)", async () => { const r = await require("../lib/ttlManager").ensureSafeTtlIndexes(db, { force: true }); return { index: "users.ttlExpireAt (guarded)", ok: !!(r && r.ok), note: (r && r.report || []).join(" | ") }; }],
          ["withdrawals.telegramId+status", () => safeIndex("withdrawals", { telegramId: 1, status: 1 })],
          ["withdrawals.telegramId+createdAt", () => safeIndex("withdrawals", { telegramId: 1, createdAt: -1 })],
          ["withdrawals.status+createdAt", () => safeIndex("withdrawals", { status: 1, createdAt: -1 })],
          ["withdrawals.purgeAt (TTL auto-clean excess)", () => safeIndex("withdrawals", { purgeAt: 1 }, { expireAfterSeconds: 0, sparse: true, name: "ttl_withdrawals_purge_excess" })],
          ["withdrawals.rejectedAtDate (partial TTL 90d, status:REJECTED only)", () => safeIndex("withdrawals", { rejectedAtDate: 1 }, { expireAfterSeconds: WITHDRAWAL_REJECTED_TTL_SECONDS, partialFilterExpression: { status: "REJECTED" }, name: "ttl_withdrawals_rejected_90d" })],
          ["ipSignupVelocity.updatedAt (TTL 24h)", () => safeIndex("ipSignupVelocity", { updatedAt: 1 }, { expireAfterSeconds: IP_VELOCITY_TTL_SECONDS, name: "ttl_ip_signup_velocity_24h" })],
          ["ipRegistry.lastSeenAt (TTL 120d)", () => safeIndex("ipRegistry", { lastSeenAt: 1 }, { expireAfterSeconds: IP_REGISTRY_TTL_SECONDS, name: "ttl_ip_registry_120d" })],
          ["ipRegistry.userId", () => safeIndex("ipRegistry", { userId: 1 })],
          ["captcha_tokens.createdAtDate (TTL 10m)", () => safeIndex("captcha_tokens", { createdAtDate: 1 }, { expireAfterSeconds: CAPTCHA_TTL_SECONDS, name: "ttl_captcha_tokens_10m" })],
          ["captcha_challenges.createdAtDate (TTL 10m)", () => safeIndex("captcha_challenges", { createdAtDate: 1 }, { expireAfterSeconds: CAPTCHA_TTL_SECONDS, name: "ttl_captcha_challenges_10m" })],
          ["user_verification_codes.createdAtDate (TTL 1h)", () => safeIndex("user_verification_codes", { createdAtDate: 1 }, { expireAfterSeconds: VERIFICATION_CODES_TTL_SECONDS, name: "ttl_verification_codes_1h" })],
          ["adminState.updatedAt (TTL 1h)", () => safeIndex("adminState", { updatedAt: 1 }, { expireAfterSeconds: ADMIN_STATE_TTL_SECONDS, name: "ttl_admin_state_1h" })],
          ["tasks.status+createdAt", () => safeIndex("tasks", { status: 1, createdAt: -1 })],
          ["tasks.purgeAt (TTL 24h on 100% completion)", () => safeIndex("tasks", { purgeAt: 1 }, { expireAfterSeconds: 0, sparse: true, name: "ttl_tasks_purge_24h" })]
        ];

        const results = [];
        for (const [name, fn] of steps) {
          try {
            const r = await fn();
            results.push({ name, ...r });
          } catch(e) {
            results.push({ name, ok: false, error: e.message });
          }
        }
        const failed = results.filter(r => !r.ok);
        res.status(200).json({ ok: failed.length === 0, total: results.length, successCount: results.length - failed.length, failedCount: failed.length, results });
        return;
      }

      if (String(action).indexOf("giveaway_") === 0) {
        const gr = await require("../lib/giveaway").adminAction(db, botToken, action, req.query || {});
        res.status(gr.status).json(gr.json);
        return;
      }

      if (String(action).indexOf("mailing_") === 0) {
        const mr = await require("../lib/botMailing").adminAction(db, botToken, action, req.query || {});
        res.status(mr.status).json(mr.json);
        return;
      }

      res.status(400).json({ error: "Unknown GET action" });
      return;
    }

    // ==========================================
    // POST Requests: Actions (Approve, Reject, Ban, Unban, Funds, Broadcast, Tasks)
    // ==========================================
    if (req.method === "POST") {
      const { action } = req.body || {};

      if (String(action || "").indexOf("giveaway_") === 0) {
        const gr = await require("../lib/giveaway").adminAction(db, botToken, action, req.body || {});
        res.status(gr.status).json(gr.json);
        return;
      }

      if (String(action || "").indexOf("mailing_") === 0) {
        const mr = await require("../lib/botMailing").adminAction(db, botToken, action, req.body || {});
        res.status(mr.status).json(mr.json);
        return;
      }

      // 1. Approve Withdrawal
      if (action === "lock_payouts") {
        lockPayouts();
        res.status(200).json({ ok: true, locked: true });
        return;
      }
      if (action === "payout_lock_status") {
        res.status(200).json({ ok: true, pinEnabled: isPayoutPinEnabled(), locked: isPayoutLocked() });
        return;
      }
      if (action === "unlock_payouts") {
        const r = unlockPayouts((req.body || {}).pin);
        res.status(r.ok ? 200 : 403).json(r);
        return;
      }

      if (action === "approve_withdrawal") {
        const { withdrawalId, txHash } = req.body || {};
        if (!withdrawalId) {
          res.status(400).json({ error: "withdrawalId required" });
          return;
        }
        if (!txHash && isPayoutLocked()) {
          res.status(403).json({ error: "Payouts are locked. Enter the payout PIN.", pinRequired: true });
          return;
        }

        let objId;
        try { objId = new ObjectId(withdrawalId); } catch(e){ objId = null; }
        const wQuery = objId ? { _id: objId } : { _id: withdrawalId };

        const w = await withdrawalsCol.findOne(wQuery);
        if (!w) {
          res.status(404).json({ error: "Withdrawal not found" });
          return;
        }

        // If this withdrawal ALREADY has a confirmed on-chain txHash, finalize it to APPROVED immediately!
        if (w.txHash && String(w.txHash).trim()) {
          const paidTx = String(w.txHash).trim();
          await withdrawalsCol.updateOne(wQuery, {
            $set: { status: "APPROVED", approvedAt: Date.now() },
            $unset: { processingAt: "", channelPosting: "" }
          }).catch(() => {});
          res.status(200).json({ ok: true, message: `Withdrawal has already been paid on-chain (${paidTx.slice(0, 8)}...) and is now APPROVED!`, tonAmount: w.tonAmount, txHash: paidTx });
          return;
        }

        // Auto-recover stale PROCESSING lock (>60s old)
        if (w.status === "PROCESSING") {
          if (Date.now() - (w.processingAt || 0) > 60000) {
            await withdrawalsCol.updateOne(wQuery, { $set: { status: "PENDING" }, $unset: { processingAt: "" } });
            w.status = "PENDING";
          } else {
            res.status(400).json({ error: "Payout transaction is currently processing on-chain. Please wait a few moments for block confirmation." });
            return;
          }
        }

        if (w.status === "APPROVED") {
          res.status(400).json({ error: "Withdrawal has already been APPROVED. Cannot approve again." });
          return;
        }

        if (w.status === "REJECTED") {
          res.status(400).json({ error: "Withdrawal has already been REJECTED. Cannot approve again." });
          return;
        }

        const isStaleProcessing = w.status === "PROCESSING" && !w.txHash && (Date.now() - (Number(w.processingAt) || 0) > 90000);
        if (w.status !== "PENDING" && !isStaleProcessing) {
          res.status(400).json({ error: `Withdrawal has already been processed (Current status: ${w.status}). Cannot approve again.` });
          return;
        }

        const appSettingDoc = await db.collection("settings").findOne({ key: "app_settings" }).catch(() => null);
        const payoutCurrency = (appSettingDoc && appSettingDoc.payoutCurrency) || "USDT";
        const TON_PER_USD_POST = (appSettingDoc && typeof appSettingDoc.tonPerUsd === "number" && appSettingDoc.tonPerUsd > 0) ? appSettingDoc.tonPerUsd : 1.0;
        const now = Date.now();
        const usdtVal = Number((w.usdtAmount !== undefined ? w.usdtAmount : ((w.amount || 0) * 0.00003)).toFixed(4));
        const tonVal = w.tonAmount !== undefined ? Number(w.tonAmount) : Number((usdtVal * TON_PER_USD_POST).toFixed(4));
        const payAmt = (payoutCurrency === "USDT") ? usdtVal : tonVal;
        let finalTx = txHash ? txHash.trim() : "";
        let autoPaySuccess = false;
        let autoPayMsg = "";

        // Check if this specific withdrawal was ALREADY paid on-chain (prevent duplicate send)
        if (!finalTx && w.txHash && String(w.txHash).trim()) {
          finalTx = String(w.txHash).trim();
          autoPaySuccess = true;
          autoPayMsg = "Already confirmed on-chain (re-using txHash)";
        }

        // ATOMIC CLAIM: move PENDING (or stale PROCESSING > 90s) -> PROCESSING
        const claimFilter = {
          ...wQuery,
          $or: [
            { status: "PENDING" },
            { status: "PROCESSING", txHash: { $in: ["", null] }, processingAt: { $lt: now - 90000 } }
          ]
        };
        const claimPayoutRes = await withdrawalsCol.updateOne(
          claimFilter,
          { $set: { status: "PROCESSING", processingAt: now } }
        );
        if (!claimPayoutRes || claimPayoutRes.modifiedCount === 0) {
          if (!(w.status === "PROCESSING" && finalTx)) {
            res.status(400).json({ error: "Withdrawal has already been processed or is being processed right now." });
            return;
          }
        }
        const releasePayoutClaim = async () => {
          try { await withdrawalsCol.updateOne({ ...wQuery, status: "PROCESSING" }, { $set: { status: "PENDING" }, $unset: { processingAt: "" } }); } catch (e) {}
        };

        // 1. STRICT ON-CHAIN REQUIREMENT: Payout MUST be executed and confirmed on-chain FIRST!
        if (!finalTx) {
          let autoPayRes;
          try {
            const payoutMemo = (w && (w.memo || w.comment)) ? String(w.memo || w.comment).trim() : `TREASURE Payout UID ${w.telegramId}`;
            autoPayRes = await dispatchTonPayout(w.walletAddress, payAmt, payoutMemo, db, payoutCurrency);
          } catch (payErr) {
            await releasePayoutClaim();
            const errText = payErr && payErr.message ? payErr.message : String(payErr);
            try {
              await withdrawalsCol.updateOne(
                wQuery,
                { $set: { lastAutoPayError: errText, lastAutoPayAttemptAt: now } }
              );
            } catch (_) {}
            res.status(500).json({ error: `Auto-pay error: ${errText}` });
            return;
          }

          // Strictly check if payment actually left wallet on-chain
          if (!autoPayRes || !autoPayRes.isConfigured || !autoPayRes.success || !autoPayRes.txHash) {
            await releasePayoutClaim();
            const haltReason = (autoPayRes && (autoPayRes.message || autoPayRes.error)) || `Auto-pay failed (${payoutCurrency} was NOT sent on-chain)`;
            try {
              await withdrawalsCol.updateOne(
                wQuery,
                { $set: { lastAutoPayError: haltReason, lastAutoPayAttemptAt: now } }
              );
            } catch (_) {}
            res.status(400).json({
              error: `Auto-Pay failed (${payoutCurrency} NOT sent): ${haltReason}`,
              isAddressInvalid: autoPayRes ? !!autoPayRes.isAddressInvalid : false,
              autoPayError: autoPayRes ? (autoPayRes.error || haltReason) : "UNKNOWN_ERROR"
            });
            return;
          }

          finalTx = autoPayRes.txHash;
          autoPaySuccess = true;
          autoPayMsg = autoPayRes.message || "On-chain transfer confirmed";

          // Persist txHash immediately in database to guarantee single payout
          await withdrawalsCol.updateOne(wQuery, {
            $set: { txHash: finalTx, tonAmount: tonVal, usdtAmount: usdtVal, paidCurrency: payoutCurrency, paidOnChainAt: now }
          }).catch(() => {});
        } else {
          autoPaySuccess = true;
          if (!autoPayMsg) autoPayMsg = "Using confirmed on-chain transaction";
        }

        // 2. POST TO PAYOUT LOGS CHANNEL & NOTIFY USER FIRST (Only after wallet payment succeeded!)
        let userDoc = null;
        let channelPostSuccess = false;
        let channelPostErr = null;
        let channelId = "@hoocoohpaylogs";

        // Check if channel post was ALREADY sent for this withdrawal OR for this transaction hash:
        let alreadyChannelPosted = Boolean(w.channelPosted || w.channelPostMessageId);
        if (!alreadyChannelPosted && finalTx) {
          const existingPosted = await withdrawalsCol.findOne({
            txHash: finalTx,
            channelPosted: true
          });
          if (existingPosted) {
            alreadyChannelPosted = true;
          }
        }
        if (alreadyChannelPosted) {
          channelPostSuccess = true;
        }

        if (botToken) {
          try {
            userDoc = await usersCol.findOne({
              $or: [
                { telegramId: String(w.telegramId) },
                { telegramId: Number(w.telegramId) }
              ]
            });

            const rawName = userDoc?.username 
              ? `@${userDoc.username}` 
              : (userDoc?.firstName ? `${userDoc.firstName}${userDoc.lastName ? ' ' + userDoc.lastName : ''}` : `Miner_${String(w.telegramId).slice(-4)}`);
            const displayName = escapeHtml(rawName);

            const txUrl = `https://tonviewer.com/transaction/${encodeURIComponent(finalTx)}`;
            const txLinkHtml = `<a href="${txUrl}">View Transaction</a>`;

            // Post to Payout Logs Channel ONLY if not already posted
            const appSettingDoc = await db.collection("settings").findOne({ key: "app_settings" }).catch(() => null);
            const rawChannelId = (appSettingDoc && appSettingDoc.payoutChannelId) || process.env.PAYOUT_CHANNEL_ID || "@hoocoohpaylogs";
            channelId = normalizeChannelUsername(rawChannelId);

            if (!alreadyChannelPosted) {
              // Atomic claim on channel posting for this specific withdrawal
              const channelClaim = await withdrawalsCol.updateOne(
                { ...wQuery, channelPosted: { $ne: true }, channelPosting: { $ne: true } },
                { $set: { channelPosting: true, channelPostingAt: now } }
              );

              if (channelClaim && channelClaim.modifiedCount > 0) {
                const paidCurrency = w.paidCurrency || payoutCurrency;
                const displayAmountPaid = paidCurrency === "USDT" 
                  ? `<b>${usdtVal.toFixed(2)} USDT</b>` 
                  : `<b>${tonVal.toFixed(4)} TON</b>`;

                const channelMsg = 
`<tg-emoji emoji-id="5461151367559141950">🎉</tg-emoji> <b>New Payout Confirmed!</b> <tg-emoji emoji-id="5461151367559141950">🎉</tg-emoji>\n\n` +
`<tg-emoji emoji-id="5453957997418004470">👥</tg-emoji> <b>Miner:</b> ${displayName}\n` +
`💎 <b>Amount Paid:</b> ${displayAmountPaid} (${Number(w.amount).toLocaleString()} TREASURE Coins)\n` +
`<tg-emoji emoji-id="5409048419211682843">💵</tg-emoji> <b>Value:</b> $${usdtVal.toFixed(2)} USDT\n` +
`<tg-emoji emoji-id="5386367538735104399">⌛</tg-emoji> <b>Wallet address:</b>\n` +
`<code>${escapeHtml(w.walletAddress)}</code>\n` +
`<tg-emoji emoji-id="5271604874419647061">🔗</tg-emoji> <b>On-Chain Proof:</b> ${txLinkHtml}\n\n` +
`<tg-emoji emoji-id="5355051922862653659">🤖</tg-emoji> <b>Bot:</b> @treasure_hunt12_bot`;

                try {
                  const chSendRes = await sendTelegramMsg(botToken, channelId, channelMsg, {
                    reply_markup: {
                      inline_keyboard: [
                        [{ text: "🚀 Open @treasure_hunt12_bot", url: "https://t.me/treasure_hunt12_bot" }]
                      ]
                    }
                  });
                  channelPostSuccess = !!(chSendRes && chSendRes.ok);
                  const channelMsgId = chSendRes?.result?.message_id || null;
                  if (channelPostSuccess) {
                    await withdrawalsCol.updateOne(wQuery, {
                      $set: { channelPosted: true, channelPostMessageId: channelMsgId, channelTarget: channelId },
                      $unset: { channelPosting: "" }
                    }).catch(() => {});
                  } else {
                    channelPostErr = chSendRes?.error || "Unknown channel posting error";
                    await withdrawalsCol.updateOne(wQuery, { $unset: { channelPosting: "" } }).catch(() => {});
                    console.warn("[Payout Channel] Could not post to", channelId, ":", channelPostErr);
                  }
                } catch (postEx) {
                  channelPostErr = postEx && postEx.message ? postEx.message : String(postEx);
                  await withdrawalsCol.updateOne(wQuery, { $unset: { channelPosting: "" } }).catch(() => {});
                  console.warn("[Payout Channel] Exception posting to", channelId, ":", channelPostErr);
                }
              } else {
                channelPostSuccess = true;
              }
            }

            // Send 1:1 notification to withdrawing user ONLY if not already notified
            if (w.telegramId && !w.userNotified) {
              const paidCurrency = w.paidCurrency || payoutCurrency;
              const displayPaid = paidCurrency === "USDT" ? `${usdtVal.toFixed(2)} USDT` : `${tonVal.toFixed(4)} TON`;
              const userMsg = 
`✅ <b>Withdrawal Approved!</b>\n\n` +
`🪙 <b>${Number(w.amount).toLocaleString()} TREASURE Coins sent!</b>\n` +
`💎 <b>Amount:</b> ${displayPaid} ($${usdtVal.toFixed(2)} USDT)\n` +
`🔗 <a href="${txUrl}">View Transaction</a>`;

              await sendTelegramMsg(botToken, w.telegramId, userMsg, {
                buttonText: "🔗 View Transaction",
                buttonUrl: txUrl
              }).then(res => {
                if (res && res.ok) {
                  withdrawalsCol.updateOne(wQuery, { $set: { userNotified: true } }).catch(() => {});
                }
              }).catch(e => console.warn("User notification warning:", e.message));
            }
          } catch (notifErr) {
            console.error("Payout notification error:", notifErr);
          }
        }

        // 3. FINALIZE IN DATABASE: Mark APPROVED ONLY AFTER payment and channel post attempt!
        const approveUpdateRes = await withdrawalsCol.updateOne(
          { ...wQuery, status: { $in: ["PROCESSING", "PENDING"] } },
          {
            $set: {
              status: "APPROVED",
              tonAmount: tonVal,
              txHash: finalTx,
              approvedAt: now,
              channelPosted: Boolean(channelPostSuccess || alreadyChannelPosted),
              channelTarget: channelId || "@hoocoohpaylogs",
              channelPostError: channelPostErr
            },
            $unset: { processingAt: "", channelPosting: "" }
          }
        );

        if (approveUpdateRes.matchedCount === 0) {
          res.status(400).json({ error: "Withdrawal has already been processed or is no longer pending." });
          return;
        }

        // 4. Referral Commission Crediting (5%)
        try {
          if (!userDoc) {
            userDoc = await usersCol.findOne({
              $or: [
                { telegramId: String(w.telegramId) },
                { telegramId: Number(w.telegramId) }
              ]
            });
          }
          await creditReferralWithdrawalCommission(db, botToken, w, userDoc);
        } catch (comErr) {
          console.error("Referral commission error in admin.js:", comErr);
        }

        res.status(200).json({ 
          ok: true, 
          message: channelPostSuccess 
            ? `Withdrawal of ${tonVal} TON approved and posted to channel successfully!`
            : `Withdrawal of ${tonVal} TON approved!` + (channelPostErr ? ` (Channel post note: ${channelPostErr})` : ""), 
          tonAmount: tonVal, 
          txHash: finalTx,
          channelPosted: channelPostSuccess,
          channelTarget: channelId || "@hoocoohpaylogs",
          channelPostError: channelPostErr,
          autoPaySuccess,
          autoPayMsg
        });
        return;
      }

      if (action === "reject_withdrawal") {
        const { withdrawalId, reason } = req.body || {};
        if (!withdrawalId) {
          res.status(400).json({ error: "withdrawalId required" });
          return;
        }

        let objId;
        try { objId = new ObjectId(withdrawalId); } catch(e){ objId = null; }
        const wQuery = objId ? { _id: objId } : { _id: withdrawalId };

        const w = await withdrawalsCol.findOne(wQuery);
        if (!w) {
          res.status(404).json({ error: "Withdrawal not found" });
          return;
        }

        if (w.status === "PROCESSING" && (Date.now() - (w.processingAt || 0) > 60000)) {
          await withdrawalsCol.updateOne(wQuery, { $set: { status: "PENDING" }, $unset: { processingAt: "" } });
          w.status = "PENDING";
        }

        if (w.status !== "PENDING") {
          res.status(400).json({ error: `Withdrawal has already been processed (Current status: ${w.status}). Cannot refund again.` });
          return;
        }

        const now = Date.now();
        const refundAmt = Number(w.amount || 0);
        const rejReason = (reason || "Review failed / suspicious activity").trim();

        // Atomically update withdrawal ONLY if it is still PENDING
        const rejectUpdateRes = await withdrawalsCol.updateOne(
          { ...wQuery, status: "PENDING" },
          {
            $set: {
              status: "REJECTED",
              reason: rejReason,
              rejectedAt: now,
              rejectedAtDate: new Date()
            }
          }
        );

        // If another concurrent request already processed this withdrawal, abort refund
        if (rejectUpdateRes.matchedCount === 0 || rejectUpdateRes.modifiedCount === 0) {
          res.status(400).json({ error: "Withdrawal has already been processed or is no longer pending." });
          return;
        }

        // Refund coins to user EXACTLY ONCE
        const tid = String(w.telegramId);
        const numId = Number(w.telegramId);
        await usersCol.updateOne(
          { $or: [{ telegramId: tid }, ...(numId ? [{ telegramId: numId }] : [])] },
          { $inc: { balance: refundAmt } }
        );

        // Notify user via Telegram Bot
        if (botToken && w.telegramId) {
          const msg = `⚠️ <b>Withdrawal Rejected & Refunded</b>\n\nYour request for <b>${refundAmt.toLocaleString()} Coins</b> was rejected.\n<b>Reason:</b> ${rejReason}\n\nYour <b>${refundAmt.toLocaleString()} TREASURE Coins</b> have been returned to your miner balance.`;
          sendTelegramMsg(botToken, w.telegramId, msg);
        }

        res.status(200).json({ ok: true, message: `Withdrawal rejected and ${refundAmt.toLocaleString()} coins refunded to user.` });
        return;
      }

      // Reset any withdrawal back to PENDING (for fixing payout mismatches or re-sending)
      if (action === "reset_withdrawal_to_pending" || action === "reset_withdrawal") {
        const { withdrawalId } = req.body || {};
        if (!withdrawalId) {
          res.status(400).json({ error: "withdrawalId required" });
          return;
        }

        let objId;
        try { objId = new ObjectId(withdrawalId); } catch(e){ objId = null; }
        const wQuery = objId ? { _id: objId } : { _id: withdrawalId };

        const w = await withdrawalsCol.findOne(wQuery);
        if (!w) {
          res.status(404).json({ error: "Withdrawal not found" });
          return;
        }

        await withdrawalsCol.updateOne(wQuery, {
          $set: { status: "PENDING" },
          $unset: { txHash: "", processingAt: "", lastAutoPayError: "", channelPosted: "", approvedAt: "" }
        });

        res.status(200).json({ ok: true, message: "Withdrawal status reset to PENDING successfully. You can now re-approve it with the exact on-chain payout." });
        return;
      }

      // 2b. Ban All Suspicious Withdrawals
      if (action === "ban_all_suspicious_withdrawals") {
        const pendingWithdrawals = await withdrawalsCol.find({ status: "PENDING" }).toArray();
        if (pendingWithdrawals.length === 0) {
          res.status(200).json({ ok: true, count: 0, message: "No pending withdrawals to review." });
          return;
        }

        const userIds = [...new Set(pendingWithdrawals.map(w => String(w.telegramId)))];
        const foundUsers = await usersCol.find({
          $or: [
            { telegramId: { $in: userIds } },
            { telegramId: { $in: userIds.map(Number).filter(Boolean) } }
          ]
        }).toArray();

        const userMap = {};
        foundUsers.forEach(u => { userMap[String(u.telegramId)] = u; });

        const suspiciousWithdrawalIds = [];
        const suspiciousUserIds = new Set();

        for (const w of pendingWithdrawals) {
          const u = userMap[String(w.telegramId)] || {};
          const isSusp = Boolean(
            u.isSuspicious ||
            u.isHighRiskHacker ||
            u.isFakeAdBypasser ||
            (u.adSkipUnder9sStrikes > 0) ||
            w.isSuspicious ||
            w.isSuspiciousWithdrawalDistance
          );
          if (isSusp) {
            suspiciousWithdrawalIds.push(w._id);
            if (u._id) suspiciousUserIds.add(u._id);
          }
        }

        const validUserObjIds = [...suspiciousUserIds];
        const now = Date.now();

        if (validUserObjIds.length > 0) {
          await usersCol.updateMany(
            { _id: { $in: validUserObjIds } },
            {
              $set: {
                isBanned: true,
                banReason: "Suspicious / automated cluster activity banned by admin",
                bannedAt: now,
                bannedAtDate: new Date(),
                isSuspicious: true
              }
            }
          );
        }

        if (suspiciousWithdrawalIds.length > 0) {
          await withdrawalsCol.updateMany(
            { _id: { $in: suspiciousWithdrawalIds }, status: "PENDING" },
            {
              $set: {
                status: "REJECTED",
                reason: "Suspicious / high-risk activity detected. Request rejected and user banned.",
                rejectedAt: now,
                rejectedAtDate: new Date()
              }
            }
          );
        }

        res.status(200).json({
          ok: true,
          bannedUsersCount: validUserObjIds.length,
          rejectedWithdrawalsCount: suspiciousWithdrawalIds.length,
          message: `Successfully banned ${validUserObjIds.length} suspicious user(s) and rejected ${suspiciousWithdrawalIds.length} withdrawal(s)!`
        });
        return;
      }

      // 3. Ban User (and optionally reject pending withdrawal)
      if (action === "ban_user") {
        const { telegramId, reason, withdrawalId } = req.body || {};
        if (!telegramId) {
          res.status(400).json({ error: "telegramId required" });
          return;
        }

        const tid = String(telegramId);
        const numId = Number(telegramId);
        const banReason = (reason || "Violation of TREASURE Mine rules & anti-cheat policies").trim();

        await usersCol.updateMany(
          { $or: [{ telegramId: tid }, ...(numId ? [{ telegramId: numId }] : [])] },
          {
            $set: {
              isBanned: true,
              banReason: banReason,
              bannedAt: Date.now(),
              bannedAtDate: new Date(),
              dataPurged: false
            },
            $unset: { lastActiveAt: "" }
          }
        );

        // If from withdrawal, reject it only if still PENDING
        if (withdrawalId) {
          let objId;
          try { objId = new ObjectId(withdrawalId); } catch(e){ objId = null; }
          const targetWQuery = objId ? { _id: objId } : { _id: withdrawalId };
          await withdrawalsCol.updateOne(
            { ...targetWQuery, status: "PENDING" },
            { $set: { status: "REJECTED", reason: "User Banned: " + banReason, rejectedAt: Date.now() } }
          );
        }

        // Remove every other withdraw request of the banned user (paid APPROVED records are kept)
        await withdrawalsCol.deleteMany({
          telegramId: { $in: [tid, ...(numId ? [numId] : [])] },
          status: { $ne: "APPROVED" }
        });

        // Notify banned user
        if (botToken) {
          const msg = `⛔ <b>Account Suspended</b>\n\nYour TREASURE Mine account has been suspended.\n<b>Reason:</b> ${banReason}\n\n<i>⚠️ Notice: If this suspension is not lifted within 7 days, all your account progress, coins, and referrals will be permanently deleted while account remains suspended.</i>`;
          sendTelegramMsg(botToken, tid, msg);
        }

        res.status(200).json({ ok: true, message: `User ${tid} has been permanently banned.` });
        return;
      }

      // Ban a user together with everyone they directly referred (dryRun=true only counts, changes nothing)
      if (action === "ban_user_with_referrals") {
        const { telegramId, reason, withdrawalId, dryRun } = req.body || {};
        const tid = String(telegramId || "").trim();
        if (!/^\d{3,20}$/.test(tid)) {
          res.status(400).json({ error: "Valid telegramId required" });
          return;
        }
        const numId = Number(tid);
        const refFilter = { referredBy: { $in: [tid, numId] }, telegramId: { $nin: [tid, numId] } };
        const referred = await usersCol.find(refFilter, { projection: { telegramId: 1, isBanned: 1 } }).limit(5000).toArray();
        const toBan = referred.filter((u) => u.isBanned !== true);

        if (dryRun === true) {
          res.status(200).json({ ok: true, dryRun: true, referralsTotal: referred.length, referralsToBan: toBan.length });
          return;
        }

        const banReason = String(reason || "Violation of TREASURE Mine rules & anti-cheat policies").trim();
        const now = Date.now();
        const banSet = { isBanned: true, banReason: banReason, bannedAt: now, bannedAtDate: new Date(), dataPurged: false };
        const ids = [tid, numId, ...toBan.flatMap((u) => [String(u.telegramId), Number(u.telegramId)])].filter(Boolean);

        await usersCol.updateMany({ telegramId: { $in: ids } }, { $set: banSet, $unset: { lastActiveAt: "" } });
        // Remove all their withdraw requests (paid APPROVED records are kept)
        await withdrawalsCol.deleteMany({ telegramId: { $in: ids }, status: { $ne: "APPROVED" } });
        if (botToken) {
          const msg = `⛔ <b>Account Suspended</b>\n\nYour TREASURE Mine account has been suspended.\n<b>Reason:</b> ${banReason}`;
          sendTelegramMsg(botToken, tid, msg);
        }
        res.status(200).json({ ok: true, bannedMain: tid, referralsBanned: toBan.length, message: `User ${tid} and ${toBan.length} referred users banned.` });
        return;
      }

      // 3b. Bulk Ban High Fraud Risk (80% - 100%) Users
      if (action === "bulk_ban_high_risk") {
        const candidates = await usersCol.find({
          isBanned: { $ne: true },
          $or: [
            { isFakeAdBypasser: true },
            { permanentWarning: true },
            { isHighRiskHacker: true },
            { balance: { $lt: 0 } },
            { isSuspendedMultipleAccount: true },
            { isSuspicious: true },
            { deviceViolationsCount: { $gt: 0 } },
            { adSkipUnder9sStrikes: { $gt: 0 } },
            { spinUnder5sStrikes: { $gte: 3 } },
            { securityFlag: { $exists: true, $ne: "" } },
            { suspiciousReason: { $regex: "tamper|bot|hack|exploit|script", $options: "i" } }
          ]
        }).toArray();

        // Strictly target users whose fraud risk score is between 80% and 100%
        const highRiskUsers = candidates.filter(u => {
          const score = calculateFraudRiskScore(u);
          return score >= 80 && score <= 100;
        });

        if (highRiskUsers.length === 0) {
          res.status(200).json({
            ok: true,
            bannedCount: 0,
            message: "No active users found with High Fraud Risk (80%-100%). All clean users are protected!"
          });
          return;
        }

        const targetIds = highRiskUsers.map(u => u._id);
        const banTimestamp = Date.now();
        const banDate = new Date();
        const banReason = "Permanent ban: High Fraud Risk Score (80%-100%) detected (automated bot/tampering/multi-account exploit)";

        const banResult = await usersCol.updateMany(
          { _id: { $in: targetIds }, isBanned: { $ne: true } },
          {
            $set: {
              isBanned: true,
              banReason: banReason,
              bannedAt: banTimestamp,
              bannedAtDate: banDate,
              dataPurged: false
            },
            $unset: { lastActiveAt: "" }
          }
        );

        // Reject any pending withdrawals from these high-risk users
        const tgIds = highRiskUsers.map(u => String(u.telegramId)).filter(Boolean);
        if (tgIds.length > 0) {
          await withdrawalsCol.updateMany(
            {
              status: "PENDING",
              $or: [
                { telegramId: { $in: tgIds } },
                { telegramId: { $in: tgIds.map(Number).filter(Boolean) } }
              ]
            },
            {
              $set: {
                status: "REJECTED",
                reason: "User Banned: " + banReason,
                rejectedAt: banTimestamp
              }
            }
          ).catch(() => {});
        }

        res.status(200).json({
          ok: true,
          bannedCount: banResult.modifiedCount,
          totalEligible: highRiskUsers.length,
          message: `Successfully banned ${banResult.modifiedCount} high fraud risk user(s) (Score 80%-100%). Clean users were not affected.`
        });
        return;
      }

      // 4. Unban User
      if (action === "unban_user") {
        const { telegramId } = req.body || {};
        if (!telegramId) {
          res.status(400).json({ error: "telegramId required" });
          return;
        }

        const tid = String(telegramId);
        const numId = Number(telegramId);

        await usersCol.updateMany(
          { $or: [{ telegramId: tid }, ...(numId ? [{ telegramId: numId }] : [])] },
          {
            $set: {
              isBanned: false,
              banReason: null,
              accountLocked: false,
              velocityFlaggedAt: null,
              velocityFlaggedReason: null,
              unbannedAt: Date.now(),
              bannedAt: null,
              bannedAtDate: null,
              dataPurged: false,
              lastActiveAt: new Date()
            }
          }
        );

        // Notify user
        if (botToken) {
          const msg = `✅ <b>Account Restored!</b>\n\nYour suspension has been lifted. You can now reopen and continue mining on TREASURE Mine.`;
          sendTelegramMsg(botToken, tid, msg);
        }

        res.status(200).json({ ok: true, message: `User ${tid} has been unbanned successfully.` });
        return;
      }

      // 4b. Clear Security / Suspicious Flag
      if (action === "clear_suspicious") {
        const { telegramId } = req.body || {};
        if (!telegramId) {
          res.status(400).json({ error: "telegramId required" });
          return;
        }

        const tid = String(telegramId);
        const numId = Number(telegramId);
        const query = { $or: [{ telegramId: tid }, ...(numId ? [{ telegramId: numId }] : [])] };

        // Permanent warning safeguard: Cannot be removed if flagged as Ghost Claim bypass!
        const targetUser = await usersCol.findOne(query);
        if (targetUser && (targetUser.isFakeAdBypasser || targetUser.permanentWarning || targetUser.securityFlag === "RED_FLAG_FAKE_AD_BYPASS")) {
          res.status(400).json({
            ok: false,
            error: "PERMANENT_WARNING_LOCKED",
            message: `⚠️ User ${tid} has a PERMANENT security flag (${targetUser.securityFlag || "RED_FLAG_FAKE_AD_BYPASS"}). Ghost Claim / Fake Ad Bypass warnings cannot be cleared!`
          });
          return;
        }

        await usersCol.updateMany(
          query,
          {
            $unset: {
              isSuspicious: "",
              suspiciousReason: "",
              isHighRiskHacker: "",
              securityFlag: "",
              lastSuspiciousAt: "",
              spinUnder5sStrikes: ""
            }
          }
        );

        res.status(200).json({ ok: true, message: `Security/Suspicious flag cleared for user ${tid}.` });
        return;
      }

      // 5. Update Funds (Add or Deduct coins)
      if (action === "update_funds") {
        const { telegramId, delta, note } = req.body || {};
        if (!telegramId || delta === undefined) {
          res.status(400).json({ error: "telegramId and delta required" });
          return;
        }

        const numDelta = parseInt(delta, 10);
        if (isNaN(numDelta) || numDelta === 0) {
          res.status(400).json({ error: "Delta must be a non-zero integer" });
          return;
        }

        const tid = String(telegramId);
        const numId = Number(telegramId);

        const targetUser = await usersCol.findOne({
          $or: [{ telegramId: tid }, ...(numId ? [{ telegramId: numId }] : [])]
        });

        if (!targetUser) {
          res.status(404).json({ error: "User not found" });
          return;
        }

        const currentBal = Number(targetUser.balance || 0);
        const newBal = Math.max(0, currentBal + numDelta);

        await usersCol.updateOne(
          { _id: targetUser._id },
          { $set: { balance: newBal } }
        );

        // Notify user if added/deducted
        if (botToken) {
          const sign = numDelta > 0 ? "+" : "";
          const msg = `💰 <b>Balance Adjustment by Admin</b>\n\nYour balance was adjusted by: <b>${sign}${numDelta.toLocaleString()} TREASURE Coins</b>\n<b>New Balance:</b> ${newBal.toLocaleString()} Coins\n${note ? ("<b>Note:</b> " + note) : ""}`;
          sendTelegramMsg(botToken, tid, msg);
        }

        res.status(200).json({
          ok: true,
          previousBalance: currentBal,
          newBalance: newBal,
          delta: numDelta,
          message: `Balance updated: ${currentBal.toLocaleString()} -> ${newBal.toLocaleString()} Coins.`
        });
        return;
      }

      // 5b. Update Miner Level (Increase / Decrease / Set Level 1 to 10)
      if (action === "update_miner_level" || action === "set_miner_level") {
        const { telegramId, level, delta } = req.body || {};
        if (!telegramId) {
          res.status(400).json({ error: "telegramId is required" });
          return;
        }

        const tid = String(telegramId).trim();
        const numId = Number(tid);

        const targetUser = await usersCol.findOne({
          $or: [{ telegramId: tid }, ...(numId ? [{ telegramId: numId }] : [])]
        });

        if (!targetUser) {
          res.status(404).json({ error: `User with ID ${tid} not found.` });
          return;
        }

        const currentLvl = Math.max(1, Math.min(10, parseInt(targetUser.minerLevel || targetUser.level || 1, 10)));
        let newLvl = currentLvl;

        if (level !== undefined && level !== null && level !== "") {
          newLvl = parseInt(level, 10);
        } else if (delta !== undefined && delta !== null) {
          newLvl = currentLvl + parseInt(delta, 10);
        } else {
          res.status(400).json({ error: "Either level or delta must be provided" });
          return;
        }

        if (isNaN(newLvl)) {
          res.status(400).json({ error: "Invalid level value" });
          return;
        }

        // Enforce valid level boundaries: 1 to 10
        newLvl = Math.max(1, Math.min(10, newLvl));

        await usersCol.updateOne(
          { _id: targetUser._id },
          { 
            $set: { 
              minerLevel: newLvl, 
              level: newLvl 
            } 
          }
        );

        const LEVEL_NAMES_LIST = [
          "Starter", "Developed", "Refined", "Vanguard", "Apex",
          "Celestial", "Quantum", "Mythic", "Sovereign", "Transcendent"
        ];
        const lvlName = LEVEL_NAMES_LIST[newLvl - 1] || "Miner";

        // Notify user via Telegram Bot if available
        if (botToken) {
          const notifyMsg = `⚙️ <b>Miner Level Adjusted by Admin</b>\n\nYour Miner Level is now: <b>Level ${newLvl} (${lvlName})</b>\nMining rate & rewards have been updated.`;
          sendTelegramMsg(botToken, tid, notifyMsg);
        }

        res.status(200).json({
          ok: true,
          previousLevel: currentLvl,
          newLevel: newLvl,
          levelName: lvlName,
          message: `Miner Level successfully updated to Lv.${newLvl} (${lvlName}) for user ${tid}.`
        });
        return;
      }

      // 5c. 1-Time Wallet Unlock (Allows specific user to change withdrawal address once, then auto-locks)
      if (action === "unlock_user_wallet" || action === "unlock_wallet") {
        const { telegramId } = req.body || {};
        if (!telegramId) {
          res.status(400).json({ error: "telegramId is required" });
          return;
        }

        const tid = String(telegramId).trim();
        const numId = Number(tid);
        const query = { $or: [{ telegramId: tid }, ...(numId ? [{ telegramId: numId }] : [])] };

        const targetUser = await usersCol.findOne(query);
        if (!targetUser) {
          res.status(404).json({ error: `User with ID ${tid} not found.` });
          return;
        }

        const previousBoundAddress = targetUser.boundWalletAddress || null;

        // Atomically unlock ONLY this specific user
        await usersCol.updateOne(
          { _id: targetUser._id },
          {
            $set: {
              walletUnlockedOnce: true,
              walletUnlockedAt: Date.now()
            },
            $unset: {
              boundWalletAddress: "",
              walletBoundAt: ""
            }
          }
        );

        // Notify user via Telegram Bot
        if (botToken) {
          const msg = 
            `🔓 <b>TON Wallet Address Unlocked</b>\n\n` +
            `Admin has unlocked your wallet for <b>1-time address update</b>.\n\n` +
            `👉 You can now enter your new TON wallet address when making your next withdrawal. Once submitted, it will automatically lock permanently to the new address.`;
          sendTelegramMsg(botToken, tid, msg);
        }

        res.status(200).json({
          ok: true,
          telegramId: tid,
          walletUnlockedOnce: true,
          previousBoundAddress,
          message: `Wallet unlocked successfully for ${targetUser.firstName || tid} (1-time change enabled). Upon their next withdrawal, it will automatically lock again.`
        });
        return;
      }

      // 5c. Re-Lock Wallet (Optional Admin Undo)
      if (action === "relock_user_wallet" || action === "relock_wallet") {
        const { telegramId, walletAddress } = req.body || {};
        if (!telegramId) {
          res.status(400).json({ error: "telegramId is required" });
          return;
        }

        const tid = String(telegramId).trim();
        const numId = Number(tid);
        const query = { $or: [{ telegramId: tid }, ...(numId ? [{ telegramId: numId }] : [])] };

        const targetUser = await usersCol.findOne(query);
        if (!targetUser) {
          res.status(404).json({ error: `User with ID ${tid} not found.` });
          return;
        }

        const lockAddr = (walletAddress || "").trim();
        const updateDoc = {
          $set: {
            walletUnlockedOnce: false
          },
          $unset: {
            walletUnlockedAt: ""
          }
        };
        if (lockAddr) {
          updateDoc.$set.boundWalletAddress = lockAddr;
          updateDoc.$set.walletBoundAt = Date.now();
        }

        await usersCol.updateOne({ _id: targetUser._id }, updateDoc);

        res.status(200).json({
          ok: true,
          telegramId: tid,
          walletUnlockedOnce: false,
          boundWalletAddress: lockAddr || null,
          message: `Wallet re-locked successfully for user ${tid}.`
        });
        return;
      }

      // 6. Broadcast to All Users (Instant + Cron-Job.org Background Queue for Large User Bases)
      if (action === "broadcast") {
        const { message, photoUrl, buttonText, buttonUrl } = req.body || {};
        if (!message || !message.trim()) {
          res.status(400).json({ error: "Message is required" });
          return;
        }

        if (!botToken) {
          res.status(500).json({ error: "TELEGRAM_BOT_TOKEN is not set" });
          return;
        }

        const result = await startOrContinueBroadcast(
          db,
          botToken,
          { message, photoUrl, buttonText, buttonUrl },
          5800
        );

        res.status(200).json(result);
        return;
      }

      if (action === "broadcast_step" || action === "broadcast_status") {
        if (!botToken) {
          res.status(500).json({ error: "TELEGRAM_BOT_TOKEN is not set" });
          return;
        }
        const stepRes = await processBroadcastQueue(db, botToken, 5800);
        res.status(200).json({ ok: true, ...stepRes });
        return;
      }

      // Unflag all users falsely flagged by legacy Ad Mission S2S violation
      if (action === "unflag_ad_mission_users" || action === "clean_ad_mission_flags") {
        const cleanRes = await usersCol.updateMany(
          {
            $or: [
              { securityFlag: "RED_FLAG_AD_MISSION_S2S_BYPASS" },
              { suspiciousReason: /Ad Mission S2S violation/i }
            ]
          },
          {
            $unset: {
              securityFlag: "",
              suspiciousReason: "",
              isSuspicious: ""
            }
          }
        );
        res.status(200).json({
          ok: true,
          cleanedCount: cleanRes.modifiedCount,
          message: `Successfully unflagged ${cleanRes.modifiedCount} users from false-positive Ad Mission S2S violation.`
        });
        return;
      }

      // Reset Admin's Own Verification Status (Admin Only - for re-testing 4-digit code verify anytime)
      if (action === "reset_my_verification" || action === "reset_admin_verification") {
        const adminIdsSet = await getAdminTelegramIds(db);
        const reqAdminUid = String((req.body && req.body.adminUid) || "").trim();
        if (reqAdminUid && adminIdsSet.has(reqAdminUid)) {
          adminIdsSet.clear();
          adminIdsSet.add(reqAdminUid);
        }
        const adminIdList = Array.from(adminIdsSet);
        if (adminIdList.length === 0) {
          res.status(400).json({ error: "No Admin Telegram ID configured." });
          return;
        }

        const orQueries = [];
        for (const aid of adminIdList) {
          orQueries.push({ telegramId: String(aid) });
          const nId = Number(aid);
          if (!isNaN(nId)) orQueries.push({ telegramId: nId });
        }

        await usersCol.updateMany(
          { $or: orQueries },
          { $set: { isIdentityVerified: false, identityVerifiedAt: 0 } }
        );

        const codesCol = db.collection("user_verification_codes");
        await codesCol.updateMany(
          { userId: { $in: adminIdList.map(String) }, used: false },
          { $set: { used: true, reason: "admin_reset" } }
        );

        res.status(200).json({
          ok: true,
          resetAdminIds: adminIdList,
          message: `Code verification reset for your Admin ID (${adminIdList.join(", ")})! Open the Mini App now to verify again.`
        });
        return;
      }

      // 7. Create Task (Admin can post for free, set limit or unlimited, reward fixed at 10)
      if (action === "create_task") {
        const { title, link, type, targetUsers, isUnlimited } = req.body || {};
        if (!title || !title.trim()) {
          res.status(400).json({ error: "Task title is required" });
          return;
        }
        if (!link || !link.trim()) {
          res.status(400).json({ error: "Link is required" });
          return;
        }

        let cleanLink = link.trim();
        if (!cleanLink.startsWith("http") && !cleanLink.startsWith("t.me")) {
          cleanLink = "https://t.me/" + cleanLink.replace(/^@/, "");
        } else if (cleanLink.startsWith("t.me")) {
          cleanLink = "https://" + cleanLink;
        }

        const taskType = type === "verified" ? "verified" : "normal";
        const finalCount = isUnlimited ? 99999999 : (Math.max(1, parseInt(targetUsers, 10) || 100));

        const newTask = {
          creatorId: "admin",
          type: taskType,
          title: title.trim(),
          link: cleanLink,
          reward: 10, // Strictly fixed at 10 TREASURE Coins as required!
          targetCount: finalCount,
          isUnlimited: !!isUnlimited,
          completedBy: [],
          status: "active",
          createdAt: Date.now()
        };

        const insRes = await tasksCol.insertOne(newTask);

        res.status(200).json({
          ok: true,
          task: { id: String(insRes.insertedId), ...newTask },
          message: `Task successfully created! Target: ${isUnlimited ? 'Unlimited' : finalCount} users, Reward: 10 TREASURE Coins.`
        });
        return;
      }

      // 8. Delete / Disable Task
      if (action === "delete_task") {
        const { taskId } = req.body || {};
        if (!taskId) {
          res.status(400).json({ error: "taskId is required" });
          return;
        }

        let objId;
        try { objId = new ObjectId(taskId); } catch(e){ objId = null; }
        const tQuery = objId ? { _id: objId } : { _id: taskId };

        await tasksCol.deleteOne(tQuery);

        res.status(200).json({ ok: true, message: "Task deleted successfully." });
        return;
      }

      // 8b. Save TON Auto-Pay Hot Wallet Configuration (Stored securely in MongoDB settings)
      if (action === "save_autopay_config") {
        const { mnemonic, autoPay } = req.body || {};
        if (!mnemonic || !String(mnemonic).trim()) {
          res.status(400).json({ error: "Mnemonic phrase is required (24 or 12 words)" });
          return;
        }
        const clean = String(mnemonic).trim().replace(/^["']|["']$/g, "").trim();
        const words = clean.split(/[\s,]+/).map(w => w.replace(/["',]/g, "").trim().toLowerCase()).filter(Boolean);
        if (words.length !== 24 && words.length !== 12) {
          res.status(400).json({ error: `Invalid mnemonic length (${words.length} words found, expected 24 or 12).` });
          return;
        }
        const { mnemonicToPrivateKey } = require("@ton/crypto");
        const { WalletContractV4 } = require("@ton/ton");
        let derivedAddr = "";
        try {
          const keyPair = await mnemonicToPrivateKey(words);
          const w4 = WalletContractV4.create({ workchain: 0, publicKey: keyPair.publicKey });
          derivedAddr = w4.address.toString({ bounceable: false });
        } catch (derErr) {
          res.status(400).json({ error: `Could not derive V4R2 wallet address from mnemonic: ${derErr.message}` });
          return;
        }

        await db.collection("settings").updateOne(
          { key: "ton_autopay" },
          {
            $set: {
              key: "ton_autopay",
              mnemonic: words.join(" "),
              autoPay: autoPay !== false,
              walletAddress: derivedAddr,
              updatedAt: Date.now()
            },
            $unset: {
              lastSeqno: "",
              lastBroadcastAt: "",
              lastTxHash: ""
            }
          },
          { upsert: true }
        );

        res.status(200).json({
          ok: true,
          message: "Hot wallet configured successfully!",
          walletAddress: derivedAddr
        });
        return;
      }

      // 9. Set Admin Telegram ID
      if (action === "set_admin_telegram_id") {
        const { adminTelegramId } = req.body || {};
        if (!adminTelegramId || !String(adminTelegramId).trim()) {
          res.status(400).json({ error: "adminTelegramId is required" });
          return;
        }
        await db.collection("settings").updateOne(
          { key: "bot_settings" },
          { $set: { adminTelegramId: String(adminTelegramId).trim(), updatedAt: Date.now() } },
          { upsert: true }
        );
        res.status(200).json({
          ok: true,
          message: `Admin Telegram ID successfully set to: ${String(adminTelegramId).trim()}`
        });
        return;
      }

      // 10. Register Webhook with Telegram API
      if (action === "set_webhook") {
        if (!botToken) {
          res.status(500).json({ error: "TELEGRAM_BOT_TOKEN is not configured in environment variables" });
          return;
        }
        const rawHost = req.headers["x-forwarded-host"] || req.headers.host || "treasuremine.fun";
        const host = rawHost.split(",")[0].trim();
        const webhookUrl = `https://${host}/api/webhook`;

        const tgRes = await fetch(
          `https://api.telegram.org/bot${botToken}/setWebhook?url=${encodeURIComponent(webhookUrl)}&drop_pending_updates=true`
        );
        const tgData = await tgRes.json();
        res.status(200).json({
          ok: true,
          webhookUrl,
          telegramResponse: tgData
        });
        return;
      }

      // 11. Update Watch Ad Reward
      if (action === "update_ad_reward") {
        const { reward } = req.body || {};
        const parsedReward = parseInt(reward, 10);
        if (isNaN(parsedReward) || parsedReward < 1 || parsedReward > 100000) {
          res.status(400).json({ error: "Reward must be a positive number between 1 and 100,000" });
          return;
        }

        await db.collection("settings").updateOne(
          { key: "app_settings" },
          { $set: { watchAdReward: parsedReward, updatedAt: Date.now() } },
          { upsert: true }
        );

        res.status(200).json({
          ok: true,
          watchAdReward: parsedReward,
          message: `Watch Ad reward successfully set to ${parsedReward} TREASURE Coins!`
        });
        return;
      }

      // 11.5. Update Ad Mission Reward (Coins)
      if (action === "update_ad_mission_reward") {
        const { reward } = req.body || {};
        const parsedReward = parseInt(reward, 10);
        if (isNaN(parsedReward) || parsedReward < 1 || parsedReward > 100000) {
          res.status(400).json({ error: "Reward must be a positive number between 1 and 100,000" });
          return;
        }

        await db.collection("settings").updateOne(
          { key: "app_settings" },
          { $set: { adMissionReward: parsedReward, updatedAt: Date.now() } },
          { upsert: true }
        );

        res.status(200).json({
          ok: true,
          adMissionReward: parsedReward,
          message: `Ad Mission reward successfully set to ${parsedReward} TREASURE Coins!`
        });
        return;
      }

      // 12. Update TREASURE Coin Price ($ USD Rate)
      if (action === "update_coin_price") {
        const { coinPrice } = req.body || {};
        const parsedPrice = parseFloat(coinPrice);
        if (isNaN(parsedPrice) || parsedPrice <= 0 || parsedPrice > 1000) {
          res.status(400).json({ error: "Coin price must be a valid positive number (e.g. 0.00003)" });
          return;
        }

        await db.collection("settings").updateOne(
          { key: "app_settings" },
          { $set: { coinPriceUsd: parsedPrice, updatedAt: Date.now() } },
          { upsert: true }
        );

        res.status(200).json({
          ok: true,
          coinPriceUsd: parsedPrice,
          message: `TREASURE Coin price successfully set to $${parsedPrice} USD per coin!`
        });
        return;
      }

      // 13. Update Daily Request Limit
      if (action === "update_daily_request_limit") {
        const { limit } = req.body || {};
        const parsedLimit = parseInt(limit, 10);
        if (isNaN(parsedLimit) || parsedLimit < 100 || parsedLimit > 100000) {
          res.status(400).json({ error: "Daily limit must be a positive number between 100 and 100,000" });
          return;
        }

        await db.collection("settings").updateOne(
          { key: "app_settings" },
          { $set: { dailyRequestLimit: parsedLimit, updatedAt: Date.now() } },
          { upsert: true }
        );

        res.status(200).json({
          ok: true,
          dailyRequestLimit: parsedLimit,
          message: `Daily request limit successfully set to ${parsedLimit.toLocaleString()} requests per 24 hours!`
        });
        return;
      }

            // 13.5. Update Adexium Status
      if (action === "update_adexium_status") {
        const { enabled } = req.body || {};
        const isEnabled = (enabled === true || enabled === "true" || enabled === 1 || enabled === "1");
        await db.collection("settings").updateOne(
          { key: "app_settings" },
          { $set: { adexiumEnabled: isEnabled, updatedAt: Date.now() } },
          { upsert: true }
        );
        res.status(200).json({
          ok: true,
          adexiumEnabled: isEnabled,
          message: `Adexium ads successfully ${isEnabled ? "ENABLED" : "DISABLED"}!`
        });
        return;
      }

      // 13.6. Update Payout Currency (USDT vs TON)
      if (action === "update_payout_currency") {
        const { currency } = req.body || {};
        const cleanCurrency = (String(currency || "USDT").toUpperCase() === "TON") ? "TON" : "USDT";
        await db.collection("settings").updateOne(
          { key: "app_settings" },
          { $set: { payoutCurrency: cleanCurrency, updatedAt: Date.now() } },
          { upsert: true }
        );
        res.status(200).json({
          ok: true,
          payoutCurrency: cleanCurrency,
          message: `Payout currency successfully set to ${cleanCurrency} (TON Jetton)!`
        });
        return;
      }

      // 13.6. Save and Test Payout Logs Channel
      if (action === "save_payout_channel" || action === "set_payout_channel") {
        const { channelId } = req.body || {};
        let clean = normalizeChannelUsername(channelId);
        await db.collection("settings").updateOne(
          { key: "app_settings" },
          { $set: { payoutChannelId: clean, updatedAt: Date.now() } },
          { upsert: true }
        );
        res.status(200).json({ ok: true, payoutChannelId: clean, message: `Payout channel updated to: ${clean}` });
        return;
      }

      if (action === "test_payout_channel") {
        const { channelId } = req.body || {};
        const appSettingDoc = await db.collection("settings").findOne({ key: "app_settings" }).catch(() => null);
        const rawCh = channelId ? String(channelId).trim() : ((appSettingDoc && appSettingDoc.payoutChannelId) || process.env.PAYOUT_CHANNEL_ID || "@hoocoohpaylogs");
        const targetCh = normalizeChannelUsername(rawCh);
        if (!botToken) {
          res.status(500).json({ ok: false, error: "TELEGRAM_BOT_TOKEN is not configured" });
          return;
        }
        const testMsg = 
`🎉 <b>Payout Channel Connection Verified!</b> 🎉\n\n` +
`✅ <b>Status:</b> @treasure_hunt12_bot is successfully connected and has Administrator permissions!\n` +
`📢 <b>Channel:</b> ${targetCh}\n` +
`⏱ <b>Timestamp:</b> ${new Date().toISOString()}\n\n` +
`<i>Automatic payout proofs will be posted directly to this channel when withdrawals are approved!</i>`;
        try {
          const chRes = await sendTelegramMsg(botToken, targetCh, testMsg, {
            reply_markup: {
              inline_keyboard: [
                [{ text: "🚀 Open @treasure_hunt12_bot", url: "https://t.me/treasure_hunt12_bot" }]
              ]
            }
          });
          if (chRes && chRes.ok) {
            res.status(200).json({ ok: true, channelTarget: targetCh, message: `Test message posted successfully to ${targetCh}!` });
          } else {
            const errDesc = (chRes && (chRes.error || chRes.description)) || "Unknown Telegram error";
            res.status(400).json({
              ok: false,
              channelTarget: targetCh,
              error: errDesc,
              message: `Failed to post to ${targetCh}: ${errDesc}. Make sure @treasure_hunt12_bot is added as an Administrator with 'Post Messages' permission in ${targetCh}!`
            });
          }
        } catch (e) {
          res.status(500).json({ ok: false, channelTarget: targetCh, error: e.message });
        }
        return;
      }

      // 13.7. Retry / Manual Post to Payout Channel
      if (action === "retry_channel_post" || action === "post_to_channel") {
        const { withdrawalId } = req.body || {};
        if (!withdrawalId) {
          res.status(400).json({ error: "withdrawalId is required" });
          return;
        }

        const wObjId = ObjectId.isValid(withdrawalId) ? new ObjectId(withdrawalId) : null;
        const w = await withdrawalsCol.findOne({
          $or: [{ _id: withdrawalId }, ...(wObjId ? [{ _id: wObjId }] : [])]
        });

        if (!w) {
          res.status(404).json({ error: "Withdrawal record not found" });
          return;
        }

        if (w.status !== "APPROVED" || !w.txHash) {
          res.status(400).json({ error: "Only approved withdrawals with confirmed on-chain TxHash can be posted to channel." });
          return;
        }

        const appSettingDoc = await db.collection("settings").findOne({ key: "app_settings" }).catch(() => null);
        const rawChannelId = (appSettingDoc && appSettingDoc.payoutChannelId) || process.env.PAYOUT_CHANNEL_ID || "@hoocoohpaylogs";
        const channelId = normalizeChannelUsername(rawChannelId);

        const u = await usersCol.findOne({
          $or: [{ telegramId: String(w.telegramId) }, { telegramId: Number(w.telegramId) }]
        });
        const rawName = u?.username ? `@${u.username}` : (u?.firstName ? `${u.firstName}${u.lastName ? ' ' + u.lastName : ''}` : `Miner_${String(w.telegramId).slice(-4)}`);
        const displayName = escapeHtml(rawName);
        const txUrl = `https://tonviewer.com/transaction/${encodeURIComponent(w.txHash)}`;
        const txLinkHtml = `<a href="${txUrl}">View on TON Explorer</a>`;
        const paidCurrency = w.paidCurrency || (appSettingDoc && appSettingDoc.payoutCurrency) || "USDT";
        const usdtVal = Number((w.usdtAmount !== undefined ? w.usdtAmount : ((w.amount || 0) * 0.00003)).toFixed(4));
        const tonVal = w.tonAmount !== undefined ? Number(w.tonAmount) : Number((w.usdtAmount || 0));
        const displayAmountPaid = paidCurrency === "USDT" 
          ? `<b>${usdtVal.toFixed(2)} USDT</b>` 
          : `<b>${tonVal.toFixed(4)} TON</b>`;

        const channelMsg = 
`<tg-emoji emoji-id="5461151367559141950">🎉</tg-emoji> <b>New Payout Confirmed!</b> <tg-emoji emoji-id="5461151367559141950">🎉</tg-emoji>\n\n` +
`<tg-emoji emoji-id="5453957997418004470">👥</tg-emoji> <b>Miner:</b> ${displayName}\n` +
`💎 <b>Amount Paid:</b> ${displayAmountPaid} (${Number(w.amount).toLocaleString()} TREASURE Coins)\n` +
`<tg-emoji emoji-id="5409048419211682843">💵</tg-emoji> <b>Value:</b> $${usdtVal.toFixed(2)} USDT\n` +
`<tg-emoji emoji-id="5386367538735104399">⌛</tg-emoji> <b>Wallet address:</b>\n` +
`<code>${escapeHtml(w.walletAddress)}</code>\n` +
`<tg-emoji emoji-id="5271604874419647061">🔗</tg-emoji> <b>On-Chain Proof:</b> ${txLinkHtml}\n\n` +
`<tg-emoji emoji-id="5355051922862653659">🤖</tg-emoji> <b>Bot:</b> @treasure_hunt12_bot`;

        const chSendRes = await sendTelegramMsg(botToken, channelId, channelMsg, {
          reply_markup: {
            inline_keyboard: [
              [{ text: "🚀 Open @treasure_hunt12_bot", url: "https://t.me/treasure_hunt12_bot" }]
            ]
          }
        });

        if (chSendRes && chSendRes.ok) {
          await withdrawalsCol.updateOne(
            { _id: w._id },
            { $set: { channelPosted: true, channelPostMessageId: chSendRes.result?.message_id, channelTarget: channelId }, $unset: { channelPostError: "" } }
          );
          res.status(200).json({ ok: true, channelTarget: channelId, message: `Successfully posted payout proof to ${channelId}!` });
        } else {
          const errText = chSendRes?.error || "Failed to post to Telegram channel";
          await withdrawalsCol.updateOne(
            { _id: w._id },
            { $set: { channelPostError: errText } }
          );
          res.status(400).json({ error: `Could not post to ${channelId}: ${errText}. Make sure @treasure_hunt12_bot is added as Administrator with 'Post Messages' in ${channelId}!` });
        }
        return;
      }

      // 14. System Version & Status Diagnostic
      if (action === "system_version") {
        const appSetting = await db.collection("settings").findOne({ key: "app_settings" }).catch(() => null);
        const rawChannelId = (appSetting && appSetting.payoutChannelId) || process.env.PAYOUT_CHANNEL_ID || "@hoocoohpaylogs";
        const payoutChannelId = normalizeChannelUsername(rawChannelId);
        res.status(200).json({
          ok: true,
          version: "2.6.0",
          build: "20261115_1920",
          serverTime: new Date().toISOString(),
          payoutChannel: payoutChannelId,
          features: [
            "1:1 Accurate TON Payout Calculation (3,000 Coins = 0.09 TON)",
            "Automatic Payout Proof Posting to Telegram Channel",
            "Admin User Miner Level Adjustment (Level 1 to 10)",
            "Hot Wallet On-Chain Auto-Pay with Anti-Collision Guard"
          ]
        });
        return;
      }

      res.status(400).json({ error: "Unknown POST action" });
      return;
    }

    res.status(405).json({ error: "Method not allowed" });
  } catch (err) {
    console.error("admin.js error:", err);
    res.status(500).json({ error: err.message || "Server error" });
  }
});
