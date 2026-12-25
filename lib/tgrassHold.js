const https = require("https");

const TGRASS_API_KEY = (process.env.TGRASS_API_KEY || "547f9099ae75456492a4ddc364335160").trim();
const FLOWLY_API_KEY = (process.env.FLOWLY_API_KEY || "").trim();
const TRAFFY_API_KEY = (process.env.TRAFFY_API_KEY || "").trim();
const SPECIAL_TASK_REWARD = 60;
const TRAFFY_TASK_REWARD = Math.floor(SPECIAL_TASK_REWARD / 2); // Half of Tgrass reward (30 coins)
const FLOWLY_TASK_REWARD = Math.floor(SPECIAL_TASK_REWARD / 2); // Half of Tgrass reward (30 coins)
const HOLD_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours
const CHANNEL_LEAVE_PENALTY = 15;
const HOLD_COLLECTION = "special_task_holds";
const POST_UNLOCK_TTL_MS = 30 * 24 * 60 * 60 * 1000; // Safety TTL after 24h unlock

// Tgrass docs use verify=False in every example. Set TGRASS_STRICT_TLS=1 to enforce certificate checks.
const tgrassHttpsAgent = new https.Agent({ rejectUnauthorized: process.env.TGRASS_STRICT_TLS === "1" });

let indexesReadyPromise = null;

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

