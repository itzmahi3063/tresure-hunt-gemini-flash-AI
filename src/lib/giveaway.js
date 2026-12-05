/**
 * Giveaway engine (TREASURE Coins only)
 * ---------------------------------------------------------------------------
 * Categories
 *   referral : top N users by referrals that joined inside [startAt, endAt]
 *   miner    : top N users by coins mined inside [startAt, endAt]
 *   lottery  : N winners drawn at random from users who joined the required channels/groups
 *   ads      : users must watch X Adsgram ads and/or Y GigaPub ads (admin sets both limits) during the window;
 *               winners = the first N to finish, or a random draw among everyone who finished
 *   deposit  : users deposit TON (the Post Task payment, confirmed on-chain) during the window; the deposit makes them
 *               participate. Admin sets an optional minimum total (TON) and the selection: top depositors / random draw / first N
 *
 * Optional condition (always on for lottery): user must join the listed channels/groups and stay
 * joined until the end. Leaving = removed; participating again starts fresh (score / count restart).
 *
 * Money safety
 *   - Winners are written first, then paid with ONE atomic, idempotent user update
 *     (users.giveawayPaid must not contain the giveaway id) -> a retry can never pay twice
 *     and a crash can never lose coins.
 *   - Coins land in users.balance only. Nothing here touches any existing function.
 *
 * Storage safety (MongoDB)
 *   - giveaway_entries / giveaway_winners / giveaways carry `purgeAt`; it is set ONLY after every
 *     reward has been credited (or the giveaway was cancelled), 2 days ahead. TTL indexes then
 *     delete them. User balances live in `users` and are never touched by the TTL.
 *   - The winner popup is stored on the user (users.giveawayPopups, max 5, removed once seen).
 */
const crypto = require("crypto");
const { ObjectId } = require("mongodb");

const PURGE_AFTER_MS = 2 * 24 * 60 * 60 * 1000;
const MAX_WINNERS = 1000;
const MAX_REWARD = 1000000000;
const MAX_DURATION_MS = 90 * 24 * 60 * 60 * 1000;
const CATEGORIES = ["referral", "miner", "lottery", "ads", "deposit"];
const MAX_MIN_DEPOSIT = 1000;
const MAX_AD_LIMIT = 500;

/* --------------------------------------------------------------------- helpers */
function col(db, name) { return db.collection(name); }
const GW = (db) => col(db, "giveaways");
const EN = (db) => col(db, "giveaway_entries");
const WIN = (db) => col(db, "giveaway_winners");

let indexesEnsured = false;
async function ensureGiveawayIndexes(db) {
  if (indexesEnsured) return;
  indexesEnsured = true;
  const tryIdx = async (c, spec, opts) => { try { await c.createIndex(spec, opts); } catch (e) { /* non-fatal */ } };
  await tryIdx(EN(db), { giveawayId: 1, userId: 1 }, { unique: true, name: "gw_entry_unique" });
  await tryIdx(EN(db), { giveawayId: 1, score: -1 }, { name: "gw_entry_score" });
  await tryIdx(EN(db), { giveawayId: 1, joined: 1, lastCheckedAt: 1 }, { name: "gw_entry_sweep" });
  await tryIdx(EN(db), { purgeAt: 1 }, { expireAfterSeconds: 0, name: "ttl_gw_entries" });
  await tryIdx(WIN(db), { giveawayId: 1, rank: 1 }, { name: "gw_win_rank" });
  await tryIdx(WIN(db), { purgeAt: 1 }, { expireAfterSeconds: 0, name: "ttl_gw_winners" });
  await tryIdx(GW(db), { status: 1, endAt: 1 }, { name: "gw_status_end" });
  await tryIdx(GW(db), { purgeAt: 1 }, { expireAfterSeconds: 0, name: "ttl_giveaways" });
}

function toId(v) {
  try { return new ObjectId(String(v)); } catch (e) { return null; }
}
function userQuery(uid) {
  const s = String(uid);
  const n = Number(s);
  return { $or: [{ telegramId: s }, ...(Number.isFinite(n) && n ? [{ telegramId: n }] : [])] };
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function botTokenOf(t) { return String(t || process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || "").trim(); }

/* --------------------------------------------------------------------- reward distribution */
/**
 * Splits `total` coins over `n` ranks, biggest first, every rank gets >= 1 and the sum is EXACTLY total.
 * mode "descending" (default): linear weights n, n-1, ... 1.   mode "equal": same for everyone.
 */
function distribute(total, n, mode) {
  total = Math.floor(Number(total));
  n = Math.floor(Number(n));
  if (!(n >= 1) || !(total >= n)) throw new Error("Total reward must be at least the number of winners");
  const out = new Array(n).fill(1);
  const pool = total - n;
  if (mode === "equal") {
    const base = Math.floor(pool / n);
    for (let i = 0; i < n; i++) out[i] += base;
  } else {
    const sumW = (n * (n + 1)) / 2;
    for (let i = 0; i < n; i++) out[i] += Math.floor((pool * (n - i)) / sumW);
  }
  let rem = total - out.reduce((a, b) => a + b, 0);
  for (let i = 0; rem > 0; i = (i + 1) % n) { out[i] += 1; rem--; }
  return out;
}

/* --------------------------------------------------------------------- telegram */
async function tgCall(botToken, method, params) {
  const token = botTokenOf(botToken);
  if (!token) return { ok: false, description: "no bot token" };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6000);
  try {
    const qs = new URLSearchParams(params || {}).toString();
    const r = await fetch(`https://api.telegram.org/bot${token}/${method}?${qs}`, { signal: ctl.signal });
    return await r.json();
  } catch (e) {
    return { ok: false, description: "network: " + (e && e.message) };
  } finally {
    clearTimeout(timer);
  }
}

