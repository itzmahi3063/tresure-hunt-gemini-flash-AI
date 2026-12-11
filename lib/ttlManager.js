/**
 * lib/ttlManager.js — SAFE long-term storage manager (built for 50k+ users, year after year)
 *
 * GOLDEN RULE: a user who has ever earned / owns / is owed anything is NEVER deleted.
 * Only "ghost" accounts (opened the bot once, never earned a coin, never invited anyone,
 * never withdrew, never joined a giveaway ...) and short-lived technical rows are removed.
 *
 * What this file does
 *  1. ensureSafeTtlIndexes(db)
 *       - drops the dangerous legacy TTL indexes:
 *           users.lastActiveAt  (deleted ANY user, with balance, after 90 inactive days)
 *           users.bannedAtDate  (legacy)
 *           special_task_holds.expiresAt (deleted unclaimed Special Task rewards 30d after unlock)
 *       - creates ONE guarded users TTL index. The index only "sees" documents that were
 *         explicitly stamped (ttlExpireAt) AND still have balance<=0, minerLevel<=1, recruitsCount<=0.
 *         If balance ever becomes > 0 the document leaves the index at the very same instant,
 *         so MongoDB itself can never delete it - even if a stamp was set a millisecond earlier.
 *       - shortens broadcast_deliveries TTL (30d -> 7d) - this collection was the biggest bloat
 *         (one row per user per broadcast).
 *  2. runSafeTtlMaintenance(db)  (VPS background worker, every few hours, tiny batches)
 *       - stamps / un-stamps ghost users (strict re-check of every value signal)
 *       - prunes dead task keys from users.completedTasks (tasks that no longer exist)
 *       - deletes finished broadcast_jobs older than 30 days
 */

"use strict";

const DAY_MS = 24 * 60 * 60 * 1000;

function envNum(name, def, min) {
  const v = Number(process.env[name]);
  const n = Number.isFinite(v) && v > 0 ? v : def;
  return min ? Math.max(min, n) : n;
}

function getConfig() {
  return {
    // days of NO activity before a ghost account is even considered (never below 60)
    inactiveDays: envNum("TTL_GHOST_INACTIVE_DAYS", 90, 60),
    // after stamping, MongoDB waits this many days before the physical delete (grace window)
    graceDays: envNum("TTL_GHOST_GRACE_DAYS", 3, 1),
    batchSize: envNum("TTL_SWEEP_BATCH", 500, 50),
    broadcastDeliveriesTtlDays: envNum("BROADCAST_DELIVERY_TTL_DAYS", 7, 3),
    broadcastJobsKeepDays: envNum("BROADCAST_JOB_KEEP_DAYS", 30, 7),
    // only task keys whose embedded ObjectId time is older than this are ever pruned (race-proof)
    staleTaskKeyMinAgeDays: 7
  };
}

const GHOST_TTL_INDEX = "ttl_users_ghost_safe";
const BROADCAST_TTL_INDEX = "ttl_broadcast_deliveries";
const LEGACY_BROADCAST_TTL_INDEX = "ttl_broadcast_30d";

// Fields a never-earned ghost account can legitimately contain. If a user has ANY other field the
// account is treated as "has history" and is kept (new features can never be hit by accident).
const GHOST_ALLOWED_KEYS = new Set([
  "_id", "telegramId", "firstName", "username", "photoUrl", "balance", "minerLevel",
  "totalMinedCoins", "totalMinedClaims", "lastMineCollectedAt", "mineReminderSent",
  "lastMineReminderSentAt", "isBotBlocked", "dailyCycle", "dailyDayIndex", "lastCheckinAt",
  "totalDailyEarned", "recruitsCount", "refEarnings", "referredBy", "referralRewarded",
  "claimedMilestones", "completedTasks", "language", "languageSelected", "registeredIp", "lastIp",
  "registeredDeviceId", "lastDeviceId", "accountLocked", "isSuspicious", "velocityFlaggedAt",
  "velocityFlaggedReason", "createdAt", "updatedAt", "lastActiveAt", "ttlExpireAt", "termsAccepted",
  "termsAcceptedAt", "isIdentityVerified", "identityVerifiedAt", "lastBroadcastId", "isPremium",
  "adsWatchedToday", "adsEarnedToday", "adsCycleStartedAt"
]);

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const emptyArr = (a) => a === undefined || a === null || (Array.isArray(a) && a.length === 0);

