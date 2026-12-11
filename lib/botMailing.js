/**
 * lib/botMailing.js — "Bot Mailing": users PAY (TON) to send their ad message to N active users of this bot.
 *
 * SAFETY RULES (strict)
 *  1. Nothing is ever sent before (a) the TON payment is verified on-chain (memo + amount) by the SERVER
 *     AND (b) an admin approves it.  Flow:
 *        pending_payment --(payment verified)--> pending_review  ("In progress" for the user)
 *        pending_review --(admin approves)--> sending --> completed
 *        pending_review --(admin declines)--> declined (refund due to the wallet that paid; kept until refunded)
 *     Every transition is an atomic findOneAndUpdate, so it happens exactly once. The sender only ever
 *     touches mailings in status "sending".
 *  2. Price is always computed on the server: 1.5 TON per 1,000 messages (step 100, min 100, max 5,000).
 *     The client can never choose the price.
 *  3. Exactly the bought amount is delivered: the queue stops the moment sentCount reaches the count.
 *  4. A TON transaction can pay for ONE mailing/task only (txHash is unique).
 *  5. Heavy data (message + recipient list) is removed as soon as the mailing completes and the small
 *     summary document is removed by MongoDB TTL (purgeAt, 48h). A tiny per-user history row
 *     (last 10 mailings) is kept so users still see their past mailings.
 *  6. This file does not touch the normal admin broadcast system (lib/broadcastQueue.js).
 */

"use strict";

const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const { getAdminDepositAddress, checkTonDeposit } = require("./tonDeposit");

/* ------------------------------------------------------------------ config */
const PRICE_PER_1000_CENTS = 150;               // 1.5 TON per 1000 messages (in 1/100 TON)
const STEP = 100;
const MIN_COUNT = 100;
const MAX_COUNT = 5000;
const TITLE_MAX = 100;
const TEXT_MAX = 3500;
const BUTTON_TEXT_MAX = 32;
const URL_MAX = 512;
const TG_MESSAGE_LIMIT = 4000;                  // Telegram hard limit is 4096; keep headroom
const PAY_WINDOW_MS = 30 * 60 * 1000;           // time shown to the user
const PAY_GRACE_MS = 24 * 60 * 60 * 1000;       // we keep verifying late payments for 24h (never lose a paid order)
const OVERSAMPLE = 1.25;                        // candidates picked per bought message (blocked users are replaced)
const HISTORY_KEEP = 10;                        // last N mailings kept per user
const PURGE_AFTER_DONE_MS = 48 * 60 * 60 * 1000;
const MAX_PENDING_DRAFTS = 3;
const LOCK_GRACE_MS = 15000;
const DEFAULT_PAUSE_MS = 5000;
const MAX_PAUSE_MS = 120000;

function activeDays() {
  const n = Number(process.env.BOT_MAILING_ACTIVE_DAYS);
  return Number.isFinite(n) && n >= 1 ? n : 30;
}
function featureEnabled() {
  return String(process.env.BOT_MAILING_ENABLED || "true").toLowerCase() !== "false";
}

/* ----------------------------------------------------------------- helpers */
function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function cpLen(s) {
  return Array.from(String(s || "")).length;
}
function priceTon(count) {
  const cents = Math.round((count / 1000) * PRICE_PER_1000_CENTS);   // exact: count is a multiple of 100
  return Number((cents / 100).toFixed(2));
}
function buildMessageHtml(title, text) {
  return `<b>${escapeHtml(title)}</b>\n\n${escapeHtml(text)}\n\n#ad`;
}
function toObjectId(id) {
  try { return new ObjectId(String(id)); } catch (_) { return null; }
}
function adminIds() {
  return String(process.env.ADMIN_TELEGRAM_ID || "").split(",").map((s) => s.trim()).filter(Boolean);
}
function isChatGone(desc) {
  return /chat not found|user not found|user is deactivated|bot was blocked|bot can't initiate|peer_id_invalid|chat_id is empty|forbidden|kicked|not a member/i.test(String(desc || ""));
}

function validateButton(buttonText, buttonUrl) {
  const bt = String(buttonText || "").trim();
  const bu = String(buttonUrl || "").trim();
  if (!bt && !bu) return { ok: true, buttonText: null, buttonUrl: null };
  if (!bt || !bu) return { ok: false, error: "Button needs both a text and a link (or leave both empty)." };
  if (cpLen(bt) > BUTTON_TEXT_MAX) return { ok: false, error: `Button text must be at most ${BUTTON_TEXT_MAX} characters.` };
  if (bu.length > URL_MAX) return { ok: false, error: "Button link is too long." };
  let u;
  try { u = new URL(bu); } catch (_) { return { ok: false, error: "Button link is not a valid URL." }; }
  if (u.protocol !== "https:") return { ok: false, error: "Button link must start with https:// (Telegram links like https://t.me/... are fine)." };
  if (!u.hostname || u.hostname.indexOf(".") === -1) return { ok: false, error: "Button link is not a valid URL." };
  return { ok: true, buttonText: bt, buttonUrl: u.toString() };
}

