const { withVpsFallback } = require("../lib/vpsBridge");
const { getDb } = require("../lib/mongodb");
const { validateInitData } = require("../lib/telegramAuth");
const { findOrCreateUser, purgeExpiredCompletedTasks, purgeAllExcessWithdrawals } = require("../lib/userHelper");
const { TASK_COMPLETION_PURGE_MS, getTaskPurgeWindowMs } = require("../lib/constants");
const { getAdminDepositAddress, checkTonDeposit, notifyUserTaskActivated } = require("../lib/tonDeposit");
const { processMiningReminders } = require("../lib/miningReminder");
const { ObjectId } = require("mongodb");
const { verifyActionToken, createActionToken, getSigningSecret } = require("../lib/actionSigner");
const { checkVelocityLimit } = require("../lib/velocityLimiter");
const { checkDailyRequestQuota } = require("../lib/dailyQuotaLimiter");
const {
  createSpecialTaskHold,
  getSpecialTaskHoldSummary,
  claimUnlockedSpecialHolds,
  FLYER_TASK_REWARD,
  TRAFFY_TASK_REWARD,
  callFlyerApi,
  callTraffyApi
} = require("../lib/tgrassHold");
const https = require("https");
const crypto = require("crypto");

// ---------------- SPECIAL TASK (Tgrass) ----------------
// One TASK = a bundle of up to 2 channels + 2 bots + 2 other offers. Reward is paid once per fully verified task.
const TGRASS_API_KEY = (process.env.TGRASS_API_KEY || "547f9099ae75456492a4ddc364335160").trim();
const SPECIAL_TASK_REWARD = 60;
const SPECIAL_TASK_PER_KIND = 2;
const SPECIAL_TASK_MAX_TASKS = 10;
const SPECIAL_TASK_TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
// Tgrass docs use verify=False in every example. Set TGRASS_STRICT_TLS=1 to enforce certificate checks.
const tgrassHttpsAgent = new https.Agent({ rejectUnauthorized: process.env.TGRASS_STRICT_TLS === "1" });

function callTgrassApi(endpointPath, payload) {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(payload || {});
    const req = https.request(
      {
        hostname: "tgrass.space",
        port: 443,
        path: endpointPath,
        method: "POST",
        agent: tgrassHttpsAgent,
        headers: {
          "Accept": "application/json",
          "Content-Type": "application/json",
          "Auth": TGRASS_API_KEY,
          "Content-Length": Buffer.byteLength(bodyStr)
        },
        timeout: 15000
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => { raw += chunk; });
        res.on("end", () => {
          let json = {};
          try { json = JSON.parse(raw); } catch (e) {}
          resolve({ status: res.statusCode || 500, data: json, raw });
        });
      }
    );
    req.on("timeout", () => { req.destroy(new Error("Tgrass API timeout")); });
    req.on("error", reject);
    req.write(bodyStr);
    req.end();
  });
}

function _b64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function _b64urlDecode(str) {
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  return Buffer.from(str.replace(/-/g, "+").replace(/_/g, "/") + pad, "base64").toString("utf8");
}

// Signed, stateless bundle token (no DB writes): proves which offers form a task for THIS user.
function createSpecialTaskToken(telegramId, items, opts = {}) {
  const arr = Array.isArray(items) ? items : [];
  const offerIds = arr.map((it) => String(typeof it === "object" ? it.offerId : it));
  const meta = arr.map((it) => (typeof it === "object"
    ? { i: String(it.offerId), l: String(it.link || ""), k: String(it.kind || "other") }
    : { i: String(it), l: "", k: "channel" }));
  const payload = _b64url(JSON.stringify({
    t: String(telegramId),
    o: offerIds,
    m: meta,
    p: opts.provider || "tgrass",
    r: Number(opts.reward) || SPECIAL_TASK_REWARD,
    e: Date.now() + SPECIAL_TASK_TOKEN_TTL_MS
  }));
  const sig = crypto.createHmac("sha256", getSigningSecret()).update(payload).digest("hex");
  return payload + "." + sig;
}

