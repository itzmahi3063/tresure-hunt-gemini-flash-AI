const { withVpsFallback } = require("../lib/vpsBridge");
const fs = require("fs");
const path = require("path");
const { ObjectId } = require("mongodb");
const { getDb } = require("../lib/mongodb");
const { generateVerificationImage } = require("../lib/verificationImage");
const { processMiningReminders } = require("../lib/miningReminder");
const { dispatchTonPayout } = require("../lib/tonAutoPay");
const { purgeExpiredBannedUsers, creditReferralWithdrawalCommission, purgeExpiredCompletedTasks } = require("../lib/userHelper");
const { startOrContinueBroadcast, processBroadcastQueue } = require("../lib/broadcastQueue");
const { detectXss, inspectAndProtectUser } = require("../lib/xssProtection");

let cachedWelcomeBannerFileId = null;
let cachedAdminIds = null;
let cachedAdminIdsTime = 0;
const ADMIN_CACHE_TTL = 60 * 1000; // 60 seconds

// Resolve with `fallback` if a promise does not settle in `ms` (keeps /start & /admin instant even if MongoDB is busy)
function withTimeout(promise, ms, fallback = null) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); })
  ]).finally(() => clearTimeout(timer));
}

// fetch() for Telegram JSON calls: if Telegram answers 429 (rate limit), wait retry_after (max 2.5s) and retry once,
// so /start & /admin replies are not silently lost while a broadcast is running.
async function tgFetch(url, init) {
  let res = await fetch(url, init);
  let data = await res.json();
  if (data && data.ok === false && data.error_code === 429) {
    const waitMs = Math.min(((data.parameters && data.parameters.retry_after) || 1) * 1000, 2500);
    await new Promise((r) => setTimeout(r, waitMs));
    res = await fetch(url, init);
    data = await res.json();
  }
  return { json: async () => data };
}

function escapeHtml(text) {
  if (!text) return "";
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

let lastWebhookPurgeRun = 0;
const PURGE_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
function triggerBackgroundPurge(db) {
  if (!db) return;
  const now = Date.now();
  if (now - lastWebhookPurgeRun < PURGE_INTERVAL_MS) return;
  lastWebhookPurgeRun = now;
  purgeExpiredBannedUsers(db).catch(() => {});
}

async function getAdminTelegramIds(db) {
  const now = Date.now();
  if (cachedAdminIds && (now - cachedAdminIdsTime < ADMIN_CACHE_TTL)) {
    return cachedAdminIds;
  }
  const ids = new Set();
  
  // 1. From Vercel Environment Variable (comma separated or single)
  const envAdminRaw = (process.env.ADMIN_TELEGRAM_ID || process.env.ADMIN_UID || process.env.ADMIN_ID || "").trim();
  if (envAdminRaw) {
    envAdminRaw.split(/[\s,]+/).forEach(id => {
      const trimmed = id.trim();
      if (trimmed) ids.add(trimmed);
    });
  }

  // 2. From MongoDB settings or admins collection (bounded: a busy DB must never block /admin)
  let dbOk = true;
  try {
    if (db) {
      const dbPart = async () => {
        const setting = await db.collection("settings").findOne({ key: "bot_settings" });
        if (setting && setting.adminTelegramId) {
          String(setting.adminTelegramId).split(",").forEach(id => {
            const trimmed = id.trim();
            if (trimmed) ids.add(trimmed);
          });
        }
        const adminDocs = await db.collection("admins").find({}).toArray();
        adminDocs.forEach(doc => {
          if (doc.telegramId) ids.add(String(doc.telegramId).trim());
        });
        return true;
      };
      dbOk = Boolean(await withTimeout(dbPart(), 2000, false));
    }
  } catch (e) {
    dbOk = false;
    console.error("Error fetching admin IDs from DB:", e);
  }

  if (!dbOk) {
    // DB slow/unavailable: keep previously known admins, and do not cache this partial result
    if (cachedAdminIds) cachedAdminIds.forEach(id => ids.add(id));
    return ids;
  }

  cachedAdminIds = ids;
  cachedAdminIdsTime = now;
  return ids;
}

async function sendTelegramMsg(botToken, chatId, text, options = {}) {
  if (!botToken || !chatId) return false;
  try {
    const basePayload = {
      chat_id: String(chatId),
      parse_mode: "HTML",
      disable_web_page_preview: false
    };

    if (options.reply_markup) {
      basePayload.reply_markup = options.reply_markup;
    }

    // 0. Super-fast: sendPhoto by Telegram file_id (<50ms JSON request!)
    const photoFileId = options.photoFileId || (typeof options.photo === "string" && !options.photo.startsWith("http") ? options.photo : null);
    if (photoFileId) {
      try {
        const photoPayload = Object.assign({}, basePayload, {
          photo: photoFileId,
          caption: text
        });
        const res = await tgFetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(photoPayload)
        });
        const data = await res.json();
    if (!data.ok) {
      console.warn("[Telegram API Error]:", data.description || data);
    }
        if (data && data.ok) return data;
        console.warn("sendPhoto by file_id was not ok, falling back to url/buffer:", data);
      } catch (fileIdErr) {
        console.warn("sendPhoto by file_id error, falling back:", fileIdErr.message);
      }
    }

    // 1. Ultra-fast sendPhoto by public CDN URL (<100ms JSON request - zero binary upload from server!)
    if (options.photoUrl) {
      try {
        const photoPayload = Object.assign({}, basePayload, {
          photo: options.photoUrl,
          caption: text
        });
        const res = await tgFetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(photoPayload)
        });
        const data = await res.json();
    if (!data.ok) {
      console.warn("[Telegram API Error]:", data.description || data);
    }
        if (data && data.ok) {
          if (data.result && Array.isArray(data.result.photo) && data.result.photo.length > 0) {
            const largest = data.result.photo[data.result.photo.length - 1];
            if (largest && largest.file_id) {
              cachedWelcomeBannerFileId = largest.file_id;
              if (options.cacheFileIdKey && options.db) {
                options.db.collection("settings").updateOne(
                  { key: options.cacheFileIdKey },
                  { $set: { fileId: largest.file_id, updatedAt: Date.now() } },
                  { upsert: true }
                ).catch(() => {});
              }
            }
          }
          return data;
        }
        console.warn("sendPhoto by url was not ok, falling back to buffer:", data);
      } catch (photoErr) {
        console.warn("sendPhoto by url error, falling back to buffer:", photoErr.message);
      }
    }

    // 2. Fallback: If URL not provided or failed, upload raw buffer via multipart
    if (options.photoBuffer) {
      try {
        const formData = new FormData();
        formData.append("chat_id", String(chatId));
        const mimeType = options.photoMime || "image/jpeg";
        const ext = mimeType.includes("png") ? "png" : "jpg";
        const blob = new Blob([options.photoBuffer], { type: mimeType });
        formData.append("photo", blob, `treasure_${Date.now()}.${ext}`);
        formData.append("caption", text);
        formData.append("parse_mode", "HTML");
        if (options.reply_markup) {
          formData.append("reply_markup", JSON.stringify(options.reply_markup));
        }
        const res = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
          method: "POST",
          body: formData
        });
        const data = await res.json();
    if (!data.ok) {
      console.warn("[Telegram API Error]:", data.description || data);
    }
        if (data && data.ok) {
          if (data.result && Array.isArray(data.result.photo) && data.result.photo.length > 0) {
            const largest = data.result.photo[data.result.photo.length - 1];
            if (largest && largest.file_id) {
              cachedWelcomeBannerFileId = largest.file_id;
              if (options.cacheFileIdKey && options.db) {
                options.db.collection("settings").updateOne(
                  { key: options.cacheFileIdKey },
                  { $set: { fileId: largest.file_id, updatedAt: Date.now() } },
                  { upsert: true }
                ).catch(() => {});
              }
            }
          }
          return data;
        }
        console.warn("sendPhoto buffer was not ok, falling back to sendMessage:", data);
      } catch (photoErr) {
        console.warn("sendPhoto buffer error, falling back to sendMessage:", photoErr.message);
      }
    }

    // Fallback: send text message
    const textPayload = Object.assign({}, basePayload, {
      text: text
    });
    const res = await tgFetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(textPayload)
    });
    const data = await res.json();
    if (!data.ok) {
      console.warn("[Telegram API Error]:", data.description || data);
    }
    if (!data.ok && data.description && (
      data.description.toLowerCase().includes("parse") ||
      data.description.toLowerCase().includes("entity") ||
      data.description.toLowerCase().includes("emoji") ||
      data.description.toLowerCase().includes("tag")
    )) {
      if (/<\/?tg-emoji\b/i.test(String(text))) {
        const htmlRetry = Object.assign({}, basePayload, {
          text: String(text).replace(/<\/?tg-emoji[^>]*>/gi, "")
        });
        const r1 = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(htmlRetry)
        });
        const d1 = await r1.json();
        if (d1 && d1.ok) return d1;
      }
      const plainPayload = Object.assign({}, basePayload, {
        text: String(text).replace(/<[^>]+>/g, "")
      });
      delete plainPayload.parse_mode;
      const retryRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(plainPayload)
      });
      return await retryRes.json();
    }
    return data;
  } catch (e) {
    console.error("sendTelegramMsg error:", e);
    return null;
  }
}

const WELCOME_MESSAGES = {
  en: {
    name: "English",
    text: 
`<tg-emoji emoji-id="5456371000239212004">🤝</tg-emoji> <b>Welcome to TREASURE HUNT!</b>

<tg-emoji emoji-id="5449569374065152798">🌛</tg-emoji> <b>Hunt the riches, earn TREASURE Coins, invite your crew, and withdraw real USDT!</b>

<tg-emoji emoji-id="5361741454685256344">🎮</tg-emoji> <b>How it works:</b>

• Dive deep to Hunt & Earn
• Complete tasks to stack more TREASURE Coins
• Upgrade your mining gear for bigger rewards
• Invite friends to expand your crew & Earn
• Withdraw your earnings directly as USDT!

<b>Convert TREASURE Coins ➔ USDT <tg-emoji emoji-id="5197434882321567830">💵</tg-emoji></b>

<tg-emoji emoji-id="5406745015365943482">⬇️</tg-emoji> <b>Tap the button below to start your hunt!</b> <tg-emoji emoji-id="5406745015365943482">⬇️</tg-emoji>`,
    btnStart: "🤝 Play Treasure Hunt",
    btnLang: "🌐 Select your language",
    promptLang: "• <b>Language</b>\nChoose your language:",
    toastChanged: "✅ Language set to English!"
  },
  ru: {
    name: "Русский",
    text: 
`<tg-emoji emoji-id="5456371000239212004">🤝</tg-emoji> <b>Добро пожаловать в TREASURE HUNT!</b>

<tg-emoji emoji-id="5449569374065152798">🌛</tg-emoji> <b>Охотьтесь за сокровищами, зарабатывайте TREASURE Coins, приглашайте друзей и выводите реальные USDT!</b>

<tg-emoji emoji-id="5361741454685256344">🎮</tg-emoji> <b>Как это работает:</b>

• Погружайтесь в охоту, чтобы добывать и зарабатывать
• Выполняйте задания, чтобы получить больше монет
• Улучшайте снаряжение для максимальных наград
• Приглашайте друзей в свою команду и зарабатывайте вместе
• Выводите заработанные средства прямо в USDT!

<b>Конвертируйте TREASURE Coins ➔ USDT <tg-emoji emoji-id="5197434882321567830">💵</tg-emoji></b>

<tg-emoji emoji-id="5406745015365943482">⬇️</tg-emoji> <b>Нажмите кнопку ниже, чтобы начать охоту!</b> <tg-emoji emoji-id="5406745015365943482">⬇️</tg-emoji>`,
    btnStart: "🤝 Играть в Treasure Hunt",
    btnLang: "🌐 Выбрать язык",
    promptLang: "• <b>Язык</b>\nВыберите ваш язык:",
    toastChanged: "✅ Язык изменен на Русский!"
  },
  ar: {
    name: "العربية",
    text: 
`<tg-emoji emoji-id="5456371000239212004">🤝</tg-emoji> <b>مرحبًا بك في TREASURE HUNT!</b>

<tg-emoji emoji-id="5449569374065152798">🌛</tg-emoji> <b>ابحث عن الكنوز، واكسب عملات TREASURE، وادعُ أصدقاءك، واسحب عملات USDT حقيقية!</b>

<tg-emoji emoji-id="5361741454685256344">🎮</tg-emoji> <b>كيف يعمل:</b>

• انغمس в رحلة البحث عن الكنوز والربح
• أكمل المهام لجمع المزيد من عملات TREASURE
• قم بترقية معداتك للحصول على أكبر المكافآت
• ادعُ أصدقاءك للانضمام إلى فريقك والربح معًا
• اسحب أرباحك مباشرة كعملة USDT!

<b>تحويل عملات TREASURE ➔ USDT <tg-emoji emoji-id="5197434882321567830">💵</tg-emoji></b>

<tg-emoji emoji-id="5406745015365943482">⬇️</tg-emoji> <b>اضغط على الزر أدناه لبدء المغامرة!</b> <tg-emoji emoji-id="5406745015365943482">⬇️</tg-emoji>`,
    btnStart: "🤝 العب Treasure Hunt",
    btnLang: "🌐 اختر لغتك",
    promptLang: "• <b>اللغة</b>\nاختر لغتك:",
    toastChanged: "✅ تم تعيين اللغة إلى العربية!"
  }
};