/* ----------------------------------------------------------------- indexes */
let indexesEnsured = false;
async function ensureMailingIndexes(db) {
  if (indexesEnsured || !db) return;
  indexesEnsured = true;
  try {
    const m = db.collection("bot_mailings");
    await m.createIndex({ creatorId: 1, createdAt: -1 }, { name: "creator_created" }).catch(() => {});
    await m.createIndex({ status: 1, createdAt: 1 }, { name: "status_created" }).catch(() => {});
    await m.createIndex({ memo: 1 }, { name: "memo_1", unique: true }).catch(() => {});
    await m.createIndex({ txHash: 1 }, { name: "txHash_unique", unique: true, partialFilterExpression: { txHash: { $type: "string" } } }).catch(() => {});
    // TTL: only documents that were explicitly stamped with purgeAt (finished / expired-unpaid) are ever removed
    await m.createIndex({ purgeAt: 1 }, { name: "ttl_bot_mailings_purge", expireAfterSeconds: 0, sparse: true }).catch(() => {});
    await db.collection("bot_mailing_history").createIndex({ creatorId: 1, createdAt: -1 }, { name: "creator_created" }).catch(() => {});
  } catch (_) {}
}

/* ------------------------------------------------------- active audience */
function activeFilter(now = Date.now()) {
  return {
    telegramId: { $exists: true, $ne: null },
    isBanned: { $ne: true },
    isBotBlocked: { $ne: true },
    lastActiveAt: { $gte: new Date(now - activeDays() * 24 * 60 * 60 * 1000) }
  };
}

let _activeCache = { at: 0, n: 0 };
async function getActiveCount(db, force) {
  const now = Date.now();
  if (!force && now - _activeCache.at < 5 * 60 * 1000) return _activeCache.n;
  const n = await db.collection("users").countDocuments(activeFilter(now));
  _activeCache = { at: now, n };
  return n;
}
function effectiveMax(activeCount) {
  return Math.min(MAX_COUNT, Math.floor(activeCount / STEP) * STEP);
}

async function sampleRecipients(db, size) {
  const rows = await db.collection("users").aggregate(
    [{ $match: activeFilter() }, { $sample: { size } }, { $project: { telegramId: 1 } }],
    { allowDiskUse: true }
  ).toArray();
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const tid = r && r.telegramId != null ? String(r.telegramId).trim() : "";
    if (tid && !seen.has(tid)) { seen.add(tid); out.push(tid); }
  }
  return out;
}

/* ---------------------------------------------------------------- telegram */
async function tgSend(botToken, chatId, text, opts = {}) {
  try {
    const body = { chat_id: String(chatId), text, parse_mode: "HTML", disable_web_page_preview: false };
    if (opts.buttonText && opts.buttonUrl) {
      body.reply_markup = { inline_keyboard: [[{ text: opts.buttonText, url: opts.buttonUrl }]] };
    } else if (opts.markup) {
      body.reply_markup = opts.markup;
    }
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    if (data && data.ok) return { ok: true };
    return {
      ok: false,
      error_code: data && data.error_code,
      description: data && data.description,
      retryAfter: data && data.parameters && Number(data.parameters.retry_after) > 0 ? Number(data.parameters.retry_after) : undefined
    };
  } catch (e) {
    return { ok: false, error_code: 500, description: e.message };
  }
}
async function notifyAdmins(botToken, text, markup) {
  for (const id of adminIds()) tgSend(botToken, id, text, markup ? { markup } : {}).catch(() => {});
}
function trimText(s, n) {
  const a = Array.from(String(s || ""));
  return a.length > n ? a.slice(0, n).join("") + "…" : a.join("");
}

/* ---------------------------------------------------------------- activate */
/**
 * Verifies the on-chain payment and, only if it is valid, flips pending_payment -> sending (exactly once).
 * Returns { paid:boolean, status, mailing?, reason? }
 */