/** "yes" | "no" | "unknown" (unknown = Telegram/bot problem, never the user's fault) */
async function checkMember(botToken, chat, userId) {
  const res = await tgCall(botToken, "getChatMember", { chat_id: String(chat), user_id: String(userId) });
  if (res && res.ok && res.result) {
    const st = res.result.status;
    if (st === "member" || st === "administrator" || st === "creator") return "yes";
    if (st === "restricted") return res.result.is_member === false ? "no" : "yes";
    if (st === "left" || st === "kicked") return "no";
    return "unknown";
  }
  const d = String((res && res.description) || "").toLowerCase();
  if (d.includes("user not found") || d.includes("participant_id_invalid")) return "no";
  return "unknown";
}

async function checkAllChannels(botToken, channels, userId) {
  const missing = [];
  let unknown = false;
  for (const c of channels || []) {
    const r = await checkMember(botToken, c.chat, userId);
    if (r === "no") missing.push(c);
    else if (r === "unknown") unknown = true;
  }
  return { ok: missing.length === 0 && !unknown, missing, unknown };
}

/** Runs fn over items with limited concurrency. */
async function pool(items, size, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = new Array(Math.min(size, items.length)).fill(0).map(async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Extract a valid Telegram chat_id (@username or -100...) from a raw input or link. */
function extractChatRef(raw) {
  let s = String(raw || "").trim();
  if (!s) return { chatId: null, isPrivateInvite: false };
  s = s.replace(/^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\//i, "").replace(/^@+/, "").split(/[?#/]/)[0].trim();
  if (!s) return { chatId: null, isPrivateInvite: false };
  if (s.startsWith("+") || /^joinchat$/i.test(s)) return { chatId: null, isPrivateInvite: true };
  if (/^-?\d+$/.test(s)) return { chatId: s, isPrivateInvite: false };
  if (/^[a-zA-Z0-9_]{3,64}$/.test(s)) return { chatId: "@" + s, isPrivateInvite: false };
  return { chatId: null, isPrivateInvite: false };
}

/** Admin: resolve a channel/group, make sure the bot can really check members. */
async function resolveChannel(botToken, input) {
  const rawRef = String((input && input.ref) || "").trim();
  const rawLink = String((input && input.link) || "").trim();
  if (!rawRef && !rawLink) throw new Error("Channel / group is empty");

  const r1 = extractChatRef(rawRef);
  const r2 = extractChatRef(rawLink);
  const candidates = [];
  if (r1.chatId) candidates.push(r1.chatId);
  if (r2.chatId && r2.chatId !== r1.chatId) candidates.push(r2.chatId);

  if (!candidates.length) {
    if (r1.isPrivateInvite || r2.isPrivateInvite) {
      throw new Error("Private invite links cannot be checked by the bot. Enter the numeric chat id (like -1001234567890) in the first box and keep the invite link in the link box.");
    }
    throw new Error("Enter a valid @username, https://t.me/username link, or numeric chat id (like -1001234567890).");
  }

  let chatId = null;
  let info = null;
  let lastErr = null;
  for (const cid of candidates) {
    const res = await tgCall(botToken, "getChat", { chat_id: cid });
    if (res && res.ok && res.result) {
      chatId = cid;
      info = res;
      break;
    }
    lastErr = `Bot cannot find ${cid}: ${(res && res.description) || "unknown error"}. Add the bot to it first.`;
  }
  if (!info || !info.result) throw new Error(lastErr || "Channel / group not found.");

  const chat = info.result;
  const me = await tgCall(botToken, "getMe", {});
  const botId = me && me.ok && me.result && me.result.id;
  const mem = botId ? await tgCall(botToken, "getChatMember", { chat_id: String(chat.id), user_id: String(botId) }) : null;
  const st = mem && mem.ok && mem.result && mem.result.status;
  if (chat.type === "channel" && st !== "administrator" && st !== "creator") {
    throw new Error(`Make the bot an ADMIN of ${chatId} (needed to check channel members).`);
  }
  if (!st || st === "left" || st === "kicked") throw new Error(`The bot is not inside ${chatId}. Add it first.`);
  const username = chat.username ? "@" + chat.username : "";
  let manualLink = rawLink;
  if (manualLink && !/^https?:\/\//i.test(manualLink)) {
    if (/^@[a-zA-Z0-9_]{3,64}$/.test(manualLink)) manualLink = "https://t.me/" + manualLink.slice(1);
    else if (/^(?:www\.)?(?:t\.me|telegram\.me)\//i.test(manualLink)) manualLink = "https://" + manualLink.replace(/^www\./i, "");
    else manualLink = "";
  }
  const link = manualLink || (chat.username ? `https://t.me/${chat.username}` : "");
  if (!link) throw new Error("Private chat: also fill the invite link so users can join.");
  return { chat: String(chat.id), username, title: String(chat.title || username || chat.id).slice(0, 80), type: chat.type, link };
}

/* --------------------------------------------------------------------- scoring */
function countFromOf(gw, entry) { return Math.max(gw.startAt, (entry && Number(entry.countFrom)) || 0); }

async function referralCountFor(db, gw, uid, entry) {
  const s = String(uid);
  const n = Number(s);
  return col(db, "users").countDocuments({
    referredBy: { $in: [s, ...(Number.isFinite(n) && n ? [n] : [])] },
    createdAt: { $gte: countFromOf(gw, entry), $lte: gw.endAt },
    isBanned: { $ne: true },
    telegramId: { $nin: [s, n] }
  });
}

async function bannedSet(db, ids) {
  const set = new Set();
  if (!ids.length) return set;
  const all = [];
  ids.forEach((i) => { all.push(String(i)); const n = Number(i); if (n) all.push(n); });
  const rows = await col(db, "users").find({ telegramId: { $in: all }, isBanned: true }, { projection: { telegramId: 1 } }).toArray();
  rows.forEach((r) => set.add(String(r.telegramId)));
  return set;
}

/** Ranked candidates [{userId, score}] for referral / miner (not yet membership-verified). */
async function rankedCandidates(db, gw, limit) {
  let list = [];
  if (gw.category === "referral") {
    const raw = await col(db, "users").aggregate([
      { $match: { referredBy: { $exists: true, $ne: null }, createdAt: { $gte: gw.startAt, $lte: gw.endAt }, isBanned: { $ne: true } } },
      { $group: { _id: { $toString: "$referredBy" }, count: { $sum: 1 }, lastAt: { $max: "$createdAt" } } },
      { $sort: { count: -1, lastAt: 1 } },
      { $limit: limit }
    ], { allowDiskUse: true }).toArray();
    const ids = raw.map((r) => String(r._id));
    const entries = ids.length ? await EN(db).find({ giveawayId: gw._id, userId: { $in: ids } }).toArray() : [];
    const emap = new Map(entries.map((e) => [e.userId, e]));
    for (const r of raw) {
      const uid = String(r._id);
      const e = emap.get(uid);
      let score = r.count;
      if (e && e.countFrom && e.countFrom > gw.startAt) score = await referralCountFor(db, gw, uid, e);
      list.push({ userId: uid, score, lastAt: r.lastAt, entry: e });
    }
    list.sort((a, b) => b.score - a.score || a.lastAt - b.lastAt);
  } else if (gw.category === "miner") {
    const q = { giveawayId: gw._id, score: { $gt: 0 } };
    const rows = await EN(db).find(q).sort({ score: -1, updatedAt: 1 }).limit(limit).toArray();
    list = rows.map((e) => ({ userId: e.userId, score: e.score, entry: e }));
  } else if (gw.category === "deposit") {
    // "top": biggest total deposit first; "first": earliest to qualify (draw is handled in selectWinners)
    const sort = gw.selection === "first" ? { qualifiedAt: 1 } : { depositTotal: -1, qualifiedAt: 1 };
    const rows = await EN(db).find({ giveawayId: gw._id, qualifiedAt: { $exists: true } }).sort(sort).limit(limit).toArray();
    list = rows.map((e) => ({ userId: e.userId, score: Number(e.depositTotal) || 1, entry: e }));
  } else if (gw.category === "ads") {
    // first N users that completed the ad targets (earliest finish wins)
    const rows = await EN(db).find({ giveawayId: gw._id, completedAt: { $exists: true } }).sort({ completedAt: 1 }).limit(limit).toArray();
    list = rows.map((e) => ({ userId: e.userId, score: 1, entry: e }));
  }
  list = list.filter((c) => c.score > 0);
  if (gw.channelsRequired) {
    // only users who really participated (and did not leave) can rank
    const missing = list.filter((c) => !c.entry).map((c) => c.userId);
    if (missing.length) {
      const es = await EN(db).find({ giveawayId: gw._id, userId: { $in: missing } }).toArray();
      es.forEach((e) => { const c = list.find((x) => x.userId === e.userId); if (c) c.entry = e; });
    }
    list = list.filter((c) => c.entry && c.entry.joined === true);
  }
  const banned = await bannedSet(db, list.map((c) => c.userId));
  return list.filter((c) => !banned.has(c.userId));
}

/* --------------------------------------------------------------------- user-facing view */
const lbCache = new Map(); // gwId -> {at, rows}
async function leaderboard(db, gw) {
  if (gw.category === "lottery" || ((gw.category === "ads" || gw.category === "deposit") && gw.selection === "draw")) return [];
  const key = String(gw._id);
  const hit = lbCache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit.rows;
  const top = (await rankedCandidates(db, gw, 40)).slice(0, 20);
  const ids = top.map((c) => c.userId);
  const all = [];
  ids.forEach((i) => { all.push(i); const n = Number(i); if (n) all.push(n); });
  const us = ids.length ? await col(db, "users").find({ telegramId: { $in: all } }, { projection: { telegramId: 1, firstName: 1, username: 1 } }).toArray() : [];
  const umap = new Map(us.map((u) => [String(u.telegramId), u]));
  const rows = top.map((c, i) => {
    const u = umap.get(c.userId) || {};
    const name = String(u.firstName || u.username || "Miner").slice(0, 24);
    return { rank: i + 1, userId: c.userId, name, score: (gw.category === "ads" || (gw.category === "deposit" && gw.selection === "first")) ? null : (gw.category === "deposit" ? Math.round(c.score * 10000) / 10000 : c.score) };
  });
  lbCache.set(key, { at: Date.now(), rows });
  if (lbCache.size > 50) lbCache.delete(lbCache.keys().next().value);
  return rows;
}

function prizeList(gw) {
  let all;
  try { all = distribute(gw.totalReward, gw.winnersCount, gw.distribution); } catch (e) { all = []; }
  return all.length <= 10 ? all : all.slice(0, 10);
}

async function viewFor(db, gw, uid, now) {
  const entry = await EN(db).findOne({ giveawayId: gw._id, userId: String(uid) });
  let score = 0;
  let ads = null;
  if (gw.category === "ads") {
    const rq = gw.adsRequired || {};
    ads = {
      adsgram: Math.min(Number((entry && entry.adsgram) || 0), rq.adsgram || 0), needAdsgram: rq.adsgram || 0,
      gigapub: Math.min(Number((entry && entry.gigapub) || 0), rq.gigapub || 0), needGigapub: rq.gigapub || 0,
      completed: !!(entry && entry.completedAt)
    };
  }
  let dep = null;
  if (gw.category === "deposit") {
    const total = Math.round((Number(entry && entry.depositTotal) || 0) * 10000) / 10000;
    dep = { total, min: Number(gw.minDeposit) || 0, qualified: !!(entry && entry.qualifiedAt), count: Number((entry && entry.depositCount) || 0) };
  }
  if (gw.category === "referral") score = now >= gw.startAt ? await referralCountFor(db, gw, uid, entry) : 0;
  else if (gw.category === "miner") score = entry ? Number(entry.score || 0) : 0;
  const joined = gw.channelsRequired ? !!(entry && entry.joined) : true;
  let myRank = null;
  if (gw.category === "deposit" && dep.qualified && joined && gw.selection !== "draw") {
    const lb = await leaderboard(db, gw);
    const me = lb.find((r) => r.userId === String(uid));
    if (me) myRank = me.rank;
  } else if (gw.category === "ads" && gw.selection === "first" && ads.completed && joined) {
    const lb = await leaderboard(db, gw);
    const me = lb.find((r) => r.userId === String(uid));
    if (me) myRank = me.rank;
  } else if ((gw.category === "referral" || gw.category === "miner") && score > 0 && joined) {
    const lb = await leaderboard(db, gw);
    const me = lb.find((r) => r.userId === String(uid));
    if (me) myRank = me.rank;
  }
  return {
    id: String(gw._id),
    title: gw.title,
    category: gw.category,
    startAt: gw.startAt,
    endAt: gw.endAt,
    phase: now < gw.startAt ? "upcoming" : "live",
    winnersCount: gw.winnersCount,
    totalReward: gw.totalReward,
    distribution: gw.distribution,
    prizes: prizeList(gw),
    channelsRequired: !!gw.channelsRequired,
    channels: (gw.channels || []).map((c) => ({ title: c.title, link: c.link, username: c.username })),
    selection: gw.selection || null,
    minDeposit: gw.category === "deposit" ? Number(gw.minDeposit) || 0 : null,
    my: { joined, score, rank: myRank, needsJoin: !!gw.channelsRequired && !joined, ads, dep }
  };
}

async function listLive(db, now) {
  return GW(db).find({ status: "scheduled", endAt: { $gt: now } }).sort({ endAt: 1 }).limit(10).toArray();
}

async function userStatus(db, botToken, user) {
  await ensureGiveawayIndexes(db);
  const now = Date.now();
  // finish anything that ended (lazy trigger; also done by VPS worker / cron)
  const pending = await GW(db).findOne({ $or: [{ status: "scheduled", endAt: { $lte: now } }, { status: { $in: ["finalizing", "paying"] } }] }, { projection: { _id: 1 } });
  let freshBalance = null;
  if (pending) {
    await advanceGiveaways(db, botToken, 5000).catch(() => {});
    const fresh = await col(db, "users").findOne({ _id: user._id }, { projection: { balance: 1, giveawayPopups: 1 } });
    if (fresh) { user.giveawayPopups = fresh.giveawayPopups; freshBalance = Number(fresh.balance || 0); }
  }
  const gws = await listLive(db, now);
  const giveaways = [];
  let nextStart = null;
  for (const g of gws) {
    if (g.startAt > now) { if (nextStart === null || g.startAt < nextStart) nextStart = g.startAt; continue; }
    if (g.channelsRequired && botToken) {
      try {
        const entry = await EN(db).findOne({ giveawayId: g._id, userId: String(user.telegramId) }, { projection: { _id: 1, joined: 1, lastCheckedAt: 1 } });
        if (entry && entry.joined && (Number(entry.lastCheckedAt) || 0) < now - 60000) {
          const chk = await checkAllChannels(botToken, g.channels, user.telegramId);
          if (chk.missing && chk.missing.length > 0) {
            await EN(db).updateOne({ _id: entry._id }, { $set: { joined: false, leftAt: now, updatedAt: now, lastCheckedAt: now } });
          } else {
            await EN(db).updateOne({ _id: entry._id }, { $set: { lastCheckedAt: now } });
          }
        }
      } catch (_) {}
    }
    giveaways.push(await viewFor(db, g, user.telegramId, now));
  }
  return {
    serverNow: now,
    nextStart,
    giveaways,
    popups: Array.isArray(user.giveawayPopups) ? user.giveawayPopups.slice(0, 5) : [],
    balance: freshBalance
  };
}

/* --------------------------------------------------------------------- participate */
async function participate(db, botToken, user, gwId) {
  await ensureGiveawayIndexes(db);
  const now = Date.now();
  const _id = toId(gwId);
  if (!_id) return { status: 400, json: { error: "Invalid giveaway" } };
  const gw = await GW(db).findOne({ _id, status: "scheduled" });
  if (!gw || gw.endAt <= now) return { status: 400, json: { error: "This giveaway has ended." } };
  if (gw.startAt > now) return { status: 400, json: { error: "This giveaway has not started yet." } };
  if (user.isBanned) return { status: 403, json: { error: "Your account is suspended." } };
  const uid = String(user.telegramId);

  if (!gw.channelsRequired) return { status: 200, json: { ok: true, joined: true } };

  const chk = await checkAllChannels(botToken, gw.channels, uid);
  if (!chk.ok) {
    if (chk.missing.length) {
      return { status: 200, json: { ok: false, missing: chk.missing.map((c) => ({ title: c.title, link: c.link })) } };
    }
    return { status: 200, json: { ok: false, error: "Could not verify your membership right now. Try again in a moment." } };
  }

  const entry = await EN(db).findOne({ giveawayId: gw._id, userId: uid });
  if (!entry) {
    try {
      await EN(db).insertOne({ giveawayId: gw._id, userId: uid, joined: true, joinedAt: now, score: 0, createdAt: now, updatedAt: now, lastCheckedAt: now });
    } catch (e) {
      if (!(e && e.code === 11000)) throw e;
      await EN(db).updateOne({ giveawayId: gw._id, userId: uid, joined: { $ne: true } }, { $set: { joined: true, joinedAt: now, countFrom: now, score: 0, updatedAt: now, lastCheckedAt: now } });
    }
  } else if (entry.joined !== true && entry.leftAt) {
    // came back after leaving -> starts fresh (score, referral count and ad progress all restart)
    await EN(db).updateOne(
      { _id: entry._id },
      { $set: { joined: true, joinedAt: now, countFrom: now, score: 0, adsgram: 0, gigapub: 0, depositTotal: 0, depositCount: 0, depositIds: [], updatedAt: now, lastCheckedAt: now }, $unset: { leftAt: "", completedAt: "", qualifiedAt: "" } }
    );
  } else if (entry.joined !== true) {
    // first participation of a user that already had progress (mined / watched ads) -> keep it
    await EN(db).updateOne({ _id: entry._id }, { $set: { joined: true, joinedAt: now, updatedAt: now, lastCheckedAt: now } });
  } else {
    await EN(db).updateOne({ _id: entry._id }, { $set: { lastCheckedAt: now } });
  }
  lbCache.delete(String(gw._id));
  return { status: 200, json: { ok: true, joined: true } };
}

/* --------------------------------------------------------------------- mining hook (collect.js) */
let minerCache = { at: 0, list: [] };
async function recordMined(db, userId, coins) {
  try {
    const now = Date.now();
    if (now - minerCache.at > 30000) {
      minerCache = { at: now, list: await GW(db).find({ category: "miner", status: "scheduled", endAt: { $gt: now } }, { projection: { _id: 1, startAt: 1, endAt: 1 } }).toArray() };
    }
    const live = minerCache.list.filter((g) => g.startAt <= now && g.endAt > now);
    if (!live.length) return;
    await ensureGiveawayIndexes(db);
    const uid = String(userId);
    const amount = Number(coins) || 0;
    if (amount <= 0) return;
    for (const g of live) {
      const upd = () => EN(db).updateOne(
        { giveawayId: g._id, userId: uid },
        { $inc: { score: amount }, $set: { updatedAt: now }, $setOnInsert: { joined: false, createdAt: now } },
        { upsert: true }
      );
      try { await upd(); } catch (e) { if (e && e.code === 11000) await upd(); }
    }
  } catch (e) { /* never block mining */ }
}

/* --------------------------------------------------------------------- ads hook (api/ads.js) */
let adsCache = { at: 0, list: [] };
/** provider: "adsgram" | "gigapub". Called ONLY after the server has credited that ad. Never throws. */
async function recordAd(db, userId, provider) {
  try {
    if (provider !== "adsgram" && provider !== "gigapub") return;
    const now = Date.now();
    if (now - adsCache.at > 30000) {
      adsCache = { at: now, list: await GW(db).find({ category: "ads", status: "scheduled", endAt: { $gt: now } }, { projection: { _id: 1, startAt: 1, endAt: 1, adsRequired: 1 } }).toArray() };
    }
    const live = adsCache.list.filter((g) => g.startAt <= now && g.endAt > now && g.adsRequired && Number(g.adsRequired[provider]) > 0);
    if (!live.length) return;
    await ensureGiveawayIndexes(db);
    const uid = String(userId);
    for (const g of live) {
      const req = g.adsRequired;
      const upd = () => EN(db).updateOne(
        { giveawayId: g._id, userId: uid },
        { $inc: { [provider]: 1 }, $set: { updatedAt: now }, $setOnInsert: { joined: false, score: 0, createdAt: now } },
        { upsert: true }
      );
      try { await upd(); } catch (e) { if (e && e.code === 11000) await upd(); }
      const done = { giveawayId: g._id, userId: uid, completedAt: { $exists: false } };
      if (req.adsgram > 0) done.adsgram = { $gte: req.adsgram };
      if (req.gigapub > 0) done.gigapub = { $gte: req.gigapub };
      await EN(db).updateOne(done, { $set: { completedAt: now } });
    }
  } catch (e) { /* never block an ad reward */ }
}

/* --------------------------------------------------------------------- deposit hook (api/tasks.js, server.js) */
let depCache = { at: 0, list: [] };
/**
 * Called ONLY after an on-chain TON deposit (task payment) was verified and the task activated.
 * `key` = the task id: the same deposit can never be counted twice, whichever worker reports it. Never throws.
 */
async function recordDeposit(db, userId, key, amountTon) {
  try {
    const amount = Math.round((Number(amountTon) || 0) * 1e6) / 1e6;
    if (!(amount > 0) || !userId || !key) return;
    const now = Date.now();
    if (now - depCache.at > 30000) {
      depCache = { at: now, list: await GW(db).find({ category: "deposit", status: "scheduled", endAt: { $gt: now } }, { projection: { _id: 1, startAt: 1, endAt: 1, minDeposit: 1 } }).toArray() };
    }
    const live = depCache.list.filter((g) => g.startAt <= now && g.endAt > now);
    if (!live.length) return;
    await ensureGiveawayIndexes(db);
    const uid = String(userId);
    const k = String(key);
    for (const g of live) {
      try {
        await EN(db).updateOne(
          { giveawayId: g._id, userId: uid, depositIds: { $ne: k } },
          { $inc: { depositTotal: amount, depositCount: 1 }, $push: { depositIds: { $each: [k], $slice: -50 } }, $set: { updatedAt: now }, $setOnInsert: { joined: false, score: 0, createdAt: now } },
          { upsert: true }
        );
      } catch (e) {
        if (e && e.code === 11000) continue; // this deposit was already counted
        throw e;
      }
      const need = Math.max((Number(g.minDeposit) || 0) * 0.98, 0.000001); // 2% tolerance, same as the on-chain check
      await EN(db).updateOne({ giveawayId: g._id, userId: uid, qualifiedAt: { $exists: false }, depositTotal: { $gte: need } }, { $set: { qualifiedAt: now } });
    }
  } catch (e) { /* never block a task activation */ }
}

/* --------------------------------------------------------------------- finalize + payout */
async function selectWinners(db, botToken, gw, deadline) {
  const wanted = gw.winnersCount;
  const winners = [];
  const needCheck = !!gw.channelsRequired;
  const verify = async (cands) => {
    if (!needCheck) return cands;
    const res = await pool(cands, 6, (c) => checkAllChannels(botToken, gw.channels, c.userId));
    // unknown (Telegram trouble) never punishes a user; only a confirmed "left" does
    return cands.filter((_, i) => res[i].missing.length === 0);
  };

  let source;
  const isAdsDraw = gw.category === "ads" && gw.selection === "draw";
  const isDepDraw = gw.category === "deposit" && gw.selection === "draw";
  if (gw.category === "lottery" || isAdsDraw || isDepDraw) {
    const q = { giveawayId: gw._id };
    if (gw.category === "lottery") q.joined = true;
    if (isAdsDraw) { q.completedAt = { $exists: true }; if (gw.channelsRequired) q.joined = true; }
    if (isDepDraw) { q.qualifiedAt = { $exists: true }; if (gw.channelsRequired) q.joined = true; }
    const rows = await EN(db).find(q, { projection: { userId: 1 } }).limit(200000).toArray();
    const ids = rows.map((r) => r.userId);
    for (let i = ids.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); const t = ids[i]; ids[i] = ids[j]; ids[j] = t; }
    const banned = await bannedSet(db, ids.slice(0, wanted * 6 + 60));
    source = ids.map((u) => ({ userId: u, score: 0 })).filter((c) => !banned.has(c.userId));
  } else {
    source = await rankedCandidates(db, gw, wanted * 4 + 50);
  }

  let pos = 0;
  while (winners.length < wanted && pos < source.length) {
    if (Date.now() > deadline) return null; // not finished: nothing written, retry next run
    const batch = source.slice(pos, pos + Math.max(wanted - winners.length, 5));
    pos += batch.length;
    const ok = await verify(batch);
    for (const c of ok) { if (winners.length < wanted) winners.push(c); }
  }
  return winners;
}

async function sendDm(botToken, uid, text) {
  try {
    const res = await tgCall(botToken, "sendMessage", { chat_id: String(uid), text, parse_mode: "HTML" });
    return !!(res && res.ok);
  } catch (e) { return false; }
}
function esc(s) { return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

async function payWinners(db, botToken, gw, deadline) {
  const users = col(db, "users");
  const key = String(gw._id);
  for (;;) {
    if (Date.now() > deadline) return false;
    const w = await WIN(db).findOne({ giveawayId: gw._id, credited: false }, { sort: { rank: 1 } });
    if (!w) return true;
    const user = await users.findOne(userQuery(w.userId), { projection: { _id: 1, isBanned: 1, telegramId: 1 } });
    if (!user || user.isBanned) {
      await WIN(db).updateOne({ _id: w._id }, { $set: { credited: true, skipped: true, creditedAt: Date.now() } });
      continue;
    }
    const popup = { gid: key, title: gw.title, category: gw.category, rank: w.rank, winners: gw.winnersCount, reward: w.reward, endAt: gw.endAt, at: Date.now() };
    // ONE atomic + idempotent step: add coins and remember that this giveaway was paid.
    const r = await users.updateOne(
      { _id: user._id, giveawayPaid: { $ne: key } },
      {
        $inc: { balance: w.reward },
        $push: {
          giveawayPaid: { $each: [key], $slice: -30 },
          giveawayPopups: { $each: [popup], $slice: -5 }
        }
      }
    );
    await WIN(db).updateOne({ _id: w._id }, { $set: { credited: true, creditedAt: Date.now(), alreadyPaid: r.modifiedCount === 0 } });
    if (r.modifiedCount === 1 && Date.now() < deadline) {
      const msg = `🎉 <b>Giveaway winner!</b>\n\n<b>${esc(gw.title)}</b>\nYour position: <b>#${w.rank}</b> of ${gw.winnersCount}\nReward: <b>+${w.reward.toLocaleString("en-US")} TREASURE coins</b> (already added to your balance).`;
      sendDm(botToken, w.userId, msg).catch(() => {});
    }
  }
}

async function finishGiveaway(db, gw) {
  const purgeAt = new Date(Date.now() + PURGE_AFTER_MS);
  await WIN(db).updateMany({ giveawayId: gw._id }, { $set: { purgeAt } });
  await EN(db).updateMany({ giveawayId: gw._id }, { $set: { purgeAt } });
  await GW(db).updateOne({ _id: gw._id }, { $set: { status: "finished", finishedAt: Date.now(), purgeAt } });
  lbCache.delete(String(gw._id));
}

async function advanceOne(db, botToken, gw, deadline) {
  const now = Date.now();
  if (gw.status === "scheduled") {
    if (gw.endAt > now) return;
    const c = await GW(db).updateOne({ _id: gw._id, status: "scheduled" }, { $set: { status: "finalizing", finalizeStartedAt: now } });
    if (c.modifiedCount === 0) return;
    gw.status = "finalizing";
  } else if (gw.status === "finalizing") {
    // another worker may still be running it; take over only when it looks stuck (>90s)
    const started = Number(gw.finalizeStartedAt || 0);
    if (started && now - started < 90000) return;
    const own = await GW(db).updateOne({ _id: gw._id, status: "finalizing", finalizeStartedAt: gw.finalizeStartedAt }, { $set: { finalizeStartedAt: now } });
    if (own.modifiedCount === 0) return;
  }

  if (gw.status === "finalizing") {
    const existing = await WIN(db).countDocuments({ giveawayId: gw._id });
    if (existing === 0) {
      const winners = await selectWinners(db, botToken, gw, deadline - 500);
      if (winners === null) { await GW(db).updateOne({ _id: gw._id }, { $set: { finalizeStartedAt: 0 } }); return; }
      const amounts = distribute(gw.totalReward, gw.winnersCount, gw.distribution);
      if (winners.length) {
        const docs = winners.map((w, i) => ({
          giveawayId: gw._id, userId: String(w.userId), rank: i + 1, reward: amounts[i], score: w.score || 0, credited: false, createdAt: now
        }));
        try { await WIN(db).insertMany(docs, { ordered: false }); } catch (e) { if (!(e && (e.code === 11000 || e.writeErrors))) throw e; }
      }
    }
    await GW(db).updateOne({ _id: gw._id }, { $set: { status: "paying", winnersLockedAt: Date.now() } });
    gw.status = "paying";
  }

  if (gw.status === "paying") {
    const done = await payWinners(db, botToken, gw, deadline);
    if (done) await finishGiveaway(db, gw);
  }
}

async function advanceGiveaways(db, botToken, budgetMs) {
  await ensureGiveawayIndexes(db);
  const now = Date.now();
  const deadline = now + (budgetMs || 8000);
  const list = await GW(db).find({
    $or: [{ status: "scheduled", endAt: { $lte: now } }, { status: { $in: ["finalizing", "paying"] } }]
  }).limit(5).toArray();
  for (const gw of list) {
    if (Date.now() > deadline) break;
    try { await advanceOne(db, botToken, gw, deadline); } catch (e) { console.warn("giveaway advance error:", e && e.message); }
  }
  return list.length;
}

/* --------------------------------------------------------------------- membership sweep (leave detection) */
async function sweepMemberships(db, botToken, budgetMs) {
  await ensureGiveawayIndexes(db);
  const now = Date.now();
  const deadline = now + (budgetMs || 15000);
  const gws = await GW(db).find({ status: "scheduled", channelsRequired: true, startAt: { $lte: now }, endAt: { $gt: now } }).toArray();
  let removed = 0;
  for (const gw of gws) {
    for (;;) {
      if (Date.now() > deadline) return removed;
      const rows = await EN(db).find({ giveawayId: gw._id, joined: true, lastCheckedAt: { $lt: Date.now() - 10 * 60 * 1000 } })
        .sort({ lastCheckedAt: 1 }).limit(30).toArray();
      if (!rows.length) break;
      let throttled = false;
      const res = await pool(rows, 5, async (e) => {
        const r = await checkAllChannels(botToken, gw.channels, e.userId);
        return r;
      });
      for (let i = 0; i < rows.length; i++) {
        const r = res[i];
        if (r.missing.length) {
          await EN(db).updateOne({ _id: rows[i]._id }, { $set: { joined: false, leftAt: Date.now(), updatedAt: Date.now(), lastCheckedAt: Date.now() } });
          removed++;
        } else {
          if (r.unknown) throttled = true;
          await EN(db).updateOne({ _id: rows[i]._id }, { $set: { lastCheckedAt: Date.now() } });
        }
      }
      if (removed) lbCache.delete(String(gw._id));
      if (throttled) { await sleep(500); break; }
    }
  }
  return removed;
}

async function processGiveaways(db, botToken, budgetMs) {
  const total = budgetMs || 20000;
  const t0 = Date.now();
  await advanceGiveaways(db, botToken, Math.min(total, 12000)).catch(() => {});
  const left = total - (Date.now() - t0);
  if (left > 2000) await sweepMemberships(db, botToken, left).catch(() => {});
}

/* --------------------------------------------------------------------- admin */
async function adminAction(db, botToken, action, p) {
  await ensureGiveawayIndexes(db);
  const now = Date.now();
  p = p || {};

  if (action === "giveaway_preview") {
    try {
      const n = Math.floor(Number(p.winnersCount));
      const amounts = distribute(p.totalReward, n, p.distribution);
      return { status: 200, json: { ok: true, amounts: amounts.length <= 200 ? amounts : amounts.slice(0, 200), count: amounts.length, first: amounts[0], last: amounts[amounts.length - 1] } };
    } catch (e) { return { status: 400, json: { ok: false, error: e.message } }; }
  }

  if (action === "giveaway_check_channel") {
    try {
      const ch = await resolveChannel(botToken, { ref: p.ref, link: p.link });
      return { status: 200, json: { ok: true, channel: ch } };
    } catch (e) { return { status: 200, json: { ok: false, error: e.message } }; }
  }

  if (action === "giveaway_list") {
    const rows = await GW(db).find({}).sort({ createdAt: -1 }).limit(30).toArray();
    const out = [];
    for (const g of rows) {
      const participants = await EN(db).countDocuments({ giveawayId: g._id, ...(g.category === "ads" ? { completedAt: { $exists: true } } : g.category === "deposit" ? { qualifiedAt: { $exists: true } } : g.channelsRequired ? { joined: true } : { score: { $gt: 0 } }) });
      const winnersTotal = await WIN(db).countDocuments({ giveawayId: g._id });
      const winnersPaid = winnersTotal ? await WIN(db).countDocuments({ giveawayId: g._id, credited: true }) : 0;
      out.push({
        id: String(g._id), title: g.title, category: g.category, status: g.status, startAt: g.startAt, endAt: g.endAt,
        winnersCount: g.winnersCount, totalReward: g.totalReward, distribution: g.distribution,
        channelsRequired: !!g.channelsRequired, channels: (g.channels || []).map((c) => c.title),
        adsRequired: g.adsRequired || null, minDeposit: g.minDeposit === undefined ? null : g.minDeposit, selection: g.selection || null,
        participants, winnersTotal, winnersPaid, purgeAt: g.purgeAt ? new Date(g.purgeAt).getTime() : null
      });
    }
    return { status: 200, json: { ok: true, now, giveaways: out } };
  }

  if (action === "giveaway_detail") {
    const _id = toId(p.id);
    if (!_id) return { status: 400, json: { error: "Invalid id" } };
    const g = await GW(db).findOne({ _id });
    if (!g) return { status: 404, json: { error: "Not found" } };
    const ws = await WIN(db).find({ giveawayId: _id }).sort({ rank: 1 }).limit(300).toArray();
    const ids = ws.map((w) => w.userId);
    const all = [];
    ids.forEach((i) => { all.push(i); const n = Number(i); if (n) all.push(n); });
    const us = ids.length ? await col(db, "users").find({ telegramId: { $in: all } }, { projection: { telegramId: 1, firstName: 1, username: 1 } }).toArray() : [];
    const umap = new Map(us.map((u) => [String(u.telegramId), u]));
    return { status: 200, json: { ok: true, winners: ws.map((w) => ({ rank: w.rank, userId: w.userId, name: (umap.get(w.userId) || {}).firstName || "", username: (umap.get(w.userId) || {}).username || "", reward: w.reward, score: w.score, credited: !!w.credited, skipped: !!w.skipped })) } };
  }

  if (action === "giveaway_create") {
    const category = String(p.category || "");
    if (!CATEGORIES.includes(category)) return { status: 400, json: { error: "Invalid category" } };
    const winnersCount = Math.floor(Number(p.winnersCount));
    const totalReward = Math.floor(Number(p.totalReward));
    if (!(winnersCount >= 1 && winnersCount <= MAX_WINNERS)) return { status: 400, json: { error: `Winners must be 1-${MAX_WINNERS}` } };
    if (!(totalReward >= winnersCount && totalReward <= MAX_REWARD)) return { status: 400, json: { error: "Total reward must be at least the number of winners" } };
    let startAt = Number(p.startAt);
    const endAt = Number(p.endAt);
    if (!Number.isFinite(startAt) || !Number.isFinite(endAt)) return { status: 400, json: { error: "Start and end date are required" } };
    if (endAt <= now + 60000) return { status: 400, json: { error: "End date must be in the future" } };
    if (endAt <= startAt) return { status: 400, json: { error: "End must be after start" } };
    if (endAt - startAt > MAX_DURATION_MS) return { status: 400, json: { error: "Maximum duration is 90 days" } };
    // mining / lottery / ads can only be measured from the moment the giveaway exists
    if (category !== "referral" && startAt < now) startAt = now;
    let adsRequired = null;
    let selection = null;
    let minDeposit = null;
    if (category === "deposit") {
      minDeposit = Math.round((Number(p.minDeposit) || 0) * 10000) / 10000;
      if (!(minDeposit >= 0 && minDeposit <= MAX_MIN_DEPOSIT)) return { status: 400, json: { error: `Minimum deposit must be 0-${MAX_MIN_DEPOSIT} TON` } };
      selection = ["top", "draw", "first"].includes(p.selection) ? p.selection : "top";
    }
    if (category === "ads") {
      const a = Math.floor(Number(p.adsgramLimit) || 0);
      const g2 = Math.floor(Number(p.gigapubLimit) || 0);
      if (a < 0 || g2 < 0 || a > MAX_AD_LIMIT || g2 > MAX_AD_LIMIT) return { status: 400, json: { error: `Ad limits must be 0-${MAX_AD_LIMIT}` } };
      if (a + g2 < 1) return { status: 400, json: { error: "Set at least one ad limit (Adsgram and/or GigaPub)" } };
      adsRequired = { adsgram: a, gigapub: g2 };
      selection = p.selection === "first" ? "first" : "draw";
    }
    const distribution = p.distribution === "equal" ? "equal" : "descending";

    let channelsRequired = category === "lottery" ? true : !!p.channelsRequired;
    let channels = [];
    if (channelsRequired) {
      const inputs = (Array.isArray(p.channels) ? p.channels : []).filter((c) => c && (c.ref || c.link)).slice(0, 3);
      if (!inputs.length) return { status: 400, json: { error: "Add at least one channel/group for the join condition" } };
      try {
        for (const c of inputs) channels.push(await resolveChannel(botToken, c));
      } catch (e) { return { status: 400, json: { error: e.message } }; }
    }
    const names = { referral: "Referral Giveaway", miner: "Top Miner Giveaway", lottery: "Lucky Draw Giveaway", ads: "Watch Ads Giveaway", deposit: "Deposit Giveaway" };
    const doc = {
      category, title: String(p.title || names[category]).trim().slice(0, 60) || names[category],
      startAt, endAt, winnersCount, totalReward, distribution, channelsRequired, channels,
      status: "scheduled", createdAt: now
    };
    if (adsRequired) { doc.adsRequired = adsRequired; doc.selection = selection; }
    if (minDeposit !== null) { doc.minDeposit = minDeposit; doc.selection = selection; }
    const r = await GW(db).insertOne(doc);
    minerCache.at = 0;
    adsCache.at = 0;
    depCache.at = 0;
    return { status: 200, json: { ok: true, id: String(r.insertedId) } };
  }

  if (action === "giveaway_cancel") {
    const _id = toId(p.id);
    if (!_id) return { status: 400, json: { error: "Invalid id" } };
    const purgeAt = new Date(now + PURGE_AFTER_MS);
    const r = await GW(db).updateOne({ _id, status: "scheduled" }, { $set: { status: "cancelled", cancelledAt: now, purgeAt } });
    if (!r.modifiedCount) return { status: 400, json: { error: "Only a running/scheduled giveaway can be cancelled (payout already started otherwise)" } };
    await EN(db).updateMany({ giveawayId: _id }, { $set: { purgeAt } });
    minerCache.at = 0;
    adsCache.at = 0;
    depCache.at = 0;
    return { status: 200, json: { ok: true } };
  }

  if (action === "giveaway_end_now") {
    const _id = toId(p.id);
    if (!_id) return { status: 400, json: { error: "Invalid id" } };
    const g = await GW(db).findOne({ _id });
    if (!g) return { status: 404, json: { error: "Not found" } };
    if (g.status === "scheduled") {
      await GW(db).updateOne({ _id, status: "scheduled" }, { $set: { endAt: now, startAt: Math.min(g.startAt, now) } });
    }
    minerCache.at = 0;
    adsCache.at = 0;
    depCache.at = 0;
    await advanceGiveaways(db, botToken, 8000);
    return { status: 200, json: { ok: true } };
  }

  return { status: 400, json: { error: "Unknown giveaway action" } };
}

module.exports = {
  distribute,
  userStatus,
  participate,
  leaderboard,
  recordMined,
  recordAd,
  recordDeposit,
  advanceGiveaways,
  sweepMemberships,
  processGiveaways,
  adminAction,
  ensureGiveawayIndexes,
  toId
};