/**
 * Pure, strict predicate: is this user a never-earned ghost that is also inactive long enough?
 * Returns { ok:boolean, reason?:string }.
 */
function evaluateGhost(u, cutoffMs) {
  if (!u) return { ok: false, reason: "missing" };
  if (u.isBanned) return { ok: false, reason: "banned" };
  if (u.dataPurged) return { ok: false, reason: "purged_flag" };
  if (u.accountLocked || u.isSuspicious || u.isHighRiskHacker || u.securityFlag) return { ok: false, reason: "flagged" };
  if (u.referredBy) return { ok: false, reason: "has_referrer" };
  if (u.lastCheckinAt) return { ok: false, reason: "has_checkin" };
  if (u.lastMineCollectedAt) return { ok: false, reason: "has_mined" };
  if (u.boundWalletAddress) return { ok: false, reason: "has_wallet" };
  if (num(u.balance) > 0) return { ok: false, reason: "balance" };
  if (num(u.minerLevel) > 1) return { ok: false, reason: "miner_level" };
  if (num(u.recruitsCount) > 0) return { ok: false, reason: "recruits" };
  if (num(u.refEarnings) > 0) return { ok: false, reason: "ref_earnings" };
  if (num(u.totalMinedCoins) > 0) return { ok: false, reason: "mined" };
  if (num(u.totalMinedClaims) > 0) return { ok: false, reason: "mined_claims" };
  if (num(u.totalDailyEarned) > 0) return { ok: false, reason: "daily_earned" };
  if (num(u.spinTickets) > 0) return { ok: false, reason: "spin_tickets" };
  if (num(u.totalAdsWatched) > 0) return { ok: false, reason: "ads_watched" };
  if (!emptyArr(u.completedTasks) || !emptyArr(u.claimedMilestones)) return { ok: false, reason: "task_history" };

  for (const k of Object.keys(u)) {
    if (!GHOST_ALLOWED_KEYS.has(k)) return { ok: false, reason: "unknown_field:" + k };
  }

  const last = u.lastActiveAt ? new Date(u.lastActiveAt).getTime() : num(u.createdAt);
  if (!last || last > cutoffMs) return { ok: false, reason: "recently_active" };
  return { ok: true };
}

async function indexInfo(col) {
  try {
    return await col.indexes();
  } catch (_) {
    return [];
  }
}

async function dropIf(col, predicate) {
  const list = await indexInfo(col);
  for (const idx of list) {
    if (predicate(idx)) {
      try { await col.dropIndex(idx.name); } catch (_) {}
    }
  }
}

let indexesDone = false;