async function activateIfPaid(db, botToken, mailing) {
  const col = db.collection("bot_mailings");
  if (!mailing) return { paid: false, status: "missing" };
  if (mailing.paid === true || mailing.status === "sending" || mailing.status === "completed") {
    return { paid: true, status: mailing.status, mailing };
  }
  if (mailing.status !== "pending_payment") return { paid: false, status: mailing.status };

  const check = await checkTonDeposit(mailing.depositAddress, mailing.tonCost, mailing.memo);
  if (!check || !check.verified) return { paid: false, status: "pending_payment", reason: "not_found" };

  // exact amount guard (checkTonDeposit allows 2% slack; for ads we only accept >= 99.5% of the price)
  if (!(Number(check.tonReceived) >= mailing.tonCost * 0.995)) return { paid: false, status: "pending_payment", reason: "amount_low" };

  // a transaction can pay only once (mailings AND tasks)
  const txHash = String(check.txHash || "");
  if (!txHash) return { paid: false, status: "pending_payment", reason: "no_tx" };
  const dupMail = await col.findOne({ txHash, _id: { $ne: mailing._id } }, { projection: { _id: 1 } });
  const dupTask = await db.collection("tasks").findOne({ txHash }, { projection: { _id: 1 } }).catch(() => null);
  if (dupMail || dupTask) return { paid: false, status: "pending_payment", reason: "tx_used" };

  const now = Date.now();
  let updated;
  try {
    updated = await col.findOneAndUpdate(
      { _id: mailing._id, status: "pending_payment", paid: { $ne: true } },
      {
        $set: {
          status: "pending_review", paid: true, paidAt: now, txHash, sender: check.sender || null,
          refundAddress: check.sender || null,                       // saved so a decline can be refunded easily
          tonReceived: Number(check.tonReceived) || mailing.tonCost
        },
        $unset: { purgeAt: "" }
      },
      { returnDocument: "after" }
    );
  } catch (e) {
    return { paid: false, status: "pending_payment", reason: e && e.code === 11000 ? "tx_used" : "db_error" };
  }
  updated = updated && updated.value !== undefined ? updated.value : updated;
  if (!updated) {
    const fresh = await col.findOne({ _id: mailing._id });
    return { paid: !!(fresh && fresh.paid), status: fresh ? fresh.status : "missing", mailing: fresh };
  }

  try { await require("./giveaway").recordDeposit(db, mailing.creatorId, String(mailing._id), Number(check.tonReceived) || mailing.tonCost); } catch (_) {}

  // Admin review request (exactly once: only the caller that really flipped the status reaches this line)
  notifyAdmins(botToken, reviewCardHtml(updated, "🆕 <b>NEW PAID BOT MAILING — waiting for your review</b>"), reviewKeyboard(updated)).catch(() => {});
  if (botToken) {
    tgSend(botToken, mailing.creatorId,
      `✅ <b>Payment confirmed!</b>\n\n` +
      `📌 ${escapeHtml(mailing.title)}\n👥 ${Number(mailing.count).toLocaleString("en-US")} users\n💎 ${mailing.tonCost} TON\n\n` +
      `⏳ <b>In progress</b> — the admin will review and approve your mailing as soon as possible, within 24 hours.`).catch(() => {});
  }
  return { paid: true, status: "pending_review", mailing: updated };
}

/** Full review card for admins (Telegram HTML). Always stays under Telegram's 4096 limit. */
function reviewCardHtml(m, headline) {
  const build = (n) => (
    `${headline}\n\n` +
    `👤 <b>User ID:</b> <code>${escapeHtml(m.creatorId)}</code>\n` +
    `📌 <b>Title:</b> ${escapeHtml(m.title)}\n\n` +
    `📝 <b>Post text:</b>\n${escapeHtml(trimText(m.text, n))}\n\n` +
    (m.buttonText ? `🔘 <b>Button:</b> ${escapeHtml(m.buttonText)}\n🔗 <b>Link:</b> ${escapeHtml(m.buttonUrl)}\n\n` : `🔘 <b>Button:</b> none\n\n`) +
    `👥 <b>Recipients bought:</b> ${Number(m.count).toLocaleString("en-US")}\n` +
    `💎 <b>Paid:</b> ${m.tonReceived || m.tonCost} TON\n` +
    `💼 <b>Paid from wallet:</b> <code>${escapeHtml(m.refundAddress || "unknown")}</code>\n` +
    `🔖 <b>Memo:</b> <code>${escapeHtml(m.memo)}</code>\n` +
    `🔗 <b>Tx:</b> <code>${escapeHtml(m.txHash || "-")}</code>\n` +
    `🕒 <b>Paid at:</b> ${m.paidAt ? new Date(m.paidAt).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "-"}`
  );
  let n = 1500, out = build(n);
  while (out.length > 3900 && n > 50) { n = Math.floor(n / 2); out = build(n) + "\n\n<i>(text shortened - open the Admin Panel for the full text)</i>"; }
  return out;
}
function reviewKeyboard(m) {
  const id = String(m._id || m.id);
  return { inline_keyboard: [[
    { text: "✅ Approve & send", callback_data: "adm_bm_ok_" + id },
    { text: "❌ Decline (refund)", callback_data: "adm_bm_no_" + id }
  ]] };
}