// Flowly API (key only from .env). Returns { status, data }.
function callFlowlyApi(method, apiPath, payload) {
  if (!FLOWLY_API_KEY) {
    return Promise.resolve({ status: 400, data: { error: "FLOWLY_API_KEY not configured" } });
  }
  return new Promise((resolve, reject) => {
    const bodyStr = method === "GET" ? "" : JSON.stringify(payload || {});
    const headers = { "Accept": "application/json", "Auth": FLOWLY_API_KEY };
    if (method !== "GET") {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(bodyStr);
    }
    const req = https.request(
      { hostname: "flowly.guru", port: 443, path: "/api/v1" + apiPath, method, headers, timeout: 10000 },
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
    req.on("timeout", () => { req.destroy(new Error("Flowly API timeout")); });
    req.on("error", reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

// Traffy Publisher API (key only from .env). Returns { status, data }.
function callTraffyApi(method, apiPath, payload) {
  if (!TRAFFY_API_KEY) {
    return Promise.resolve({ status: 400, data: { error: "TRAFFY_API_KEY not configured" } });
  }
  return new Promise((resolve, reject) => {
    const bodyStr = method === "GET" ? "" : JSON.stringify(payload || {});
    const headers = { "Accept": "application/json", "x-publisher-api-key": TRAFFY_API_KEY };
    if (method !== "GET") {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(bodyStr);
    }
    const req = https.request(
      { hostname: "api.traffy.ai", port: 443, path: "/publisher" + apiPath, method, headers, timeout: 10000 },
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
    req.on("timeout", () => { req.destroy(new Error("Traffy API timeout")); });
    req.on("error", reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

async function ensureTgrassHoldIndexes(db) {
  if (!db) return;
  if (!indexesReadyPromise) {
    indexesReadyPromise = (async () => {
      try {
        const col = db.collection(HOLD_COLLECTION);
        await Promise.all([
          col.createIndex({ telegramId: 1, unlockAt: 1 }),
          col.createIndex({ unlockAt: 1, lastCheckedAt: 1 }),
          // NO TTL on expiresAt: an unlocked-but-unclaimed reward belongs to the user and must never expire
          col.createIndex({ expiresAt: 1 })
        ]);
      } catch (e) {
        console.warn("[TgrassHold] Index creation notice:", e.message);
      }
    })();
  }
  return indexesReadyPromise;
}

/**
 * Save a newly verified Special Task into 24-hour Hold.
 * Stores offerId + link + kind + joinedAt so leaves can be detected by webhook or /check.
 */
async function createSpecialTaskHold(db, telegramId, offerItems, reward = SPECIAL_TASK_REWARD, provider = "tgrass") {
  await ensureTgrassHoldIndexes(db);
  const col = db.collection(HOLD_COLLECTION);
  const now = Date.now();
  const unlockAt = now + HOLD_DURATION_MS;
  const expiresAt = new Date(unlockAt + POST_UNLOCK_TTL_MS);

  const normalizedOffers = (Array.isArray(offerItems) ? offerItems : []).map((o) => {
    if (o && typeof o === "object") {
      return {
        offerId: String(o.offerId || o.i || ""),
        link: String(o.link || o.l || ""),
        kind: String(o.kind || o.k || "other"),
        joinedAt: now
      };
    }
    return { offerId: String(o), link: "", kind: "channel", joinedAt: now };
  }).filter((o) => o.offerId);

  const channelOfferIds = normalizedOffers
    .filter((o) => o.kind === "channel")
    .map((o) => o.offerId);

  const doc = {
    telegramId: String(telegramId),
    provider: provider || "tgrass",
    reward: Number(reward) || SPECIAL_TASK_REWARD,
    heldAmount: Number(reward) || SPECIAL_TASK_REWARD,
    offers: normalizedOffers,
    channelOfferIds,
    leftOfferIds: [],
    unlocked: false,
    createdAt: now,
    unlockAt,
    lastCheckedAt: now,
    expiresAt
  };

  await col.insertOne(doc);
  return doc;
}

/**
 * Strip heavy offer/link details once 24h unlock time has passed (keeps only claimable amount until user claims).
 */
async function stripUnlockedHoldDetails(db, telegramId = null) {
  await ensureTgrassHoldIndexes(db);
  const col = db.collection(HOLD_COLLECTION);
  const now = Date.now();
  const filter = { unlockAt: { $lte: now }, unlocked: { $ne: true } };
  if (telegramId) filter.telegramId = String(telegramId);

  await col.updateMany(filter, {
    $set: { unlocked: true },
    $unset: { offers: "", channelOfferIds: "", leftOfferIds: "", lastCheckedAt: "" }
  }).catch(() => {});
}

/**
 * Apply channel-leave penalties for a user's still-locked holds (unlockAt > now).
 * - 1 channel left in a task with >1 channels: -15 coins.
 * - All channels in a task left (e.g., both channels of a 2-channel task): entire task coins forfeited & doc deleted.
 * - Cross-task 1+1 leaves naturally deduct 15+15=30 without wiping either task unless all its channels were left.
 * - Never deducts from tasks that have already reached 24h unlockAt (claimable).
 */
async function applyChannelLeaves(db, telegramId, leftOfferIds, onlyProvider) {
  if (!db || !telegramId || !Array.isArray(leftOfferIds) || leftOfferIds.length === 0) {
    return { deducted: 0, rejectedTasks: 0 };
  }
  await ensureTgrassHoldIndexes(db);
  const col = db.collection(HOLD_COLLECTION);
  const now = Date.now();
  const leftIds = Array.from(new Set(leftOfferIds.map(String)));

  const activeHolds = await col.find({
    telegramId: String(telegramId),
    unlockAt: { $gt: now },
    unlocked: { $ne: true },
    ...(onlyProvider ? { provider: onlyProvider } : {}),
    channelOfferIds: { $in: leftIds }
  }).toArray();

  let totalDeducted = 0;
  let rejectedTasks = 0;

  for (const hold of activeHolds) {
    const prevLeft = new Set((hold.leftOfferIds || []).map(String));
    const channels = (hold.channelOfferIds || []).map(String);
    const newlyLeft = leftIds.filter((id) => channels.includes(id) && !prevLeft.has(id));
    if (newlyLeft.length === 0) continue;

    newlyLeft.forEach((id) => prevLeft.add(id));
    const updatedLeft = Array.from(prevLeft);
    const allChannelsLeft = channels.length > 0 && updatedLeft.length >= channels.length;

    if (allChannelsLeft) {
      totalDeducted += Number(hold.heldAmount) || 0;
      rejectedTasks += 1;
      await col.deleteOne({ _id: hold._id });
    } else {
      const penalty = Math.min(Number(hold.heldAmount) || 0, newlyLeft.length * CHANNEL_LEAVE_PENALTY);
      const newHeld = Math.max(0, (Number(hold.heldAmount) || 0) - penalty);
      totalDeducted += penalty;
      if (newHeld <= 0) {
        rejectedTasks += 1;
        await col.deleteOne({ _id: hold._id });
      } else {
        await col.updateOne(
          { _id: hold._id },
          { $set: { heldAmount: newHeld, leftOfferIds: updatedLeft } }
        );
      }
    }
  }

  return { deducted: totalDeducted, rejectedTasks };
}

/**
 * Live-check a specific user's active locked holds against Tgrass /check.
 * Rate-limited per hold by minGapMs (default 10s) so reopening Special Task detects leaves right away.
 */
async function checkUserActiveHoldsNow(db, telegramId, minGapMs = 10000) {
  if (!db || !telegramId) return { checked: 0, deducted: 0 };
  await ensureTgrassHoldIndexes(db);
  const col = db.collection(HOLD_COLLECTION);
  const now = Date.now();
  const tid = String(telegramId);

  const activeHolds = await col.find({
    telegramId: tid,
    unlockAt: { $gt: now },
    unlocked: { $ne: true },
    $or: [
      { lastCheckedAt: { $exists: false } },
      { lastCheckedAt: { $lte: now - minGapMs } }
    ]
  }).toArray();

  if (activeHolds.length === 0) return { checked: 0, deducted: 0 };

  let checkedCount = 0;
  const leftAll = [];

  for (const hold of activeHolds) {
    const channels = Array.isArray(hold.channelOfferIds) ? hold.channelOfferIds.map(String) : [];
    const prevLeft = new Set((hold.leftOfferIds || []).map(String));
    const toCheck = channels.filter((id) => !prevLeft.has(id));
    await col.updateOne({ _id: hold._id }, { $set: { lastCheckedAt: Date.now() } }).catch(() => {});
    if (toCheck.length === 0) continue;

    const results = await Promise.all(toCheck.map(async (offerId) => {
      try {
        if (hold.provider === "flowly") {
          const r = await callFlowlyApi("POST", "/check", { tg_user_id: Number(tid), offer_id: Number(offerId) });
          checkedCount += 1;
          if (r && r.status === 200 && r.data && r.data.status === "not_subscribed") return offerId;
          return null;
        }
        if (hold.provider === "traffy") return null;
        if (hold.provider === "flyer") return null; // retired provider: old holds just run out
        const r = await callTgrassApi("/check", { tg_user_id: Number(tid), offer_id: Number(offerId) });
        checkedCount += 1;
        if (r && r.status === 200 && r.data && (r.data.status === "not_subscribed" || r.data.subscribed === false)) {
          return offerId;
        }
      } catch (e) {}
      return null;
    }));
    results.forEach((id) => { if (id) leftAll.push(id); });
  }

  let totalDeducted = 0;
  if (leftAll.length > 0) {
    const res = await applyChannelLeaves(db, tid, leftAll);
    totalDeducted = res.deducted || 0;
  }

  return { checked: checkedCount, deducted: totalDeducted };
}

/**
 * Get current Hold Balance & Claimable Balance for a user.
 * Automatically cleans up offer details for any hold that just passed 24h.
 */
async function getSpecialTaskHoldSummary(db, telegramId, opts = {}) {
  await ensureTgrassHoldIndexes(db);
  await stripUnlockedHoldDetails(db, telegramId);
  if (opts.liveCheck !== false) {
    await checkUserActiveHoldsNow(db, telegramId, opts.minGapMs || 10000).catch(() => {});
  }
  const col = db.collection(HOLD_COLLECTION);
  const now = Date.now();

  const holds = await col.find({ telegramId: String(telegramId) }).toArray();
  let holdBalance = 0;
  let claimableBalance = 0;
  let nextUnlockAt = null;

  for (const h of holds) {
    const amt = Math.max(0, Number(h.heldAmount) || 0);
    if (amt <= 0) continue;
    if (h.unlockAt > now) {
      holdBalance += amt;
      if (nextUnlockAt === null || h.unlockAt < nextUnlockAt) {
        nextUnlockAt = h.unlockAt;
      }
    } else {
      claimableBalance += amt;
    }
  }

  return { holdBalance, claimableBalance, nextUnlockAt };
}

/**
 * Atomically claim all unlocked (>=24h) Special Task holds and delete them from DB.
 */
async function claimUnlockedSpecialHolds(db, usersCol, telegramId) {
  await ensureTgrassHoldIndexes(db);
  const col = db.collection(HOLD_COLLECTION);
  const now = Date.now();
  const tid = String(telegramId);

  let totalClaimed = 0;
  let claimedCount = 0;

  while (true) {
    const res = await col.findOneAndDelete({
      telegramId: tid,
      unlockAt: { $lte: now }
    });
    const doc = res && (res.value !== undefined ? res.value : res);
    if (!doc || !doc._id) break;
    totalClaimed += Math.max(0, Number(doc.heldAmount) || 0);
    claimedCount += 1;
  }

  if (totalClaimed <= 0) {
    return { ok: false, claimed: 0, error: "No claimable balance available yet." };
  }

  const userUpdate = await usersCol.findOneAndUpdate(
    { telegramId: tid },
    { $inc: { balance: totalClaimed } },
    { returnDocument: "after" }
  );
  const updatedUser = userUpdate && (userUpdate.value || userUpdate);

  return {
    ok: true,
    claimed: totalClaimed,
    claimedCount,
    newBalance: updatedUser ? updatedUser.balance : undefined
  };
}

/**
 * Process an incoming Tgrass unsubscribe webhook payload.
 */
async function handleTgrassWebhook(db, body) {
  const payload = body && typeof body === "object" ? body : {};
  const tgUserId = payload.tg_user_id || payload.user_id || payload.telegram_id || (payload.user && payload.user.id);
  const offerId = payload.offer_id || payload.offerId || (payload.offer && payload.offer.id);
  const eventStr = String(payload.event || payload.status || payload.type || payload.action || "").toLowerCase();

  if (!tgUserId || !offerId) {
    return { ok: false, ignored: true, reason: "Missing tg_user_id or offer_id" };
  }

  const explicitLeave =
    eventStr.includes("unsub") ||
    eventStr.includes("leave") ||
    eventStr.includes("left") ||
    eventStr.includes("not_subscribed") ||
    eventStr.includes("cancel") ||
    eventStr.includes("remove");

  let confirmedLeft = explicitLeave;

  if (!confirmedLeft) {
    // Ambiguous event -> verify directly with Tgrass /check
    try {
      const r = await callTgrassApi("/check", { tg_user_id: Number(tgUserId), offer_id: Number(offerId) });
      if (r && r.data && r.data.status === "not_subscribed") {
        confirmedLeft = true;
      }
    } catch (e) {}
  }

  if (!confirmedLeft) {
    return { ok: true, ignored: true, reason: "Not an unsubscribe event" };
  }

  const result = await applyChannelLeaves(db, String(tgUserId), [String(offerId)]);
  return { ok: true, ...result };
}

// Flowly webhook: unsubscribed (also fake_subscriber) -> cut the reward like a Tgrass leave
async function handleFlowlyWebhook(db, body) {
  const p = body && typeof body === "object" ? body : {};
  if (String(p.status || "") !== "unsubscribed") return { ok: true, ignored: true, reason: "No action needed" };
  if (!p.tg_user_id || p.offer_id === undefined || p.offer_id === null) return { ok: false, ignored: true, reason: "Missing tg_user_id or offer_id" };
  const result = await applyChannelLeaves(db, String(p.tg_user_id), [String(p.offer_id)], "flowly");
  return { ok: true, ...result };
}

// Traffy outgoing webhook: retention -> unsubscribed (reward cut like a Tgrass leave) | paid (nothing to do)
async function handleTraffyWebhook(db, body) {
  const p = body && typeof body === "object" ? body : {};
  if (String(p.type || "") !== "retention") return { ok: true, ignored: true, reason: "Unsupported type" };
  if (String(p.status || "") !== "unsubscribed") return { ok: true, ignored: true, reason: "No action needed" };
  if (!p.telegram_id || !p.task_id) return { ok: false, ignored: true, reason: "Missing telegram_id or task_id" };
  const result = await applyChannelLeaves(db, String(p.telegram_id), [String(p.task_id)]);
  return { ok: true, ...result };
}

/**
 * Periodic background check:
 * 1) Strips offer details from holds that crossed 24h unlock.
 * 2) Checks a batch of active locked holds via Tgrass /check and applies -15 / full-task deductions.
 */
async function runPeriodicTgrassHoldCheck(db, batchLimit = 25) {
  if (!db) return { checked: 0, deducted: 0 };
  await ensureTgrassHoldIndexes(db);
  await stripUnlockedHoldDetails(db);

  const col = db.collection(HOLD_COLLECTION);
  const now = Date.now();
  const minRecheckAgeMs = 4 * 60 * 1000;

  const activeHolds = await col.find({
    unlockAt: { $gt: now },
    unlocked: { $ne: true },
    $or: [
      { lastCheckedAt: { $exists: false } },
      { lastCheckedAt: { $lte: now - minRecheckAgeMs } }
    ]
  })
    .sort({ lastCheckedAt: 1 })
    .limit(batchLimit)
    .toArray();

  let checkedCount = 0;
  let totalDeducted = 0;

  for (const hold of activeHolds) {
    const channels = Array.isArray(hold.channelOfferIds) ? hold.channelOfferIds.map(String) : [];
    const prevLeft = new Set((hold.leftOfferIds || []).map(String));
    const toCheck = channels.filter((id) => !prevLeft.has(id));

    await col.updateOne({ _id: hold._id }, { $set: { lastCheckedAt: Date.now() } }).catch(() => {});
    if (toCheck.length === 0) continue;

    const leftNow = [];
    for (const offerId of toCheck) {
      try {
        if (hold.provider === "flowly") {
          const r = await callFlowlyApi("POST", "/check", { tg_user_id: Number(hold.telegramId), offer_id: Number(offerId) });
          checkedCount += 1;
          if (r && r.status === 200 && r.data && r.data.status === "not_subscribed") leftNow.push(offerId);
          continue;
        }
        if (hold.provider === "traffy") continue;
        if (hold.provider === "flyer") continue; // retired provider: old holds just run out
        const r = await callTgrassApi("/check", { tg_user_id: Number(hold.telegramId), offer_id: Number(offerId) });
        checkedCount += 1;
        if (r && r.status === 200 && r.data && (r.data.status === "not_subscribed" || r.data.subscribed === false)) {
          leftNow.push(offerId);
        }
      } catch (e) {}
    }

    if (leftNow.length > 0) {
      const res = await applyChannelLeaves(db, hold.telegramId, leftNow);
      totalDeducted += res.deducted || 0;
    }
  }

  return { checked: checkedCount, deducted: totalDeducted };
}

/**
 * Periodic Special Task Bot Broadcast:
 * Checks users who haven't been checked recently; if Tgrass offers are available for them,
 * sends a Telegram bot notification with Telegram Premium custom emojis (at most once per 12h per user).
 */
async function processSpecialTaskBroadcasts(db, botToken, customBaseUrl, batchLimit = 15) {
  if (!db || !botToken) return { checked: 0, sent: 0 };
  const usersCol = db.collection("users");
  const now = Date.now();
  const recheckGapMs = 60 * 60 * 1000; // re-check Tgrass offers at most once/hour per user
  const notifyCooldownMs = 12 * 60 * 60 * 1000; // notify at most once every 12h per user

  const baseUrl = (customBaseUrl && typeof customBaseUrl === "string" && customBaseUrl.startsWith("http"))
    ? customBaseUrl.replace(/\/+$/, "")
    : (process.env.APP_URL || process.env.WEBAPP_URL || "https://treasuremine.fun").replace(/\/+$/, "");

  const candidates = await usersCol.find({
    telegramId: { $exists: true, $ne: null },
    isBotBlocked: { $ne: true },
    banned: { $ne: true },
    $and: [
      { $or: [{ specialTaskCheckedAt: { $exists: false } }, { specialTaskCheckedAt: { $lte: now - recheckGapMs } }] },
      { $or: [{ specialTaskNotifiedAt: { $exists: false } }, { specialTaskNotifiedAt: { $lte: now - notifyCooldownMs } }] }
    ]
  })
    .project({ _id: 1, telegramId: 1, username: 1, language: 1, isPremium: 1, completedTgrassOffers: 1 })
    .sort({ specialTaskCheckedAt: 1 })
    .limit(batchLimit)
    .toArray();

  if (!candidates || candidates.length === 0) return { checked: 0, sent: 0 };

  let checked = 0;
  let sent = 0;

  for (let i = 0; i < candidates.length; i += 5) {
    const chunk = candidates.slice(i, i + 5);
    await Promise.all(chunk.map(async (u) => {
      checked += 1;
      await usersCol.updateOne({ _id: u._id }, { $set: { specialTaskCheckedAt: Date.now() } }).catch(() => {});

      try {
        const tgRes = await callTgrassApi("/offers", {
          tg_user_id: Number(u.telegramId),
          tg_login: u.username || undefined,
          lang: "ru",
          is_premium: Boolean(u.isPremium)
        });
        const offers = (tgRes && tgRes.data && Array.isArray(tgRes.data.offers)) ? tgRes.data.offers : [];
        const completed = Array.isArray(u.completedTgrassOffers) ? u.completedTgrassOffers.map(String) : [];
        const fresh = offers.filter((o) => o && o.link && o.offer_id !== undefined && o.offer_id !== null && !completed.includes(String(o.offer_id)));
        if (fresh.length === 0) return;

        const lang = u.language || "en";
        const appUrl = `${baseUrl}/index.html?v=${Date.now()}&lang=${lang}`;

        let msgText =
          `<tg-emoji emoji-id="5461151367559141950">🎉</tg-emoji> <b>Special Task Available Right Now!</b> <tg-emoji emoji-id="5463154755054349837">🔥</tg-emoji>\n\n` +
          `<tg-emoji emoji-id="5409048419211682843">💵</tg-emoji> Earn <b>+${SPECIAL_TASK_REWARD} <tg-emoji emoji-id="5463046637842608206">🪙</tg-emoji> TREASURE Coins</b> per completed Special Task!\n\n` +
          `<tg-emoji emoji-id="5372917041193828849">🚀</tg-emoji> Open the app now and complete your tasks before they expire!`;

        if (lang === "ru") {
          msgText =
            `<tg-emoji emoji-id="5461151367559141950">🎉</tg-emoji> <b>Особое задание уже доступно!</b> <tg-emoji emoji-id="5463154755054349837">🔥</tg-emoji>\n\n` +
            `<tg-emoji emoji-id="5409048419211682843">💵</tg-emoji> Получите <b>+${SPECIAL_TASK_REWARD} <tg-emoji emoji-id="5463046637842608206">🪙</tg-emoji> TREASURE</b> за каждое выполненное задание!\n\n` +
            `<tg-emoji emoji-id="5372917041193828849">🚀</tg-emoji> Откройте приложение прямо сейчас, пока задания не закончились!`;
        } else if (lang === "ar") {
          msgText =
            `<tg-emoji emoji-id="5461151367559141950">🎉</tg-emoji> <b>المهام الخاصة متاحة الآن!</b> <tg-emoji emoji-id="5463154755054349837">🔥</tg-emoji>\n\n` +
            `<tg-emoji emoji-id="5409048419211682843">💵</tg-emoji> اربح <b>+${SPECIAL_TASK_REWARD} <tg-emoji emoji-id="5463046637842608206">🪙</tg-emoji> عملة TREASURE</b> لكل مهمة مكتملة!\n\n` +
            `<tg-emoji emoji-id="5372917041193828849">🚀</tg-emoji> افتح التطبيق الآن وأكمل مهامك قبل انتهائها!`;
        }

        const sendRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: String(u.telegramId),
            parse_mode: "HTML",
            text: msgText,
            reply_markup: {
              inline_keyboard: [
                [{ text: "🤝 GO & CLAIM", web_app: { url: appUrl } }]
              ]
            }
          })
        });
        const data = await sendRes.json().catch(() => null);
        if (data && data.ok) {
          sent += 1;
          await usersCol.updateOne({ _id: u._id }, { $set: { specialTaskNotifiedAt: Date.now() } }).catch(() => {});
        } else if (data && (data.error_code === 403 || String(data.description).includes("blocked") || String(data.description).includes("deactivated"))) {
          await usersCol.updateOne({ _id: u._id }, { $set: { isBotBlocked: true } }).catch(() => {});
        }
      } catch (e) {}
    }));
  }

  return { checked, sent };
}

module.exports = {
  TGRASS_API_KEY,
  SPECIAL_TASK_REWARD,
  TRAFFY_TASK_REWARD,
  FLOWLY_TASK_REWARD,
  FLOWLY_API_KEY,
  callFlowlyApi,
  handleFlowlyWebhook,
  TRAFFY_API_KEY,
  callTraffyApi,
  handleTraffyWebhook,
  HOLD_DURATION_MS,
  CHANNEL_LEAVE_PENALTY,
  HOLD_COLLECTION,
  callTgrassApi,
  ensureTgrassHoldIndexes,
  createSpecialTaskHold,
  stripUnlockedHoldDetails,
  applyChannelLeaves,
  checkUserActiveHoldsNow,
  getSpecialTaskHoldSummary,
  claimUnlockedSpecialHolds,
  handleTgrassWebhook,
  runPeriodicTgrassHoldCheck,
  processSpecialTaskBroadcasts
};