async function ensureSafeTtlIndexes(db, opts = {}) {
  if (!db) return { ok: false };
  if (indexesDone && !opts.force) return { ok: true, cached: true };
  indexesDone = true;
  const cfg = getConfig();
  const report = [];

  try {
    // ---------- users ----------
    const users = db.collection("users");
    // 1) kill every legacy TTL that could delete a user by inactivity / ban date
    await dropIf(users, (i) => i.expireAfterSeconds !== undefined &&
      i.name !== GHOST_TTL_INDEX && (i.key && (i.key.lastActiveAt || i.key.bannedAtDate)));
    // 2) plain (non-TTL) lastActiveAt index - needed by the sweeper & admin stats
    await users.createIndex({ lastActiveAt: 1 }, { name: "lastActiveAt_1" }).catch(() => {});
    users.createIndex({ createdAt: 1 }, { name: "createdAt_1" }).catch(() => {});
    // 3) the ONLY users TTL: stamped + zero-value + zero-level + zero-recruits documents only
    await users.createIndex({ ttlExpireAt: 1 }, {
      name: GHOST_TTL_INDEX,
      expireAfterSeconds: 0,
      partialFilterExpression: {
        ttlExpireAt: { $exists: true },
        balance: { $lte: 0 },
        minerLevel: { $lte: 1 },
        recruitsCount: { $lte: 0 }
      }
    }).catch(async (e) => {
      if (e && (e.codeName === "IndexOptionsConflict" || /different options|already exists/i.test(e.message || ""))) {
        await users.dropIndex(GHOST_TTL_INDEX).catch(() => {});
        await users.createIndex({ ttlExpireAt: 1 }, {
          name: GHOST_TTL_INDEX,
          expireAfterSeconds: 0,
          partialFilterExpression: {
            ttlExpireAt: { $exists: true },
            balance: { $lte: 0 },
            minerLevel: { $lte: 1 },
            recruitsCount: { $lte: 0 }
          }
        }).catch(() => {});
      }
    });
    report.push("users: legacy inactivity TTL removed, guarded ghost TTL active");

    // ---------- special_task_holds: unclaimed rewards must never expire ----------
    const holds = db.collection("special_task_holds");
    await dropIf(holds, (i) => i.expireAfterSeconds !== undefined);
    report.push("special_task_holds: reward TTL removed");

    // ---------- broadcast_deliveries: shorten (7d) ----------
    const deliveries = db.collection("broadcast_deliveries");
    await dropIf(deliveries, (i) => i.expireAfterSeconds !== undefined && i.name !== BROADCAST_TTL_INDEX);
    const ttlSeconds = Math.round(cfg.broadcastDeliveriesTtlDays * 24 * 3600);
    const bIdx = (await indexInfo(deliveries)).find((i) => i.name === BROADCAST_TTL_INDEX);
    if (!bIdx) {
      await deliveries.createIndex({ createdAt: 1 }, { name: BROADCAST_TTL_INDEX, expireAfterSeconds: ttlSeconds }).catch(() => {});
    } else if (bIdx.expireAfterSeconds !== ttlSeconds) {
      await db.command({ collMod: "broadcast_deliveries", index: { name: BROADCAST_TTL_INDEX, expireAfterSeconds: ttlSeconds } }).catch(() => {});
    }
    report.push("broadcast_deliveries: TTL " + cfg.broadcastDeliveriesTtlDays + "d");

    // ---------- purgeAt TTLs (same names/options as api/admin.js setup_indexes, so no conflict) ----------
    // withdrawals beyond the latest 5 + completed tasks (user tasks: 2 days, admin tasks: 24h)
    db.collection("withdrawals").createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0, sparse: true, name: "ttl_withdrawals_purge_excess" }).catch(() => {});
    db.collection("tasks").createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0, sparse: true, name: "ttl_tasks_purge_24h" }).catch(() => {});

    // ---------- wallet lookups (1 wallet = 1 account check in api/wallet.js) ----------
    // partial indexes: only documents that actually have the field are indexed (tiny)
    for (const f of ["boundWalletRaw", "boundWalletAddress"]) {
      users.createIndex({ [f]: 1 }, { name: f + "_1", partialFilterExpression: { [f]: { $exists: true } } }).catch(() => {});
    }
    for (const f of ["walletRaw", "walletAddress"]) {
      db.collection("withdrawals").createIndex({ [f]: 1 }, { name: f + "_1", partialFilterExpression: { [f]: { $exists: true } } }).catch(() => {});
    }

    // ---------- bot mailings: indexes + purgeAt TTL (see lib/botMailing.js) ----------
    try { await require("./botMailing").ensureMailingIndexes(db); } catch (_) {}

    // ---------- broadcast_jobs: small helper index for cleanup ----------
    db.collection("broadcast_jobs").createIndex({ status: 1, completedAt: 1 }, { name: "status_completedAt_1" }).catch(() => {});
  } catch (err) {
    console.warn("[ttlManager] ensureSafeTtlIndexes warning:", err && err.message);
  }
  return { ok: true, report };
}

function idVariants(ids) {
  const out = [];
  for (const id of ids) {
    const s = String(id);
    out.push(s);
    const n = Number(s);
    if (Number.isFinite(n) && n) out.push(n);
  }
  return out;
}