function readSpecialTaskTokenMeta(telegramId, token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const expected = crypto.createHmac("sha256", getSigningSecret()).update(parts[0]).digest("hex");
  try {
    const a = Buffer.from(parts[1], "hex");
    const b = Buffer.from(expected, "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const data = JSON.parse(_b64urlDecode(parts[0]));
    if (!data || String(data.t) !== String(telegramId) || !Array.isArray(data.o) || data.o.length === 0) return null;
    if (!data.e || Date.now() > data.e) return null;
    const offerIds = data.o.map(String);
    const offerItems = Array.isArray(data.m) && data.m.length > 0
      ? data.m
      : offerIds.map((id) => ({ i: id, l: "", k: "channel" }));
    return {
      offerIds,
      offerItems,
      provider: data.p === "flyer" ? "flyer" : (data.p === "traffy" ? "traffy" : "tgrass"),
      reward: Number(data.r) || SPECIAL_TASK_REWARD
    };
  } catch (e) {
    return null;
  }
}

function readSpecialTaskToken(telegramId, token) {
  const res = readSpecialTaskTokenMeta(telegramId, token);
  return res ? res.offerIds : null;
}

// Tgrass types: bot | channel | resource | folder
// Flyer types: start bot | subscribe channel | give boost | follow link | perform action | view posts
function classifyOfferKind(type) {
  const tp = String(type || "").toLowerCase();
  if (tp.indexOf("bot") !== -1) return "bot";
  if (tp.indexOf("channel") !== -1 || tp.indexOf("boost") !== -1) return "channel";
  return "other";
}

function mapFlyerTasksToOffers(flyerResult, completedFlyerIds = []) {
  if (!Array.isArray(flyerResult)) return [];
  const doneSet = new Set((Array.isArray(completedFlyerIds) ? completedFlyerIds : []).map(String));
  const out = [];
  for (const t of flyerResult) {
    if (!t || !t.signature) continue;
    const sig = String(t.signature);
    if (doneSet.has(sig)) continue;
    if (t.status === "complete" || t.status === "unavailable") continue;
    const link = Array.isArray(t.links) && t.links.length > 0 ? String(t.links[0] || "").trim() : "";
    if (!link) continue;
    out.push({
      offer_id: sig,
      type: String(t.task || "subscribe channel"),
      name: String(t.name || ""),
      link,
      subscribed: t.status === "waiting"
    });
  }
  return out;
}

// Traffy: assignment -> offer. Kind comes from the target (channel ids start with -100, bots end with "bot").
function mapTraffyTasksToOffers(traffyTasks, completedIds = []) {
  if (!Array.isArray(traffyTasks)) return [];
  const doneSet = new Set((Array.isArray(completedIds) ? completedIds : []).map(String));
  const out = [];
  for (const t of traffyTasks) {
    if (!t || !t.assignment_id || !t.target_link) continue;
    const id = String(t.assignment_id);
    if (doneSet.has(id)) continue;
    const link = String(t.target_link).trim();
    // Traffy links are tracking redirects (not t.me), so the kind comes from the target id:
    // -100... = channel/group, a positive id = bot or mini app.
    const resId = String(t.target_resource_telegram_id || "").trim();
    const isChannel = resId.startsWith("-100");
    const isBot = !isChannel && (/^\d{5,}$/.test(resId) || /t\.me\/[A-Za-z0-9_]*bot(\/|\?|$)/i.test(link));
    out.push({ offer_id: id, type: isChannel ? "channel" : (isBot ? "bot" : "link"), name: String(t.title || ""), link, subscribed: false });
  }
  return out;
}

async function fetchTraffyOffers(telegramId, tgUser, completedIds) {
  const r = await callTraffyApi("POST", "/tasks", {
    telegram_id: Number(telegramId),
    limit: 10,
    first_name: tgUser.first_name || undefined,
    username: tgUser.username || undefined,
    language_code: String(tgUser.language_code || "ru")
  });
  return mapTraffyTasksToOffers(r && r.data && r.data.tasks, completedIds);
}

// Group raw offers into tasks: Task N = channel 1-2 + bot 1-2 + other 1-2.
function buildSpecialTasks(telegramId, offers, opts = {}) {
  const provider = opts.provider || "tgrass";
  const reward = Number(opts.reward) || SPECIAL_TASK_REWARD;
  const startNo = Number(opts.startTaskNo) || 1;
  const kinds = { channel: [], bot: [], other: [] };
  offers.forEach((o) => { kinds[classifyOfferKind(o.type)].push(o); });
  const taskCount = Math.min(
    SPECIAL_TASK_MAX_TASKS,
    Math.max(
      Math.ceil(kinds.channel.length / SPECIAL_TASK_PER_KIND),
      Math.ceil(kinds.bot.length / SPECIAL_TASK_PER_KIND),
      Math.ceil(kinds.other.length / SPECIAL_TASK_PER_KIND)
    )
  );
  const tasks = [];
  for (let i = 0; i < taskCount; i++) {
    const items = [];
    ["channel", "bot", "other"].forEach((kind) => {
      kinds[kind].slice(i * SPECIAL_TASK_PER_KIND, (i + 1) * SPECIAL_TASK_PER_KIND).forEach((o, idx) => {
        items.push({
          offerId: o.offer_id,
          kind,
          index: idx + 1,
          name: o.name || "",
          link: o.link,
          subscribed: Boolean(o.subscribed)
        });
      });
    });
    if (items.length === 0) continue;
    tasks.push({
      taskNo: startNo + tasks.length,
      provider,
      reward,
      token: createSpecialTaskToken(telegramId, items, { provider, reward }),
      items
    });
  }
  return tasks;
}
// ---------------- /SPECIAL TASK ----------------

let _cachedBotUsername = null;

function tgApiGet(token, pathAndQuery) {
  return new Promise((resolve, reject) => {
    const cleanToken = String(token || "").trim();
    const req = https.get(
      {
        hostname: "api.telegram.org",
        port: 443,
        path: `/bot${cleanToken}/${pathAndQuery}`,
        family: 4,
        timeout: 10000
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => { raw += chunk; });
        res.on("end", () => {
          try {
            resolve(JSON.parse(raw));
          } catch (e) {
            reject(new Error(`Invalid Telegram response (HTTP ${res.statusCode})`));
          }
        });
      }
    );
    req.on("timeout", () => { req.destroy(new Error("Telegram API request timeout")); });
    req.on("error", reject);
  });
}

let _activeTasksCache = null;
let _activeTasksCacheAt = 0;
let _lastTasksPurgeAt = 0;

function triggerBackgroundTasksPurge(tasksCol) {
  const now = Date.now();
  if (now - _lastTasksPurgeAt > 30 * 60 * 1000) {
    _lastTasksPurgeAt = now;
    purgeExpiredCompletedTasks(tasksCol).catch(() => {});
  }
}

async function getCachedActiveTasks(tasksCol) {
  const now = Date.now();
  if (_activeTasksCache && (now - _activeTasksCacheAt < 6000)) {
    return _activeTasksCache;
  }
  const customTasks = await tasksCol.find(
    { status: "active" },
    { projection: { title: 1, link: 1, type: 1, targetCount: 1, isUnlimited: 1, completedBy: 1, createdAt: 1 } }
  ).sort({ createdAt: -1 }).limit(100).toArray();

  _activeTasksCache = customTasks;
  _activeTasksCacheAt = now;
  return customTasks;
}