async function answerCallbackQuery(botToken, callbackQueryId, text, showAlert = false) {
  if (!botToken || !callbackQueryId) return;
  try {
    await fetch(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        callback_query_id: String(callbackQueryId),
        text: text || "",
        show_alert: !!showAlert
      })
    });
  } catch(e){}
}

async function editTelegramMsg(botToken, chatId, messageId, text, options = {}) {
  if (!botToken || !chatId || !messageId) return null;
  try {
    const payload = {
      chat_id: String(chatId),
      message_id: Number(messageId),
      text: text,
      parse_mode: "HTML",
      disable_web_page_preview: true
    };
    if (options.reply_markup) {
      payload.reply_markup = options.reply_markup;
    }
    const res = await fetch(`https://api.telegram.org/bot${botToken}/editMessageText`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    return await res.json();
  } catch (e) {
    console.error("editTelegramMsg error:", e);
    return null;
  }
}

async function handleAdminApproveWithdrawal(db, botToken, wid, baseUrl) {
  const withdrawalsCol = db.collection("withdrawals");
  const usersCol = db.collection("users");

  let objId;
  try { objId = new ObjectId(wid); } catch(e){ objId = null; }
  const wQuery = objId ? { _id: objId } : { _id: wid };

  const w = await withdrawalsCol.findOne(wQuery);
  if (!w) return { ok: false, message: "Withdrawal request not found." };

  // If this withdrawal ALREADY has a confirmed on-chain txHash, finalize it to APPROVED immediately!
  if (w.txHash && String(w.txHash).trim()) {
    const paidTx = String(w.txHash).trim();
    await withdrawalsCol.updateOne(wQuery, {
      $set: { status: "APPROVED", approvedAt: Date.now() },
      $unset: { processingAt: "", channelPosting: "" }
    }).catch(() => {});
    return { ok: true, message: `Already paid on-chain (${paidTx.slice(0, 8)}...) and is now APPROVED!`, tonAmount: w.tonAmount, txHash: paidTx };
  }

  // Auto-recover stale PROCESSING lock (>60s old)
  if (w.status === "PROCESSING") {
    if (Date.now() - (w.processingAt || 0) > 60000) {
      await withdrawalsCol.updateOne(wQuery, { $set: { status: "PENDING" }, $unset: { processingAt: "" } });
      w.status = "PENDING";
    } else {
      return { ok: false, message: "Payout transaction is currently processing on-chain. Please wait for block confirmation." };
    }
  }

  if (w.status !== "PENDING") return { ok: false, message: `Already processed (${w.status}).` };

  const now = Date.now();
  const appSettingDoc = await db.collection("settings").findOne({ key: "app_settings" }).catch(() => null);
  const payoutCurrency = (appSettingDoc && appSettingDoc.payoutCurrency) || "USDT";
  const usdtVal = Number((w.usdtAmount !== undefined ? w.usdtAmount : ((w.amount || 0) * 0.00003)).toFixed(4));
  const tonVal = w.tonAmount !== undefined ? Number(w.tonAmount) : Number(((w.usdtAmount || 0) * 1.0).toFixed(4));
  const payAmt = (payoutCurrency === "USDT") ? usdtVal : tonVal;
  let finalTx = "";

  // ATOMIC CLAIM BEFORE PAYING: PENDING -> PROCESSING
  const claimPayoutRes = await withdrawalsCol.updateOne(
    { ...wQuery, status: "PENDING" },
    { $set: { status: "PROCESSING", processingAt: now } }
  );
  if (!claimPayoutRes || claimPayoutRes.modifiedCount === 0) {
    return { ok: false, message: "Already processed or being processed right now." };
  }

  const releaseClaim = async () => {
    try { await withdrawalsCol.updateOne({ ...wQuery, status: "PROCESSING" }, { $set: { status: "PENDING" }, $unset: { processingAt: "" } }); } catch (e) {}
  };

  // 1. STRICT ON-CHAIN REQUIREMENT: Payout MUST be executed and confirmed on-chain FIRST!
  let autoPayRes;
  try {
    const payoutMemo = (w && (w.memo || w.comment)) ? String(w.memo || w.comment).trim() : `TREASURE Payout UID ${w.telegramId}`;
    autoPayRes = await dispatchTonPayout(w.walletAddress, payAmt, payoutMemo, db, payoutCurrency);
  } catch (payErr) {
    await releaseClaim();
    const errText = payErr && payErr.message ? payErr.message : String(payErr);
    try {
      await withdrawalsCol.updateOne(
        { ...wQuery, status: "PROCESSING" },
        {
          $set: {
            status: "PENDING",
            lastAutoPayError: errText,
            lastAutoPayAttemptAt: now
          },
          $unset: { processingAt: "" }
        }
      );
    } catch (e) {}
    return { ok: false, message: `Auto-pay error: ${errText}` };
  }

  if (!autoPayRes || !autoPayRes.isConfigured || !autoPayRes.success || !autoPayRes.txHash) {
    await releaseClaim();
    const haltReason = (autoPayRes && (autoPayRes.message || autoPayRes.error)) || "Auto-pay failed (TON was NOT sent).";
    try {
      await withdrawalsCol.updateOne(
        { ...wQuery, status: "PROCESSING" },
        {
          $set: {
            status: "PENDING",
            lastAutoPayError: haltReason,
            lastAutoPayAttemptAt: now
          },
          $unset: { processingAt: "" }
        }
      );
    } catch (e) {}
    return { ok: false, message: `Auto-Pay failed (TON NOT sent): ${haltReason}` };
  }

  finalTx = autoPayRes.txHash;

  // 2. POST TO CHANNEL & NOTIFY USER FIRST (Only after on-chain transfer succeeded!)
  let userDoc = null;
  if (botToken) {
    try {
      userDoc = await usersCol.findOne({
        $or: [{ telegramId: String(w.telegramId) }, { telegramId: Number(w.telegramId) }]
      });
      const rawName = userDoc?.username 
        ? `@${userDoc.username}` 
        : (userDoc?.firstName ? `${userDoc.firstName}${userDoc.lastName ? ' ' + userDoc.lastName : ''}` : `Miner_${String(w.telegramId).slice(-4)}`);
      const displayName = escapeHtml(rawName);
      const txUrl = `https://tonviewer.com/transaction/${encodeURIComponent(finalTx)}`;
      const txLinkHtml = `<a href="${txUrl}">View Transaction</a>`;

      const appSettingDoc = await db.collection("settings").findOne({ key: "app_settings" }).catch(() => null);
      let rawChannelId = (appSettingDoc && appSettingDoc.payoutChannelId) || process.env.PAYOUT_CHANNEL_ID || "@hoocoohpaylogs";
      let channelId = String(rawChannelId || "").trim();
      channelId = channelId.replace(/^@+/, "").trim();
      if (!/^-?\d+$/.test(channelId)) {
        channelId = channelId.replace(/^(?:https?:\/\/)?(?:www\.)?t\.me\//i, "").trim();
        channelId = channelId.replace(/^@+/, "").trim();
        channelId = channelId.split(/[?#/]/)[0].trim();
        channelId = channelId ? (channelId.startsWith("-") ? channelId : ("@" + channelId)) : "@hoocoohpaylogs";
      }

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

      await sendTelegramMsg(botToken, channelId, channelMsg, {
        reply_markup: {
          inline_keyboard: [
            [{ text: "🚀 Open @treasure_hunt12_bot", url: "https://t.me/treasure_hunt12_bot" }]
          ]
        }
      });

      if (w.telegramId) {
        const displayPaid = paidCurrency === "USDT" ? `${usdtVal.toFixed(2)} USDT` : `${tonVal.toFixed(4)} TON`;
        const userMsg = 
`✅ <b>Withdrawal Approved!</b>\n\n` +
`🪙 <b>${Number(w.amount).toLocaleString()} TREASURE Coins sent!</b>\n` +
`💎 <b>Paid on TON:</b> ${displayPaid} ($${usdtVal.toFixed(2)} USDT)\n` +
`🔗 <a href="${txUrl}">View Transaction</a>`;

        await sendTelegramMsg(botToken, w.telegramId, userMsg, {
          buttonText: "🔗 View Transaction",
          buttonUrl: txUrl
        });
      }
    } catch(e) {
      console.error("Payout notification error:", e);
    }
  }

  // 3. FINALIZE IN DATABASE: Mark APPROVED ONLY AFTER payment and channel post!
  const approveUpdateRes = await withdrawalsCol.updateOne(
    { ...wQuery, status: { $in: ["PROCESSING", "PENDING"] } },
    {
      $set: {
        status: "APPROVED",
        tonAmount: tonVal,
        usdtAmount: usdtVal,
        paidCurrency: payoutCurrency,
        txHash: finalTx,
        approvedAt: now,
        channelPosted: true
      },
      $unset: { processingAt: "" }
    }
  );

  if (approveUpdateRes.matchedCount === 0) {
    return { ok: false, message: "Already processed or no longer pending." };
  }

  // 4. Referral commission
  try {
    if (!userDoc) {
      userDoc = await usersCol.findOne({
        $or: [{ telegramId: String(w.telegramId) }, { telegramId: Number(w.telegramId) }]
      });
    }
    await creditReferralWithdrawalCommission(db, botToken, w, userDoc);
  } catch (comErr) {
    console.error("Referral commission error in webhook.js:", comErr);
  }

  return { ok: true, message: `Approved! Sent ${payAmt} ${payoutCurrency}.` };
}

async function handleAdminRejectWithdrawal(db, botToken, wid) {
  const withdrawalsCol = db.collection("withdrawals");
  const usersCol = db.collection("users");

  let objId;
  try { objId = new ObjectId(wid); } catch(e){ objId = null; }
  const wQuery = objId ? { _id: objId } : { _id: wid };

  const w = await withdrawalsCol.findOne(wQuery);
  if (!w) return { ok: false, message: "Withdrawal not found." };
  if (w.status !== "PENDING") return { ok: false, message: `Already processed (${w.status}).` };

  const now = Date.now();
  const refundAmt = Number(w.amount || 0);
  const rejReason = "Review failed / rejected by admin";

  const rejectUpdateRes = await withdrawalsCol.updateOne(
    { ...wQuery, status: "PENDING" },
    {
      $set: {
        status: "REJECTED",
        reason: rejReason,
        rejectedAt: now
      }
    }
  );

  if (rejectUpdateRes.matchedCount === 0 || rejectUpdateRes.modifiedCount === 0) {
    return { ok: false, message: "Already processed or no longer pending." };
  }

  // Refund coins back to user balance exactly once
  const tid = String(w.telegramId);
  const numId = Number(w.telegramId);
  await usersCol.updateOne(
    { $or: [{ telegramId: tid }, ...(numId ? [{ telegramId: numId }] : [])] },
    { $inc: { balance: refundAmt } }
  );

  if (botToken && w.telegramId) {
    const msg = `⚠️ <b>Withdrawal Rejected & Refunded</b>\n\nYour request for <b>${refundAmt.toLocaleString()} Coins</b> was rejected.\n<b>Reason:</b> ${rejReason}\n\nYour <b>${refundAmt.toLocaleString()} TREASURE Coins</b> have been returned to your miner balance.`;
    sendTelegramMsg(botToken, w.telegramId, msg);
  }

  return { ok: true, message: `Rejected & ${refundAmt.toLocaleString()} coins refunded.` };
}

async function handleAdminBanWithdrawalUser(db, botToken, wid) {
  const withdrawalsCol = db.collection("withdrawals");
  const usersCol = db.collection("users");

  let objId;
  try { objId = new ObjectId(wid); } catch(e){ objId = null; }
  const wQuery = objId ? { _id: objId } : { _id: wid };

  const w = await withdrawalsCol.findOne(wQuery);
  if (!w) return { ok: false, message: "Withdrawal not found." };

  const tid = String(w.telegramId);
  const numId = Number(w.telegramId);
  const banReason = "Violation of TREASURE HUNT rules detected during withdrawal review";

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

  await withdrawalsCol.updateOne(
    { ...wQuery, status: "PENDING" },
    { $set: { status: "REJECTED", reason: "User Banned: " + banReason, rejectedAt: Date.now() } }
  );

  if (botToken && w.telegramId) {
    const msg = `⛔ <b>Account Suspended</b>\n\nYour TREASURE HUNT account has been suspended.\n<b>Reason:</b> ${banReason}\n\n<i>⚠️ Notice: If this suspension is not lifted within 7 days, all your account progress, coins, and referrals will be permanently deleted while account remains suspended.</i>`;
    sendTelegramMsg(botToken, tid, msg);
  }

  return { ok: true, message: `User ${tid} has been permanently banned.` };
}

// ----------------------------------------------------
// Bot Mailing: pending review / refunds (admin, inside Telegram)
// ----------------------------------------------------
async function renderBotMailingPage(db, botToken, chatId, messageId, mode, page, baseUrl, banner) {
  const bm = require("../lib/botMailing");
  const { pending, refunds } = await bm.listAdmin(db);
  const adminUrl = `${baseUrl}/admin.html?v=${Date.now()}`;
  const list = mode === "refund" ? refunds : pending;
  const prefix = mode === "refund" ? "adm_bmr_page_" : "adm_bm_page_";
  const other = mode === "refund"
    ? { text: `📝 Pending Review (${pending.length})`, callback_data: "adm_bm_page_0" }
    : { text: `💸 Refunds due (${refunds.length})`, callback_data: "adm_bmr_page_0" };
  const head = banner ? `${banner}\n\n` : "";
  let text;
  let keyboard = [];

  if (list.length === 0) {
    text = head + (mode === "refund"
      ? `💸 <b>Bot Mailing Refunds</b>\n\n✅ <i>No refunds are waiting.</i>`
      : `📝 <b>Pending Review</b>\n\n✅ <i>No paid mailings are waiting for review.</i>`);
  } else {
    const idx = Math.min(Math.max(parseInt(page, 10) || 0, 0), list.length - 1);
    const m = list[idx];
    if (mode === "refund") {
      text = head +
        `💸 <b>REFUND DUE</b>  (${idx + 1}/${list.length})\n\n` +
        `👤 <b>User ID:</b> <code>${escapeHtml(m.creatorId)}</code>\n` +
        `📌 <b>Title:</b> ${escapeHtml(m.title)}\n` +
        `💎 <b>Refund amount:</b> <b>${m.refundAmount} TON</b>\n` +
        `💼 <b>Send to (wallet that paid):</b>\n<code>${escapeHtml(m.refundAddress || "unknown - check Tx below")}</code>\n` +
        `🔖 <b>Memo of payment:</b> <code>${escapeHtml(m.memo)}</code>\n` +
        `🔗 <b>Tx:</b> <code>${escapeHtml(m.txHash || "-")}</code>\n` +
        `📝 <b>Decline reason:</b> ${escapeHtml(m.declinedReason || "-")}`;
      if (m.refundLinks) keyboard.push([{ text: "💎 Refund in Tonkeeper", url: m.refundLinks.tonkeeper }]);
      keyboard.push([{ text: "✅ Mark refunded", callback_data: "adm_bmr_done_" + m.id }]);
    } else {
      text = head + bm.reviewCardHtml(m, `📝 <b>PENDING REVIEW</b>  (${idx + 1}/${list.length})`);
      keyboard.push(bm.reviewKeyboard(m).inline_keyboard[0]);
    }
    const nav = [];
    if (idx > 0) nav.push({ text: "⬅️ Prev", callback_data: `${prefix}${idx - 1}` });
    nav.push({ text: `📄 ${idx + 1}/${list.length}`, callback_data: `${prefix}${idx}` });
    if (idx < list.length - 1) nav.push({ text: "Next ➡️", callback_data: `${prefix}${idx + 1}` });
    keyboard.push(nav);
  }
  keyboard.push([{ text: "🔄 Refresh", callback_data: `${prefix}0` }, other]);
  keyboard.push([
    { text: "🔙 Back to Admin", callback_data: "adm_back_menu" },
    { text: "🛡️ Open Admin Panel", web_app: { url: adminUrl } }
  ]);

  if (text.length > 4000) text = text.slice(0, 3990) + "…";
  if (messageId) {
    await editTelegramMsg(botToken, chatId, messageId, text, { reply_markup: { inline_keyboard: keyboard } });
  } else {
    await sendTelegramMsg(botToken, chatId, text, { reply_markup: { inline_keyboard: keyboard } });
  }
}

async function renderWithdrawalsPage(db, botToken, chatId, messageId, page = 0, baseUrl, bannerText = "", suspiciousOnly = false) {
  const withdrawalsCol = db.collection("withdrawals");
  const usersCol = db.collection("users");

  const allPending = await withdrawalsCol.find({ status: "PENDING" }).sort({ createdAt: -1 }).toArray();

  // Fetch users info to evaluate suspicious flags
  const userIds = [...new Set(allPending.map(w => String(w.telegramId)))];
  const usersMap = {};
  if (userIds.length > 0) {
    const foundUsers = await usersCol.find({
      $or: [
        { telegramId: { $in: userIds } },
        { telegramId: { $in: userIds.map(Number).filter(Boolean) } }
      ]
    }).toArray();
    foundUsers.forEach(u => {
      usersMap[String(u.telegramId)] = u;
    });
  }

  // Filter items into clean vs suspicious
  const enrichedList = allPending.map(w => {
    const u = usersMap[String(w.telegramId)] || {};
    const susReason = String(u.suspiciousReason || w.suspiciousReason || "").toLowerCase();
    const secFlag = String(u.securityFlag || w.securityFlag || "").toLowerCase();
    const hasKeyword = susReason.includes("tamper") || susReason.includes("bot") || susReason.includes("hack") || 
                       susReason.includes("exploit") || susReason.includes("script") || susReason.includes("cluster") ||
                       secFlag.includes("red_flag") || secFlag.includes("hacker") || secFlag.includes("cluster");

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
      hasKeyword
    );
    return Object.assign({}, w, { isSusp, user: u });
  });

  const pendingList = suspiciousOnly
    ? enrichedList.filter(w => w.isSusp)
    : enrichedList.filter(w => !w.isSusp);

  const totalCount = pendingList.length;
  const adminUrl = `${baseUrl}/admin.html?v=${Date.now()}`;
  const pagePrefix = suspiciousOnly ? "adm_susp_wd_page_" : "adm_wd_page_";

  if (totalCount === 0) {
    let msgText = "";
    if (bannerText) msgText += `${bannerText}\n\n`;
    if (suspiciousOnly) {
      msgText += `⚠️ <b>Suspicious & High-Risk Withdrawals</b>\n\n✅ <i>No suspicious withdrawal requests found! All pending requests are clean.</i>`;
    } else {
      msgText += `💸 <b>Pending Clean Withdrawals</b>\n\n✅ <i>No clean pending withdrawal requests found!</i>`;
    }

    const inlineKeyboard = [
      [
        { text: "🔄 Refresh", callback_data: `${pagePrefix}0` },
        { text: suspiciousOnly ? "💸 Clean Withdrawals" : "⚠️ Suspicious Withdrawals", callback_data: suspiciousOnly ? "adm_wd_page_0" : "adm_susp_wd_page_0" }
      ],
      [
        { text: "🔙 Back to Admin", callback_data: "adm_back_menu" },
        { text: "🛡️ Open Admin Panel", web_app: { url: adminUrl } }
      ]
    ];

    if (messageId) {
      const editRes = await editTelegramMsg(botToken, chatId, messageId, msgText, { reply_markup: { inline_keyboard: inlineKeyboard } });
      if (!editRes || !editRes.ok) {
        await sendTelegramMsg(botToken, chatId, msgText, { reply_markup: { inline_keyboard: inlineKeyboard } });
      }
    } else {
      await sendTelegramMsg(botToken, chatId, msgText, { reply_markup: { inline_keyboard: inlineKeyboard } });
    }
    return;
  }

  const PAGE_SIZE = 5;
  const totalPages = Math.ceil(totalCount / PAGE_SIZE);
  const currPage = Math.max(0, Math.min(page, totalPages - 1));
  const items = pendingList.slice(currPage * PAGE_SIZE, (currPage + 1) * PAGE_SIZE);

  let msgText = "";
  if (bannerText) msgText += `${bannerText}\n\n`;
  if (suspiciousOnly) {
    msgText += `⚠️ <b>Suspicious & High-Risk Withdrawals</b> (Page ${currPage + 1}/${totalPages} • Total: ${totalCount})\n`;
    msgText += `<i>Review carefully before approving or declining.</i>\n\n`;
  } else {
    msgText += `💸 <b>Pending Clean Withdrawals</b> (Page ${currPage + 1}/${totalPages} • Total: ${totalCount})\n\n`;
  }

  const inlineKeyboard = [];

  items.forEach((w, idx) => {
    const itemNum = currPage * PAGE_SIZE + idx + 1;
    const u = w.user || {};
    const rawName = u.username ? `@${u.username}` : (u.firstName ? u.firstName : "Miner");
    const uname = escapeHtml(rawName);
    const uid = String(w.telegramId || "N/A");
    const coinAmt = Number(w.amount || 0).toLocaleString();
    const usdtAmt = Number(w.usdtAmount || 0).toFixed(2);
    const tonAmt = w.tonAmount !== undefined ? Number(w.tonAmount) : Number(((w.usdtAmount || 0) * 1.0).toFixed(4));

    let riskBadge = "🟢 Clean";
    if (u.isHighRiskHacker) {
      riskBadge = "🔴 HIGH RISK HACKER";
    } else if (w.isSuspiciousWithdrawalDistance) {
      riskBadge = "⚡ Rhythmic Timing Cluster";
    } else if (u.isSuspicious || w.isSuspicious) {
      riskBadge = `🟡 Suspicious (${escapeHtml(w.suspiciousReason || u.suspiciousReason || "Flagged")})`;
    } else if (u.isBanned) {
      riskBadge = "⛔ Banned";
    }

    const dateStr = w.createdAt ? new Date(w.createdAt).toISOString().replace("T", " ").slice(5, 16) : "Recent";

    msgText += `<b>${itemNum}.</b> ${uname} (UID: <code>${uid}</code>)\n`;
    msgText += `💰 <b>${coinAmt} Coins</b> ($${usdtAmt} USDT • ${tonAmt} TON)\n`;
    msgText += `💳 <code>${w.walletAddress || "No wallet"}</code>\n`;
    msgText += `⚠️ Risk: <b>${riskBadge}</b> | 🕒 ${dateStr}\n\n`;

    const wid = String(w._id);
    if (suspiciousOnly) {
      inlineKeyboard.push([
        { text: `✅ Approve #${itemNum}`, callback_data: `adm_apprsus_${wid}` },
        { text: `❌ Decline #${itemNum}`, callback_data: `adm_rejsus_${wid}` }
      ]);
    } else {
      inlineKeyboard.push([
        { text: `✅ Approve #${itemNum}`, callback_data: `adm_appr_${wid}` },
        { text: `❌ Reject #${itemNum}`, callback_data: `adm_rej_${wid}` },
        { text: `🚫 Ban #${itemNum}`, callback_data: `adm_ban_${wid}` }
      ]);
    }
  });

  // Pagination navigation row
  const navRow = [];
  if (currPage > 0) {
    navRow.push({ text: "⬅️ Prev", callback_data: `${pagePrefix}${currPage - 1}` });
  }
  navRow.push({ text: `📄 ${currPage + 1}/${totalPages}`, callback_data: `${pagePrefix}${currPage}` });
  if (currPage < totalPages - 1) {
    navRow.push({ text: "Next ➡️", callback_data: `${pagePrefix}${currPage + 1}` });
  }
  inlineKeyboard.push(navRow);

  // Bottom action row
  inlineKeyboard.push([
    { text: "🔄 Refresh", callback_data: `${pagePrefix}${currPage}` },
    { text: suspiciousOnly ? "💸 Clean Withdrawals" : "⚠️ Suspicious Withdrawals", callback_data: suspiciousOnly ? "adm_wd_page_0" : "adm_susp_wd_page_0" }
  ]);
  inlineKeyboard.push([
    { text: "🔙 Back to Admin", callback_data: "adm_back_menu" },
    { text: "🛡️ Open Admin Panel", web_app: { url: adminUrl } }
  ]);

  if (messageId) {
    const editRes = await editTelegramMsg(botToken, chatId, messageId, msgText, { reply_markup: { inline_keyboard: inlineKeyboard } });
    if (!editRes || !editRes.ok) {
      await sendTelegramMsg(botToken, chatId, msgText, { reply_markup: { inline_keyboard: inlineKeyboard } });
    }
  } else {
    await sendTelegramMsg(botToken, chatId, msgText, { reply_markup: { inline_keyboard: inlineKeyboard } });
  }
}

async function renderTasksPage(db, botToken, chatId, messageId, page = 0, baseUrl, bannerText = "") {
  const tasksCol = db.collection("tasks");
  await purgeExpiredCompletedTasks(tasksCol);

  const allTasks = await tasksCol.find({}).sort({ createdAt: -1 }).toArray();
  const totalCount = allTasks.length;
  const adminUrl = `${baseUrl}/admin.html?v=${Date.now()}`;

  if (totalCount === 0) {
    let msgText = "";
    if (bannerText) msgText += `${bannerText}\n\n`;
    msgText += `📋 <b>Platform Tasks</b>\n\n<i>No tasks found in the system.</i>\n\nTap <b>➕ Add Task</b> below to create a new task!`;

    const inlineKeyboard = [
      [
        { text: "➕ Add Task", callback_data: "adm_task_prompt" },
        { text: "🔄 Refresh", callback_data: "adm_tasks_page_0" }
      ],
      [
        { text: "💸 Withdraw", callback_data: "adm_wd_page_0" },
        { text: "🛡️ Open Admin Panel", web_app: { url: adminUrl } }
      ]
    ];

    if (messageId) {
      const editRes = await editTelegramMsg(botToken, chatId, messageId, msgText, { reply_markup: { inline_keyboard: inlineKeyboard } });
      if (!editRes || !editRes.ok) {
        await sendTelegramMsg(botToken, chatId, msgText, { reply_markup: { inline_keyboard: inlineKeyboard } });
      }
    } else {
      await sendTelegramMsg(botToken, chatId, msgText, { reply_markup: { inline_keyboard: inlineKeyboard } });
    }
    return;
  }

  const PAGE_SIZE = 5;
  const totalPages = Math.ceil(totalCount / PAGE_SIZE);
  const currPage = Math.max(0, Math.min(page, totalPages - 1));
  const items = allTasks.slice(currPage * PAGE_SIZE, (currPage + 1) * PAGE_SIZE);

  let msgText = "";
  if (bannerText) {
    msgText += `${bannerText}\n\n`;
  }
  msgText += `📋 <b>Platform Tasks (Total: ${totalCount})</b>\n`;
  msgText += `<i>Page ${currPage + 1} of ${totalPages} (Showing 5 per page)</i>\n`;
  msgText += `━━━━━━━━━━━━━━━━━━━━━\n\n`;

  const inlineKeyboard = [];

  items.forEach((t, idx) => {
    const itemNum = (currPage * PAGE_SIZE) + idx + 1;
    const completedArr = t.completedBy || [];
    const completedCount = completedArr.length;
    const targetDisplay = t.isUnlimited || !t.targetCount || t.targetCount === 99999999 ? "Unlimited" : t.targetCount;
    const rewardVal = t.reward || 10;
    const statusVal = t.status || "active";
    const statusIcon = statusVal === "active" ? "🟢" : "⚪";

    msgText += `<b>#${itemNum} | ${escapeHtml(t.title || "Untitled Task")}</b>\n`;
    msgText += `🔗 <a href="${t.link || "#"}">${escapeHtml(t.link || "No Link")}</a>\n`;
    msgText += `🎯 <b>Target:</b> ${targetDisplay} | 👥 <b>Done:</b> ${completedCount}\n`;
    msgText += `🎁 <b>Reward:</b> ${rewardVal} Coins | ${statusIcon} <b>Status:</b> ${statusVal}\n\n`;

    inlineKeyboard.push([
      { text: `🗑️ Delete #${itemNum}`, callback_data: `adm_task_del_${t._id}` }
    ]);
  });

  // Navigation row
  const navRow = [];
  if (currPage > 0) {
    navRow.push({ text: "⬅️ Prev", callback_data: `adm_tasks_page_${currPage - 1}` });
  }
  navRow.push({ text: `📄 ${currPage + 1}/${totalPages}`, callback_data: `adm_tasks_page_${currPage}` });
  if (currPage < totalPages - 1) {
    navRow.push({ text: "Next ➡️", callback_data: `adm_tasks_page_${currPage + 1}` });
  }
  inlineKeyboard.push(navRow);

  // Bottom action buttons
  inlineKeyboard.push([
    { text: "➕ Add Task", callback_data: "adm_task_prompt" },
    { text: "🔄 Refresh", callback_data: `adm_tasks_page_${currPage}` }
  ]);
  inlineKeyboard.push([
    { text: "💸 Withdraw", callback_data: "adm_wd_page_0" },
    { text: "🛡️ Open Admin Panel", web_app: { url: adminUrl } }
  ]);

  if (messageId) {
    const editRes = await editTelegramMsg(botToken, chatId, messageId, msgText, { reply_markup: { inline_keyboard: inlineKeyboard } });
    if (!editRes || !editRes.ok) {
      await sendTelegramMsg(botToken, chatId, msgText, { reply_markup: { inline_keyboard: inlineKeyboard } });
    }
  } else {
    await sendTelegramMsg(botToken, chatId, msgText, { reply_markup: { inline_keyboard: inlineKeyboard } });
  }
}

async function renderReferralsPage(db, botToken, chatId, messageId, targetUid, page = 0, baseUrl) {
  const usersCol = db.collection("users");
  const cleanUid = String(targetUid).trim();
  const numId = Number(cleanUid);

  const parentUser = await usersCol.findOne({
    $or: [{ telegramId: cleanUid }, ...(numId ? [{ telegramId: numId }] : [])]
  });

  if (!parentUser) {
    const notFoundText = `❌ <b>User Not Found</b>\n\nNo miner found with UID or Telegram ID: <code>${escapeHtml(cleanUid)}</code>`;
    const keyboard = [
      [{ text: "🔍 Search Another User", callback_data: "adm_ref_prompt" }],
      [{ text: "🔙 Back to Admin", callback_data: "adm_back_menu" }]
    ];
    if (messageId) {
      await editTelegramMsg(botToken, chatId, messageId, notFoundText, { reply_markup: { inline_keyboard: keyboard } });
    } else {
      await sendTelegramMsg(botToken, chatId, notFoundText, { reply_markup: { inline_keyboard: keyboard } });
    }
    return;
  }

  const rawParentName = parentUser.username ? `@${parentUser.username}` : (parentUser.firstName ? parentUser.firstName : "Miner");
  const parentName = escapeHtml(rawParentName);

  const parentJoinedDate = parentUser.createdAt ? new Date(parentUser.createdAt).toLocaleString("en-US", { timeZone: "Asia/Dhaka" }) : "N/A";
  const parentMines = Number(parentUser.totalMinedClaims || 0) || Math.floor(Number(parentUser.totalMinedCoins || 0) / 10);
  const parentTasks = Array.isArray(parentUser.completedTasks) ? parentUser.completedTasks.length : 0;
  const parentAdMissions = Number(parentUser.adMissionsCompleted || 0);
  const parentWatchAds = Number(parentUser.totalAdsWatched || 0);
  const parentWatchCoins = parentWatchAds * 10;
  const parentBal = Number(parentUser.balance || 0).toLocaleString();

  const referrals = await usersCol.find({
    $or: [
      { referredBy: cleanUid },
      ...(numId ? [{ referredBy: String(numId) }, { referredBy: numId }] : [])
    ]
  }).sort({ createdAt: -1 }).toArray();

  const totalCount = referrals.length;
  const PAGE_SIZE = 5;
  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));
  const currPage = Math.max(0, Math.min(page, totalPages - 1));
  const items = referrals.slice(currPage * PAGE_SIZE, (currPage + 1) * PAGE_SIZE);

  let msgText = `👥 <b>Referral Crew of ${parentName}</b>\n`;
  msgText += `🆔 UID: <code>${cleanUid}</code> • Recruits: <b>${totalCount}</b>\n`;
  msgText += `📅 <b>Joined:</b> <code>${escapeHtml(parentJoinedDate)}</code>\n`;
  msgText += `⛏️ <b>Mines Done:</b> ${parentMines.toLocaleString()} | 📋 <b>Tasks:</b> ${parentTasks}\n`;
  msgText += `🎬 <b>Ad Missions:</b> ${parentAdMissions} | 📺 <b>Watch & Earn:</b> ${parentWatchAds} ads (${parentWatchCoins.toLocaleString()} coins)\n`;
  msgText += `💰 <b>Balance:</b> ${parentBal} coins\n`;
  msgText += `<i>Page ${currPage + 1} of ${totalPages} (Showing 5 per page)</i>\n`;
  msgText += `━━━━━━━━━━━━━━━━━━━━━\n\n`;

  if (totalCount === 0) {
    msgText += `<i>This user has not invited any friends yet.</i>\n\n`;
  } else {
    items.forEach((ref, idx) => {
      const itemNum = currPage * PAGE_SIZE + idx + 1;
      const refUid = String(ref.telegramId);
      const rawRefName = ref.firstName ? (ref.firstName + (ref.lastName ? " " + ref.lastName : "")) : (ref.username ? `@${ref.username}` : `Miner_${refUid.slice(-4)}`);
      const refName = escapeHtml(rawRefName);
      const isVerified = !!ref.isIdentityVerified;
      const verifiedBadge = isVerified ? "✅ Verified" : "⏳ Unverified";
      const refJoinedDate = ref.createdAt ? new Date(ref.createdAt).toLocaleDateString("en-US", { timeZone: "Asia/Dhaka" }) : "N/A";
      const refMines = Number(ref.totalMinedClaims || 0) || Math.floor(Number(ref.totalMinedCoins || 0) / 10);
      const refTasks = Array.isArray(ref.completedTasks) ? ref.completedTasks.length : 0;
      const refAdMissions = Number(ref.adMissionsCompleted || 0);
      const refWatchAds = Number(ref.totalAdsWatched || 0);
      const refWatchCoins = refWatchAds * 10;
      const bal = Number(ref.balance || 0).toLocaleString();

      // Telegram profile link (Direct username or tg://user?id=)
      const profileLink = ref.username 
        ? `https://t.me/${ref.username.replace(/^@/, '')}` 
        : `tg://user?id=${refUid}`;

      msgText += `<b>#${itemNum} | <a href="${profileLink}">${refName}</a></b> (${verifiedBadge})\n`;
      msgText += `🆔 ID: <a href="${profileLink}"><code>${refUid}</code></a> ${ref.username ? `(@${escapeHtml(ref.username)})` : ''}\n`;
      msgText += `📅 Joined: <code>${escapeHtml(refJoinedDate)}</code> | 💰 Bal: <b>${bal}</b>\n`;
      msgText += `⛏️ Mines: <b>${refMines.toLocaleString()}</b> | 📋 Tasks: <b>${refTasks}</b>\n`;
      msgText += `🎬 Missions: <b>${refAdMissions}</b> | 📺 Watch: <b>${refWatchAds}</b> (${refWatchCoins.toLocaleString()} coins)\n\n`;
    });
  }

  msgText += `<i>👉 Click on any user name or ID link to view their Telegram account!</i>`;

  const inlineKeyboard = [];

  // Individual profile quick buttons for current page items
  items.forEach((ref, idx) => {
    const itemNum = currPage * PAGE_SIZE + idx + 1;
    const refUid = String(ref.telegramId);
    const profileUrl = ref.username 
      ? `https://t.me/${ref.username.replace(/^@/, '')}` 
      : `tg://user?id=${refUid}`;
    inlineKeyboard.push([
      { text: `👤 Open Telegram #${itemNum}`, url: profileUrl }
    ]);
  });

  // Navigation row
  const navRow = [];
  if (currPage > 0) {
    navRow.push({ text: "⬅️ Prev", callback_data: `adm_ref_p_${cleanUid}_${currPage - 1}` });
  }
  navRow.push({ text: `📄 ${currPage + 1}/${totalPages}`, callback_data: `adm_ref_p_${cleanUid}_${currPage}` });
  if (currPage < totalPages - 1) {
    navRow.push({ text: "Next ➡️", callback_data: `adm_ref_p_${cleanUid}_${currPage + 1}` });
  }
  if (navRow.length > 0) inlineKeyboard.push(navRow);

  // Bottom action buttons
  inlineKeyboard.push([
    { text: "🔍 Check Another User", callback_data: "adm_ref_prompt" },
    { text: "🔄 Refresh", callback_data: `adm_ref_p_${cleanUid}_${currPage}` }
  ]);
  inlineKeyboard.push([
    { text: "🔙 Back to Admin", callback_data: "adm_back_menu" },
    { text: "🛡️ Admin Panel", web_app: { url: `${baseUrl}/admin.html?v=${Date.now()}` } }
  ]);

  if (messageId) {
    const editRes = await editTelegramMsg(botToken, chatId, messageId, msgText, { reply_markup: { inline_keyboard: inlineKeyboard } });
    if (!editRes || !editRes.ok) {
      await sendTelegramMsg(botToken, chatId, msgText, { reply_markup: { inline_keyboard: inlineKeyboard } });
    }
  } else {
    await sendTelegramMsg(botToken, chatId, msgText, { reply_markup: { inline_keyboard: inlineKeyboard } });
  }
}

const handler = withVpsFallback(async (req, res) => {
  // CORS / Preflight
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    res.status(200).end();
    return;
  }

  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const rawHost = req.headers["x-forwarded-host"] || req.headers.host || "treasuremine.fun";
  const host = rawHost.split(",")[0].trim();
  // Telegram Bot API STRICTLY requires HTTPS for all web_app and webhook URLs
  const protocol = "https";
  const baseUrl = `https://${host}`;

  // ==========================================
  // GET: Setup Webhook & Diagnostics Helper
  // ==========================================
  if (req.method === "GET") {
    const { action, setup, setWebhook, info, key, id } = req.query || {};

    if (!botToken) {
      res.status(500).json({
        ok: false,
        error: "TELEGRAM_BOT_TOKEN is not configured in Vercel environment variables."
      });
      return;
    }

    // Quick Webhook Registration: /api/webhook?setup=1 or /api/webhook?action=set
    if (setup === "1" || setWebhook === "1" || action === "set") {
      try {
        const webhookUrl = `${baseUrl}/api/webhook`;
        const secretToken = (process.env.TELEGRAM_WEBHOOK_SECRET || process.env.WEBHOOK_SECRET || "").trim();
        let tgApiUrl = `https://api.telegram.org/bot${botToken}/setWebhook?url=${encodeURIComponent(webhookUrl)}&drop_pending_updates=true`;
        if (secretToken && /^[A-Za-z0-9_-]{1,256}$/.test(secretToken)) {
          tgApiUrl += `&secret_token=${encodeURIComponent(secretToken)}`;
        }
        const tgRes = await fetch(tgApiUrl);
        const tgData = await tgRes.json();
        res.status(200).json({
          ok: true,
          message: "Telegram Webhook set successfully!",
          webhookUrl,
          hasSecretToken: Boolean(secretToken),
          telegramResponse: tgData
        });
        return;
      } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
        return;
      }
    }

    // Webhook Info: /api/webhook?info=1
    if (info === "1" || action === "info") {
      try {
        const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/getWebhookInfo`);
        const tgData = await tgRes.json();
        const meRes = await fetch(`https://api.telegram.org/bot${botToken}/getMe`);
        const meData = await meRes.json();
        res.status(200).json({ ok: true, info: tgData, bot: meData });
        return;
      } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
        return;
      }
    }

    // Cron trigger for 2-hour mining reminders & broadcast queue: /api/webhook?cron=mining_reminder or ?cron=broadcast
    const isCronWebhook =
      action === "cron_mining" ||
      action === "mining_reminder" ||
      action === "cron_broadcast" ||
      action === "broadcast" ||
      (req.query && (req.query.cron === "mining_reminder" || req.query.cron === "mining" || req.query.cron === "broadcast" || req.query.cron === "true")) ||
      (req.headers && req.headers["user-agent"] && req.headers["user-agent"].includes("cron-job.org"));
    if (isCronWebhook) {
      try {
        const db = await getDb();
        if (action === "cron_broadcast" || action === "broadcast" || (req.query && req.query.cron === "broadcast")) {
          const bRes = await processBroadcastQueue(db, botToken, 5500);
          res.status(200).json({ ok: true, task: "cron_broadcast", ...bRes });
          return;
        }
        const result = await processMiningReminders(db, botToken, baseUrl);
        res.status(200).json({ ok: true, task: "cron_worker", ...result });
        return;
      } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
        return;
      }
    }

    // Default status
    let hasAdmin = false;
    try {
      const db = await getDb();
      const adminSet = await getAdminTelegramIds(db);
      hasAdmin = adminSet.size > 0;
    } catch(e){}

    const configuredSecret = (process.env.TELEGRAM_WEBHOOK_SECRET || process.env.WEBHOOK_SECRET || "").trim();

    res.status(200).json({
      ok: true,
      service: "TREASURE Telegram Webhook",
      hasBotToken: !!botToken,
      hasWebhookSecret: Boolean(configuredSecret),
      hasAdminConfigured: hasAdmin,
      help: {
        setupWebhook: `${baseUrl}/api/webhook?setup=1`,
        checkWebhook: `${baseUrl}/api/webhook?info=1`
      }
    });
    return;
  }

  // ==========================================
  // POST: Telegram Webhook Update Handler
  // ==========================================
  if (req.method === "POST") {
    // Secret Token Security: verify X-Telegram-Bot-Api-Secret-Token if secret is configured
    const configuredSecret = (process.env.TELEGRAM_WEBHOOK_SECRET || process.env.WEBHOOK_SECRET || "").trim();
    if (configuredSecret) {
      const incomingSecret = req.headers["x-telegram-bot-api-secret-token"] || "";
      if (incomingSecret !== configuredSecret) {
        console.warn("Unauthorized webhook call: X-Telegram-Bot-Api-Secret-Token mismatch");
        res.status(401).json({ error: "Unauthorized: Invalid Telegram webhook secret" });
        return;
      }
    }

    let update = req.body;
    if (typeof update === "string") {
      try { update = JSON.parse(update); } catch(e){}
    }

    if (!update) {
      res.status(200).send("OK");
      return;
    }

    // ----------------------------------------------------
    // Callback Query Handler (Language Selection)
    // ----------------------------------------------------
    if (update.callback_query) {
      const cb = update.callback_query;
      const cbData = cb.data || "";
      const cbChatId = cb.message?.chat?.id;
      const cbSenderId = cb.from?.id ? String(cb.from.id) : "";

      let db = null;
      try {
        db = await getDb();
        triggerBackgroundPurge(db);
      } catch(e){}

      // Open Language Selection menu
      if (cbData === "choose_lang") {
        let userLang = "en";
        try {
          if (db) {
            const u = await db.collection("users").findOne({ telegramId: cbSenderId });
            if (u && u.language) userLang = u.language;
          }
        } catch(e){}

        const langDict = WELCOME_MESSAGES[userLang] || WELCOME_MESSAGES.en;

        await sendTelegramMsg(botToken, cbChatId, langDict.promptLang, {
          reply_markup: {
            inline_keyboard: [
              [{ text: userLang === "en" ? "English ✓" : "English", callback_data: "set_lang_en" }],
              [{ text: userLang === "ru" ? "Русский ✓" : "Русский", callback_data: "set_lang_ru" }],
              [{ text: userLang === "ar" ? "العربية ✓" : "العربية", callback_data: "set_lang_ar" }]
            ]
          }
        });
        await answerCallbackQuery(botToken, cb.id);
        res.status(200).json({ ok: true });
        return;
      }

      // User selected a language option
      if (cbData.startsWith("set_lang_")) {
        const chosenLang = cbData.replace("set_lang_", "");
        const validLangs = ["en", "ru", "ar"];
        const finalLang = validLangs.includes(chosenLang) ? chosenLang : "en";

        try {
          if (db) {
            await db.collection("users").updateOne(
              { telegramId: cbSenderId },
              { $set: { language: finalLang, languageSelected: true, updatedAt: Date.now() } },
              { upsert: true }
            );
          }
        } catch(e){}

        const langDict = WELCOME_MESSAGES[finalLang] || WELCOME_MESSAGES.en;
        await answerCallbackQuery(botToken, cb.id, langDict.toastChanged);

        // Send updated welcome message in newly selected language (clean text without banner)
        const appUrl = `${baseUrl}/index.html?v=${Date.now()}&lang=${finalLang}`;

        await sendTelegramMsg(botToken, cbChatId, langDict.text, {
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: langDict.btnStart,
                  web_app: { url: appUrl }
                }
              ],
              [
                {
                  text: langDict.btnLang,
                  callback_data: "choose_lang"
                }
              ]
            ]
          }
        });

        res.status(200).json({ ok: true, language: finalLang });
        return;
      }

      // ----------------------------------------------------
      // Admin: Bot Mailing review (approve / decline / refunds)
      // ----------------------------------------------------
      if (cbData.startsWith("adm_bm_") || cbData.startsWith("adm_bmr_")) {
        const adminIds = await getAdminTelegramIds(db);
        if (!adminIds.has(cbSenderId)) {
          await answerCallbackQuery(botToken, cb.id, "Unauthorized: Admin only", true);
          res.status(200).json({ ok: true });
          return;
        }
        const bm = require("../lib/botMailing");
        const msgId = cb.message?.message_id;
        if (cbData.startsWith("adm_bm_page_") || cbData.startsWith("adm_bmr_page_")) {
          const refundMode = cbData.startsWith("adm_bmr_page_");
          const pageNum = parseInt(cbData.replace(refundMode ? "adm_bmr_page_" : "adm_bm_page_", ""), 10) || 0;
          await answerCallbackQuery(botToken, cb.id);
          await renderBotMailingPage(db, botToken, cbChatId, msgId, refundMode ? "refund" : "review", pageNum, baseUrl);
        } else if (cbData.startsWith("adm_bm_ok_")) {
          const r = await bm.approveMailing(db, botToken, cbData.replace("adm_bm_ok_", ""), cbSenderId);
          await answerCallbackQuery(botToken, cb.id, r.message, !r.ok);
          await renderBotMailingPage(db, botToken, cbChatId, msgId, "review", 0, baseUrl, r.ok ? `✅ <b>Approved - broadcast started!</b>` : `⚠️ ${escapeHtml(r.message)}`);
        } else if (cbData.startsWith("adm_bm_no_")) {
          const r = await bm.declineMailing(db, botToken, cbData.replace("adm_bm_no_", ""), cbSenderId, "Not approved by admin");
          await answerCallbackQuery(botToken, cb.id, r.message, !r.ok);
          await renderBotMailingPage(db, botToken, cbChatId, msgId, r.ok ? "refund" : "review", 0, baseUrl, r.ok ? `❌ <b>Declined.</b> Refund is now listed below - send it to the wallet that paid, then press "Mark refunded".` : `⚠️ ${escapeHtml(r.message)}`);
        } else if (cbData.startsWith("adm_bmr_done_")) {
          const r = await bm.markRefunded(db, cbData.replace("adm_bmr_done_", ""), "");
          await answerCallbackQuery(botToken, cb.id, r.message, !r.ok);
          await renderBotMailingPage(db, botToken, cbChatId, msgId, "refund", 0, baseUrl, r.ok ? `✅ <b>Marked as refunded.</b>` : `⚠️ ${escapeHtml(r.message)}`);
        } else {
          await answerCallbackQuery(botToken, cb.id);
        }
        res.status(200).json({ ok: true });
        return;
      }

      // ----------------------------------------------------
      // Admin: Withdrawals Management via Telegram
      // ----------------------------------------------------
      if (cbData.startsWith("adm_wd_page_")) {
        const adminIds = await getAdminTelegramIds(db);
        if (!adminIds.has(cbSenderId)) {
          await answerCallbackQuery(botToken, cb.id, "Unauthorized: Admin only", true);
          res.status(200).json({ ok: true });
          return;
        }

        const pageNum = parseInt(cbData.replace("adm_wd_page_", ""), 10) || 0;
        await answerCallbackQuery(botToken, cb.id);
        await renderWithdrawalsPage(db, botToken, cbChatId, cb.message?.message_id, pageNum, baseUrl);
        res.status(200).json({ ok: true });
        return;
      }

      if (cbData.startsWith("adm_appr_")) {
        const adminIds = await getAdminTelegramIds(db);
        if (!adminIds.has(cbSenderId)) {
          await answerCallbackQuery(botToken, cb.id, "Unauthorized: Admin only", true);
          res.status(200).json({ ok: true });
          return;
        }

        const wid = cbData.replace("adm_appr_", "");
        const result = await handleAdminApproveWithdrawal(db, botToken, wid, baseUrl);
        await answerCallbackQuery(botToken, cb.id, result.message, !result.ok);
        await renderWithdrawalsPage(db, botToken, cbChatId, cb.message?.message_id, 0, baseUrl, result.ok ? `✅ <b>Withdrawal Approved!</b>` : `⚠️ ${result.message}`);
        res.status(200).json({ ok: true });
        return;
      }

      if (cbData.startsWith("adm_rej_")) {
        const adminIds = await getAdminTelegramIds(db);
        if (!adminIds.has(cbSenderId)) {
          await answerCallbackQuery(botToken, cb.id, "Unauthorized: Admin only", true);
          res.status(200).json({ ok: true });
          return;
        }

        const wid = cbData.replace("adm_rej_", "");
        const result = await handleAdminRejectWithdrawal(db, botToken, wid);
        await answerCallbackQuery(botToken, cb.id, result.message, !result.ok);
        await renderWithdrawalsPage(db, botToken, cbChatId, cb.message?.message_id, 0, baseUrl, result.ok ? `❌ <b>Withdrawal Rejected & Refunded!</b>` : `⚠️ ${result.message}`);
        res.status(200).json({ ok: true });
        return;
      }

      if (cbData.startsWith("adm_ban_")) {
        const adminIds = await getAdminTelegramIds(db);
        if (!adminIds.has(cbSenderId)) {
          await answerCallbackQuery(botToken, cb.id, "Unauthorized: Admin only", true);
          res.status(200).json({ ok: true });
          return;
        }

        const wid = cbData.replace("adm_ban_", "");
        const result = await handleAdminBanWithdrawalUser(db, botToken, wid);
        await answerCallbackQuery(botToken, cb.id, result.message, !result.ok);
        await renderWithdrawalsPage(db, botToken, cbChatId, cb.message?.message_id, 0, baseUrl, result.ok ? `🚫 <b>User Banned & Request Rejected!</b>` : `⚠️ ${result.message}`);
        res.status(200).json({ ok: true });
        return;
      }

      // ----------------------------------------------------
      // Admin: Suspicious Withdrawals Management via Telegram
      // ----------------------------------------------------
      if (cbData.startsWith("adm_susp_wd_page_")) {
        const adminIds = await getAdminTelegramIds(db);
        if (!adminIds.has(cbSenderId)) {
          await answerCallbackQuery(botToken, cb.id, "Unauthorized: Admin only", true);
          res.status(200).json({ ok: true });
          return;
        }

        const pageNum = parseInt(cbData.replace("adm_susp_wd_page_", ""), 10) || 0;
        await answerCallbackQuery(botToken, cb.id);
        await renderWithdrawalsPage(db, botToken, cbChatId, cb.message?.message_id, pageNum, baseUrl, "", true);
        res.status(200).json({ ok: true });
        return;
      }

      if (cbData.startsWith("adm_apprsus_")) {
        const adminIds = await getAdminTelegramIds(db);
        if (!adminIds.has(cbSenderId)) {
          await answerCallbackQuery(botToken, cb.id, "Unauthorized: Admin only", true);
          res.status(200).json({ ok: true });
          return;
        }

        const wid = cbData.replace("adm_apprsus_", "");
        const result = await handleAdminApproveWithdrawal(db, botToken, wid, baseUrl);
        await answerCallbackQuery(botToken, cb.id, result.message, !result.ok);
        await renderWithdrawalsPage(db, botToken, cbChatId, cb.message?.message_id, 0, baseUrl, result.ok ? `✅ <b>Suspicious Withdrawal Approved!</b>` : `⚠️ ${result.message}`, true);
        res.status(200).json({ ok: true });
        return;
      }

      if (cbData.startsWith("adm_rejsus_")) {
        const adminIds = await getAdminTelegramIds(db);
        if (!adminIds.has(cbSenderId)) {
          await answerCallbackQuery(botToken, cb.id, "Unauthorized: Admin only", true);
          res.status(200).json({ ok: true });
          return;
        }

        const wid = cbData.replace("adm_rejsus_", "");
        const result = await handleAdminRejectWithdrawal(db, botToken, wid);
        await answerCallbackQuery(botToken, cb.id, result.message, !result.ok);
        await renderWithdrawalsPage(db, botToken, cbChatId, cb.message?.message_id, 0, baseUrl, result.ok ? `❌ <b>Suspicious Withdrawal Declined & Refunded!</b>` : `⚠️ ${result.message}`, true);
        res.status(200).json({ ok: true });
        return;
      }

      // ----------------------------------------------------
      // Admin: Tasks Management via Telegram
      // ----------------------------------------------------
      if (cbData.startsWith("adm_tasks_page_")) {
        const adminIds = await getAdminTelegramIds(db);
        if (!adminIds.has(cbSenderId)) {
          await answerCallbackQuery(botToken, cb.id, "Unauthorized: Admin only", true);
          res.status(200).json({ ok: true });
          return;
        }

        const pageNum = parseInt(cbData.replace("adm_tasks_page_", ""), 10) || 0;
        await answerCallbackQuery(botToken, cb.id);
        await renderTasksPage(db, botToken, cbChatId, cb.message?.message_id, pageNum, baseUrl);
        res.status(200).json({ ok: true });
        return;
      }

      if (cbData === "adm_task_prompt") {
        const adminIds = await getAdminTelegramIds(db);
        if (!adminIds.has(cbSenderId)) {
          await answerCallbackQuery(botToken, cb.id, "Unauthorized: Admin only", true);
          res.status(200).json({ ok: true });
          return;
        }

        if (db) {
          await db.collection("settings").updateOne(
            { key: "admin_state_" + cbSenderId },
            { $set: { state: "awaiting_task", updatedAt: Date.now() } },
            { upsert: true }
          );
        }

        const promptText = 
          `➕ <b>Add New Task to TREASURE HUNT</b>\n\n` +
          `Send your task details in this format:\n` +
          `<code>Title | Link</code>\n\n` +
          `Or with a custom target user limit:\n` +
          `<code>Title | Link | TargetCount</code>\n\n` +
          `<b>Examples:</b>\n` +
          `• <code>Join Official Telegram | https://t.me/hoocoohpaylogs</code>\n` +
          `• <code>Subscribe YouTube | https://youtube.com/@channel | 500</code>\n\n` +
          `<i>Reward is fixed at 10 TREASURE Coins. Once created, it is live immediately for all miners!</i>`;

        await answerCallbackQuery(botToken, cb.id);
        await sendTelegramMsg(botToken, cbChatId, promptText, {
          reply_markup: {
            inline_keyboard: [
              [
                { text: "❌ Cancel", callback_data: "adm_task_cancel" }
              ]
            ]
          }
        });
        res.status(200).json({ ok: true });
        return;
      }

      if (cbData === "adm_task_cancel") {
        const adminIds = await getAdminTelegramIds(db);
        if (!adminIds.has(cbSenderId)) {
          await answerCallbackQuery(botToken, cb.id, "Unauthorized: Admin only", true);
          res.status(200).json({ ok: true });
          return;
        }

        if (db) {
          await db.collection("settings").deleteOne({ key: "admin_state_" + cbSenderId });
        }

        await answerCallbackQuery(botToken, cb.id, "Cancelled");
        await renderTasksPage(db, botToken, cbChatId, cb.message?.message_id, 0, baseUrl, "❌ <i>Task creation was cancelled.</i>");
        res.status(200).json({ ok: true });
        return;
      }

      if (cbData.startsWith("adm_task_del_")) {
        const adminIds = await getAdminTelegramIds(db);
        if (!adminIds.has(cbSenderId)) {
          await answerCallbackQuery(botToken, cb.id, "Unauthorized: Admin only", true);
          res.status(200).json({ ok: true });
          return;
        }

        const taskId = cbData.replace("adm_task_del_", "");
        let objId;
        try { objId = new ObjectId(taskId); } catch(e){ objId = null; }
        const tQuery = objId ? { _id: objId } : { _id: taskId };

        if (db) {
          await db.collection("tasks").deleteOne(tQuery);
        }

        await answerCallbackQuery(botToken, cb.id, "Task deleted successfully!");
        await renderTasksPage(db, botToken, cbChatId, cb.message?.message_id, 0, baseUrl, "🗑️ <b>Task was deleted successfully!</b>");
        res.status(200).json({ ok: true });
        return;
      }

      // Check User Referrals - Prompt Input
      if (cbData === "adm_ref_prompt") {
        const adminIds = await getAdminTelegramIds(db);
        if (!adminIds.has(cbSenderId)) {
          await answerCallbackQuery(botToken, cb.id, "Unauthorized: Admin only", true);
          res.status(200).json({ ok: true });
          return;
        }

        if (db) {
          await db.collection("settings").updateOne(
            { key: "admin_state_" + cbSenderId },
            { $set: { state: "awaiting_ref_uid", updatedAt: Date.now() } },
            { upsert: true }
          );
        }

        const promptText = 
          `👥 <b>Check User Referrals</b>\n\n` +
          `Please send the <b>Telegram UID or Username</b> of the user whose invited referral accounts you want to inspect:\n\n` +
          `<b>Examples:</b>\n` +
          `• <code>123456789</code>\n` +
          `• <code>@username</code>\n\n` +
          `<i>Once sent, all recruited accounts will be listed with clickable Telegram profiles!</i>`;

        await answerCallbackQuery(botToken, cb.id);
        await sendTelegramMsg(botToken, cbChatId, promptText, {
          reply_markup: {
            inline_keyboard: [
              [{ text: "❌ Cancel", callback_data: "adm_back_menu" }]
            ]
          }
        });
        res.status(200).json({ ok: true });
        return;
      }

      // Check User Referrals - Pagination Handler
      if (cbData.startsWith("adm_ref_p_")) {
        const adminIds = await getAdminTelegramIds(db);
        if (!adminIds.has(cbSenderId)) {
          await answerCallbackQuery(botToken, cb.id, "Unauthorized: Admin only", true);
          res.status(200).json({ ok: true });
          return;
        }

        // Format: adm_ref_p_<uid>_<page>
        const rest = cbData.replace("adm_ref_p_", "");
        const lastUnderscore = rest.lastIndexOf("_");
        const targetUid = rest.substring(0, lastUnderscore);
        const pNum = parseInt(rest.substring(lastUnderscore + 1), 10) || 0;

        await answerCallbackQuery(botToken, cb.id);
        await renderReferralsPage(db, botToken, cbChatId, cb.message?.message_id, targetUid, pNum, baseUrl);
        res.status(200).json({ ok: true });
        return;
      }

      // Return to main Admin menu
      if (cbData === "adm_back_menu") {
        const adminIds = await getAdminTelegramIds(db);
        if (!adminIds.has(cbSenderId)) {
          await answerCallbackQuery(botToken, cb.id, "Unauthorized: Admin only", true);
          res.status(200).json({ ok: true });
          return;
        }

        if (db) {
          await db.collection("settings").deleteOne({ key: "admin_state_" + cbSenderId });
        }

        const adminUrl = `${baseUrl}/admin.html?v=${Date.now()}`;
        const replyText = 
          `🛡️ <b>TREASURE Admin Control Center</b>\n\n` +
          `Tap a button below to manage the platform:`;

        await answerCallbackQuery(botToken, cb.id);
        const menuKeyboard = [
          [
            { text: "🛡️ Open Admin Panel", web_app: { url: adminUrl } },
            { text: "💸 Withdraw", callback_data: "adm_wd_page_0" }
          ],
          [
            { text: "⚠️ Suspicious User Withdraw", callback_data: "adm_susp_wd_page_0" }
          ],
          [
            { text: "👥 Check User Refer Users", callback_data: "adm_ref_prompt" }
          ],
          [
            { text: "📋 Tasks", callback_data: "adm_tasks_page_0" },
            { text: "➕ Add Task", callback_data: "adm_task_prompt" }
          ],
          [
            { text: "📢 Broadcast Message", callback_data: "adm_broadcast_prompt" }
          ],
          [
            { text: "📝 Pending Review", callback_data: "adm_bm_page_0" }
          ]
        ];

        if (cb.message?.message_id) {
          await editTelegramMsg(botToken, cbChatId, cb.message.message_id, replyText, { reply_markup: { inline_keyboard: menuKeyboard } });
        } else {
          await sendTelegramMsg(botToken, cbChatId, replyText, { reply_markup: { inline_keyboard: menuKeyboard } });
        }
        res.status(200).json({ ok: true });
        return;
      }

      // Admin Broadcast - Prompt Input
      if (cbData === "adm_broadcast_prompt") {
        const adminIds = await getAdminTelegramIds(db);
        if (!adminIds.has(cbSenderId)) {
          await answerCallbackQuery(botToken, cb.id, "Unauthorized: Admin only", true);
          res.status(200).json({ ok: true });
          return;
        }

        if (db) {
          await db.collection("settings").updateOne(
            { key: "admin_state_" + cbSenderId },
            { $set: { state: "awaiting_broadcast", updatedAt: Date.now() } },
            { upsert: true }
          );
        }

        const promptText = 
          `📢 <b>Broadcast to All Miners</b>\n\n` +
          `Please reply with the message text you want to broadcast to all miners:\n\n` +
          `<b>Or use command:</b>\n` +
          `<code>/broadcast &lt;your message here&gt;</code>\n\n` +
          `<b>Example:</b>\n` +
          `<code>/broadcast 🚀 Mining boost is active! Hop in and earn double coins!</code>\n\n` +
          `<i>Or open the Admin WebApp to attach photos and custom buttons.</i>`;

        await answerCallbackQuery(botToken, cb.id);
        await sendTelegramMsg(botToken, cbChatId, promptText, {
          reply_markup: {
            inline_keyboard: [
              [{ text: "❌ Cancel", callback_data: "adm_back_menu" }],
              [{ text: "🛡️ Open Admin Panel", web_app: { url: `${baseUrl}/admin.html?v=${Date.now()}` } }]
            ]
          }
        });
        res.status(200).json({ ok: true });
        return;
      }

      // Admin Broadcast - Status Check
      if (cbData === "adm_broadcast_status") {
        const adminIds = await getAdminTelegramIds(db);
        if (!adminIds.has(cbSenderId)) {
          await answerCallbackQuery(botToken, cb.id, "Unauthorized: Admin only", true);
          res.status(200).json({ ok: true });
          return;
        }

        await answerCallbackQuery(botToken, cb.id);
        const bStatus = await processBroadcastQueue(db, botToken, 5500);
        const statMsg = 
          `📢 <b>Broadcast Delivery Status</b>\n\n` +
          `⚡ <b>Active Job:</b> ${bStatus.active ? "Yes (Running)" : "None active"}\n` +
          (bStatus.active ?
            `👥 <b>Total:</b> ${bStatus.totalUsers}\n` +
            `✅ <b>Sent:</b> ${bStatus.sentCount}\n` +
            `❌ <b>Failed / Blocked:</b> ${bStatus.failCount}\n` +
            `⏳ <b>Remaining:</b> ${bStatus.remainingUsers}` :
            `<i>All queued broadcast deliveries are complete!</i>`);

        await sendTelegramMsg(botToken, cbChatId, statMsg, {
          reply_markup: {
            inline_keyboard: [
              [{ text: "🔄 Refresh Status", callback_data: "adm_broadcast_status" }],
              [{ text: "🔙 Back to Admin", callback_data: "adm_back_menu" }]
            ]
          }
        });
        res.status(200).json({ ok: true });
        return;
      }

      await answerCallbackQuery(botToken, cb.id);
      res.status(200).send("OK");
      return;
    }

    const message = update.message || update.edited_message;
    if (!message || !message.text) {
      // Not a text message, ignore silently
      res.status(200).send("OK");
      return;
    }

    const text = (message.text || "").trim();
    const chatId = message.chat.id;
    const senderId = message.from && message.from.id ? String(message.from.id) : "";
    const firstName = message.from?.first_name || "Admin";

    // Bot Fighting Mode: ignore messages from other bots and silently drop command spam (lib/shield.js)
    try {
      const shield = require("../lib/shield");
      if (message.from && message.from.is_bot) {
        res.status(200).send("OK");
        return;
      }
      if (!shield.checkBotUpdate(senderId)) {
        res.status(200).send("OK");
        return;
      }
    } catch (shieldErr) { /* fail-open */ }

    const parts = text.split(/\s+/);
    const firstWord = parts[0].toLowerCase();
    const command = firstWord.split("@")[0]; // removes bot username e.g. /admin@mybot -> /admin

    // ----------------------------------------------------
    // Command: /start (Top Priority: Instant Response)
    // ----------------------------------------------------
    if (command === "/start") {
      let userLang = "en";
      let hasSelected = false;
      let db = null;
      let u = null;
      try {
        db = await withTimeout(getDb(), 3000, null);
        if (db) {
          // Asynchronous non-blocking background purge
          setImmediate(() => triggerBackgroundPurge(db));

          if (!cachedWelcomeBannerFileId) {
            db.collection("settings").findOne({ key: "welcome_banner_file_id" })
              .then(bDoc => {
                if (bDoc && bDoc.fileId) cachedWelcomeBannerFileId = bDoc.fileId;
              })
              .catch(() => {});
          }

          // Bounded lookup: if MongoDB is busy, greet instantly with defaults instead of hanging (no reply at all)
          u = await withTimeout(db.collection("users").findOne({
            $or: [{ telegramId: String(senderId) }, { telegramId: Number(senderId) }]
          }), 1500, null);
          if (u) {
            if (u.isBanned) {
              const banMsg = 
                `🚫 <b>Access Denied: Account Suspended</b>\n\n` +
                `Your account has been permanently suspended due to security violation or automated script tampering.\n\n` +
                `<i>Reason: ${escapeHtml(u.banReason || "Security violation detected")}</i>`;
              await sendTelegramMsg(botToken, chatId, banMsg);
              res.status(200).json({ ok: true, banned: true });
              return;
            }
            if (u.language) userLang = u.language;
            if (u.languageSelected === true) hasSelected = true;
          }
        }
      } catch(e){}

      let appUrl = `${baseUrl}/index.html?v=${Date.now()}&lang=${userLang}`;
      if (!hasSelected) {
        appUrl += `&needLang=1`;
      }
      const startParam = parts[1] || "";
      if (startParam) {
        // XSS Guard: detect and flag malicious script injection inside startParam
        const xssCheck = detectXss(startParam, "startParam");
        if (xssCheck.hasXss && db) {
          inspectAndProtectUser(db, botToken, { telegramId: senderId, username: senderUsername, firstName: senderFirstName }, { startParam }).catch(() => {});
        }
        appUrl += `&tgWebAppStartParam=${encodeURIComponent(startParam)}`;
        // Asynchronous non-blocking referral binding: never blocks the instant /start greeting!
        if (db) {
          (async () => {
            try {
              const inviterId = String(startParam).replace(/^ref_/, "").trim();
              if (inviterId && /^\d+$/.test(inviterId) && String(inviterId) !== String(senderId)) {
                const inviter = await db.collection("users").findOne({
                  $or: [{ telegramId: inviterId }, { telegramId: Number(inviterId) }]
                });
                if (inviter && String(inviter.telegramId) !== String(senderId)) {
                  await db.collection("users").updateOne(
                    { telegramId: String(senderId), referredBy: { $in: [null, undefined] } },
                    { $set: { referredBy: String(inviter.telegramId) } }
                  );
                }
              }
            } catch(refErr){}
          })();
        }
      }

      const langDict = WELCOME_MESSAGES[userLang] || WELCOME_MESSAGES.en;

      const sendOptions = {
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: langDict.btnStart,
                web_app: { url: appUrl }
              }
            ],
            [
              {
                text: langDict.btnLang,
                callback_data: "choose_lang"
              }
            ]
          ]
        }
      };

      // Clean welcome text message without banner image
      await sendTelegramMsg(botToken, chatId, langDict.text, sendOptions);

      if (startParam === "verify" && db) {
        (async () => {
          try {
            const codesCol = db.collection("verification_codes");
            const recentCode = await codesCol.findOne({
              userId: String(senderId),
              used: false,
              expiresAt: { $gt: Date.now() }
            }, { sort: { createdAt: -1 } });

            if (recentCode) {
              await sendTelegramMsg(botToken, chatId, `🔐 <b>Your Verification Code:</b> <code>${recentCode.code}</code>\n\n⏱ Validity: 2 minutes.\nEnter this 4-digit code in the app to complete verification.`);
            }
          } catch(e){}
        })();
      }

      res.status(200).json({ ok: true, sent: true });
      return;
    }

    // ----------------------------------------------------
    // Command: /shield (Admin only: DDoS Protection & Bot Fighting Mode control)
    // ----------------------------------------------------
    if (command === "/shield") {
      let db = null;
      try { db = await withTimeout(getDb(), 3000, null); } catch(e){}
      const adminIds = await getAdminTelegramIds(db);
      if (!senderId || !adminIds.has(senderId)) {
        res.status(200).json({ ok: true, ignored: true });
        return;
      }
      let shieldReply = "⚠️ Shield is unavailable right now.";
      try {
        shieldReply = await require("../lib/shield").handleShieldCommand(db, parts.slice(1));
      } catch (e) {
        console.error("/shield command error:", e);
      }
      await sendTelegramMsg(botToken, chatId, shieldReply);
      res.status(200).json({ ok: true });
      return;
    }

    // ----------------------------------------------------
    // Command: /admin (Fast Admin Menu)
    // ----------------------------------------------------
    if (command === "/admin") {
      let db = null;
      try {
        db = await withTimeout(getDb(), 3000, null);
        triggerBackgroundPurge(db);
      } catch(e){}
      const adminIds = await getAdminTelegramIds(db);

      // Strict Security Check:
      if (!senderId || !adminIds.has(senderId)) {
        await sendTelegramMsg(botToken, chatId, `🚫 <b>Access Restricted</b>\n\nYou are not authorized as an administrator.\nYour Telegram ID: <code>${senderId}</code>`);
        res.status(200).json({ ok: true, ignored: true });
        return;
      }

      // SENDER IS VERIFIED ADMIN!
      const totalMinersCount = db ? (await withTimeout(db.collection("users").countDocuments({}), 2000, 0)) || 0 : 0;
      const pendingWCount = db ? (await withTimeout(db.collection("withdrawals").countDocuments({ status: "PENDING" }), 2000, 0)) || 0 : 0;
      const adminUrl = `${baseUrl}/admin.html?v=${Date.now()}`;
      const replyText = 
        `🛡️ <b>TREASURE Admin Control Center</b>\n\n` +
        `Welcome back, <b>${escapeHtml(firstName)}</b> (ID: <code>${senderId}</code>)!\n\n` +
        `👥 <b>Total Miners:</b> <code>${totalMinersCount.toLocaleString()}</code>\n` +
        `💸 <b>Pending Requests:</b> <code>${pendingWCount.toLocaleString()}</code>\n\n` +
        `Tap a button below to manage the platform:`;

      await sendTelegramMsg(botToken, chatId, replyText, {
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: "🛡️ Open Admin Panel",
                web_app: { url: adminUrl }
              },
              {
                text: "💸 Withdraw",
                callback_data: "adm_wd_page_0"
              }
            ],
            [
              {
                text: "⚠️ Suspicious User Withdraw",
                callback_data: "adm_susp_wd_page_0"
              }
            ],
            [
              {
                text: "👥 Check User Refer Users",
                callback_data: "adm_ref_prompt"
              }
            ],
            [
              {
                text: "📋 Tasks",
                callback_data: "adm_tasks_page_0"
              },
              {
                text: "➕ Add Task",
                callback_data: "adm_task_prompt"
              }
            ],
            [
              {
                text: "📢 Broadcast Message",
                callback_data: "adm_broadcast_prompt"
              }
            ],
            [
              {
                text: "📝 Pending Review",
                callback_data: "adm_bm_page_0"
              }
            ]
          ]
        }
      });

      res.status(200).json({ ok: true, sent: true });
      return;
    }

    // ----------------------------------------------------
    // Admin Text Actions (Task Creation & Direct Inputs)
    // ----------------------------------------------------
    let db = null;
    try { db = await getDb(); } catch(e){}
    const adminIds = await getAdminTelegramIds(db);
    const isAdmin = senderId && adminIds.has(senderId);

    if (isAdmin) {
      // 0. Direct Command /broadcast
      if (command === "/broadcast") {
        const broadcastText = text.replace(/^\/broadcast(@\w+)?/i, "").trim();
        if (!broadcastText) {
          const usageMsg = 
            `📢 <b>Broadcast to All Miners</b>\n\n` +
            `Usage:\n` +
            `<code>/broadcast &lt;your message here&gt;</code>\n\n` +
            `<b>Example:</b>\n` +
            `<code>/broadcast 🚀 Big Update! Mine upgrade rewards are boosted 2x this weekend!</code>\n\n` +
            `<i>Or open the Admin Panel WebApp to attach photos and custom buttons.</i>`;
          await sendTelegramMsg(botToken, chatId, usageMsg, {
            reply_markup: {
              inline_keyboard: [
                [{ text: "🛡️ Open Admin Panel", web_app: { url: `${baseUrl}/admin.html?v=${Date.now()}` } }]
              ]
            }
          });
          res.status(200).json({ ok: true });
          return;
        }

        await sendTelegramMsg(botToken, chatId, "⏳ <b>Starting Broadcast...</b>\nSending to miners, please wait...");
        const bResult = await startOrContinueBroadcast(
          db,
          botToken,
          {
            message: broadcastText,
            buttonText: "🤝 Play Treasure Hunt",
            buttonUrl: `${baseUrl}/index.html`
          },
          12000
        );

        const summaryMsg = 
          `📢 <b>Broadcast Report</b>\n\n` +
          `👥 <b>Total Users:</b> ${bResult.totalUsers}\n` +
          `✅ <b>Sent so far:</b> ${bResult.sentCount}\n` +
          `❌ <b>Failed / Blocked:</b> ${bResult.failCount}\n` +
          `⏳ <b>Status:</b> ${bResult.completed ? "✅ Completed!" : "⚡ Queued for Cron-Job.org delivery"}\n\n` +
          (bResult.completed ? "All users received the message!" : `Remaining ${bResult.remainingUsers} users are being delivered automatically in background.`);

        await sendTelegramMsg(botToken, chatId, summaryMsg, {
          reply_markup: {
            inline_keyboard: [
              [{ text: "🔄 Check Status", callback_data: "adm_broadcast_status" }],
              [{ text: "🛡️ Admin Panel", web_app: { url: `${baseUrl}/admin.html?v=${Date.now()}` } }]
            ]
          }
        });

        res.status(200).json({ ok: true, broadcast: bResult });
        return;
      }

      if (command === "/setadreward" || command === "/adreward") {
        const val = parseInt(parts[1], 10);
        if (!val || val < 1 || val > 100000) {
          let curr = 10;
          if (db) {
            const s = await db.collection("settings").findOne({ key: "app_settings" });
            if (s && typeof s.watchAdReward === "number" && s.watchAdReward > 0) curr = s.watchAdReward;
          }
          await sendTelegramMsg(botToken, chatId, `🎬 <b>Watch Ad & Earn Reward</b>\n\nCurrent Reward: <b>${curr} TREASURE Coins</b>\n\nTo update the reward, send:\n<code>/setadreward 10</code>\n<i>(Enter any number between 1 and 100,000)</i>`);
          res.status(200).json({ ok: true });
          return;
        }

        if (db) {
          await db.collection("settings").updateOne(
            { key: "app_settings" },
            { $set: { watchAdReward: val, updatedAt: Date.now() } },
            { upsert: true }
          );
        }

        await sendTelegramMsg(botToken, chatId, `✅ <b>Watch Ad Reward Updated!</b>\n\nUsers will now receive <b>${val} TREASURE Coins</b> per watched ad in the Earn section.`);
        res.status(200).json({ ok: true, adRewardUpdated: true });
        return;
      }

      if (command === "/unban") {
        const targetUid = parts[1] ? parts[1].trim() : "";
        if (!targetUid) {
          await sendTelegramMsg(botToken, chatId, `ℹ️ <b>Unban User Command</b>\n\nUsage:\n<code>/unban &lt;telegramId&gt;</code>\n\nExample:\n<code>/unban 123456789</code>`);
          res.status(200).json({ ok: true });
          return;
        }

        const tid = String(targetUid);
        const numId = Number(targetUid);
        const usersCol = db ? db.collection("users") : null;

        if (!usersCol) {
          res.status(500).json({ error: "Database not connected" });
          return;
        }

        const targetUser = await usersCol.findOne({
          $or: [{ telegramId: tid }, ...(numId ? [{ telegramId: numId }] : [])]
        });

        if (!targetUser) {
          await sendTelegramMsg(botToken, chatId, `❌ User with ID <code>${escapeHtml(tid)}</code> not found in database.`);
          res.status(200).json({ ok: true });
          return;
        }

        const wasPurged = !!targetUser.dataPurged;

        await usersCol.updateMany(
          { $or: [{ telegramId: tid }, ...(numId ? [{ telegramId: numId }] : [])] },
          {
            $set: {
              isBanned: false,
              banReason: null,
              unbannedAt: Date.now(),
              bannedAt: null,
              bannedAtDate: null,
              dataPurged: false,
              lastActiveAt: new Date()
            }
          }
        );

        let replyMsg = `✅ <b>User Unbanned Successfully!</b>\n\nUser ID: <code>${tid}</code>\nSuspension has been lifted.`;
        if (wasPurged) {
          replyMsg += `\n\n⚠️ <i>Note: This user was banned for over 7 days, so their previous balance and stats were permanently wiped. They will start fresh.</i>`;
        } else {
          replyMsg += `\n\n✨ <i>User's original data and balance remain fully intact.</i>`;
        }

        await sendTelegramMsg(botToken, chatId, replyMsg);
        res.status(200).json({ ok: true, unbanned: true });
        return;
      }

      if (command === "/unlockwallet" || command === "/unlock") {
        const targetUid = parts[1] ? parts[1].trim() : "";
        if (!targetUid) {
          await sendTelegramMsg(botToken, chatId, `ℹ️ <b>Unlock User Wallet Command</b>\n\nUsage:\n<code>/unlockwallet &lt;telegramId&gt;</code>\n\nExample:\n<code>/unlockwallet 123456789</code>\n\n<i>Allows this user to change their TON withdrawal wallet address 1 time. Upon their next withdrawal, it will automatically lock to the new address.</i>`);
          res.status(200).json({ ok: true });
          return;
        }

        const tid = String(targetUid);
        const numId = Number(targetUid);
        const usersCol = db ? db.collection("users") : null;

        if (!usersCol) {
          res.status(500).json({ error: "Database not connected" });
          return;
        }

        const targetUser = await usersCol.findOne({
          $or: [{ telegramId: tid }, ...(numId ? [{ telegramId: numId }] : [])]
        });

        if (!targetUser) {
          await sendTelegramMsg(botToken, chatId, `❌ User with ID <code>${escapeHtml(tid)}</code> not found in database.`);
          res.status(200).json({ ok: true });
          return;
        }

        const prevAddress = targetUser.boundWalletAddress || "None";

        // Atomically unlock ONLY this user for 1-time address update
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
        try {
          const userMsg = 
            `🔓 <b>TON Wallet Address Unlocked</b>\n\n` +
            `Admin has unlocked your wallet for <b>1-time address update</b>.\n\n` +
            `👉 You can now enter your new TON wallet address when making your next withdrawal. Once submitted, it will automatically lock permanently to the new address.`;
          await sendTelegramMsg(botToken, tid, userMsg);
        } catch (e) {}

        const adminReply = 
          `🔓 <b>Wallet Unlocked Successfully!</b>\n\n` +
          `👤 <b>User:</b> ${escapeHtml(targetUser.firstName || "Miner")} (<code>${tid}</code>)\n` +
          `💳 <b>Previous Address:</b> <code>${escapeHtml(prevAddress)}</code>\n\n` +
          `✨ <i>1-Time address update is now ACTIVE for this user ONLY. Upon their next withdrawal, their new address will automatically lock permanently.</i>`;

        await sendTelegramMsg(botToken, chatId, adminReply);
        res.status(200).json({ ok: true, walletUnlocked: true });
        return;
      }

      if (command === "/setrequestlimit" || command === "/setlimit") {
        const val = parseInt(parts[1], 10);
        if (!val || val < 100 || val > 100000) {
          let curr = 2500;
          if (db) {
            const s = await db.collection("settings").findOne({ key: "app_settings" });
            if (s && typeof s.dailyRequestLimit === "number" && s.dailyRequestLimit > 0) curr = s.dailyRequestLimit;
          }
          await sendTelegramMsg(botToken, chatId, `⚙️ <b>Daily 24-Hour Request Limit</b>\n\nCurrent Limit: <b>${curr.toLocaleString()} requests / 24h</b>\n\nTo update the limit, send:\n<code>/setrequestlimit 2500</code>\n<i>(Enter any number between 100 and 100,000)</i>`);
          res.status(200).json({ ok: true });
          return;
        }

        if (db) {
          await db.collection("settings").updateOne(
            { key: "app_settings" },
            { $set: { dailyRequestLimit: val, updatedAt: Date.now() } },
            { upsert: true }
          );
        }

        await sendTelegramMsg(botToken, chatId, `✅ <b>Daily Request Limit Updated!</b>\n\nUsers can now make up to <b>${val.toLocaleString()} requests per 24 hours</b>.`);
        res.status(200).json({ ok: true, requestLimitUpdated: true });
        return;
      }

      if (command === "/resetlimit" || command === "/clearlimit") {
        const targetUid = parts[1] ? parts[1].trim() : "";
        if (!targetUid) {
          await sendTelegramMsg(botToken, chatId, `ℹ️ <b>Reset User Daily Limit</b>\n\nUsage:\n<code>/resetlimit &lt;telegramId&gt;</code>\n\nExample:\n<code>/resetlimit 123456789</code>\n\n<i>Instantly resets the user's 24-hour request count to 0 so they can continue playing immediately.</i>`);
          res.status(200).json({ ok: true });
          return;
        }

        const tid = String(targetUid);
        const numId = Number(targetUid);
        const usersCol = db ? db.collection("users") : null;
        if (!usersCol) {
          res.status(500).json({ error: "Database not connected" });
          return;
        }

        const targetUser = await usersCol.findOne({
          $or: [{ telegramId: tid }, ...(numId ? [{ telegramId: numId }] : [])]
        });

        if (!targetUser) {
          await sendTelegramMsg(botToken, chatId, `❌ User with ID <code>${escapeHtml(tid)}</code> not found in database.`);
          res.status(200).json({ ok: true });
          return;
        }

        await usersCol.updateMany(
          { $or: [{ telegramId: tid }, ...(numId ? [{ telegramId: numId }] : [])] },
          {
            $set: {
              dailyReqCount: 0,
              dailyReqCycleStart: Date.now()
            }
          }
        );

        await sendTelegramMsg(botToken, chatId, `✅ <b>User Daily Limit Reset!</b>\n\nUser ID: <code>${tid}</code>\n24-hour request count has been reset to 0. They can make requests immediately.`);
        res.status(200).json({ ok: true, limitReset: true });
        return;
      }

      if (command === "/unflag_ad_missions" || command === "/unflagmissions") {
        const usersCol = db ? db.collection("users") : null;
        if (!usersCol) {
          res.status(500).json({ error: "Database not connected" });
          return;
        }

        const cleanRes = await usersCol.updateMany(
          {
            $or: [
              { securityFlag: "RED_FLAG_AD_MISSION_S2S_BYPASS" },
              { suspiciousReason: { $regex: /Ad Mission S2S violation/i } }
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

        const count = cleanRes ? (cleanRes.modifiedCount || 0) : 0;
        await sendTelegramMsg(
          botToken,
          chatId,
          `✅ <b>Ad Mission False-Positive Flags Cleaned!</b>\n\n` +
          `Successfully unflagged <b>${count} users</b> who were affected by Adsgram Task Ad S2S delay.\n` +
          `Their accounts and withdrawal permissions are now fully restored!`
        );
        res.status(200).json({ ok: true, cleanedCount: count });
        return;
      }

      let isAwaitingTask = false;
      let isAwaitingRefUid = false;
      let isAwaitingBroadcast = false;
      if (db) {
        const adminStateDoc = await db.collection("settings").findOne({ key: "admin_state_" + senderId });
        if (adminStateDoc) {
          if (adminStateDoc.state === "awaiting_task") isAwaitingTask = true;
          if (adminStateDoc.state === "awaiting_ref_uid") isAwaitingRefUid = true;
          if (adminStateDoc.state === "awaiting_broadcast") isAwaitingBroadcast = true;
        }
      }

      // Handle awaiting broadcast response from admin
      if (isAwaitingBroadcast && text && !text.startsWith("/")) {
        if (db) {
          await db.collection("settings").deleteOne({ key: "admin_state_" + senderId });
        }
        await sendTelegramMsg(botToken, chatId, "⏳ <b>Starting Broadcast...</b>\nSending to miners, please wait...");
        const bResult = await startOrContinueBroadcast(
          db,
          botToken,
          {
            message: text.trim(),
            buttonText: "🤝 Play Treasure Hunt",
            buttonUrl: `${baseUrl}/index.html`
          },
          12000
        );

        const summaryMsg = 
          `📢 <b>Broadcast Report</b>\n\n` +
          `👥 <b>Total Users:</b> ${bResult.totalUsers}\n` +
          `✅ <b>Sent so far:</b> ${bResult.sentCount}\n` +
          `❌ <b>Failed / Blocked:</b> ${bResult.failCount}\n` +
          `⏳ <b>Status:</b> ${bResult.completed ? "✅ Completed!" : "⚡ Queued for Cron-Job.org delivery"}\n\n` +
          (bResult.completed ? "All users received the message!" : `Remaining ${bResult.remainingUsers} users are being delivered automatically in background.`);

        await sendTelegramMsg(botToken, chatId, summaryMsg, {
          reply_markup: {
            inline_keyboard: [
              [{ text: "🔄 Check Status", callback_data: "adm_broadcast_status" }],
              [{ text: "🛡️ Admin Panel", web_app: { url: `${baseUrl}/admin.html?v=${Date.now()}` } }]
            ]
          }
        });

        res.status(200).json({ ok: true, broadcast: bResult });
        return;
      }

      // 1. Direct Command or Prompt response for Check User Referrals
      if (command === "/referrals" || command === "/checkreferrals" || command === "/checkreferral" || command === "/checkrefs" || isAwaitingRefUid) {
        let targetQuery = "";
        if (isAwaitingRefUid) {
          targetQuery = text.trim();
        } else {
          targetQuery = parts[1] ? parts[1].trim() : "";
        }

        if (!targetQuery) {
          const promptText = 
            `👥 <b>Check User Referrals</b>\n\n` +
            `Please send the <b>Telegram UID or Username</b> of the miner:\n\n` +
            `<b>Usage:</b>\n` +
            `<code>/referrals 123456789</code>\n` +
            `or <code>/referrals @username</code>`;

          await sendTelegramMsg(botToken, chatId, promptText, {
            reply_markup: {
              inline_keyboard: [
                [{ text: "❌ Cancel", callback_data: "adm_back_menu" }]
              ]
            }
          });

          if (db) {
            await db.collection("settings").updateOne(
              { key: "admin_state_" + senderId },
              { $set: { state: "awaiting_ref_uid", updatedAt: Date.now() } },
              { upsert: true }
            );
          }

          res.status(200).json({ ok: true, promptSent: true });
          return;
        }

        // Clean query (could be @username or UID)
        let cleanQ = targetQuery.replace(/^@/, "").trim();
        const usersCol = db ? db.collection("users") : null;
        let foundTargetUid = cleanQ;

        if (usersCol) {
          const numQ = Number(cleanQ);
          const foundU = await usersCol.findOne({
            $or: [
              { telegramId: cleanQ },
              ...(numQ ? [{ telegramId: numQ }] : []),
              { username: { $regex: "^" + cleanQ + "$", $options: "i" } }
            ]
          });
          if (foundU) {
            foundTargetUid = String(foundU.telegramId);
          }
        }

        if (db) {
          await db.collection("settings").deleteOne({ key: "admin_state_" + senderId });
        }

        await renderReferralsPage(db, botToken, chatId, null, foundTargetUid, 0, baseUrl);
        res.status(200).json({ ok: true, referralsRendered: true });
        return;
      }

      const isAddTaskCmd = command === "/addtask";
      const hasPipe = text.includes("|");

      if (isAddTaskCmd || isAwaitingTask || (hasPipe && (text.includes("http") || text.includes("t.me")))) {
        let rawInput = text;
        if (isAddTaskCmd) {
          rawInput = text.replace(/^\/addtask\s*/i, "").trim();
        }

        if (!rawInput && isAddTaskCmd) {
          const promptText = 
            `➕ <b>Add New Task to TREASURE HUNT</b>\n\n` +
            `Send your task details in this format:\n` +
            `<code>Title | Link</code>\n\n` +
            `Or with a custom target user limit:\n` +
            `<code>Title | Link | TargetCount</code>\n\n` +
            `<b>Examples:</b>\n` +
            `• <code>Join Official Telegram | https://t.me/hoocoohpaylogs</code>\n` +
            `• <code>Subscribe YouTube | https://youtube.com/@channel | 500</code>\n\n` +
            `<i>Reward is fixed at 10 TREASURE Coins. Once created, it is live immediately for all miners!</i>`;

          await sendTelegramMsg(botToken, chatId, promptText, {
            reply_markup: {
              inline_keyboard: [
                [
                  { text: "❌ Cancel", callback_data: "adm_task_cancel" }
                ]
              ]
            }
          });

          if (db) {
            await db.collection("settings").updateOne(
              { key: "admin_state_" + senderId },
              { $set: { state: "awaiting_task", updatedAt: Date.now() } },
              { upsert: true }
            );
          }

          res.status(200).json({ ok: true, promptSent: true });
          return;
        }

        const pipeParts = rawInput.split("|").map(s => s.trim()).filter(Boolean);
        if (pipeParts.length >= 2) {
          const taskTitle = pipeParts[0];
          let taskLink = pipeParts[1];
          const targetPart = pipeParts[2] ? pipeParts[2].toLowerCase() : "unlimited";

          let isUnlimited = targetPart === "unlimited" || targetPart === "all" || !pipeParts[2];
          let targetUsers = 99999999;
          if (!isUnlimited) {
            const parsedNum = parseInt(targetPart, 10);
            if (!isNaN(parsedNum) && parsedNum > 0) {
              targetUsers = parsedNum;
            } else {
              isUnlimited = true;
            }
          }

          if (!taskLink.startsWith("http") && !taskLink.startsWith("t.me")) {
            taskLink = "https://t.me/" + taskLink.replace(/^@/, "");
          } else if (taskLink.startsWith("t.me")) {
            taskLink = "https://" + taskLink;
          }

          const newTask = {
            creatorId: "admin",
            type: "normal",
            title: taskTitle,
            link: taskLink,
            reward: 10,
            targetCount: isUnlimited ? 99999999 : targetUsers,
            isUnlimited: isUnlimited,
            completedBy: [],
            status: "active",
            createdAt: Date.now()
          };

          if (db) {
            await db.collection("tasks").insertOne(newTask);
            await db.collection("settings").deleteOne({ key: "admin_state_" + senderId });
          }

          const successMsg = 
            `✅ <b>Task Created Successfully!</b>\n\n` +
            `📌 <b>Title:</b> ${escapeHtml(taskTitle)}\n` +
            `🔗 <b>Link:</b> <a href="${taskLink}">${escapeHtml(taskLink)}</a>\n` +
            `🎯 <b>Target:</b> ${isUnlimited ? "Unlimited" : targetUsers} users\n` +
            `🎁 <b>Reward:</b> 10 TREASURE Coins\n` +
            `⚡ <b>Status:</b> Active (Live in Task list for all miners)`;

          await sendTelegramMsg(botToken, chatId, successMsg, {
            reply_markup: {
              inline_keyboard: [
                [
                  { text: "📋 View Tasks", callback_data: "adm_tasks_page_0" },
                  { text: "➕ Add Another", callback_data: "adm_task_prompt" }
                ],
                [
                  { text: "💸 Withdraw", callback_data: "adm_wd_page_0" },
                  { text: "🛡️ Admin Panel", web_app: { url: `${baseUrl}/admin.html?v=${Date.now()}` } }
                ]
              ]
            }
          });

          res.status(200).json({ ok: true, taskCreated: true });
          return;
        } else if (isAwaitingTask) {
          const errMsg = 
            `⚠️ <b>Invalid Task Format!</b>\n\n` +
            `Please separate Title and Link using a vertical bar (<code>|</code>).\n\n` +
            `<b>Format:</b>\n` +
            `<code>Title | Link</code>\n\n` +
            `<b>Example:</b>\n` +
            `<code>Join Telegram | https://t.me/hoocoohpaylogs</code>`;

          await sendTelegramMsg(botToken, chatId, errMsg, {
            reply_markup: {
              inline_keyboard: [
                [
                  { text: "❌ Cancel", callback_data: "adm_task_cancel" }
                ]
              ]
            }
          });

          res.status(200).json({ ok: true, invalidFormat: true });
          return;
        }
      }
    }

    // All other messages - return 200 OK
    res.status(200).send("OK");
    return;
  }

  res.status(405).json({ error: "Method not allowed" });
});

handler.setCachedWelcomeBannerFileId = function(fileId) { cachedWelcomeBannerFileId = fileId; };
module.exports = handler;