/* ------------------------------------------------------------ admin actions */
/** Approve: pick the audience now, flip pending_review -> sending (exactly once). */
async function approveMailing(db, botToken, id, by) {
  const col = db.collection("bot_mailings");
  const oid = toObjectId(id);
  if (!oid) return { ok: false, message: "Invalid mailing id." };
  const m = await col.findOne({ _id: oid });
  if (!m) return { ok: false, message: "Mailing not found." };
  if (m.status !== "pending_review") return { ok: false, message: `Already ${m.status}.` };
  if (m.paid !== true || !m.txHash) return { ok: false, message: "Not paid - cannot start." };   // never start an unpaid mailing

  const want = Math.min(Number(m.count) || 0, MAX_COUNT);
  const pool = await sampleRecipients(db, Math.max(want, Math.ceil(want * OVERSAMPLE)));
  if (!pool.length) return { ok: false, message: "No active users to deliver to right now. Try again later." };

  let upd = await col.findOneAndUpdate(
    { _id: oid, status: "pending_review", paid: true },
    {
      $set: {
        status: "sending", approvedAt: Date.now(), approvedBy: String(by || "admin"),
        recipients: pool, candidates: pool.length, cursor: 0, sentCount: 0, failCount: 0,
        startedAt: Date.now(), lockUntil: 0
      }
    },
    { returnDocument: "after" }
  );
  upd = upd && upd.value !== undefined ? upd.value : upd;
  if (!upd) return { ok: false, message: "Already handled by another admin." };

  tgSend(botToken, m.creatorId,
    `🚀 <b>Your Bot Mailing was approved!</b>\n\n📌 ${escapeHtml(m.title)}\n` +
    `👥 ${Number(m.count).toLocaleString("en-US")} users\n\n<i>It is being delivered now. You will get a report when it is finished.</i>`).catch(() => {});
  processMailingQueue(db, botToken, 6000).catch(() => {});
  return { ok: true, message: `Approved - sending to ${Number(m.count).toLocaleString("en-US")} users.`, mailing: upd };
}

/** Decline: pending_review -> declined. Money is owed back, so the record is kept until refund is marked. */
async function declineMailing(db, botToken, id, by, reason) {
  const col = db.collection("bot_mailings");
  const oid = toObjectId(id);
  if (!oid) return { ok: false, message: "Invalid mailing id." };
  const cleanReason = trimText(String(reason || "").trim(), 300) || "Not approved by admin";
  let upd = await col.findOneAndUpdate(
    { _id: oid, status: "pending_review", paid: true },
    {
      $set: {
        status: "declined", declinedAt: Date.now(), declinedBy: String(by || "admin"), declinedReason: cleanReason,
        refundStatus: "pending"
      },
      // content is no longer needed after a decline; only what is required for the refund stays
      $unset: { recipients: "", message: "", text: "", buttonText: "", buttonUrl: "", lockUntil: "", pausedUntil: "" }
    },
    { returnDocument: "after" }
  );
  upd = upd && upd.value !== undefined ? upd.value : upd;
  if (!upd) {
    const cur = await col.findOne({ _id: oid });
    return { ok: false, message: cur ? `Already ${cur.status}.` : "Mailing not found." };
  }
  const amount = refundAmountOf(upd);
  await col.updateOne({ _id: oid }, { $set: { refundAmount: amount } });
  upd.refundAmount = amount;
  await saveHistory(db, upd).catch(() => {});
  tgSend(botToken, upd.creatorId,
    `❌ <b>Your Bot Mailing was not approved</b>\n\n📌 ${escapeHtml(upd.title)}\n` +
    `📝 <b>Reason:</b> ${escapeHtml(upd.declinedReason)}\n\n` +
    `💎 Your payment of <b>${amount} TON</b> will be refunded to the wallet you paid from.`).catch(() => {});
  return { ok: true, message: `Declined. Refund due: ${amount} TON.`, mailing: upd };
}
function refundAmountOf(m) {
  const v = Number(m.tonReceived) || Number(m.tonCost) || 0;
  return Number(v.toFixed(4));
}

/** Admin pressed "refunded": the record may now be cleaned up by TTL (48h). */
async function markRefunded(db, id, refundTx) {
  const col = db.collection("bot_mailings");
  const oid = toObjectId(id);
  if (!oid) return { ok: false, message: "Invalid mailing id." };
  let upd = await col.findOneAndUpdate(
    { _id: oid, status: "declined", refundStatus: "pending" },
    { $set: { refundStatus: "done", refundedAt: Date.now(), refundTx: trimText(String(refundTx || "").trim(), 120) || null, purgeAt: new Date(Date.now() + PURGE_AFTER_DONE_MS) } },
    { returnDocument: "after" }
  );
  upd = upd && upd.value !== undefined ? upd.value : upd;
  if (!upd) return { ok: false, message: "Not found or already marked refunded." };
  await saveHistory(db, upd).catch(() => {});
  return { ok: true, message: "Marked as refunded.", mailing: upd };
}