/** Telegram ids (string) that must be protected because something is owed to / owned by them. */
async function findProtectedIds(db, tgIds) {
  const protectedSet = new Set();
  if (!tgIds.length) return protectedSet;
  const variants = idVariants(tgIds);
  const mark = (v) => { if (v !== undefined && v !== null) protectedSet.add(String(v)); };

  // any withdrawal ever (pending / approved / rejected) -> keep user
  try {
    const rows = await db.collection("withdrawals").find({ telegramId: { $in: variants } }, { projection: { telegramId: 1 } }).toArray();
    rows.forEach((r) => mark(r.telegramId));
  } catch (_) { tgIds.forEach(mark); }

  // special task holds (locked or unlocked-unclaimed)
  try {
    const rows = await db.collection("special_task_holds").find({ telegramId: { $in: variants } }, { projection: { telegramId: 1 } }).toArray();
    rows.forEach((r) => mark(r.telegramId));
  } catch (_) { tgIds.forEach(mark); }

  // giveaways: any entry / winner still on file
  for (const colName of ["giveaway_entries", "giveaway_winners"]) {
    try {
      const rows = await db.collection(colName).find({ userId: { $in: variants } }, { projection: { userId: 1 } }).toArray();
      rows.forEach((r) => mark(r.userId));
    } catch (_) { tgIds.forEach(mark); }
  }

  // user-created tasks (they paid for them)
  try {
    const rows = await db.collection("tasks").find({ creatorId: { $in: variants } }, { projection: { creatorId: 1 } }).toArray();
    rows.forEach((r) => mark(r.creatorId));
  } catch (_) { tgIds.forEach(mark); }

  // bot mailings (paid ads, history) belong to the user
  for (const colName of ["bot_mailings", "bot_mailing_history"]) {
    try {
      const rows = await db.collection(colName).find({ creatorId: { $in: variants } }, { projection: { creatorId: 1 } }).toArray();
      rows.forEach((r) => mark(r.creatorId));
    } catch (_) { tgIds.forEach(mark); }
  }

  // anyone who was invited by this user (pending / counted referrals)
  try {
    const rows = await db.collection("users").find({ referredBy: { $in: variants } }, { projection: { referredBy: 1 } }).toArray();
    rows.forEach((r) => mark(r.referredBy));
  } catch (_) { tgIds.forEach(mark); }

  return protectedSet;
}

function ghostGuardFilter() {
  // re-asserted inside the stamping update so a race can never stamp a user who just earned something
  return {
    isBanned: { $ne: true },
    balance: { $lte: 0 },
    minerLevel: { $lte: 1 },
    recruitsCount: { $lte: 0 },
    totalMinedCoins: { $lte: 0 }
  };
}

async function stampGhosts(db, cfg, now, stats) {
  const users = db.collection("users");
  const cutoffDate = new Date(now - cfg.inactiveDays * DAY_MS);
  const cutoffMs = cutoffDate.getTime();

  const base = {
    ...ghostGuardFilter(),
    ttlExpireAt: { $exists: false },
    referredBy: { $in: [null, ""] }
  };
  // referredBy missing or null/"" are both matched by $in:[null,""]
  const candidates = await users.find({ ...base, lastActiveAt: { $lt: cutoffDate } }).limit(cfg.batchSize).toArray();

  // legacy users that never got lastActiveAt (immortal today): fall back to createdAt
  if (candidates.length < cfg.batchSize) {
    const legacy = await users.find({
      ...base,
      lastActiveAt: { $exists: false },
      createdAt: { $lt: cutoffMs }
    }).limit(cfg.batchSize - candidates.length).toArray();
    candidates.push(...legacy);
  }
  stats.scanned += candidates.length;
  if (!candidates.length) return;

  const strict = candidates.filter((u) => evaluateGhost(u, cutoffMs).ok);
  stats.blockedStrict += candidates.length - strict.length;
  if (!strict.length) return;

  const prot = await findProtectedIds(db, strict.map((u) => u.telegramId));
  const finalIds = strict.filter((u) => !prot.has(String(u.telegramId))).map((u) => u._id);
  stats.blockedLinked += strict.length - finalIds.length;
  if (!finalIds.length) return;

  const expireAt = new Date(now + cfg.graceDays * DAY_MS);
  const res = await users.updateMany(
    { _id: { $in: finalIds }, ...ghostGuardFilter(), ttlExpireAt: { $exists: false } },
    { $set: { ttlExpireAt: expireAt } }
  );
  stats.stamped += res.modifiedCount || 0;
}