module.exports = withVpsFallback(async (req, res) => {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) {
    res.status(500).json({ error: "TELEGRAM_BOT_TOKEN is not configured" });
    return;
  }

  // 0. CRON JOB TRIGGER (compatible with Vercel Cron, cron-job.org & external services)
  // Check all pending task deposits on-chain and send 2-hour mining reminders
  const isCron = (req.query && (req.query.cron === "check_deposits" || req.query.cron === "deposit" || req.query.cron === "true" || req.query.cron === "mining_reminder" || req.query.cron === "mining")) ||
                 (req.headers && (req.headers["x-cron-check"] === "check_deposits" || (req.headers["user-agent"] && req.headers["user-agent"].includes("cron-job.org"))));
  if (isCron) {
    // Authenticate cron trigger if CRON_SECRET or ADMIN_SECRET_KEY is configured
    const cronSecret = process.env.CRON_SECRET || process.env.ADMIN_SECRET_KEY;
    if (cronSecret) {
      const authHeader = req.headers["authorization"] || "";
      const cronKeyHeader = req.headers["x-cron-secret"] || req.headers["x-admin-key"] || "";
      const queryKey = req.query ? (req.query.secret || req.query.key || req.query.adminKey || "") : "";
      const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : authHeader.trim();
      const providedKey = (cronKeyHeader || queryKey || bearerToken).trim();

      if (providedKey !== cronSecret.trim()) {
        res.status(401).json({ error: "Unauthorized cron trigger: Invalid or missing cron secret" });
        return;
      }
    }

    try {
      const db = await getDb();
      const host = req.headers["x-forwarded-host"] || req.headers.host;
      const protocol = req.headers["x-forwarded-proto"] || "https";
      const baseUrl = `${protocol}://${host}`;

      // 1. Process 2-hour mining reminders for completed miners
      const miningReminders = await processMiningReminders(db, botToken, baseUrl);

      // 2. Auto-purge tasks that reached 100% completion 24 hours ago
      const tasksCol = db.collection("tasks");
      triggerBackgroundTasksPurge(tasksCol);

      // 2b. Bot Mailing: verify pending payments + deliver paid mailings (does nothing when there are none)
      try { await require("../lib/botMailing").processMailingQueue(db, botToken, 5000); } catch (_) {}

      // 3. Auto-purge any excess withdrawal history older than the 5 latest per user
      const withdrawalsCol = db.collection("withdrawals");
      await purgeAllExcessWithdrawals(withdrawalsCol);

      // 4. Check pending task deposits on-chain
      const pendingTasks = await tasksCol
        .find({ status: "pending_payment" })
        .toArray();

      let activated = 0;
      let declined = 0;
      const now = Date.now();

      for (const t of pendingTasks) {
        if (!t.depositAddress || !t.memo) continue;
        const taskExpiry = t.expiresAt || (t.createdAt ? t.createdAt + 30 * 60 * 1000 : 0);

        // First check on-chain if user paid
        const resCheck = await checkTonDeposit(t.depositAddress, t.tonCost, t.memo);
        if (resCheck.verified) {
          await tasksCol.updateOne(
            { _id: t._id },
            { $set: { status: "active", paid: true, paidAt: now, txHash: resCheck.txHash } }
          );
          // Giveaway (Deposit category): count this on-chain verified deposit. Guarded, idempotent per task.
          try { await require("../lib/giveaway").recordDeposit(db, t.creatorId, String(t._id), resCheck.tonReceived || t.tonCost); } catch (_) {}
          if (t.creatorId) {
            await notifyUserTaskActivated(botToken, t.creatorId, t, resCheck.txHash);
          }
          activated++;
          continue;
        }

        // If unpaid and 30 minutes have passed -> auto-decline
        if (taskExpiry && now > taskExpiry) {
          await tasksCol.updateOne(
            { _id: t._id },
            { $set: { status: "declined", declinedReason: "Unpaid within 30 minutes" } }
          );
          declined++;
        }
      }

      res.status(200).json({
        ok: true,
        deposits: { processed: pendingTasks.length, activated, declined },
        miningReminders
      });
      return;
    } catch (cronErr) {
      console.error("Cron check_deposits error:", cronErr);
      res.status(500).json({ error: cronErr.message });
      return;
    }
  }

  const initData = req.headers["x-telegram-init-data"];
  const tgUser = validateInitData(initData, botToken);
  if (!tgUser) {
    res.status(401).json({ error: "Invalid session - reopen app from Telegram" });
    return;
  }
  const telegramId = String(tgUser.id);

  // Velocity Check: Max 15 task operations per minute per user/IP
  if (!checkVelocityLimit(req, res, { endpoint: "tasks", max: 15, windowMs: 60000, uid: telegramId })) {
    return;
  }

  try {
    const db = await getDb();
    const tasksCol = db.collection("tasks");
    const usersCol = db.collection("users");

    if (!(await checkDailyRequestQuota(usersCol, telegramId, res))) {
      return;
    }

    // Retrieve or merge unified user record
    const user = await findOrCreateUser(usersCol, tgUser);

    if (user && user.isBanned) {
      res.status(403).json({ error: "Your account has been suspended" });
      return;
    }

    // BOT MAILING (paid ad broadcast to the bot's own users) - self-contained, see lib/botMailing.js
    {
      const _mailAct = (req.body && req.body.action) || (req.query && req.query.action);
      if (typeof _mailAct === "string" && _mailAct.indexOf("mailing_") === 0) {
        const _handled = await require("../lib/botMailing").handleMailingRequest({ req, res, db, tgUser, telegramId, botToken, user });
        if (_handled) return;
      }
    }

    // GET: list tasks or user's task history
    if (req.method === "GET") {
      // Auto-purge any tasks that reached 100% completion 24 hours ago
      triggerBackgroundTasksPurge(tasksCol);

      // 0a. SPECIAL TASK HOLDS SUMMARY (can be read regardless of Telegram language)
      if (req.query && req.query.action === "tgrass_holds") {
        const holdSummary = await getSpecialTaskHoldSummary(db, telegramId);
        res.status(200).json({ ok: true, ...holdSummary });
        return;
      }

      // 0b. LIGHTWEIGHT AVAILABILITY CHECK FOR MINI APP AUTO-POPUP
      if (req.query && req.query.action === "tgrass_available") {
        const holdSummary = await getSpecialTaskHoldSummary(db, telegramId);
        let availableCount = 0;
        const payload = {
          tg_user_id: Number(telegramId),
          tg_login: tgUser.username || undefined,
          lang: "ru",
          is_premium: Boolean(tgUser.is_premium)
        };
        const [tgSettled, flSettled, trSettled] = await Promise.allSettled([
          (async () => {
            let tgRes = await callTgrassApi("/offers", payload);
            let offers = (tgRes.data && Array.isArray(tgRes.data.offers)) ? tgRes.data.offers : [];
            if (offers.length === 0) {
              const fallbackRes = await callTgrassApi("/tasks", payload);
              if (fallbackRes.data && Array.isArray(fallbackRes.data.offers)) offers = fallbackRes.data.offers;
            }
            const completedTgrass = Array.isArray(user.completedTgrassOffers) ? user.completedTgrassOffers.map(String) : [];
            const freshOffers = offers.filter(o => o && o.link && o.offer_id !== undefined && o.offer_id !== null && !completedTgrass.includes(String(o.offer_id)));
            return buildSpecialTasks(telegramId, freshOffers).length;
          })(),
          (async () => {
            const flRes = await callFlyerApi("get_tasks", {
              user_id: Number(telegramId),
              language_code: String(tgUser.language_code || "ru"),
              limit: 10
            });
            const flOffers = mapFlyerTasksToOffers(flRes && flRes.data && flRes.data.result, user.completedFlyerTasks);
            return buildSpecialTasks(telegramId, flOffers, { provider: "flyer", reward: FLYER_TASK_REWARD }).length;
          })(),
          (async () => {
            const trOffers = await fetchTraffyOffers(telegramId, tgUser, user.completedTraffyTasks);
            return buildSpecialTasks(telegramId, trOffers, { provider: "traffy", reward: TRAFFY_TASK_REWARD }).length;
          })()
        ]);
        if (tgSettled.status === "fulfilled") availableCount += tgSettled.value;
        if (flSettled.status === "fulfilled") availableCount += flSettled.value;
        if (trSettled.status === "fulfilled") availableCount += trSettled.value;
        res.status(200).json({
          ok: true,
          available: availableCount > 0 || (holdSummary.claimableBalance || 0) > 0,
          count: availableCount,
          reward: SPECIAL_TASK_REWARD,
          flyerReward: FLYER_TASK_REWARD,
          ...holdSummary
        });
        return;
      }

      // 0. SPECIAL TASK LIST (Tgrass + Flyer) - requires Telegram language_code starting with "ru"
      if (req.query && req.query.action === "tgrass_offers") {
        const holdSummary = await getSpecialTaskHoldSummary(db, telegramId);
        const tgLang = String(tgUser.language_code || "").toLowerCase();
        if (!tgLang.startsWith("ru")) {
          res.status(200).json({
            ok: false,
            requireRussian: true,
            tgLang,
            ...holdSummary,
            error: "Please change your Telegram language to Russian first."
          });
          return;
        }

        const payload = {
          tg_user_id: Number(telegramId),
          tg_login: tgUser.username || undefined,
          lang: "ru",
          is_premium: Boolean(tgUser.is_premium)
        };

        const [tgSettled, flSettled, trSettled] = await Promise.allSettled([
          (async () => {
            let tgRes = await callTgrassApi("/offers", payload);
            let offers = (tgRes.data && Array.isArray(tgRes.data.offers)) ? tgRes.data.offers : [];
            if (offers.length === 0) {
              const fallbackRes = await callTgrassApi("/tasks", payload);
              if (fallbackRes.data && Array.isArray(fallbackRes.data.offers) && fallbackRes.data.offers.length > 0) {
                tgRes = fallbackRes;
                offers = fallbackRes.data.offers;
              }
            }
            return { tgRes, offers };
          })(),
          callFlyerApi("get_tasks", {
            user_id: Number(telegramId),
            language_code: tgLang || "ru",
            limit: 10
          }),
          fetchTraffyOffers(telegramId, tgUser, user.completedTraffyTasks)
        ]);

        const tgRes = (tgSettled.status === "fulfilled" && tgSettled.value.tgRes) || {};
        const offers = (tgSettled.status === "fulfilled" && tgSettled.value.offers) || [];
        const completedTgrass = Array.isArray(user.completedTgrassOffers) ? user.completedTgrassOffers.map(String) : [];
        const freshOffers = offers.filter(o => o && o.link && o.offer_id !== undefined && o.offer_id !== null && !completedTgrass.includes(String(o.offer_id)));
        const tgrassTasks = buildSpecialTasks(telegramId, freshOffers, { provider: "tgrass", reward: SPECIAL_TASK_REWARD, startTaskNo: 1 });

        const flyerRaw = (flSettled.status === "fulfilled" && flSettled.value && flSettled.value.data && flSettled.value.data.result) || [];
        const freshFlyerOffers = mapFlyerTasksToOffers(flyerRaw, user.completedFlyerTasks);
        const flyerTasks = buildSpecialTasks(telegramId, freshFlyerOffers, {
          provider: "flyer",
          reward: FLYER_TASK_REWARD,
          startTaskNo: tgrassTasks.length + 1
        });

        const traffyOffers = (trSettled.status === "fulfilled" && trSettled.value) || [];
        const traffyTasks = buildSpecialTasks(telegramId, traffyOffers, {
          provider: "traffy",
          reward: TRAFFY_TASK_REWARD,
          startTaskNo: tgrassTasks.length + flyerTasks.length + 1
        });

        res.status(200).json({
          ok: true,
          tgrassStatus: (tgRes.data && tgRes.data.status) || ((flyerTasks.length || traffyTasks.length) ? "ok" : "no_offers"),
          reward: SPECIAL_TASK_REWARD,
          flyerReward: FLYER_TASK_REWARD,
          traffyReward: TRAFFY_TASK_REWARD,
          ...holdSummary,
          tasks: tgrassTasks.concat(flyerTasks, traffyTasks)
        });
        return;
      }

      // 1. User's own task history
      if (req.query && (req.query.my === "1" || req.query.action === "history")) {
        const myTasks = await tasksCol.find({ creatorId: telegramId }).sort({ createdAt: -1 }).toArray();
        const now = Date.now();

        // Check pending tasks to auto-verify or decline if 30m expired
        for (const t of myTasks) {
          if (t.status === "pending_payment" && t.depositAddress && t.memo) {
            const taskExpiry = t.expiresAt || (t.createdAt ? t.createdAt + 30 * 60 * 1000 : 0);
            const resCheck = await checkTonDeposit(t.depositAddress, t.tonCost, t.memo);
            if (resCheck.verified) {
              t.status = "active";
              t.paid = true;
              t.paidAt = now;
              t.txHash = resCheck.txHash;
              await tasksCol.updateOne(
                { _id: t._id },
                { $set: { status: "active", paid: true, paidAt: now, txHash: resCheck.txHash } }
              );
              try { await require("../lib/giveaway").recordDeposit(db, telegramId, String(t._id), resCheck.tonReceived || t.tonCost); } catch (_) {}
              await notifyUserTaskActivated(botToken, telegramId, t, resCheck.txHash);
            } else if (taskExpiry && now > taskExpiry) {
              t.status = "declined";
              await tasksCol.updateOne(
                { _id: t._id },
                { $set: { status: "declined", declinedReason: "Unpaid within 30 minutes" } }
              );
            }
          }
        }

        const mappedHistory = myTasks.map(t => {
          const completedArr = t.completedBy || [];
          const target = t.targetCount || 100;
          const completed = completedArr.length;
          const isCompleted = completed >= target;
          let displayStatus = t.status || "pending_payment";
          if (displayStatus === "active" && isCompleted) {
            displayStatus = "completed";
          }
          let purgeRemainingHours = null;
          if (isCompleted && t.completedAt) {
            const passedMs = Date.now() - (typeof t.completedAt === "number" ? t.completedAt : new Date(t.completedAt).getTime());
            const leftMs = Math.max(0, getTaskPurgeWindowMs(t) - passedMs);
            purgeRemainingHours = Math.max(1, Math.ceil(leftMs / (60 * 60 * 1000)));
          }
          return {
            id: String(t._id),
            title: t.title,
            link: t.link,
            type: t.type || "normal",
            targetUsers: target,
            completedUsers: completed,
            remainingUsers: Math.max(0, target - completed),
            isCompleted: isCompleted,
            status: displayStatus,
            tonCost: t.tonCost || 0.15,
            depositAddress: t.depositAddress,
            memo: t.memo,
            createdAt: t.createdAt,
            completedAt: t.completedAt || null,
            purgeRemainingHours: purgeRemainingHours,
            expiresAt: t.expiresAt || (t.createdAt + 30 * 60 * 1000),
            txHash: t.txHash || null
          };
        });

        res.status(200).json({ ok: true, history: mappedHistory });
        return;
      }

      const userCompleted = (user && user.completedTasks) || [];

      // Find active tasks from database
      const customTasks = await getCachedActiveTasks(tasksCol);

      // Filter out tasks already completed/claimed by this user OR target limit reached
      const activeTasks = customTasks.filter(t => {
        const idStr = String(t._id);
        const completedArr = t.completedBy || [];
        const isCompleted = userCompleted.includes(idStr) || completedArr.includes(telegramId);
        
        // If user already claimed this task, it disappears!
        if (isCompleted) return false;

        // If target limit reached (and not unlimited), hide from new users
        if (!t.isUnlimited && t.targetCount && completedArr.length >= t.targetCount) {
          return false;
        }

        return true;
      });

      const mapped = activeTasks.map(t => {
        const idStr = String(t._id);
        const completedArr = t.completedBy || [];
        return {
          id: idStr,
          type: t.type || "normal",
          title: t.title,
          link: t.link,
          reward: 10,
          targetCount: t.targetCount === 99999999 || !t.targetCount || t.isUnlimited ? "Unlimited" : t.targetCount,
          completedCount: completedArr.length,
          isCompleted: false
        };
      });

      res.status(200).json({ ok: true, tasks: mapped });
      return;
    }

    // POST: claim or create or verify_channel
    if (req.method === "POST") {
      const action = (req.body && req.body.action) || (req.query && req.query.action);

      // -2. CLAIM UNLOCKED SPECIAL TASK HOLDS (>= 24h)
      if (action === "tgrass_claim_unlocked") {
        const claimRes = await claimUnlockedSpecialHolds(db, usersCol, telegramId);
        const holdSummary = await getSpecialTaskHoldSummary(db, telegramId);
        if (!claimRes.ok) {
          res.status(400).json({ ok: false, error: claimRes.error || "No claimable balance yet", ...holdSummary });
          return;
        }
        res.status(200).json({
          ok: true,
          claimed: claimRes.claimed,
          newBalance: claimRes.newBalance,
          ...holdSummary
        });
        return;
      }

      // -1. SPECIAL TASK VERIFY & CLAIM (Tgrass) - 60 coins held for 24 hours
      if (action === "tgrass_claim") {
        const tgLang = String(tgUser.language_code || "").toLowerCase();
        if (!tgLang.startsWith("ru")) {
          res.status(403).json({
            ok: false,
            requireRussian: true,
            error: "Please change your Telegram language to Russian first."
          });
          return;
        }

        const tokenMeta = readSpecialTaskTokenMeta(telegramId, req.body && req.body.taskToken);
        if (!tokenMeta) {
          res.status(400).json({ ok: false, expired: true, error: "Task expired. Please reopen Special Task." });
          return;
        }
        const { offerIds, offerItems, provider, reward: tokenReward } = tokenMeta;

        if (provider === "flyer") {
          const completedFlyer = Array.isArray(user.completedFlyerTasks) ? user.completedFlyerTasks.map(String) : [];
          if (offerIds.some(id => completedFlyer.includes(id))) {
            res.status(400).json({ ok: false, expired: true, error: "Special task already claimed" });
            return;
          }

          const checks = await Promise.all(offerIds.map(async (sig) => {
            try {
              const r = await callFlyerApi("check_task", { signature: String(sig) });
              const st = r && r.data && r.data.result;
              return {
                id: sig,
                ok: st === "complete" || st === "waiting",
                definitelyNot: st === "incomplete" || st === "abort",
                gone: st === "unavailable" || st === null
              };
            } catch (e) {
              return { id: sig, ok: false, definitelyNot: false, gone: false };
            }
          }));

          if (checks.some(c => c.gone)) {
            res.status(200).json({ ok: false, expired: true, error: "Task expired. Please reopen Special Task." });
            return;
          }

          if (!checks.every(c => c.ok)) {
            res.status(200).json({
              ok: false,
              subscribed: false,
              results: checks.map(c => ({ offerId: c.id, subscribed: c.ok })),
              error: "Task not confirmed yet. Please join every channel and start every bot of this task first!"
            });
            return;
          }

          const flyerReward = Number(tokenReward) || FLYER_TASK_REWARD;
          const claimUpdate = await usersCol.findOneAndUpdate(
            { telegramId, completedFlyerTasks: { $nin: offerIds } },
            { $addToSet: { completedFlyerTasks: { $each: offerIds } } },
            { returnDocument: "after" }
          );

          const updatedDoc = claimUpdate && (claimUpdate.value || claimUpdate);
          if (!updatedDoc) {
            res.status(400).json({ ok: false, expired: true, error: "Special task already claimed" });
            return;
          }

          await createSpecialTaskHold(db, telegramId, offerItems, flyerReward, "flyer");
          const holdSummary = await getSpecialTaskHoldSummary(db, telegramId);

          res.status(200).json({
            ok: true,
            subscribed: true,
            held: true,
            provider: "flyer",
            reward: flyerReward,
            newBalance: updatedDoc.balance,
            ...holdSummary
          });
          return;
        }

        if (provider === "traffy") {
          const completedTraffy = Array.isArray(user.completedTraffyTasks) ? user.completedTraffyTasks.map(String) : [];
          if (offerIds.some(id => completedTraffy.includes(id))) {
            res.status(400).json({ ok: false, expired: true, error: "Special task already claimed" });
            return;
          }

          let byId = {};
          try {
            const r = await callTraffyApi("POST", "/tasks/check", { telegram_id: Number(telegramId), assignment_ids: offerIds });
            const list = (r && r.data && Array.isArray(r.data.results)) ? r.data.results : [];
            list.forEach((x) => { if (x && x.assignment_id) byId[String(x.assignment_id)] = x; });
          } catch (e) {}

          const checks = offerIds.map((id) => {
            const x = byId[id] || {};
            const reason = String(x.reason || "");
            return {
              id,
              ok: x.status === "completed" && x.rewarded !== false && x.payout_status !== "cancelled",
              notCounted: x.status === "completed" && x.rewarded === false,
              gone: x.status === "rejected" || ["expired", "not_found", "telegram_id_mismatch", "payout_cancelled", "already_completed"].includes(reason)
            };
          });

          if (checks.some(c => c.gone)) {
            res.status(200).json({ ok: false, expired: true, error: "Task expired. Please reopen Special Task." });
            return;
          }

          if (!checks.every(c => c.ok)) {
            res.status(200).json({
              ok: false,
              subscribed: false,
              results: checks.map(c => ({ offerId: c.id, subscribed: c.ok })),
              error: checks.some(c => c.notCounted)
                ? "Subscription not counted: please join using the link inside the task."
                : "Task not confirmed yet. Please join every channel and start every bot of this task first!"
            });
            return;
          }

          const traffyReward = Number(tokenReward) || TRAFFY_TASK_REWARD;
          const claimUpdate = await usersCol.findOneAndUpdate(
            { telegramId, completedTraffyTasks: { $nin: offerIds } },
            { $addToSet: { completedTraffyTasks: { $each: offerIds } } },
            { returnDocument: "after" }
          );

          const updatedDoc = claimUpdate && (claimUpdate.value || claimUpdate);
          if (!updatedDoc) {
            res.status(400).json({ ok: false, expired: true, error: "Special task already claimed" });
            return;
          }

          await createSpecialTaskHold(db, telegramId, offerItems, traffyReward, "traffy");
          const holdSummary = await getSpecialTaskHoldSummary(db, telegramId);

          res.status(200).json({
            ok: true,
            subscribed: true,
            held: true,
            provider: "traffy",
            reward: traffyReward,
            newBalance: updatedDoc.balance,
            ...holdSummary
          });
          return;
        }

        const completedTgrass = Array.isArray(user.completedTgrassOffers) ? user.completedTgrassOffers.map(String) : [];
        if (offerIds.some(id => completedTgrass.includes(id))) {
          res.status(400).json({ ok: false, expired: true, error: "Special task already claimed" });
          return;
        }

        // Verify every offer of the task with Tgrass in parallel
        const checks = await Promise.all(offerIds.map(async (id) => {
          try {
            const r = await callTgrassApi("/check", { tg_user_id: Number(telegramId), offer_id: Number(id) });
            const st = r.data && r.data.status;
            return {
              id,
              ok: Boolean(r.status === 200 && st === "subscribed" && r.data.is_fake !== true),
              definitelyNot: st === "not_subscribed",
              gone: st === "offer_expired" || st === "offer_not_found"
            };
          } catch (e) {
            return { id, ok: false, definitelyNot: false, gone: false };
          }
        }));

        // An offer of this task is no longer active at Tgrass -> task can never complete, refresh the list
        if (checks.some(c => c.gone)) {
          res.status(200).json({ ok: false, expired: true, error: "Task expired. Please reopen Special Task." });
          return;
        }

        // Fallback: re-check /offers once for offers /check did not confirm directly
        const unsure = checks.filter(c => !c.ok && !c.definitelyNot);
        if (unsure.length > 0) {
          try {
            const offersRes = await callTgrassApi("/offers", {
              tg_user_id: Number(telegramId),
              tg_login: tgUser.username || undefined,
              lang: "ru",
              is_premium: Boolean(tgUser.is_premium)
            });
            if (offersRes.status === 200 && offersRes.data) {
              const list = Array.isArray(offersRes.data.offers) ? offersRes.data.offers : [];
              unsure.forEach(c => {
                const matched = list.find(o => String(o.offer_id) === c.id);
                if (matched && matched.subscribed) c.ok = true;
              });
            }
          } catch (e) {}
        }

        if (!checks.every(c => c.ok)) {
          res.status(200).json({
            ok: false,
            subscribed: false,
            results: checks.map(c => ({ offerId: c.id, subscribed: c.ok })),
            error: "Subscription not confirmed yet. Please join every channel and start every bot of this task first!"
          });
          return;
        }

        const claimUpdate = await usersCol.findOneAndUpdate(
          { telegramId, completedTgrassOffers: { $nin: offerIds } },
          {
            $addToSet: { completedTgrassOffers: { $each: offerIds } }
          },
          { returnDocument: "after" }
        );

        const updatedDoc = claimUpdate && (claimUpdate.value || claimUpdate);
        if (!updatedDoc) {
          res.status(400).json({ ok: false, expired: true, error: "Special task already claimed" });
          return;
        }

        // Put reward into 24h Hold with offerId + link + timestamp
        await createSpecialTaskHold(db, telegramId, offerItems, SPECIAL_TASK_REWARD);
        const holdSummary = await getSpecialTaskHoldSummary(db, telegramId);

        res.status(200).json({
          ok: true,
          subscribed: true,
          held: true,
          reward: SPECIAL_TASK_REWARD,
          newBalance: updatedDoc.balance,
          ...holdSummary
        });
        return;
      }

      // 0. VERIFY CHANNEL (Integrated from verify-channel.js to optimize Vercel serverless functions count)
      if (action === "verify_channel" || (req.url && req.url.includes("verify-channel"))) {
        let { channel } = req.body || {};
        if (!channel || typeof channel !== "string") {
          res.status(400).json({ error: "Please provide a valid channel or group username" });
          return;
        }

        channel = channel.trim().replace(/^https?:\/\/(www\.)?t\.me\//i, "").replace(/^@/, "").split("/")[0].split("?")[0].trim();
        if (!channel) {
          res.status(400).json({ error: "Invalid username format" });
          return;
        }

        const cleanBotToken = String(botToken || "").trim();
        const chatId = /^-?\d+$/.test(channel) ? channel : ("@" + channel);
        try {
          const botId = cleanBotToken.split(":")[0];
          let botUsername = _cachedBotUsername || "Treasure Bot";
          if (!_cachedBotUsername) {
            try {
              const botMeData = await tgApiGet(cleanBotToken, "getMe");
              if (botMeData && botMeData.ok && botMeData.result && botMeData.result.username) {
                botUsername = botMeData.result.username;
                _cachedBotUsername = botUsername;
              }
            } catch (e) {}
          }

          const memberData = await tgApiGet(
            cleanBotToken,
            `getChatMember?chat_id=${encodeURIComponent(chatId)}&user_id=${encodeURIComponent(botId)}`
          );

          if (!memberData.ok) {
            const desc = memberData.description || "";
            if (desc.includes("chat not found")) {
              res.status(400).json({
                ok: false,
                error: `Channel or group "@${channel}" not found. Please make sure the channel is public and the username is correct.`
              });
              return;
            }
            if (desc.includes("bot is not a member") || desc.includes("user not found")) {
              res.status(400).json({
                ok: false,
                error: `Bot is not added to "@${channel}". Please add @${botUsername} as an Admin with "Invite Users" permission first.`
              });
              return;
            }
            res.status(400).json({
              ok: false,
              error: `Could not verify "@${channel}": ${desc}`
            });
            return;
          }

          const status = memberData.result && memberData.result.status;
          if (status !== "administrator" && status !== "creator") {
            res.status(400).json({
              ok: false,
              error: `Bot is not an administrator in "@${channel}". Please promote @${botUsername} to Admin with permission to invite users.`
            });
            return;
          }

          res.status(200).json({
            ok: true,
            verified: true,
            channel: chatId,
            botUsername: botUsername,
            message: `Verification successful! Bot is an administrator in ${chatId}.`
          });
          return;
        } catch (err) {
          console.error("verify_channel error in tasks.js:", err);
          res.status(500).json({ error: `Could not verify channel (${err && err.message ? err.message : "network error"}). Please try again.` });
          return;
        }
      }

      // 1. CLAIM
      if (action === "claim") {
        // Cryptographic Action Signing Verification
        const actionToken = (req.body && req.body.actionToken) || req.headers["x-action-token"] || req.headers["x-action-signature"] || req.headers["x-action-secret"];
        if (!verifyActionToken(telegramId, "complete_task", actionToken)) {
          res.status(403).json({ error: "Security check failed: Invalid or missing action signature token." });
          return;
        }

        const { taskId } = req.body || {};
        if (!taskId) {
          res.status(400).json({ error: "Task ID is required" });
          return;
        }

        let objId;
        try { objId = new ObjectId(taskId); } catch(e) { objId = null; }
        const taskQuery = objId ? { _id: objId } : { _id: taskId };
        const taskObj = await tasksCol.findOne(taskQuery);

        if (!taskObj) {
          res.status(404).json({ error: "Task not found" });
          return;
        }

        // CANONICAL task key: always the database _id as a string (lowercase hex).
        // MongoDB accepts the same ObjectId in different spellings (e.g. UPPERCASE hex), so using the
        // raw client-sent taskId as the "already claimed" key let one task be claimed again and again.
        const taskKey = String(taskObj._id);

        const userCompleted = (user && user.completedTasks) || [];
        if (userCompleted.includes(taskKey) || userCompleted.includes(String(taskId))) {
          res.status(400).json({ error: "Task already claimed" });
          return;
        }

        // Only live, paid tasks can be claimed (same rule the task list uses). Unpaid / declined /
        // finished tasks could not be claimed by normal users, and must not be claimable by ID either.
        if (taskObj.status !== "active") {
          res.status(400).json({ error: "This task is not active anymore." });
          return;
        }
        {
          const doneArr = taskObj.completedBy || [];
          if (!taskObj.isUnlimited && taskObj.targetCount && doneArr.length >= taskObj.targetCount && !doneArr.includes(telegramId)) {
            res.status(400).json({ error: "This task has reached its user limit." });
            return;
          }
        }

        // Verified task check: User must actually have joined the Telegram channel/group!
        if (taskObj.type === "verified" && taskObj.link) {
          let cleanChat = taskObj.link.trim()
            .replace(/https?:\/\/t\.me\//i, "")
            .replace(/^@/, "")
            .split("/")[0]
            .split("?")[0]
            .trim();

          if (cleanChat) {
            const targetChatId = "@" + cleanChat;
            try {
              const checkData = await tgApiGet(
                botToken,
                `getChatMember?chat_id=${encodeURIComponent(targetChatId)}&user_id=${encodeURIComponent(telegramId)}`
              );

              if (!checkData.ok) {
                const desc = (checkData.description || "").toLowerCase();
                // If user not in chat
                if (desc.includes("user not found") || desc.includes("user_not_participant")) {
                  res.status(400).json({
                    error: `You haven't joined ${targetChatId} yet! Please join first to claim reward.`
                  });
                  return;
                } else if (!desc.includes("chat not found")) {
                  res.status(400).json({
                    error: `Please join ${targetChatId} to claim your +10 TREASURE reward!`
                  });
                  return;
                }
              } else {
                const memberStatus = checkData.result && checkData.result.status;
                if (memberStatus === "left" || memberStatus === "kicked" || !memberStatus) {
                  res.status(400).json({
                    error: `You must join ${targetChatId} first to claim your +10 TREASURE reward!`
                  });
                  return;
                }
              }
            } catch (checkErr) {
              console.warn("Telegram membership check warning:", checkErr);
              res.status(400).json({
                error: `Could not verify membership for ${targetChatId}. Please make sure you joined and try again.`
              });
              return;
            }
          }
        }

        if (taskQuery) {
          await tasksCol.updateOne(taskQuery, { $addToSet: { completedBy: telegramId } });

          // If task reached 100% completion, stamp completedAt & purgeAt (24h TTL auto-removal)
          try {
            const freshTask = await tasksCol.findOne(taskQuery);
            if (freshTask && !freshTask.isUnlimited && freshTask.targetCount && freshTask.targetCount < 99999999) {
              const freshDone = (freshTask.completedBy || []).length;
              if (freshDone >= freshTask.targetCount) {
                const nowTime = Date.now();
                const purgeDate = new Date(nowTime + (getTaskPurgeWindowMs(freshTask) || TASK_COMPLETION_PURGE_MS || 24 * 60 * 60 * 1000));
                await tasksCol.updateOne(
                  taskQuery,
                  {
                    $set: {
                      status: "completed",
                      completedAt: freshTask.completedAt || nowTime,
                      purgeAt: freshTask.purgeAt || purgeDate
                    }
                  }
                );
              }
            }
          } catch (taskCheckErr) {
            console.warn("Task completion stamp check warning:", taskCheckErr);
          }
        }

        // Atomically claim task (impossible for concurrent requests to both claim)
        const claimTaskRes = await usersCol.updateOne(
          {
            _id: user._id,
            completedTasks: { $nin: [taskKey, String(taskId)] }
          },
          {
            $inc: { balance: 10 },
            $push: { completedTasks: taskKey },
            $set: { lastActiveAt: new Date() }
          }
        );

        if (!claimTaskRes || claimTaskRes.modifiedCount === 0) {
          res.status(400).json({ error: "Task already claimed" });
          return;
        }

        const updatedUser = await usersCol.findOne({ _id: user._id });
        const newBal = Number(updatedUser ? updatedUser.balance : (Number(user.balance || 0) + 10));
        _activeTasksCache = null;

        res.status(200).json({
          ok: true,
          reward: 10,
          newBalance: newBal,
          newActionToken: createActionToken(telegramId, "complete_task")
        });
        return;
      }

      // 2. CREATE (Initializes task with pending_payment status and returns deposit details)
      if (action === "create") {
        const { title, link, type, targetUsers } = req.body || {};
        if (!title || !title.trim()) {
          res.status(400).json({ error: "Task title is required" });
          return;
        }
        if (!link || !link.trim()) {
          res.status(400).json({ error: "Channel/Group link or username is required" });
          return;
        }

        const count = Math.max(100, parseInt(targetUsers, 10) || 100);
        const taskType = type === "verified" ? "verified" : "normal";
        // The price is 0.15 TON per 100 users. The client-sent tonCost can never be LOWER than that
        // (otherwise a user could request a huge task and pay almost nothing).
        const minTonCost = Number(((count / 100) * 0.15).toFixed(2));
        const tonCost = Math.max(Number(req.body.tonCost) || 0, minTonCost);

        let cleanLink = link.trim();
        if (!cleanLink.startsWith("http") && !cleanLink.startsWith("t.me")) {
          cleanLink = "https://t.me/" + cleanLink.replace(/^@/, "");
        } else if (cleanLink.startsWith("t.me")) {
          cleanLink = "https://" + cleanLink;
        }

        const depositAddress = await getAdminDepositAddress(db);
        const memo = `TASK-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;

        const now = Date.now();
        const expiresAt = now + 30 * 60 * 1000;

        const newTask = {
          creatorId: telegramId,
          type: taskType,
          title: title.trim(),
          link: cleanLink,
          reward: 10,
          targetCount: count,
          tonCost: tonCost,
          currency: "TON",
          depositAddress: depositAddress,
          memo: memo,
          completedBy: [],
          status: "pending_payment",
          paid: false,
          createdAt: now,
          expiresAt: expiresAt
        };

        const insertRes = await tasksCol.insertOne(newTask);
        const taskId = String(insertRes.insertedId);

        res.status(200).json({
          ok: true,
          requiresDeposit: true,
          deposit: {
            taskId: taskId,
            title: newTask.title,
            targetUsers: count,
            tonCost: tonCost,
            depositAddress: depositAddress,
            memo: memo,
            createdAt: now,
            expiresAt: expiresAt
          },
          message: "Please complete the TON deposit to publish your task."
        });
        return;
      }

      // 3. CHECK DEPOSIT (Triggered by client polling, wallet confirmation, or manual check)
      if (action === "check_deposit") {
        const { taskId } = req.body || {};
        if (!taskId) {
          res.status(400).json({ error: "taskId is required" });
          return;
        }

        let objId;
        try { objId = new ObjectId(taskId); } catch(e) { objId = null; }
        const taskQuery = objId ? { _id: objId } : { _id: taskId };
        const task = await tasksCol.findOne(taskQuery);

        if (!task) {
          res.status(404).json({ error: "Task not found" });
          return;
        }

        if (task.status === "active" && task.paid) {
          res.status(200).json({
            ok: true,
            paid: true,
            status: "active",
            txHash: task.txHash || null,
            message: "Task is active and published!"
          });
          return;
        }

        if (task.status === "declined") {
          res.status(200).json({
            ok: true,
            paid: false,
            status: "declined",
            message: "Deposit window expired (30 minutes). Task declined."
          });
          return;
        }

        const now = Date.now();
        const taskExpiry = task.expiresAt || (task.createdAt ? task.createdAt + 30 * 60 * 1000 : 0);

        // Check on-chain deposit
        const resCheck = await checkTonDeposit(task.depositAddress, task.tonCost, task.memo);
        if (resCheck.verified) {
          await tasksCol.updateOne(
            taskQuery,
            {
              $set: {
                status: "active",
                paid: true,
                paidAt: now,
                txHash: resCheck.txHash,
                sender: resCheck.sender || null
              }
            }
          );

          try { await require("../lib/giveaway").recordDeposit(db, telegramId, String(task._id), resCheck.tonReceived || task.tonCost); } catch (_) {}
          await notifyUserTaskActivated(botToken, telegramId, task, resCheck.txHash);

          res.status(200).json({
            ok: true,
            paid: true,
            status: "active",
            txHash: resCheck.txHash,
            message: "Payment confirmed! Your task is now active."
          });
          return;
        }

        // If unpaid and 30 minutes expired -> decline
        if (taskExpiry && now > taskExpiry) {
          await tasksCol.updateOne(
            taskQuery,
            { $set: { status: "declined", declinedReason: "Unpaid within 30 minutes" } }
          );
          res.status(200).json({
            ok: true,
            paid: false,
            status: "declined",
            message: "Deposit window expired (30 minutes). Task declined."
          });
          return;
        }

        res.status(200).json({
          ok: true,
          paid: false,
          status: "pending_payment",
          expiresAt: taskExpiry,
          message: "Payment not detected on-chain yet. Please ensure you sent with the exact memo."
        });
        return;
      }

      // 4. CANCEL UNPAID PENDING TASK DRAFT
      if (action === "cancel_task") {
        const { taskId } = req.body || {};
        if (taskId) {
          let objId;
          try { objId = new ObjectId(taskId); } catch(e) { objId = null; }
          const taskQuery = objId ? { _id: objId } : { _id: taskId };
          await tasksCol.deleteOne({
            ...taskQuery,
            creatorId: telegramId,
            paid: { $ne: true },
            status: "pending_payment"
          });
        }
        res.status(200).json({ ok: true, message: "Unpaid task draft removed." });
        return;
      }

      res.status(400).json({ error: "Unknown action" });
      return;
    }

    res.status(405).json({ error: "Method not allowed" });
  } catch (err) {
    console.error("tasks.js error:", err);
    res.status(500).json({ error: err.message || "Server error" });
  }
});