function adminView(m) {
  const amount = refundAmountOf(m);
  const nano = Math.round(amount * 1e9);
  const memo = encodeURIComponent("Refund " + (m.memo || ""));
  const addr = m.refundAddress || "";
  return {
    id: String(m._id), creatorId: m.creatorId, title: m.title, text: m.text || "", buttonText: m.buttonText || null,
    buttonUrl: m.buttonUrl || null, count: m.count, tonCost: m.tonCost, tonReceived: m.tonReceived || m.tonCost,
    memo: m.memo, txHash: m.txHash || null, refundAddress: addr || null, paidAt: m.paidAt || null,
    status: m.status, declinedReason: m.declinedReason || null, declinedAt: m.declinedAt || null,
    refundStatus: m.refundStatus || null, refundAmount: m.status === "declined" ? amount : null,
    refundLinks: addr ? {
      tonkeeper: `https://app.tonkeeper.com/transfer/${addr}?amount=${nano}&text=${memo}`,
      tonhub: `ton://transfer/${addr}?amount=${nano}&text=${memo}`
    } : null
  };
}

async function listAdmin(db) {
  const col = db.collection("bot_mailings");
  const pending = await col.find({ status: "pending_review" }).sort({ paidAt: 1 }).limit(100).toArray();
  const refunds = await col.find({ status: "declined", refundStatus: "pending" }).sort({ declinedAt: 1 }).limit(100).toArray();
  return { pending: pending.map(adminView), refunds: refunds.map(adminView) };
}

/** Used by api/admin.js. Returns { status, json }. */
async function adminAction(db, botToken, action, params) {
  await ensureMailingIndexes(db);
  params = params || {};
  const by = params.adminId || "panel";
  if (action === "mailing_pending") {
    return { status: 200, json: Object.assign({ ok: true }, await listAdmin(db)) };
  }
  if (action === "mailing_approve") {
    const r = await approveMailing(db, botToken, params.mailingId, by);
    return { status: r.ok ? 200 : 400, json: { ok: r.ok, message: r.message } };
  }
  if (action === "mailing_decline") {
    const r = await declineMailing(db, botToken, params.mailingId, by, params.reason);
    return { status: r.ok ? 200 : 400, json: { ok: r.ok, message: r.message } };
  }
  if (action === "mailing_refunded") {
    const r = await markRefunded(db, params.mailingId, params.refundTx);
    return { status: r.ok ? 200 : 400, json: { ok: r.ok, message: r.message } };
  }
  return { status: 400, json: { error: "Unknown mailing admin action" } };
}

/* ------------------------------------------------------------- queue worker */
async function finishMailing(db, botToken, job) {
  const col = db.collection("bot_mailings");
  const done = await col.findOneAndUpdate(
    { _id: job._id, status: "sending" },
    {
      $set: { status: "completed", completedAt: Date.now(), purgeAt: new Date(Date.now() + PURGE_AFTER_DONE_MS) },
      // heavy data goes away immediately: recipient list + full message (MongoDB stays small)
      $unset: { recipients: "", message: "", text: "", buttonText: "", buttonUrl: "", lockUntil: "", pausedUntil: "" }
    },
    { returnDocument: "after" }
  );
  const fin = done && done.value !== undefined ? done.value : done;
  if (!fin) return null;      // another worker already finished it

  await saveHistory(db, fin).catch(() => {});

  const sent = Number(fin.sentCount) || 0;
  const want = Number(fin.count) || 0;
  notifyAdmins(botToken,
    `📊 <b>Bot Mailing finished</b>\n\n` +
    `📌 ${escapeHtml(fin.title)}\n👤 <code>${escapeHtml(fin.creatorId)}</code>\n` +
    `✅ <b>Delivered:</b> ${sent.toLocaleString("en-US")} / ${want.toLocaleString("en-US")}\n` +
    `❌ <b>Failed / blocked:</b> ${(Number(fin.failCount) || 0).toLocaleString("en-US")}` +
    (sent < want ? `\n⚠️ <b>Shortfall:</b> ${(want - sent).toLocaleString("en-US")} (not enough reachable users)` : "")
  ).catch(() => {});
  tgSend(botToken, fin.creatorId,
    `📊 <b>Your Bot Mailing is complete</b>\n\n📌 ${escapeHtml(fin.title)}\n` +
    `✅ Delivered: <b>${sent.toLocaleString("en-US")}</b> / ${want.toLocaleString("en-US")} users`).catch(() => {});
  return fin;
}