async function unstampReturned(db, cfg, now, stats) {
  const users = db.collection("users");
  const stamped = await users.find({ ttlExpireAt: { $exists: true } }).limit(cfg.batchSize * 2).toArray();
  if (!stamped.length) return;
  const cutoffMs = now - cfg.inactiveDays * DAY_MS;
  const toClear = [];
  const maybe = [];
  for (const u of stamped) {
    // evaluateGhost ignores ttlExpireAt (it is allowed); not-ok means the user is no longer a pure ghost
    if (!evaluateGhost(u, cutoffMs).ok) toClear.push(u._id); else maybe.push(u);
  }
  if (maybe.length) {
    const prot = await findProtectedIds(db, maybe.map((u) => u.telegramId));
    maybe.forEach((u) => { if (prot.has(String(u.telegramId))) toClear.push(u._id); });
  }
  if (toClear.length) {
    const r = await users.updateMany({ _id: { $in: toClear } }, { $unset: { ttlExpireAt: "" } });
    stats.unstamped += r.modifiedCount || 0;
  }
}

function objectIdAgeMs(hex24, now) {
  const secs = parseInt(String(hex24).slice(0, 8), 16);
  return Number.isFinite(secs) ? now - secs * 1000 : -1;
}

async function pruneDeadTaskKeys(db, cfg, now, stats) {
  const tasks = await db.collection("tasks").find({}, { projection: { _id: 1 } }).toArray();
  const alive = new Set(tasks.map((t) => String(t._id)));
  const alivePlus = alive.size;
  const users = db.collection("users");
  const minAge = cfg.staleTaskKeyMinAgeDays * DAY_MS;

  // a user can only hold stale keys if the array is longer than the number of tasks that exist
  const rows = await users.find(
    { $expr: { $gt: [{ $size: { $cond: [{ $isArray: "$completedTasks" }, "$completedTasks", []] } }, alivePlus] } },
    { projection: { completedTasks: 1 } }
  ).limit(cfg.batchSize).toArray();

  const ops = [];
  for (const u of rows) {
    const dead = [];
    for (const k of u.completedTasks || []) {
      const key = String(k);
      if (!/^[0-9a-f]{24}$/i.test(key)) continue;          // unknown format -> keep
      if (alive.has(key)) continue;                         // task still exists -> keep
      if (objectIdAgeMs(key, now) < minAge) continue;       // too new -> keep (race protection)
      dead.push(k);
    }
    if (dead.length) {
      ops.push({ updateOne: { filter: { _id: u._id }, update: { $pull: { completedTasks: { $in: dead } } } } });
      stats.deadTaskKeys += dead.length;
    }
  }
  if (ops.length) await users.bulkWrite(ops, { ordered: false });
}

async function cleanBroadcastJobs(db, cfg, now, stats) {
  const cutoff = now - cfg.broadcastJobsKeepDays * DAY_MS;
  const r = await db.collection("broadcast_jobs").deleteMany({ status: "completed", completedAt: { $lt: cutoff } });
  stats.jobsDeleted += r.deletedCount || 0;
}

let running = false;

async function runSafeTtlMaintenance(db, opts = {}) {
  if (!db || running) return null;
  running = true;
  const cfg = { ...getConfig(), ...(opts.config || {}) };
  const now = opts.now || Date.now();
  const stats = { scanned: 0, stamped: 0, unstamped: 0, blockedStrict: 0, blockedLinked: 0, deadTaskKeys: 0, jobsDeleted: 0 };
  try {
    await ensureSafeTtlIndexes(db);
    await unstampReturned(db, cfg, now, stats).catch((e) => console.warn("[ttlManager] unstamp:", e.message));
    await stampGhosts(db, cfg, now, stats).catch((e) => console.warn("[ttlManager] stamp:", e.message));
    await pruneDeadTaskKeys(db, cfg, now, stats).catch((e) => console.warn("[ttlManager] prune:", e.message));
    await cleanBroadcastJobs(db, cfg, now, stats).catch((e) => console.warn("[ttlManager] jobs:", e.message));
  } finally {
    running = false;
  }
  return stats;
}

module.exports = {
  ensureSafeTtlIndexes,
  runSafeTtlMaintenance,
  evaluateGhost,
  getConfig,
  GHOST_TTL_INDEX
};