async function saveHistory(db, m) {
  const hist = db.collection("bot_mailing_history");
  await hist.updateOne(
    { mailingId: String(m._id) },
    {
      $set: {
        creatorId: m.creatorId, mailingId: String(m._id),
        title: String(m.title || "").slice(0, 100), count: m.count, tonCost: m.tonCost,
        sentCount: Number(m.sentCount) || 0, failCount: Number(m.failCount) || 0,
        status: m.status === "declined" ? "declined" : "completed",
        refundStatus: m.refundStatus || null, declinedReason: m.declinedReason || null,
        refundAmount: m.status === "declined" ? refundAmountOf(m) : null,
        createdAt: m.createdAt, completedAt: m.completedAt || m.declinedAt || Date.now()
      }
    },
    { upsert: true }
  );
  // keep only the latest HISTORY_KEEP rows per user
  const extra = await hist.find({ creatorId: m.creatorId }, { projection: { _id: 1 } })
    .sort({ createdAt: -1 }).skip(HISTORY_KEEP).toArray();
  if (extra.length) await hist.deleteMany({ _id: { $in: extra.map((x) => x._id) } });
}

async function processSendingJob(db, botToken, job, timeBudgetMs) {
  const col = db.collection("bot_mailings");
  const start = Date.now();
  const lockToken = crypto.randomBytes(8).toString("hex");

  const lockedRes = await col.findOneAndUpdate(
    {
      _id: job._id, status: "sending",
      $and: [
        { $or: [{ lockUntil: { $exists: false } }, { lockUntil: { $lte: start } }] },
        { $or: [{ pausedUntil: { $exists: false } }, { pausedUntil: { $lte: start } }] }
      ]
    },
    { $set: { lockUntil: start + timeBudgetMs + LOCK_GRACE_MS, lockToken } },
    { returnDocument: "after" }
  );
  const locked = lockedRes && lockedRes.value !== undefined ? lockedRes.value : lockedRes;
  if (!locked) return { skipped: true };

  const want = Number(locked.count) || 0;
  const recipients = Array.isArray(locked.recipients) ? locked.recipients : [];
  let cursor = Number(locked.cursor) || 0;
  let sent = Number(locked.sentCount) || 0;
  let failed = Number(locked.failCount) || 0;
  let pauseMs = 0;
  const message = locked.message || buildMessageHtml(locked.title, locked.text);

  try {
    while (Date.now() - start < timeBudgetMs && sent < want && cursor < recipients.length && !pauseMs) {
      // never send more than what is still owed
      const take = Math.min(10, want - sent, recipients.length - cursor);
      const batch = recipients.slice(cursor, cursor + take);
      cursor += batch.length;
      // progress is saved BEFORE sending: a crash can never cause a duplicate message
      await col.updateOne({ _id: job._id, lockToken }, { $set: { cursor } });

      for (let i = 0; i < batch.length; i += 5) {
        const chunk = batch.slice(i, i + 5);
        await Promise.all(chunk.map(async (tid) => {
          const r = await tgSend(botToken, tid, message, { buttonText: locked.buttonText, buttonUrl: locked.buttonUrl });
          if (r.ok) { sent++; return; }
          const code = Number(r.error_code);
          if (code === 429) {
            pauseMs = Math.max(pauseMs, Math.min((r.retryAfter || 0) * 1000 || DEFAULT_PAUSE_MS, MAX_PAUSE_MS));
            recipients.push(tid);                      // Telegram rate limit: re-queue this recipient at the end of the list
            return;
          }
          failed++;
          if (code === 403 || isChatGone(r.description)) {
            db.collection("users").updateMany(
              { $or: [{ telegramId: tid }, { telegramId: Number(tid) }] }, { $set: { isBotBlocked: true } }
            ).catch(() => {});
          }
        }));
        if (pauseMs) {
          // rate-limited: everything of this batch that was not tried yet goes back to the end of the queue
          recipients.push(...batch.slice(i + 5));
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      await col.updateOne({ _id: job._id, lockToken }, {
        $set: { sentCount: sent, failCount: failed, cursor, ...(pauseMs ? { recipients } : {}) }
      });
    }

    await col.updateOne({ _id: job._id, lockToken }, {
      $set: { sentCount: sent, failCount: failed, cursor, ...(pauseMs ? { pausedUntil: Date.now() + pauseMs, recipients } : {}) }
    });

    const finished = sent >= want || cursor >= recipients.length;
    if (finished && !pauseMs) {
      const fresh = await col.findOne({ _id: job._id });
      if (fresh) await finishMailing(db, botToken, fresh);
    }
    return { processed: true, sent, failed, finished: finished && !pauseMs };
  } finally {
    await col.updateOne({ _id: job._id, lockToken }, { $set: { lockUntil: 0 } }).catch(() => {});
  }
}

let _busy = false;
/** Called by the VPS worker / cron: verify pending payments, then deliver paid mailings. */
async function processMailingQueue(db, botToken, timeBudgetMs = 12000) {
  if (!db || !botToken || _busy) return { active: false };
  _busy = true;
  try {
    await ensureMailingIndexes(db);
    const col = db.collection("bot_mailings");
    const now = Date.now();

    // 1) pending payments (also late payments inside the 24h grace window)
    // unpaid drafts older than window + 24h grace are dropped (paid ones are never touched: status would be "sending")
    await col.updateMany(
      { status: "pending_payment", paid: { $ne: true }, expiresAt: { $lt: now - PAY_GRACE_MS } },
      { $set: { status: "declined", declinedReason: "Unpaid", purgeAt: new Date(now + 60 * 60 * 1000) }, $unset: { text: "", message: "" } }
    ).catch(() => {});
    const pending = await col.find({ status: "pending_payment" }).sort({ createdAt: -1 }).limit(8).toArray();
    for (const m of pending) {
      if (!m.depositAddress || !m.memo) continue;
      await activateIfPaid(db, botToken, m).catch(() => null);
    }

    // 2) deliver the oldest paid mailing
    const job = await col.findOne({ status: "sending" }, { sort: { startedAt: 1 } });
    if (!job) return { active: false };
    const res = await processSendingJob(db, botToken, job, timeBudgetMs);
    return { active: true, ...res };
  } catch (e) {
    console.warn("[botMailing] queue error:", e.message);
    return { active: false, error: e.message };
  } finally {
    _busy = false;
  }
}

/* --------------------------------------------------------------- API layer */
function publicMailing(m) {
  return {
    id: String(m._id),
    title: m.title,
    count: m.count,
    tonCost: m.tonCost,
    status: m.status,
    paid: m.paid === true,
    refundStatus: m.refundStatus || null,
    declinedReason: m.declinedReason || null,
    sentCount: Number(m.sentCount) || 0,
    failCount: Number(m.failCount) || 0,
    createdAt: m.createdAt,
    expiresAt: m.expiresAt || null,
    completedAt: m.completedAt || null,
    depositAddress: m.status === "pending_payment" ? m.depositAddress : undefined,
    memo: m.status === "pending_payment" ? m.memo : undefined
  };
}

function bad(res, code, msg) {
  res.status(code).json({ ok: false, error: msg });
  return true;
}

/**
 * Returns true when the request was a mailing request (and a response was sent).
 */
async function handleMailingRequest(ctx) {
  const { req, res, db, telegramId, botToken } = ctx;
  const action = (req.body && req.body.action) || (req.query && req.query.action);
  if (typeof action !== "string" || action.indexOf("mailing_") !== 0) return false;

  if (!featureEnabled()) return bad(res, 503, "Bot Mailing is temporarily unavailable.");
  await ensureMailingIndexes(db);
  const col = db.collection("bot_mailings");
  const body = req.body || {};

  /* ---- info ---- */
  if (action === "mailing_info") {
    const active = await getActiveCount(db, false);
    res.status(200).json({
      ok: true, enabled: true, available: active, maxCount: effectiveMax(active),
      minCount: MIN_COUNT, step: STEP, absoluteMax: MAX_COUNT,
      pricePer1000: PRICE_PER_1000_CENTS / 100, titleMax: TITLE_MAX, textMax: TEXT_MAX, buttonTextMax: BUTTON_TEXT_MAX
    });
    return true;
  }

  /* ---- history ---- */
  if (action === "mailing_history") {
    const live = await col.find({
      creatorId: telegramId,
      $or: [
        { status: "pending_review" },
        { status: "sending" },
        { status: "pending_payment", expiresAt: { $gt: Date.now() } }
      ]
    }).sort({ createdAt: -1 }).limit(10).toArray();
    const liveIds = new Set(live.map((m) => String(m._id)));
    const hist = await db.collection("bot_mailing_history").find({ creatorId: telegramId }).sort({ createdAt: -1 }).limit(HISTORY_KEEP).toArray();
    const items = live.map(publicMailing).concat(
      hist.filter((h) => !liveIds.has(h.mailingId)).map((h) => ({
        id: h.mailingId, title: h.title, count: h.count, tonCost: h.tonCost, status: h.status || "completed", paid: true,
        refundStatus: h.refundStatus || null, declinedReason: h.declinedReason || null,
        sentCount: h.sentCount, failCount: h.failCount, createdAt: h.createdAt, completedAt: h.completedAt
      }))
    );
    res.status(200).json({ ok: true, items });
    return true;
  }

  /* ---- create (draft; NOTHING is sent) ---- */
  if (action === "mailing_create") {
    const title = String(body.title || "").trim();
    const text = String(body.text || "").trim();
    const count = parseInt(body.count, 10);

    if (!title) return bad(res, 400, "Title is required.");
    if (cpLen(title) > TITLE_MAX) return bad(res, 400, `Title must be at most ${TITLE_MAX} characters.`);
    if (!text) return bad(res, 400, "Post text is required.");
    if (cpLen(text) > TEXT_MAX) return bad(res, 400, `Post text must be at most ${TEXT_MAX} characters.`);
    const btn = validateButton(body.buttonText, body.buttonUrl);
    if (!btn.ok) return bad(res, 400, btn.error);

    if (!Number.isInteger(count) || count < MIN_COUNT || count > MAX_COUNT || count % STEP !== 0) {
      return bad(res, 400, `Recipients must be between ${MIN_COUNT} and ${MAX_COUNT} in steps of ${STEP}.`);
    }
    const active = await getActiveCount(db, true);
    if (count > effectiveMax(active)) {
      return bad(res, 400, `Only ${effectiveMax(active).toLocaleString("en-US")} active users can be reached right now. Choose a smaller amount.`);
    }

    const message = buildMessageHtml(title, text);
    if (message.length > TG_MESSAGE_LIMIT) {
      return bad(res, 400, "Your message is too long once formatted. Please shorten the text a little.");
    }

    const now = Date.now();
    const openDrafts = await col.countDocuments({ creatorId: telegramId, status: "pending_payment", expiresAt: { $gt: now } });
    if (openDrafts >= MAX_PENDING_DRAFTS) {
      return bad(res, 429, "You already have unpaid mailings waiting for payment. Pay or wait for them to expire first.");
    }

    const tonCost = priceTon(count);                      // server-side price, client value is ignored
    const depositAddress = await getAdminDepositAddress(db);
    const memo = "MAIL-" + crypto.randomBytes(5).toString("hex").toUpperCase();   // fixed length, no prefix clashes

    const doc = {
      creatorId: telegramId, title, text, message,
      buttonText: btn.buttonText, buttonUrl: btn.buttonUrl,
      count, tonCost, currency: "TON", depositAddress, memo,
      status: "pending_payment", paid: false, createdAt: now, expiresAt: now + PAY_WINDOW_MS
    };
    const ins = await col.insertOne(doc);
    res.status(200).json({
      ok: true, requiresDeposit: true,
      deposit: {
        mailingId: String(ins.insertedId), title, count, tonCost, depositAddress, memo,
        createdAt: now, expiresAt: doc.expiresAt
      }
    });
    return true;
  }

  /* ---- check / cancel (owner only) ---- */
  if (action === "mailing_check" || action === "mailing_cancel") {
    const oid = toObjectId(body.mailingId);
    if (!oid) return bad(res, 400, "mailingId is required.");
    const m = await col.findOne({ _id: oid, creatorId: telegramId });
    if (!m) return bad(res, 404, "Mailing not found.");

    // always verify on-chain first: a user who already paid must never lose the order by pressing cancel
    const r = await activateIfPaid(db, botToken, m);
    if (r.paid) {
      const fresh = r.mailing || m;
      res.status(200).json({ ok: true, paid: true, status: fresh.status, mailing: publicMailing(fresh) });
      return true;
    }

    if (action === "mailing_cancel") {
      await col.deleteOne({ _id: oid, creatorId: telegramId, status: "pending_payment", paid: { $ne: true } });
      res.status(200).json({ ok: true, cancelled: true });
      return true;
    }

    const expired = Date.now() > (m.expiresAt || 0);
    res.status(200).json({
      ok: true, paid: false, status: expired ? "expired" : "pending_payment",
      expiresAt: m.expiresAt, reason: r.reason || null,
      message: expired
        ? "The payment window ended. If you already sent the payment it will still be detected."
        : "Payment not detected on-chain yet. Make sure you sent the exact amount with the memo."
    });
    return true;
  }

  return bad(res, 400, "Unknown mailing action");
}

module.exports = {
  handleMailingRequest,
  processMailingQueue,
  activateIfPaid,
  approveMailing,
  declineMailing,
  markRefunded,
  listAdmin,
  adminAction,
  reviewCardHtml,
  reviewKeyboard,
  ensureMailingIndexes,
  // exported for tests
  _internal: { priceTon, validateButton, buildMessageHtml, effectiveMax, STEP, MIN_COUNT, MAX_COUNT }
};
